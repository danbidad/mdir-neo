import {addAbortSignal} from 'node:stream';
import {visibleText} from '../files.js';
import {displayWidth} from '../ui/layout.js';
import {VfsError} from '../vfs/types.js';
import {createTextDecoder, detectEncoding} from './encoding.js';

const CHUNK_SIZE = 65536;
const MAX_CACHE_BYTES = 4 * 1024 * 1024;
const ENCODINGS = new Set(['auto', 'utf8', 'cp949', 'euc-kr']);
const graphemes = new Intl.Segmenter(undefined, {granularity: 'grapheme'});
const printableAscii = /^[\x20-\x7e]$/;

function integer(value, fallback = 0) {
  return Number.isSafeInteger(value) ? value : fallback;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function checkEncoding(encoding) {
  if (!ENCODINGS.has(encoding)) throw new RangeError('Unsupported viewer encoding: ' + encoding);
}

function utf8Length(bytes, index) {
  const lead = bytes[index];
  const count = lead >= 0xc2 && lead <= 0xdf ? 2
    : lead >= 0xe0 && lead <= 0xef ? 3
    : lead >= 0xf0 && lead <= 0xf4 ? 4 : 1;
  let length = 1;
  while (length < count && index + length < bytes.length) {
    const trail = bytes[index + length];
    const min = length === 1 && lead === 0xe0 ? 0xa0 : length === 1 && lead === 0xf0 ? 0x90 : 0x80;
    const max = length === 1 && lead === 0xed ? 0x9f : length === 1 && lead === 0xf4 ? 0x8f : 0xbf;
    if (trail < min || trail > max) break;
    length++;
  }
  return length;
}

function isKoreanTrail(byte, encoding) {
  if (encoding === 'euc-kr') return byte >= 0xa1 && byte <= 0xfe;
  return (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a)
    || (byte >= 0x81 && byte <= 0xfe);
}

// Decode one bounded window with exact byte spans for every search/display token.
function* decodeWindow(bytes, base, start, limit, encoding, decoder, skipAscii) {
  let index = start - base;
  let raw;
  const special = /[\r\n\x1b\x80-\xff]/g;
  while (index + base < limit) {
    if (skipAscii?.()) {
      // Once a clipped row is full, plain bytes contribute only to its end
      // offset. Keep decoding delimiters and escape sequences to retain state.
      raw ??= bytes.toString('latin1');
      special.lastIndex = index;
      index = special.exec(raw)?.index ?? bytes.length;
      if (index + base >= limit) break;
    }
    const byte = bytes[index];
    let length = 1;
    let text;
    if (byte < 0x80) {
      text = String.fromCharCode(byte);
    } else if (encoding === 'utf8') {
      length = utf8Length(bytes, index);
      text = decoder.write(bytes.subarray(index, index + length)) + decoder.end();
    } else {
      const firstLead = encoding === 'euc-kr' ? 0xa1 : 0x81;
      text = '\ufffd';
      if (byte >= firstLead && byte <= 0xfe && isKoreanTrail(bytes[index + 1], encoding)) {
        const pair = decoder.write(bytes.subarray(index, index + 2)) + decoder.end();
        if (!pair.startsWith('\ufffd') || encoding === 'euc-kr') {
          length = 2;
          text = pair;
        }
      }
    }
    const offset = base + index;
    index += length;
    yield {text, offset, end: base + index};
  }
}

// Drop terminal escape strings across reads. Any remaining control byte is
// rendered visibly, including standalone controls and bidi overrides.
function terminalFilter() {
  let state;
  let stringEnd = false;
  let osc = false;
  const push = text => {
    if (text === '\n') {
      if (state !== 'string') state = undefined;
      stringEnd = false;
      return text;
    }
    if (state === 'string') {
      if ((osc && text === '\x07') || text === '\x9c' || (stringEnd && text === '\\')) state = undefined;
      stringEnd = text === '\x1b';
      return '';
    }
    if (state === 'csi' || state === 'intermediate') {
      if (text === '\x1b') state = 'escape';
      else if (state === 'csi' ? /^[\x40-\x7e]$/.test(text) : /^[\x30-\x7e]$/.test(text)) state = undefined;
      return '';
    }
    if (state === 'escape' || /^[\x90\x98\x9b\x9d-\x9f]$/.test(text)) {
      osc = text === ']' || text === '\x9d';
      if (osc || /^[PX^_\x90\x98\x9e\x9f]$/.test(text)) state = 'string';
      else if (text === '[' || text === '\x9b') state = 'csi';
      else if (text !== '\x1b') state = /^[\x20-\x2f]$/.test(text) ? 'intermediate' : undefined;
      return '';
    }
    if (text === '\x1b') {
      state = 'escape';
      return '';
    }
    return text === '\t' || printableAscii.test(text) ? text : visibleText(text);
  };
  return {push, isPlain: () => state === undefined};
}

function graphemeBuffer() {
  let parts = [];
  let oversized = false;
  let originalOffset;
  return {
    push(part) {
      parts.push(part);
      return parts.length >= 256;
    },
    *flush(final) {
      if (!parts.length) return;
      if (!oversized && parts.every(part => printableAscii.test(part.text))) {
        const count = final ? parts.length : parts.length - 1;
        yield* parts.slice(0, count);
        parts = parts.slice(count);
        return;
      }
      const text = parts.map(part => part.text).join('');
      let first = 0;
      let last = 0;
      let end = 0;
      for (const {segment, index} of graphemes.segment(text)) {
        while (end < index + segment.length) end += parts[last++].text.length;
        if (!final && last === parts.length) break;
        yield {
          text: oversized ? '\ufffd' : segment,
          offset: oversized ? originalOffset : parts[first].offset,
          end: parts[last - 1].end,
        };
        oversized = false;
        first = last;
      }
      parts = parts.slice(first);
      // Bound even a pathological grapheme made of unending combining marks.
      if (parts.length >= 512) {
        originalOffset = oversized ? originalOffset : parts[0].offset;
        oversized = true;
        parts = parts.slice(-16);
      }
    },
  };
}

function createMatcher(pattern) {
  const prefix = new Uint32Array(pattern.length);
  for (let index = 1, matched = 0; index < pattern.length; index++) {
    while (matched && pattern[index] !== pattern[matched]) matched = prefix[matched - 1];
    if (pattern[index] === pattern[matched]) matched++;
    prefix[index] = matched;
  }
  let matched = 0;
  return value => {
    while (matched && value !== pattern[matched]) matched = prefix[matched - 1];
    if (value === pattern[matched]) matched++;
    if (matched !== pattern.length) return false;
    matched = prefix[matched - 1];
    return true;
  };
}

function hexKeyword(keyword) {
  const hex = String(keyword ?? '').trim().replace(/^0x/i, '').replace(/\s+/g, '');
  if (!hex) return [];
  if (!/^(?:[0-9a-f]{2})+$/i.test(hex)) {
    throw new VfsError('EINVAL', 'Hex search requires complete hexadecimal bytes');
  }
  return Array.from(Buffer.from(hex, 'hex'));
}

function sameFile(first, second) {
  return ['size', 'mtimeMs', 'ctimeMs', 'identity', 'kind'].every(key => first[key] === second[key]);
}

export async function openViewer(registry, location, {
  encoding = 'auto', chunkSize = CHUNK_SIZE, maxCacheBytes = MAX_CACHE_BYTES, signal,
} = {}) {
  checkEncoding(encoding);
  chunkSize = clamp(integer(chunkSize, CHUNK_SIZE), 1, CHUNK_SIZE);
  maxCacheBytes = Math.max(0, integer(maxCacheBytes, MAX_CACHE_BYTES));
  const lifetime = new AbortController();
  const sessionSignal = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
  const provider = registry.get(location.scheme);
  const error = (code, message) => new VfsError(code, message, {path: location.path});
  sessionSignal.throwIfAborted();
  const snapshot = {...await provider.stat(location, {signal: sessionSignal})};
  sessionSignal.throwIfAborted();
  if (snapshot.kind === 'directory') throw error('EISDIR', 'Cannot open a directory in the viewer');

  const knownSize = Number.isSafeInteger(snapshot.size) && snapshot.size >= 0;
  const seekable = provider.capabilities?.rangeRead === true && knownSize;
  const cache = new Map();
  const checkpoints = new Map();
  let cacheBytes = 0;
  let size = snapshot.size;
  let prefix;
  let detection;
  let mode = 'text';
  let position = 0;
  let lastMatch;
  let tail = Promise.resolve();

  function clear() {
    cache.clear();
    checkpoints.clear();
    cacheBytes = 0;
    prefix = undefined;
    lastMatch = undefined;
  }

  sessionSignal.addEventListener('abort', clear, {once: true});

  function stale() {
    const cause = error('ESTALE', 'File changed while viewing. Reopen it to read the new contents.');
    lifetime.abort(cause);
    return cause;
  }

  async function verify(operationSignal) {
    operationSignal.throwIfAborted();
    let current;
    try {
      current = await provider.stat(location, {signal: operationSignal});
    } catch (cause) {
      operationSignal.throwIfAborted();
      if (cause.code === 'ENOENT' || cause.code === 'ENOTDIR') throw stale();
      throw cause;
    }
    operationSignal.throwIfAborted();
    if (!sameFile(snapshot, current)) throw stale();
  }

  function run(operation, signal) {
    const operationSignal = signal ? AbortSignal.any([sessionSignal, signal]) : sessionSignal;
    const result = tail.then(async () => {
      await verify(operationSignal);
      const value = await operation(operationSignal);
      await verify(operationSignal);
      return value;
    });
    tail = result.catch(() => {});
    return result;
  }

  async function readRange(start, length, operationSignal, sequential = false) {
    operationSignal.throwIfAborted();
    const options = sequential ? {signal: operationSignal}
      : {start, endExclusive: start + length, signal: operationSignal};
    const stream = addAbortSignal(operationSignal, await provider.openReadStream(location, options));
    const bytes = Buffer.alloc(length);
    let used = 0;
    try {
      for await (const chunk of stream) {
        const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const count = Math.min(incoming.length, length - used);
        incoming.copy(bytes, used, 0, count);
        used += count;
        if (used === length) break;
      }
      operationSignal.throwIfAborted();
      if (!sequential && used !== length) throw stale();
      return bytes.subarray(0, used);
    } finally {
      stream.destroy();
    }
  }

  const blockStart = offset => Math.floor(offset / chunkSize) * chunkSize;
  const indexStart = offset => Math.floor(offset / CHUNK_SIZE) * CHUNK_SIZE;

  async function chunk(base, operationSignal) {
    operationSignal.throwIfAborted();
    const hit = cache.get(base);
    if (hit) {
      cache.delete(base);
      cache.set(base, hit);
      return hit;
    }
    if (!seekable) return prefix.subarray(base, base + chunkSize);
    const bytes = await readRange(base, Math.min(chunkSize, size - base), operationSignal);
    if (bytes.length <= maxCacheBytes) {
      while (cacheBytes + bytes.length > maxCacheBytes) {
        const oldest = cache.keys().next().value;
        cacheBytes -= cache.get(oldest).length;
        cache.delete(oldest);
      }
      cache.set(base, bytes);
      cacheBytes += bytes.length;
    }
    return bytes;
  }

  async function window(start, length, operationSignal) {
    const bytes = Buffer.alloc(Math.min(length, size - start));
    for (let used = 0; used < bytes.length;) {
      const base = blockStart(start + used);
      const data = await chunk(base, operationSignal);
      used += data.copy(bytes, used, start + used - base, start + used - base + bytes.length - used);
    }
    return bytes;
  }

  const resolvedEncoding = () => encoding === 'auto' ? detection.encoding : encoding;

  async function* decodedBlocks(start, limit, operationSignal, lineNumber, skipAscii) {
    const selected = resolvedEncoding();
    const decoder = createTextDecoder(selected);
    // Prime the shared decoder's initial BOM handling. Only the actual file
    // BOM is skipped by decodeWindow, even when a read starts in the middle.
    decoder.write(Buffer.from(' '));
    decoder.end();
    let offset = selected === 'utf8' ? Math.max(start, detection.bomBytes) : start;
    while (offset < limit) {
      const base = blockStart(offset);
      const data = await chunk(base, operationSignal);
      const end = Math.min(base + data.length, limit);
      const blockEnd = base + data.length;
      const lookahead = end > blockEnd - 3 && data.subarray(-3).some(byte => byte >= 0x80)
        ? await window(blockEnd, 3, operationSignal) : Buffer.alloc(0);
      const bytes = lookahead.length ? Buffer.concat([data, lookahead]) : data;
      const index = indexStart(offset);
      const checkpoint = checkpoints.get(index);
      if (end === base + data.length && (!checkpoint || offset < checkpoint.offset)) {
        checkpoints.set(index, {offset, lineNumber});
      } else if (checkpoint?.offset === offset && lineNumber !== undefined) {
        checkpoint.lineNumber = lineNumber;
      }
      yield (function* () {
        for (const token of decodeWindow(bytes, base, offset, end, selected, decoder, skipAscii)) {
          if (token.text === '\n' && lineNumber !== undefined) lineNumber++;
          offset = token.end;
          yield token;
        }
        offset = Math.max(offset, end);
      })();
    }
  }

  async function aligned(offset, operationSignal) {
    if (!offset || offset === size) return offset;
    const selected = resolvedEncoding();
    let anchor = 0;
    anchorSearch: for (let base = blockStart(offset); base >= 0; base -= chunkSize) {
      const bytes = await chunk(base, operationSignal);
      for (let current = Math.min(offset, base + bytes.length - 1); current >= base; current--) {
        const byte = bytes[current - base];
        const before = bytes[current - base - 1];
        const boundary = selected === 'utf8' ? (byte & 0xc0) !== 0x80 : !isKoreanTrail(byte, selected);
        if (current === 0 || current === checkpoints.get(indexStart(current))?.offset || boundary || before < 0x80) {
          anchor = current;
          break anchorSearch;
        }
      }
    }
    if (anchor === offset) return offset;
    let boundary = selected === 'utf8' ? Math.max(anchor, detection.bomBytes) : anchor;
    for await (const block of decodedBlocks(anchor, offset + 1, operationSignal)) {
      for (const token of block) {
        if (token.end > offset) return token.offset;
        boundary = token.end;
      }
    }
    return boundary;
  }

  async function* displayTokens(start, end, operationSignal, skipAscii) {
    const filter = terminalFilter();
    const buffer = graphemeBuffer();
    let cr;
    function* add(token) {
      const text = filter.push(token.text);
      if (text === '\n' || text === '\t') {
        yield* buffer.flush(true);
        yield {...token, text};
      } else if (text && buffer.push({...token, text})) {
        yield* buffer.flush(false);
      }
    }
    const checkpoint = checkpoints.get(indexStart(start));
    const lineNumber = start === 0 ? 1 : checkpoint?.offset === start ? checkpoint.lineNumber : undefined;
    const skip = () => !cr && filter.isPlain() && skipAscii();
    for await (const block of decodedBlocks(start, end, operationSignal, lineNumber, skip)) {
      for (const token of block) {
        if (cr && token.text !== '\n') yield* add(cr);
        if (token.text === '\r') {
          cr = token;
          continue;
        }
        yield* add(cr ? {...token, offset: cr.offset} : token);
        cr = undefined;
      }
    }
    if (cr) yield* add(cr);
    yield* buffer.flush(true);
  }

  async function* textRows(start, end, width, wrap, tabWidth, match, operationSignal) {
    let offset = start;
    let text = '';
    let logical = '';
    let matches = [];
    let cells = 0;
    let clipped = false;
    let hasInput = false;
    const sourceLimit = Math.max(width, 4096);
    const row = nextOffset => ({offset, endOffset: nextOffset, text, line: {text: logical, matches}});
    function reset(nextOffset) {
      offset = nextOffset;
      text = '';
      logical = '';
      matches = [];
      cells = 0;
      clipped = false;
      hasInput = false;
    }
    const skipAscii = () => !wrap && logical.length >= sourceLimit && (clipped || cells >= width);
    for await (const token of displayTokens(start, end, operationSignal, skipAscii)) {
      if (token.text === '\n') {
        yield row(token.end);
        reset(token.end);
        continue;
      }
      const tab = token.text === '\t';
      let count = tab ? tabWidth - cells % tabWidth : printableAscii.test(token.text) ? 1 : displayWidth(token.text);
      if (wrap && cells && cells + count > width) {
        yield row(token.offset);
        reset(token.offset);
        if (tab) count = tabWidth;
      }
      const rendered = tab ? ' '.repeat(Math.min(count, width - cells)) : count <= width ? token.text : '';
      if (!clipped && cells + (tab ? rendered.length : count) <= width) {
        text += rendered;
        cells += tab ? rendered.length : count;
      } else {
        clipped = true;
      }
      const source = wrap ? rendered : token.text;
      if (logical.length < sourceLimit && source) {
        if (match && match.offset < token.end && match.offset + match.length > token.offset) {
          matches.push({start: logical.length, end: logical.length + source.length});
        }
        logical += source;
      }
      hasInput = true;
    }
    if (hasInput || offset < end) yield row(end);
  }

  async function reverseStart(end, height, operationSignal) {
    let remaining = height + 1;
    for (let cursor = end; cursor > 0;) {
      const base = blockStart(cursor - 1);
      const bytes = await chunk(base, operationSignal);
      let index = bytes.lastIndexOf(0x0a, cursor - base - 1);
      while (index >= 0) {
        if (--remaining === 0) return base + index + 1;
        index = index > 0 ? bytes.lastIndexOf(0x0a, index - 1) : -1;
      }
      cursor = base;
    }
    return 0;
  }

  async function* searchBlocks(start, end, backward, hex, operationSignal) {
    if (!backward && !hex) {
      const boundary = await aligned(start, operationSignal);
      for await (const block of decodedBlocks(boundary, end, operationSignal)) {
        yield (function* () {
          for (const token of block) if (token.offset >= start) yield token;
        })();
      }
      return;
    }
    for (let cursor = backward ? end : start; backward ? cursor > start : cursor < end;) {
      const base = blockStart(backward ? cursor - 1 : cursor);
      const low = backward ? Math.max(start, base) : cursor;
      const high = backward ? cursor : Math.min(end, base + chunkSize);
      if (hex) {
        const bytes = await chunk(base, operationSignal);
        yield (function* () {
          for (let offset = backward ? high - 1 : low; offset >= low && offset < high; offset += backward ? -1 : 1) {
            yield {text: bytes[offset - base], offset, end: offset + 1};
          }
        })();
      } else {
        const tokens = [];
        const boundary = await aligned(low, operationSignal);
        for await (const block of decodedBlocks(boundary, high, operationSignal)) {
          for (const token of block) if (token.offset >= low) tokens.push(token);
        }
        yield tokens.reverse();
      }
      cursor = backward ? low : high;
    }
  }

  try {
    if (!seekable) {
      const limit = Math.min(CHUNK_SIZE, knownSize ? size : CHUNK_SIZE);
      prefix = limit ? await readRange(0, limit, sessionSignal, true) : Buffer.alloc(0);
      size = prefix.length;
    }
    detection = Object.freeze(detectEncoding(await window(0, CHUNK_SIZE, sessionSignal)));
    await verify(sessionSignal);
  } catch (cause) {
    lifetime.abort(cause);
    throw cause;
  }

  return {
    get size() { return size; },
    get seekable() { return seekable; },
    get truncated() { return !seekable && (!knownSize || snapshot.size > size); },
    get encoding() { return encoding; },
    get detectedEncoding() { return detection; },
    get offset() { return position; },

    // Offsets and endOffset are byte positions. A backward page ends at the
    // supplied offset. Forward pages can continue by passing nextOffset.
    readPage({offset, width = 80, height = 24, wrap = false, tabWidth = 4,
      mode: requestedMode, direction = 'forward'} = {}) {
      return run(async operationSignal => {
        mode = requestedMode ?? mode;
        const backward = direction === 'backward';
        const start = clamp(integer(offset, position), 0, size);
        width = Math.max(0, integer(width));
        height = Math.max(0, integer(height));
        tabWidth = clamp(integer(tabWidth, 4), 1, 10);
        const rows = [];
        let bytes = Buffer.alloc(0);
        let origin = start;
        let nextOffset = start;
        let bytesPerRow;
        if (width && height && mode === 'hex') {
          const addressWidth = Math.max(8, Math.max(0, size - 1).toString(16).length);
          bytesPerRow = [16, 8, 4].find(count => addressWidth + 3 + 4 * count <= width) ?? 4;
          const limit = height * bytesPerRow;
          origin = backward ? Math.max(0, start - limit) : start;
          bytes = await window(origin, backward ? start - origin : limit, operationSignal);
          for (let index = 0; index < bytes.length; index += bytesPerRow) {
            const data = bytes.subarray(index, index + bytesPerRow);
            const offset = origin + index;
            rows.push({
              offset, endOffset: offset + data.length,
              address: offset.toString(16).toUpperCase().padStart(addressWidth, '0'),
              hex: Array.from(data, byte => byte.toString(16).toUpperCase().padStart(2, '0')).join(' '),
              ascii: Array.from(data, byte => byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : '.').join(''),
            });
          }
          nextOffset = origin + bytes.length;
        } else if (width && height && (backward ? start > 0 : start < size)) {
          let boundary = await aligned(start, operationSignal);
          if (boundary > 0 && boundary < size) {
            const pair = await window(boundary - 1, 2, operationSignal);
            if (pair[0] === 0x0d && pair[1] === 0x0a) boundary--;
          }
          const bom = resolvedEncoding() === 'utf8' ? detection.bomBytes : 0;
          const beginning = Math.max(bom, backward ? await reverseStart(boundary, height, operationSignal) : boundary);
          const end = backward ? boundary : size;
          for await (const row of textRows(beginning, end, width, wrap, tabWidth, lastMatch, operationSignal)) {
            rows.push(row);
            if (rows.length === height && !backward) break;
            if (rows.length > height) rows.shift();
          }
          origin = start === 0 && !backward ? 0 : rows[0]?.offset ?? beginning;
          nextOffset = rows.at(-1)?.endOffset ?? end;
        }
        position = backward ? origin : start;
        return {
          offset: origin, nextOffset, eof: nextOffset >= size, size, mode, encoding: resolvedEncoding(),
          rows, lines: mode === 'hex' ? [] : rows.map(row => row.line), bytes, bytesPerRow,
        };
      });
    },

    // The starting match offset is inclusive in both directions.
    find({keyword, from, direction = 'forward', mode: requestedMode, caseSensitive = false, signal} = {}) {
      return run(async operationSignal => {
        const backward = direction === 'backward';
        const hex = (requestedMode ?? mode) === 'hex';
        const foldCase = !hex && !caseSensitive;
        const rawKeyword = String(keyword ?? '');
        const pattern = hex ? hexKeyword(keyword) : Array.from(foldCase ? rawKeyword.toLowerCase() : rawKeyword);
        lastMatch = undefined;
        if (!pattern.length) return null;
        const start = clamp(integer(from, backward ? size : position), 0, size);
        const end = backward ? Math.min(size, start + (hex ? pattern.length : 4 * pattern.length)) : size;
        const advance = createMatcher(backward ? pattern.reverse() : pattern);
        const history = new Array(pattern.length);
        let index = 0;
        for await (const block of searchBlocks(backward ? 0 : start, end, backward, hex, operationSignal)) {
          for (const token of block) {
            history[index] = token;
            index = (index + 1) % history.length;
            if (!advance(foldCase ? token.text.toLowerCase() : token.text)) continue;
            const first = backward ? token : history[index];
            const last = backward ? history[index] : token;
            if (backward && first.offset > start) continue;
            position = first.offset;
            lastMatch = {offset: first.offset, length: last.end - first.offset};
            return {...lastMatch};
          }
        }
        return null;
      }, signal);
    },

    setEncoding(next) {
      return run(() => {
        checkEncoding(next);
        encoding = next;
        checkpoints.clear();
        lastMatch = undefined;
      });
    },

    async close() {
      lifetime.abort();
      await tail;
    },
  };
}
