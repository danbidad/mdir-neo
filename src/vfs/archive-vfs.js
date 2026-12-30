import {AsyncLocalStorage} from 'node:async_hooks';
import {addAbortListener} from 'node:events';
import {posix} from 'node:path';
import {addAbortSignal, Readable} from 'node:stream';
import {createArchiveCache} from './archive-cache.js';
import {detectArchiveFormat, validateArchivePath} from './archive-policy.js';
import {openTar} from './archive-tar.js';
import {DEFAULT_ARCHIVE_LIMITS} from './archive-types.js';
import {openZip} from './archive-zip.js';
import {toVfsError, VfsError} from './types.js';
import {formatVfsUri, localLocation, normalizeLocalPath} from './uri.js';

const probeSize = 1024;
const snapshotFields = ['kind', 'size', 'identity', 'mtimeMs', 'ctimeMs', 'mode'];
const writableFormats = new Set(['zip', 'tar', 'tar.gz']);
const zipReadRange = new AsyncLocalStorage();

function sourceId(source) {
  return source.scheme === 'local' ? normalizeLocalPath(source.path) : formatVfsUri(source);
}

function stale(path) {
  return new VfsError('ESTALE', '아카이브가 닫혔거나 원본이 변경되었습니다.', {path});
}

function hostStat(provider, source, signal) {
  return provider.stat(source, {signal, includeDosHidden: false});
}

async function readSample(provider, source, size, signal) {
  const endExclusive = size >= 0 ? Math.min(size, probeSize) : probeSize;
  const stream = addAbortSignal(signal, await provider.openReadStream(source, {
    ...(provider.capabilities.rangeRead && {start: 0, endExclusive}),
    signal,
  }));
  const sample = Buffer.alloc(probeSize);
  let used = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    used += bytes.copy(sample, used, 0, probeSize - used);
    if (used === probeSize) break;
  }
  signal.throwIfAborted();
  return sample.subarray(0, used);
}

function buildIndex(members) {
  const root = {children: new Map()};
  const files = [];
  for (const member of members) {
    let node = root;
    for (const name of member.path.slice(1).split('/')) {
      node.children ??= new Map();
      if (!node.children.has(name)) node.children.set(name, {});
      node = node.children.get(name);
    }
    node.member = member;
    if (member.kind === 'file') files.push(member);
  }
  return {root, files};
}

function makeEntry(mount, path, member) {
  const {
    name = posix.basename(path) || '/', kind = 'directory', size = 0,
    mtimeMs = mount.snapshot.mtimeMs, mode, implicit = !member && path !== '/',
  } = member ?? {};
  return {
    path, name, kind, size, mtimeMs, ...(mode !== undefined && {mode}), ...(implicit && {implicit}),
    identity: JSON.stringify([mount.root.rootId, mount.generation, path]),
    isHidden: name.startsWith('.'), isExecutable: false, isReadOnly: true,
  };
}

/** @implements {import('./types.js').VfsProvider} */
export class ArchiveVfs {
  /** @type {'archive'} */
  scheme = 'archive';
  capabilities = Object.freeze({
    read: true, rangeRead: true, write: false, mkdir: false, rename: false, chmod: false,
    watch: false, shell: false, exclusiveCreate: false, safePublish: false,
    attributeKeys: Object.freeze([]),
  });

  #registry;
  #limits;
  #tempRoot;
  #nameEncoding;
  #current = new Map();
  #sessions = new Set();
  #retirements = new Set();
  #cache;
  #generation = 0;
  #closing;

  constructor(registry, {limits, tempRoot, nameEncoding} = {}) {
    this.#registry = registry;
    this.#limits = {...DEFAULT_ARCHIVE_LIMITS, ...limits};
    this.#tempRoot = tempRoot;
    this.#nameEncoding = nameEncoding;
  }

  async mount(source, {parentLocation, signal, onProgress} = {}) {
    if (this.#closing) throw stale(source.path);
    signal?.throwIfAborted();
    if (source.scheme === this.scheme) {
      throw new VfsError('ENOTSUP', '중첩 아카이브는 먼저 해제해야 합니다.', {path: source.path});
    }
    const host = this.#registry.get(source.scheme);
    source = Object.freeze(source.scheme === 'local' ? localLocation(source.path) : {...source});
    const rootId = sourceId(source);
    const previous = this.#current.get(rootId);
    const controller = new AbortController();
    const record = {rootId, controller, streams: new Set(), generation: ++this.#generation};
    const subscription = signal && addAbortListener(signal, () => controller.abort(signal.reason));
    this.#sessions.add(record);
    this.#current.set(rootId, record);
    record.loading = this.#load(record, previous, host, source, parentLocation, onProgress);
    try {
      const mount = await record.loading;
      controller.signal.throwIfAborted();
      return mount;
    } catch (cause) {
      const error = controller.signal.aborted ? controller.signal.reason : toVfsError(cause, source.path);
      const cleanupErrors = await this.#retire(record);
      if (cleanupErrors.length) {
        const failure = new VfsError(error?.code ?? 'EIO', error?.message ?? String(error), {
          path: source.path, cause: error,
        });
        failure.cleanupErrors = [...(error?.cleanupErrors ?? []), ...cleanupErrors];
        throw failure;
      }
      throw error;
    } finally {
      subscription?.[Symbol.dispose]();
    }
  }

  async #load(record, previous, host, source, parentLocation, onProgress) {
    const {signal} = record.controller;
    if (previous) {
      const cleanupErrors = await this.#retire(previous);
      if (cleanupErrors.length) {
        const error = new VfsError('EIO', '이전 아카이브를 정리하지 못했습니다.', {path: source.path});
        error.cleanupErrors = cleanupErrors;
        throw error;
      }
    }
    signal.throwIfAborted();
    const snapshot = Object.freeze({...await hostStat(host, source, signal)});
    signal.throwIfAborted();
    const fileType = snapshot.mode & 0o170000;
    if (snapshot.kind !== 'file' || (fileType && fileType !== 0o100000)) {
      throw new VfsError('ENOTSUP', '아카이브 원본은 일반 파일이어야 합니다.', {path: source.path});
    }
    const sample = snapshot.size === 0 ? Buffer.alloc(0) : await readSample(host, source, snapshot.size, signal);
    const detection = detectArchiveFormat(snapshot.name ?? source.path, sample);
    if (!detection.supported) {
      const code = detection.code ?? 'ENOTSUP';
      const message = code === 'EBADMSG' ? `Broken file: ${detection.message}`
        : detection.message ?? '지원하지 않는 아카이브 형식입니다.';
      throw new VfsError(code, message, {path: source.path});
    }

    const {format} = detection;
    if (format === 'zip' && !host.capabilities.rangeRead) {
      throw new VfsError('ENOTSUP', 'ZIP 원본의 범위 읽기를 지원하지 않습니다.', {path: source.path});
    }
    this.#cache ??= createArchiveCache({tempRoot: this.#tempRoot, limits: this.#limits});
    const cache = await this.#cache;
    signal.throwIfAborted();
    const context = {
      registry: this.#registry, cache, format, limits: this.#limits, signal,
      nameEncoding: this.#nameEncoding,
      onProgress: onProgress && (progress => onProgress({...progress, member: {...progress.member}})),
    };
    // ZIP validates and commits the complete member before calling cache.open.
    // Supply the consumer's bounds at that call without changing the shared producer.
    if (format === 'zip') {
      context.cache = {...cache, open: (key, options) => cache.open(key, {...zipReadRange.getStore(), ...options})};
    }
    try {
      record.reader = format === 'zip' ? await openZip(source, context) : await openTar(source, context);
    } catch (cause) {
      if (cause?.code === 'EBADMSG') {
        const error = new VfsError('EBADMSG', `Broken file: ${cause.message}`, {path: source.path, cause});
        if (cause.cleanupErrors) error.cleanupErrors = cause.cleanupErrors;
        throw error;
      }
      throw cause;
    }

    let totalBytes = 0;
    let entryCount = 0;
    for (const member of record.reader.members) {
      signal.throwIfAborted();
      entryCount++;
      if (member.kind === 'file') totalBytes += member.size;
      if (format === 'zip') onProgress?.({member: {...member}, entryCount, totalBytes});
    }
    const current = await hostStat(host, source, signal);
    signal.throwIfAborted();
    if (snapshotFields.some(field => snapshot[field] !== current[field])) throw stale(source.path);

    const parent = parentLocation ?? host.parent(source);
    const root = Object.freeze({
      scheme: this.scheme, rootId: record.rootId, path: '/', generation: record.generation,
      ...(parent && {parentLocation: Object.freeze({...parent})}),
    });
    const {write, exclusiveCreate, safePublish} = host.capabilities;
    const mount = Object.freeze({
      source, snapshot, root, format, generation: record.generation, entryCount, totalBytes,
      writable: writableFormats.has(format) && Boolean(
        write && exclusiveCreate && safePublish && typeof host.publishFile === 'function',
      ),
    });
    record.host = host;
    record.index = buildIndex(record.reader.members);
    record.mount = mount;
    return mount;
  }

  #find(location) {
    if (location.scheme !== this.scheme || this.#closing) return undefined;
    const record = this.#current.get(location.rootId);
    // URI parsing supplies only the root and path. Locations issued by a mount
    // carry a generation so they cannot silently refer to a replacement.
    if (location.generation !== undefined && location.generation !== record?.generation) return undefined;
    return record?.mount && !record.controller.signal.aborted ? record : undefined;
  }

  getMount(location) {
    return this.#find(location)?.mount;
  }

  async #verify(record, signal) {
    signal.throwIfAborted();
    const {source, snapshot} = record.mount;
    let current;
    try {
      current = await hostStat(record.host, source, signal);
    } catch (error) {
      signal.throwIfAborted();
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
    }
    signal.throwIfAborted();
    if (current && snapshotFields.every(field => snapshot[field] === current[field])) return;
    const error = stale(source.path);
    const cleanupErrors = await this.#retire(record, error);
    if (cleanupErrors.length) error.cleanupErrors = cleanupErrors;
    throw error;
  }

  async #lookup(location, callerSignal) {
    callerSignal?.throwIfAborted();
    const record = this.#find(location);
    if (!record) throw stale(location.path);
    const lifetime = record.controller.signal;
    const signal = callerSignal ? AbortSignal.any([lifetime, callerSignal]) : lifetime;
    await this.#verify(record, signal);
    const {path} = location;
    let node = record.index.root;
    if (path !== '/') {
      node = path.startsWith('/') ? path.slice(1).split('/').reduce(
        (parent, name) => parent?.children?.get(name), node,
      ) : undefined;
    }
    if (!node) throw new VfsError('ENOENT', '아카이브 항목을 찾을 수 없습니다.', {path});
    return {record, node, signal};
  }

  async list(location, {flat = false, signal} = {}) {
    const {record, node, signal: readSignal} = await this.#lookup(location, signal);
    readSignal.throwIfAborted();
    if (node.member?.kind === 'file') {
      throw new VfsError('ENOTDIR', '아카이브 항목은 디렉터리가 아닙니다.', {path: location.path});
    }
    const {mount} = record;
    if (flat) {
      return {entries: record.index.files.map(member => makeEntry(mount, member.path, member))};
    }
    const prefix = location.path === '/' ? '' : location.path;
    return {entries: Array.from(node.children ?? [], ([name, child]) => {
      return makeEntry(mount, `${prefix}/${name}`, child.member);
    })};
  }

  async stat(location, {signal} = {}) {
    const {record, node, signal: readSignal} = await this.#lookup(location, signal);
    readSignal.throwIfAborted();
    return makeEntry(record.mount, location.path, node.member);
  }

  parent(location) {
    if (location.path === '/') return null;
    return this.#atPath(location, posix.dirname(location.path));
  }

  join(location, segment) {
    if (typeof segment !== 'string' || segment.includes('/')) {
      throw new VfsError('EINVAL', '아카이브 경로에는 한 번에 이름 하나만 추가할 수 있습니다.');
    }
    const relative = location.path === '/' ? segment : `${location.path.slice(1)}/${segment}`;
    if (validateArchivePath(relative, {kind: 'file', limits: this.#limits}) !== relative) {
      throw new VfsError('EINVAL', '정규화되지 않은 아카이브 경로입니다.', {path: location.path});
    }
    return this.#atPath(location, '/' + relative);
  }

  #atPath(location, path) {
    const root = this.getMount(location)?.root;
    return {...root, ...location, path};
  }

  async openReadStream(location, {start = 0, endExclusive, signal} = {}) {
    if (!Number.isSafeInteger(start) || start < 0 ||
        (endExclusive !== undefined && (!Number.isSafeInteger(endExclusive) || endExclusive < start))) {
      throw new VfsError('EINVAL', '잘못된 바이트 범위입니다.', {path: location.path});
    }
    const {record, node, signal: readSignal} = await this.#lookup(location, signal);
    readSignal.throwIfAborted();
    if (node.member?.kind !== 'file') {
      throw new VfsError('EISDIR', '아카이브 항목은 디렉터리입니다.', {path: location.path});
    }
    let input;
    try {
      const range = {start, endExclusive};
      input = record.mount.format === 'zip'
        ? await zipReadRange.run(range, () => record.reader.openMember(location.path, {signal: readSignal}))
        : await record.reader.openMember(location.path, {...range, signal: readSignal});
      readSignal.throwIfAborted();
    } catch (error) {
      input?.destroy();
      readSignal.throwIfAborted();
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') await this.#verify(record, readSignal);
      if (error?.code === 'ESTALE') {
        const cleanupErrors = await this.#retire(record, error);
        if (cleanupErrors.length) error.cleanupErrors = cleanupErrors;
      }
      throw error;
    }
    const verify = () => this.#verify(record, readSignal);
    const output = Readable.from((async function* () {
      try {
        yield* input;
        await verify();
      } catch (error) {
        readSignal.throwIfAborted();
        throw error;
      }
    })(), {objectMode: false, highWaterMark: 1});
    if (signal) addAbortSignal(signal, output);
    record.streams.add(output);
    output.on('error', () => {});
    output.once('close', () => {
      record.streams.delete(output);
      input.destroy();
    });
    return output;
  }

  #retire(record, reason = stale(record.rootId)) {
    if (record.retiring) return record.retiring;
    if (this.#current.get(record.rootId) === record) this.#current.delete(record.rootId);
    record.retiring = Promise.resolve().then(async () => {
      await record.loading.catch(() => {});
      const cleanupErrors = [];
      try {
        await record.reader?.close();
      } catch (error) {
        cleanupErrors.push(toVfsError(error, record.rootId));
      }
      this.#sessions.delete(record);
      if (this.#sessions.size === 0 && this.#cache) {
        const cache = this.#cache;
        this.#cache = undefined;
        const opened = await cache.catch(() => undefined);
        if (opened) cleanupErrors.push(...(await opened.close()).cleanupErrors);
      }
      return cleanupErrors;
    });
    this.#retirements.add(record.retiring);
    const finished = () => this.#retirements.delete(record.retiring);
    record.retiring.then(finished, finished);
    record.controller.abort(reason);
    for (const stream of record.streams) stream.destroy(reason);
    return record.retiring;
  }

  async invalidate(source) {
    const rootId = sourceId(source);
    const sessions = [...this.#sessions].filter(record => record.rootId === rootId);
    const cleanupErrors = (await Promise.all(sessions.map(record => this.#retire(record)))).flat();
    return {cleanupErrors};
  }

  async unmount(location) {
    const record = this.#current.get(location.rootId);
    const match = location.scheme === this.scheme && record &&
      (location.generation === undefined || record.generation === location.generation);
    return {cleanupErrors: match ? await this.#retire(record) : []};
  }

  close() {
    this.#closing ??= Promise.resolve().then(async () => {
      for (const record of this.#sessions) this.#retire(record);
      const results = await Promise.all(this.#retirements);
      return {cleanupErrors: [...new Set(results.flat())]};
    });
    return this.#closing;
  }

  async openWriteStream() { throw new VfsError('ENOTSUP', '아카이브는 읽기 전용입니다.'); }
  async mkdir() { return this.openWriteStream(); }
  async remove() { return this.openWriteStream(); }
  async rename() { return this.openWriteStream(); }
}
