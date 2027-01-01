import {performance} from 'node:perf_hooks';
import {addAbortSignal} from 'node:stream';
import {finished} from 'node:stream/promises';
import {setImmediate as yieldToLoop} from 'node:timers/promises';
import {Worker} from 'node:worker_threads';
import {toVfsError, VfsError} from '../vfs/types.js';
import {formatVfsUri} from '../vfs/uri.js';
import {createTextDecoder, detectEncoding} from './encoding.js';
import {compileFileSpec} from './filtering.js';

const MAX_RESULTS = 50_000;
const BATCH_SIZE = 64;
const EVENT_INTERVAL = 100;
const READ_CONCURRENCY = 4;
const SAMPLE_BYTES = 64 * 1024;
const REGEX_SOURCE_LIMIT = 4096;
const REGEX_INPUT_LIMIT = 64 * 1024;
const REGEX_TIMEOUT = 250;
const WORKER_START_TIMEOUT = 2500;
const DEFAULT_IGNORE = ['.git', 'node_modules'];

/**
 * @typedef {import('../vfs/types.js').VfsLocation} VfsLocation
 * @typedef {import('../vfs/types.js').VfsEntry} VfsEntry
 * @typedef {{
 *   root: VfsLocation,
 *   pattern: string,
 *   mode: 'glob'|'regex',
 *   content?: string,
 *   contentMode?: 'literal'|'regex',
 *   encoding?: 'auto'|'utf8'|'cp949'|'euc-kr',
 *   caseSensitive: boolean,
 *   includeHidden: boolean,
 *   ignore: string[],
 *   maxResults?: number,
 *   signal?: AbortSignal
 * }} SearchRequest
 * @typedef {{line: number, column: number, preview: string}} ContentMatch
 * @typedef {{
 *   id: string, location: VfsLocation, parent: VfsLocation, entry: VfsEntry,
 *   relativePath: string, ordinal: number, match?: ContentMatch
 * }} SearchHit
 */

function compileGlobs(spec, caseSensitive, dos) {
  const patterns = spec.split(';').map(pattern => pattern.trim()).filter(Boolean);
  if (!patterns.length) return () => dos;

  const names = patterns.filter(pattern => !pattern.includes('/'));
  const matchName = names.length ? compileFileSpec(names.join(';'), {caseSensitive, dos}) : () => false;
  const paths = patterns.filter(pattern => pattern.includes('/')).map(pattern => {
    const segments = pattern.split('/');
    return segments.map((segment, index) => segment === '**'
      ? null
      : compileFileSpec(segment, {caseSensitive, dos: dos && index === segments.length - 1}));
  });

  return (name, relativePath) => {
    if (matchName(name)) return true;
    if (!paths.length) return false;
    const segments = relativePath.split('/');
    return paths.some(path => {
      let positions = new Set([0]);
      for (const match of path) {
        if (positions.size === 0) return false;
        if (match === null) {
          let first = segments.length;
          for (const position of positions) first = Math.min(first, position);
          for (let position = first; position <= segments.length; position++) positions.add(position);
        } else {
          const next = new Set();
          for (const position of positions) {
            if (position < segments.length && match(segments[position])) next.add(position + 1);
          }
          positions = next;
        }
      }
      return positions.has(segments.length);
    });
  };
}

class RegexWorker {
  #worker;
  #queue = Promise.resolve();

  constructor(patterns, signal) {
    for (const pattern of [patterns.namePattern, patterns.contentPattern]) {
      if (pattern?.length > REGEX_SOURCE_LIMIT) {
        throw new VfsError('E2BIG', `정규식은 ${REGEX_SOURCE_LIMIT}자를 초과할 수 없습니다.`);
      }
    }
    this.patterns = patterns;
    this.signal = signal;
  }

  run(input) {
    const job = this.#queue.then(async () => {
      this.signal.throwIfAborted();
      try {
        if (!this.#worker || this.#worker.threadId === -1) {
          this.#worker = new Worker(new URL('./search-worker.js', import.meta.url), {workerData: this.patterns});
          // An idle worker can exit before the next request installs its listeners.
          this.#worker.on('error', () => {});
          await this.#exchange(undefined, WORKER_START_TIMEOUT);
        }
        if (input === undefined) return;
        return await this.#exchange(input, REGEX_TIMEOUT);
      } catch (error) {
        await this.close();
        throw error;
      }
    });
    this.#queue = job.catch(() => {});
    return job;
  }

  #exchange(input, timeout) {
    this.signal.throwIfAborted();
    const worker = this.#worker;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => fail(new VfsError('ETIMEDOUT', `정규식 처리 시간이 ${timeout}ms를 초과했습니다.`)), timeout);
      const abort = () => fail(this.signal.reason);
      const exit = code => fail(new VfsError('EIO', `정규식 Worker가 종료되었습니다 (${code}).`));
      const reply = ({error, value}) => {
        if (error) fail(new VfsError(error.code, error.message));
        else {
          cleanup();
          resolve(value);
        }
      };
      const cleanup = () => {
        clearTimeout(timer);
        this.signal.removeEventListener('abort', abort);
        worker.off('message', reply);
        worker.off('error', fail);
        worker.off('exit', exit);
      };
      const fail = error => {
        cleanup();
        reject(error);
      };
      this.signal.addEventListener('abort', abort, {once: true});
      worker.once('message', reply);
      worker.once('error', fail);
      worker.once('exit', exit);
      try {
        if (input !== undefined) worker.postMessage(input);
      } catch (error) {
        fail(error);
      }
    });
  }

  async close() {
    const worker = this.#worker;
    this.#worker = undefined;
    if (worker) await worker.terminate();
  }
}

function preview(text, offset) {
  const start = Math.max(0, offset - 60);
  return text.slice(start, start + 160);
}

function advancePosition(position, text) {
  let end = 0;
  for (const match of text.matchAll(/\r\n|[\r\n]/g)) {
    if (!(match.index === 0 && position.previousCR && match[0] === '\n')) position.line++;
    position.column = 1;
    end = match.index + match[0].length;
  }
  position.column += text.length - end;
  if (text.length) position.previousCR = text.endsWith('\r');
  return position;
}

async function matchLiteral(chunks, needle, caseSensitive, signal) {
  const expression = caseSensitive ? null : new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu');
  const position = {line: 1, column: 1, previousCR: false};
  let tail = '';
  for await (const chunk of chunks) {
    signal.throwIfAborted();
    const window = tail + chunk;
    const offset = expression ? expression.exec(window)?.index ?? -1 : window.indexOf(needle);
    if (offset !== -1) {
      const before = window.slice(0, offset);
      const {line, column} = advancePosition(position, before);
      const start = Math.max(before.lastIndexOf('\r'), before.lastIndexOf('\n')) + 1;
      const lineEnd = /[\r\n]/.exec(window.slice(offset))?.index ?? window.length - offset;
      return {line, column, preview: preview(window.slice(start, offset + lineEnd), offset - start)};
    }
    let keepFrom = Math.max(0, window.length - Math.max(needle.length, 160));
    // Keep an entire surrogate pair when the overlap starts on its low half.
    if (keepFrom > 0 && /[\udc00-\udfff]/.test(window[keepFrom])) keepFrom--;
    advancePosition(position, window.slice(0, keepFrom));
    tail = window.slice(keepFrom);
  }
  return null;
}

async function* lineGroups(chunks, onLongLine, signal) {
  let line = '';
  let lineNumber = 1;
  let tooLong = false;
  let previousCR = false;
  let unterminated = false;
  let lines = [];
  let numbers = [];
  let length = 0;

  function append(part) {
    if (tooLong) return;
    if (line.length + part.length > REGEX_INPUT_LIMIT) {
      tooLong = true;
      line = '';
      onLongLine();
    } else line += part;
  }

  function endLine() {
    if (!tooLong) {
      lines.push(line);
      numbers.push(lineNumber);
      length += line.length;
    }
    lineNumber++;
    line = '';
    tooLong = false;
  }

  for await (const chunk of chunks) {
    signal.throwIfAborted();
    let start = previousCR && chunk.startsWith('\n') ? 1 : 0;
    const breaks = /\r\n|[\r\n]/g;
    breaks.lastIndex = start;
    for (const separator of chunk.matchAll(breaks)) {
      append(chunk.slice(start, separator.index));
      endLine();
      if (lines.length >= 256 || length >= REGEX_INPUT_LIMIT) {
        yield {lines, numbers};
        lines = [];
        numbers = [];
        length = 0;
      }
      start = separator.index + separator[0].length;
    }
    append(chunk.slice(start));
    unterminated = start < chunk.length;
    previousCR = chunk.endsWith('\r');
  }
  if (unterminated) endLine();
  if (lines.length) yield {lines, numbers};
}

async function matchRegex(chunks, worker, onLongLine, signal) {
  for await (const {lines, numbers} of lineGroups(chunks, onLongLine, signal)) {
    const found = await worker.run({lines});
    if (found) {
      const {index, column} = found;
      return {line: numbers[index], column, preview: preview(lines[index], column - 1)};
    }
  }
  return null;
}

async function* decodeChunks(iterator, sample, remainder, decoder, signal) {
  let bytes = sample;
  while (true) {
    for (let offset = 0; offset < bytes.length; offset += SAMPLE_BYTES) {
      signal.throwIfAborted();
      const text = decoder.write(bytes.subarray(offset, offset + SAMPLE_BYTES));
      if (text) yield text;
    }
    if (remainder?.length) {
      bytes = remainder;
      remainder = undefined;
    } else {
      const next = await iterator.next();
      if (next.done) break;
      bytes = next.value;
    }
  }
  const tail = decoder.end();
  if (tail) yield tail;
}

async function searchContent(provider, location, request, worker, signal) {
  const stream = await provider.openReadStream(location, {signal});
  const closed = finished(stream, {cleanup: true}).catch(() => {});
  const warnings = [];
  let match;
  let binary = false;
  try {
    addAbortSignal(signal, stream);
    const iterator = stream.iterator({destroyOnReturn: false});
    const parts = [];
    let length = 0;
    let remainder;
    while (length < SAMPLE_BYTES) {
      signal.throwIfAborted();
      const next = await iterator.next();
      if (next.done) break;
      const size = Math.min(next.value.length, SAMPLE_BYTES - length);
      if (size) parts.push(next.value.subarray(0, size));
      length += size;
      if (size < next.value.length) remainder = next.value.subarray(size);
    }
    const sample = Buffer.concat(parts, length);
    const detection = detectEncoding(sample);
    binary = detection.binary;
    if (!binary) {
      const encoding = !request.encoding || request.encoding === 'auto' ? detection.encoding : request.encoding;
      const bomBytes = encoding === 'utf8' ? detection.bomBytes : 0;
      const decoder = createTextDecoder(encoding);
      const chunks = decodeChunks(iterator, sample.subarray(bomBytes), remainder, decoder, signal);
      if (request.contentMode === 'regex') {
        match = await matchRegex(chunks, worker, () => {
          if (!warnings.length) {
            warnings.push(new VfsError('E2BIG', `${REGEX_INPUT_LIMIT}자를 초과한 줄을 건너뛰었습니다. 일치 항목이 누락될 수 있습니다.`));
          }
        }, signal);
      } else match = await matchLiteral(chunks, request.content, request.caseSensitive, signal);
    }
  } catch (error) {
    if (!signal.aborted) warnings.push(error);
  } finally {
    stream.destroy();
    await closed;
  }
  return {match, binary, warnings};
}

async function* walkFiles(provider, request, worker, stats, signal) {
  const {root, caseSensitive = false, includeHidden} = request;
  const ignore = compileGlobs((request.ignore ?? DEFAULT_IGNORE).join(';'), caseSensitive, false);
  const matchName = request.mode === 'regex' ? null : compileGlobs(request.pattern, caseSensitive, true);
  const rootEntry = await provider.stat?.(root, {signal, includeDosHidden: false});
  if (rootEntry?.kind === 'symlink') return;
  if (rootEntry && rootEntry.kind !== 'directory') {
    throw rootEntry.error ?? new VfsError('ENOTDIR', '검색 시작 위치가 디렉터리가 아닙니다.');
  }
  const stack = [{location: root, relativePath: '', identity: rootEntry?.identity}];
  const visited = new Set();
  let scanned = 0;

  while (stack.length && !signal.aborted) {
    const directory = stack.pop();
    const {location: parent, relativePath, identity} = directory;
    const key = identity === undefined ? `path:${parent.path}` : `id:${identity}`;
    if (visited.has(key)) continue;
    visited.add(key);
    stats.directories++;
    stats.currentPath = parent.path;
    yield null;

    let listing;
    try {
      signal.throwIfAborted();
      listing = await provider.list(parent, {signal});
    } catch (error) {
      if (signal.aborted) return;
      yield {location: parent, error};
      continue;
    }
    if (listing.error) yield {location: parent, error: listing.error};

    const children = [];
    for (const entry of listing.entries) {
      if (++scanned % 256 === 0) await yieldToLoop();
      if (signal.aborted) return;
      const childPath = relativePath ? `${relativePath}/${entry.name}` : entry.name;
      if (ignore(entry.name, childPath) || (!includeHidden && (entry.isHidden || entry.name.startsWith('.')))) continue;
      if (['drive', 'exit', 'parent', 'bookmark'].includes(entry.kind)) continue;
      const location = provider.join(parent, entry.name);
      if (entry.error) {
        yield {location, error: entry.error};
        continue;
      }
      if (entry.kind === 'directory') {
        children.push({location, relativePath: childPath, identity: entry.identity});
        continue;
      }
      if (entry.kind !== 'file') continue;

      const ordinal = stats.files++;
      try {
        if (!matchName && entry.name.length > REGEX_INPUT_LIMIT) {
          throw new VfsError('E2BIG', `파일명이 정규식 입력 상한 ${REGEX_INPUT_LIMIT}자를 초과했습니다.`);
        }
        const matches = matchName ? matchName(entry.name, childPath) : await worker.run({name: entry.name});
        if (matches) yield {id: formatVfsUri(location), location, parent, entry, relativePath: childPath, ordinal};
      } catch (error) {
        if (signal.aborted) return;
        yield {location, error};
      }
    }
    for (let index = children.length - 1; index >= 0; index--) stack.push(children[index]);
  }
}

/**
 * Streams MFF results, with one hit per matching file and one-based content coordinates.
 * `done.binaryFiles` counts name matches skipped by binary detection during content search.
 * @param {import('../vfs/registry.js').VfsRegistry} registry
 * @param {SearchRequest} request
 */
export async function* searchFiles(registry, request) {
  const controller = new AbortController();
  const signal = request.signal ? AbortSignal.any([request.signal, controller.signal]) : controller.signal;
  const stats = {directories: 0, files: 0, matches: 0, currentPath: request.root.path};
  let errors = 0;
  let binaryFiles = 0;
  let truncated = false;
  let batch = [];
  let batchDue = Infinity;
  let progressDue = performance.now() + EVENT_INTERVAL;
  let emittedProgress = {...stats};
  let worker;
  let scanner;
  let failure;
  let scanTask;
  let scanned;
  let exhausted = false;
  const reads = new Set();
  const completed = [];
  let wake;

  function changed() {
    wake?.();
  }

  function waitUntil(deadline) {
    return new Promise(resolve => {
      const timer = Number.isFinite(deadline) ? setTimeout(changed, Math.max(0, deadline - performance.now())) : undefined;
      wake = () => {
        clearTimeout(timer);
        wake = undefined;
        resolve();
      };
    });
  }

  function warning(location, error) {
    errors++;
    return {type: 'warning', location, error: toVfsError(error, location.path)};
  }

  function addHit(hit, limit) {
    if (!batch.length) batchDue = performance.now() + EVENT_INTERVAL;
    batch.push(hit);
    stats.matches++;
    truncated = stats.matches >= limit;
  }

  function takeBatch() {
    const hits = batch;
    batch = [];
    batchDue = Infinity;
    return {type: 'batch', hits};
  }

  function progressChanged() {
    return Object.keys(stats).some(key => stats[key] !== emittedProgress[key]);
  }

  function takeProgress() {
    emittedProgress = {...stats};
    progressDue = performance.now() + EVENT_INTERVAL;
    return {type: 'progress', ...emittedProgress};
  }

  function startRead(provider, hit) {
    const read = searchContent(provider, hit.location, request, worker, signal).then(
      result => completed.push({hit, ...result}),
      error => completed.push({hit, warnings: [error]}),
    ).finally(() => {
      reads.delete(read);
      changed();
    });
    reads.add(read);
  }

  signal.addEventListener('abort', changed, {once: true});
  try {
    signal.throwIfAborted();
    const maxResults = request.maxResults ?? MAX_RESULTS;
    if (!Number.isSafeInteger(maxResults) || maxResults < 1) {
      throw new VfsError('EINVAL', '검색 결과 상한은 양의 정수여야 합니다.');
    }
    const limit = Math.min(maxResults, MAX_RESULTS);
    const hasContent = Boolean(request.content);
    const namePattern = request.mode === 'regex' ? request.pattern : undefined;
    const contentPattern = hasContent && request.contentMode === 'regex' ? request.content : undefined;
    if (namePattern !== undefined || contentPattern !== undefined) {
      worker = new RegexWorker({namePattern, contentPattern, caseSensitive: request.caseSensitive}, signal);
      await worker.run();
    }
    const provider = registry.get(request.root.scheme);
    scanner = walkFiles(provider, request, worker, stats, signal);

    while (!signal.aborted && !truncated) {
      const now = performance.now();
      if (batch.length >= BATCH_SIZE || now >= batchDue) {
        yield takeBatch();
        continue;
      }
      if (now >= progressDue && progressChanged()) {
        yield takeProgress();
        continue;
      }
      if (completed.length) {
        const {hit, match, binary, warnings} = completed.shift();
        if (binary) binaryFiles++;
        if (match) addHit({...hit, match}, limit);
        for (const error of warnings) {
          if (signal.aborted) break;
          yield warning(hit.location, error);
        }
        continue;
      }
      if (scanned) {
        const {result, error} = scanned;
        scanned = undefined;
        if (!result) throw error;
        if (result.done) exhausted = true;
        else if (result.value && 'error' in result.value) yield warning(result.value.location, result.value.error);
        else if (result.value && hasContent) startRead(provider, result.value);
        else if (result.value) addHit(result.value, limit);
        continue;
      }
      if (exhausted && !reads.size) break;
      if (!exhausted && !scanTask && reads.size < READ_CONCURRENCY) {
        scanTask = scanner.next().then(
          result => { scanned = {result}; },
          error => { scanned = {error}; },
        ).finally(() => {
          scanTask = undefined;
          changed();
        });
      }
      await waitUntil(Math.min(batchDue, progressChanged() ? progressDue : Infinity));
    }
  } catch (error) {
    if (!signal.aborted) failure = warning(request.root, error);
  } finally {
    controller.abort();
    signal.removeEventListener('abort', changed);
    await Promise.all([scanTask, ...reads]);
    await scanner?.return();
    await worker?.close();
  }

  if (failure) yield failure;
  if (batch.length) yield takeBatch();
  if (progressChanged()) yield takeProgress();
  const {directories, files, matches} = stats;
  yield {type: 'done', cancelled: Boolean(request.signal?.aborted), truncated, directories, files, matches, errors, binaryFiles};
}
