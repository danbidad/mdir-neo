import {randomUUID} from 'node:crypto';
import {posix, win32} from 'node:path';
import {pipeline as pipeStreams, Transform} from 'node:stream';
import {finished, pipeline} from 'node:stream/promises';
import {createGunzip} from 'node:zlib';
import crc32 from 'crc-32';
import {archivePathCollisionKey, detectArchiveFormat, validateArchiveMetadata, validateArchivePath} from './archive-policy.js';
import {writeTar} from './archive-tar.js';
import {DEFAULT_ARCHIVE_LIMITS} from './archive-types.js';
import {writeZip} from './archive-zip.js';
import {toVfsError, VfsError} from './types.js';
import {formatVfsUri, normalizeLocalPath, normalizePosixPath} from './uri.js';

/**
 * Whole-archive rewrite service for archive-add, archive-move and archive-delete.
 * The host archive is never modified in place: a staged archive is written next
 * to it, re-opened and verified, and then published through the host provider.
 */

const operations = new Set(['archive-add', 'archive-move', 'archive-delete']);
const writableFormats = new Set(['zip', 'tar', 'tar.gz']);
const snapshotFields = ['kind', 'size', 'identity', 'mtimeMs', 'ctimeMs', 'mode'];
const cancelled = Symbol('cancelled');
const ordinary = Object.freeze(['overwrite', 'overwrite_all', 'skip', 'skip_all', 'rename', 'newer', 'cancel']);
const restricted = Object.freeze(['skip', 'skip_all', 'rename', 'cancel']);
// ZIP extra fields used for structure, the decoded path, and modification time.
const zipKeptExtras = new Set([0x0001, 0x7075, 0x5455]);
// ZIP extra fields whose loss is reported as a warning only.
const zipMinorExtras = new Map([
  [0x000a, 'ntfsTimes'], [0x7875, 'unixOwner'], [0x7855, 'unixOwner'], [0x5855, 'unixOwner'],
]);
const paxKept = new Set(['path', 'size', 'mtime']);
const paxMinor = new Set(['uid', 'gid', 'uname', 'gname', 'atime', 'ctime']);

function error(code, message, location) {
  return new VfsError(code, message, {path: location?.path});
}

function errorAt(cause, path) {
  const failure = toVfsError(cause, path);
  return failure.path === undefined ? new VfsError(failure.code, failure.message, {path, cause: failure}) : failure;
}

function pathsFor(location) {
  if (location.scheme === 'local' &&
      (process.platform === 'win32' || /^(?:[a-z]:|\\\\)/i.test(location.path))) return win32;
  return posix;
}

function normalize(location) {
  if (location.scheme !== 'local') return {...location, path: normalizePosixPath(location.path)};
  const paths = pathsFor(location);
  const path = normalizeLocalPath(location.path, paths === win32 ? 'win32' : 'linux');
  return {...location, path, rootId: paths.parse(path).root};
}

/** Relative path from `from` to `to`, or null when `to` is not inside or equal to `from`. */
function relation(from, to) {
  if (!from || !to || from.scheme !== to.scheme || (from.scheme !== 'local' && from.rootId !== to.rootId)) return null;
  const paths = pathsFor(from);
  const relative = paths.relative(from.path, to.path);
  if (paths.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + paths.sep)) return null;
  return relative;
}

function sameLocation(a, b) {
  return relation(a, b) === '';
}

function hostRootId(location) {
  // Mirrors the root identifier ArchiveVfs assigns to a mounted host file.
  return location.scheme === 'local' ? normalizeLocalPath(location.path) : formatVfsUri(location);
}

async function interruptible(signal, invoke) {
  signal?.throwIfAborted();
  if (!signal) return invoke();
  let abort;
  try {
    return await Promise.race([
      new Promise((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, {once: true});
      }),
      Promise.resolve().then(() => {
        signal.throwIfAborted();
        return invoke();
      }),
    ]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

async function statOf(provider, location, signal, {missing = false} = {}) {
  let entry;
  try {
    entry = await interruptible(signal, () => provider.stat(location, {signal, includeDosHidden: false}));
  } catch (cause) {
    signal?.throwIfAborted();
    if (missing && (cause?.code === 'ENOENT' || cause?.code === 'ENOTDIR')) return null;
    throw cause;
  }
  if (entry.error) throw entry.error;
  return entry;
}

function sameEntry(a, b, identityOnly = false) {
  if (!a || !b || a.kind !== b.kind || a.identity !== b.identity) return false;
  if (identityOnly) return a.identity !== undefined || a.mode === b.mode;
  return snapshotFields.every(field => Object.is(a[field], b[field]));
}

async function canonical(provider, location, signal) {
  const parent = provider.parent(location);
  if (!parent || typeof provider.realPath !== 'function') return location;
  const real = await interruptible(signal, () => provider.realPath(parent));
  return normalize(provider.join(real, pathsFor(location).basename(location.path)));
}

async function recheck(provider, location, expected, signal, identityOnly = false) {
  if (!sameLocation(location, await canonical(provider, location, signal))) {
    throw error('ESTALE', '원본 경로의 상위 디렉터리가 변경되었습니다.', location);
  }
  const current = await statOf(provider, location, signal, {missing: true});
  if (!(expected === null ? current === null : sameEntry(expected, current, identityOnly))) {
    throw error('ESTALE', '작업 중 원본이 변경되었습니다.', location);
  }
  return current;
}

/** Reject links and objects whose real file type is not a regular file or directory. */
function checkSourceKind(entry, location) {
  if (entry.kind === 'symlink' || entry.linkTarget !== undefined) {
    throw error('ENOTSUP', '링크는 압축하지 않습니다. 링크를 따라가지 않습니다.', location);
  }
  if (entry.kind !== 'file' && entry.kind !== 'directory') {
    throw error('ENOTSUP', '일반 파일이나 디렉터리만 압축할 수 있습니다.', location);
  }
  if (entry.mode !== undefined) {
    const type = entry.mode & 0o170000;
    if (type && type !== (entry.kind === 'file' ? 0o100000 : 0o040000)) {
      throw error('ENOTSUP', '장치, FIFO, 소켓 등 특수 파일은 압축할 수 없습니다.', location);
    }
  }
}

function joinInternal(parent, name) {
  return parent === '/' ? '/' + name : `${parent}/${name}`;
}

function checkInternal(path, kind, limits) {
  if (path === '/') return path;
  const relative = typeof path === 'string' && path.startsWith('/') ? path.slice(1) : null;
  if (relative === null || validateArchivePath(relative, {kind, limits}) !== relative) {
    throw new VfsError('EINVAL', '아카이브 내부 경로로 사용할 수 없는 이름입니다.', {path});
  }
  return path;
}

function validateSegment(name, location) {
  if (typeof name !== 'string' || !name || name.includes('/') || name.includes('\\') || name === '.' || name === '..') {
    throw error('EINVAL', '잘못된 이름입니다.', location);
  }
  return name;
}

function flatten(node) {
  const nodes = [];
  const pending = [node];
  while (pending.length) {
    const next = pending.pop();
    nodes.push(next);
    for (let i = next.children.length - 1; i >= 0; i--) pending.push(next.children[i]);
  }
  return nodes;
}

function totals(nodes) {
  const result = {files: 0, directories: 0, bytes: 0};
  for (const {entry} of nodes) {
    if (entry.kind === 'directory') result.directories++;
    else {
      result.files++;
      if (Number.isSafeInteger(entry.size) && entry.size > 0) result.bytes += entry.size;
    }
  }
  return result;
}

function memberMode(kind, mode, preserve) {
  const directory = kind === 'directory';
  const permissions = preserve && mode !== undefined ? mode & 0o7777
    : directory ? 0o755 : ((mode ?? 0) & 0o755) || 0o644;
  return (directory ? 0o040000 : 0o100000) | permissions;
}

function progressEmitter(request) {
  const started = performance.now();
  let last = -Infinity;
  const state = {filesDone: 0, filesTotal: 0, bytesDone: 0, bytesTotal: 0};
  return {
    state,
    emit(phase, currentFile = '', force = false) {
      if (!request.onProgress) return;
      const now = performance.now();
      if (!force && now - last < 100) return;
      last = now;
      const elapsedMs = now - started;
      try {
        request.onProgress({
          operation: request.operation, phase, currentFile, ...state,
          bytesPerSec: elapsedMs ? state.bytesDone * 1000 / elapsedMs : 0, elapsedMs,
        });
      } catch {
        // Progress observers never change the outcome of a rewrite.
      }
    },
  };
}

async function confirm(ctx, kind, items, extra = {}) {
  if (!ctx.request.onConfirm) return false;
  return (await interruptible(ctx.signal, () => ctx.request.onConfirm({kind, items, ...extra}))) === true;
}

async function readRange(provider, location, start, endExclusive, signal) {
  const stream = await provider.openReadStream(location, {start, endExclusive, signal});
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > endExclusive - start) break;
    chunks.push(chunk);
  }
  if (size !== endExclusive - start) {
    throw new VfsError('EBADMSG', '기존 압축파일 구조를 다시 읽지 못했습니다.', {path: location.path});
  }
  return Buffer.concat(chunks, size);
}

/** Collect ZIP structures that a rewrite cannot reproduce. */
async function zipMetadataLoss(provider, location, size, limits, signal) {
  const confirmFeatures = new Set();
  const warnFeatures = new Set();
  const broken = () => new VfsError('EBADMSG', '검증할 수 없는 ZIP 구조가 있어 재작성하지 않습니다.', {path: location.path});
  const tailStart = Math.max(0, size - (0xffff + 22));
  const tail = await readRange(provider, location, tailStart, size, signal);
  let footer = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === 0x06054b50 && i + 22 + tail.readUInt16LE(i + 20) === tail.length) {
      footer = i;
      break;
    }
  }
  if (footer < 0) throw broken();
  if (tail.readUInt16LE(footer + 20)) confirmFeatures.add('zipComment');
  let entries = tail.readUInt16LE(footer + 10);
  let directorySize = tail.readUInt32LE(footer + 12);
  let directoryOffset = tail.readUInt32LE(footer + 16);
  let directoryEnd = tailStart + footer;
  if (entries === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
    const locatorAt = tailStart + footer - 20;
    if (locatorAt < 0) throw broken();
    const locator = await readRange(provider, location, locatorAt, locatorAt + 20, signal);
    if (locator.readUInt32LE(0) !== 0x07064b50) throw broken();
    const recordAt = Number(locator.readBigUInt64LE(8));
    if (!Number.isSafeInteger(recordAt) || recordAt + 56 > locatorAt) throw broken();
    const record = await readRange(provider, location, recordAt, recordAt + 56, signal);
    if (record.readUInt32LE(0) !== 0x06064b50) throw broken();
    if (record.readBigUInt64LE(4) !== 44n || recordAt + 56 !== locatorAt) {
      confirmFeatures.add('zip64ExtendedData');
    }
    directoryEnd = recordAt;
    entries = Number(record.readBigUInt64LE(32));
    directorySize = Number(record.readBigUInt64LE(40));
    directoryOffset = Number(record.readBigUInt64LE(48));
  }
  const metadataLimit = limits.maxTotalMetadataBytes + 46 * limits.maxEntries;
  if (!Number.isSafeInteger(entries) || entries > limits.maxEntries ||
      !Number.isSafeInteger(directorySize) || !Number.isSafeInteger(directoryOffset) ||
      directorySize > metadataLimit || directoryOffset + directorySize > directoryEnd) throw broken();
  if (directoryOffset + directorySize < directoryEnd) confirmFeatures.add('zipDirectoryTrailer');
  const directory = directorySize ? await readRange(provider, location, directoryOffset, directoryOffset + directorySize, signal) : Buffer.alloc(0);
  let firstHeader = entries ? Infinity : directoryOffset;
  let localMetadata = 0;
  const inspectExtra = (id, length, data, start) => {
    if (id === 0x5455 && length && (data[start] & 6) !== 0) warnFeatures.add('zipAccessOrCreationTime');
    if (zipMinorExtras.has(id)) warnFeatures.add(zipMinorExtras.get(id));
    else if (!zipKeptExtras.has(id)) confirmFeatures.add(`zipExtraField:0x${id.toString(16).padStart(4, '0')}`);
  };
  let offset = 0;
  for (let index = 0; index < entries; index++) {
    signal?.throwIfAborted();
    if (offset + 46 > directory.length || directory.readUInt32LE(offset) !== 0x02014b50) throw broken();
    const madeBy = directory[offset + 5];
    const nameLength = directory.readUInt16LE(offset + 28);
    const extraLength = directory.readUInt16LE(offset + 30);
    const commentLength = directory.readUInt16LE(offset + 32);
    const external = directory.readUInt32LE(offset + 38);
    let localOffset = directory.readUInt32LE(offset + 42);
    const end = offset + 46 + nameLength + extraLength + commentLength;
    if (end > directory.length) throw broken();
    if (commentLength) confirmFeatures.add('entryComment');
    if (external & 0x27) {
      warnFeatures.add('dosAttributes');
    }
    if (![0, 3, 10, 11, 14, 19].includes(madeBy)) confirmFeatures.add('zipPlatformAttributes');
    let extra = offset + 46 + nameLength;
    const extraEnd = extra + extraLength;
    while (extra + 4 <= extraEnd) {
      const id = directory.readUInt16LE(extra);
      const length = directory.readUInt16LE(extra + 2);
      if (extra + 4 + length > extraEnd) throw broken();
      if (id === 0x0001 && localOffset === 0xffffffff) {
        // The local header offset is the last ZIP64 value present in the field.
        let cursor = extra + 4;
        if (directory.readUInt32LE(offset + 24) === 0xffffffff) cursor += 8;
        if (directory.readUInt32LE(offset + 20) === 0xffffffff) cursor += 8;
        if (cursor + 8 <= extra + 4 + length) localOffset = Number(directory.readBigUInt64LE(cursor));
      }
      inspectExtra(id, length, directory, extra + 4);
      extra += 4 + length;
    }
    if (extra !== extraEnd || !Number.isSafeInteger(localOffset) || localOffset + 30 > directoryOffset) throw broken();
    const local = await readRange(provider, location, localOffset, localOffset + 30, signal);
    if (local.readUInt32LE(0) !== 0x04034b50) throw broken();
    const localExtraStart = localOffset + 30 + local.readUInt16LE(26);
    const localExtraLength = local.readUInt16LE(28);
    const localExtraEnd = localExtraStart + localExtraLength;
    if (localExtraEnd > directoryOffset) throw broken();
    localMetadata = validateArchiveMetadata(localExtraLength, localMetadata, limits);
    if (localExtraLength) {
      const data = await readRange(provider, location, localExtraStart, localExtraEnd, signal);
      let cursor = 0;
      while (cursor + 4 <= data.length) {
        const id = data.readUInt16LE(cursor);
        const length = data.readUInt16LE(cursor + 2);
        if (cursor + 4 + length > data.length) throw broken();
        inspectExtra(id, length, data, cursor + 4);
        cursor += 4 + length;
      }
      if (cursor !== data.length) throw broken();
    }
    firstHeader = Math.min(firstHeader, localOffset);
    offset = end;
  }
  if (offset !== directory.length) throw broken();
  if (firstHeader > 0 && Number.isFinite(firstHeader)) confirmFeatures.add('zipPrefixData');
  return {confirm: [...confirmFeatures], warn: [...warnFeatures]};
}

function tarNumber(bytes) {
  if (bytes[0] & 0x80) {
    let value = 0;
    for (const byte of bytes.subarray(1)) value = value * 256 + byte;
    return value;
  }
  const digits = /^[ \0]*([0-7]*)/.exec(bytes.toString('latin1'))?.[1];
  return Number.parseInt(digits || '0', 8);
}

/** Collect TAR and gzip metadata that the TAR writer cannot reproduce. */
async function tarMetadataLoss(provider, location, format, archiveSize, limits, signal) {
  const confirmFeatures = new Set();
  const warnFeatures = new Set();
  const broken = () => new VfsError('EBADMSG', '검증할 수 없는 TAR 구조가 있어 재작성하지 않습니다.', {path: location.path});
  const input = await provider.openReadStream(location, {signal});
  async function* inspectGzip(chunks) {
    let offset = 0;
    for await (const chunk of chunks) {
      if (offset <= 3 && offset + chunk.length > 3) {
        const flags = chunk[3 - offset];
        if (flags & 0x10) warnFeatures.add('gzipComment');
        if (flags & 0x08) warnFeatures.add('gzipOriginalName');
        if (flags & 0x04) confirmFeatures.add('gzipExtraField');
      }
      offset += chunk.length;
      yield chunk;
    }
  }
  async function* bounded(chunks) {
    const maximum = limits.maxTotalBytes + limits.maxTotalMetadataBytes + (limits.maxEntries * 3 + 20) * 1024;
    let total = 0;
    for await (const chunk of chunks) {
      total += chunk.length;
      if (total > maximum || (format === 'tar.gz' && total > limits.compressionRatioMinBytes &&
          total / archiveSize > limits.maxCompressionRatio)) {
        throw error('EFBIG', 'TAR 메타데이터 검사 중 해제 크기 제한을 초과했습니다.', location);
      }
      yield chunk;
    }
  }
  async function parse(chunks) {
    const iterator = chunks[Symbol.asyncIterator]();
    let buffer = Buffer.alloc(0);
    async function take(size) {
      while (buffer.length < size) {
        const {value, done} = await iterator.next();
        if (done) return null;
        buffer = buffer.length ? Buffer.concat([buffer, value]) : value;
      }
      const result = buffer.subarray(0, size);
      buffer = buffer.subarray(size);
      return result;
    }
    async function skip(size) {
      while (size > 0) {
        if (!buffer.length) {
          const {value, done} = await iterator.next();
          if (done) throw broken();
          buffer = value;
        }
        const used = Math.min(size, buffer.length);
        buffer = buffer.subarray(used);
        size -= used;
      }
    }
    let paxSize;
    let metadataBytes = 0;
    for (let header; (header = await take(512));) {
      signal?.throwIfAborted();
      if (header.every(byte => byte === 0)) continue;
      const type = String.fromCharCode(header[156] || 0x30);
      const rawSize = tarNumber(header.subarray(124, 136));
      if (!Number.isSafeInteger(rawSize) || rawSize < 0) throw broken();
      const padded = Math.ceil(rawSize / 512) * 512;
      if (type === 'x' || type === 'g') {
        metadataBytes = validateArchiveMetadata(rawSize, metadataBytes, limits);
        const data = await take(padded);
        if (!data) throw broken();
        if (type === 'g') confirmFeatures.add('paxGlobalHeader');
        for (let offset = 0; offset < rawSize;) {
          const space = data.indexOf(32, offset);
          if (space === -1 || space - offset > 16) throw broken();
          const length = Number(data.toString('latin1', offset, space));
          const end = offset + length;
          if (!Number.isSafeInteger(length) || end <= space + 2 || end > rawSize || data[end - 1] !== 10) throw broken();
          const record = data.toString('utf8', space + 1, end - 1);
          const equals = record.indexOf('=');
          if (equals < 1) throw broken();
          const key = record.slice(0, equals);
          const value = record.slice(equals + 1);
          offset = end;
          if (key === 'size' && type === 'x' && value) {
            paxSize = Number(value);
            if (!Number.isSafeInteger(paxSize) || paxSize < 0) throw broken();
          }
          // tar-stream writes timestamps at whole-second precision.
          if (key === 'mtime') warnFeatures.add('paxModificationTime');
          if (paxKept.has(key)) continue;
          if (paxMinor.has(key)) warnFeatures.add('tarOwnerOrTimes');
          else confirmFeatures.add(`pax:${key}`);
        }
        continue;
      }
      if (type === 'L') {
        metadataBytes = validateArchiveMetadata(rawSize, metadataBytes, limits);
        await skip(padded);
        continue;
      }
      if (tarNumber(header.subarray(108, 116)) || tarNumber(header.subarray(116, 124)) ||
          header[265] || header[297]) warnFeatures.add('tarOwnerOrTimes');
      if (type === '5' && (header[0] === 46 && (header[1] === 0 || (header[1] === 47 && header[2] === 0)))) {
        warnFeatures.add('tarRootHeader');
      }
      const size = paxSize ?? rawSize;
      paxSize = undefined;
      if (type === '5' && size) confirmFeatures.add('tarDirectoryData');
      await skip(Math.ceil(size / 512) * 512);
    }
    await iterator.return?.();
  }
  await pipeline(input, ...(format === 'tar.gz' ? [inspectGzip, createGunzip()] : []), bounded, parse, {signal});
  return {confirm: [...confirmFeatures], warn: [...warnFeatures]};
}

/** Walk a mounted archive and return every listed entry, including implicit directories. */
async function walkArchive(archives, location, signal, visit) {
  signal?.throwIfAborted();
  const listing = await archives.list(location, {signal});
  if (listing.error) throw listing.error;
  for (const entry of listing.entries) {
    const child = {...location, path: entry.path};
    visit(entry, child);
    if (entry.kind === 'directory') await walkArchive(archives, child, signal, visit);
  }
}

async function cleanTemporary(ctx) {
  const {hostProvider, temp} = ctx;
  try {
    await hostProvider.remove(temp, {recursive: false});
  } catch (cause) {
    if (cause?.code !== 'ENOENT') ctx.result.cleanupErrors.push(errorAt(cause, temp.path));
  }
}

async function releaseMount(ctx, location) {
  try {
    const {cleanupErrors = []} = await ctx.archives.unmount(location) ?? {};
    ctx.result.cleanupErrors.push(...cleanupErrors.map(cause => errorAt(cause, location.rootId)));
  } catch (cause) {
    ctx.result.cleanupErrors.push(errorAt(cause, location.rootId));
  }
}

function requireWritableHost(provider, location) {
  const {write, exclusiveCreate, safePublish} = provider.capabilities ?? {};
  if (!write || !exclusiveCreate || !safePublish || typeof provider.publishFile !== 'function') {
    throw error('EROFS', '압축파일 위치가 배타 생성과 안전한 확정을 지원하지 않아 쓸 수 없습니다.', location);
  }
}

/** Resolve the host archive, its output format and, if it exists, a verified mount. */
async function prepareTarget(ctx) {
  const {registry, request, signal} = ctx;
  ctx.archives = registry.get('archive');
  if (typeof ctx.archives.mount !== 'function' || typeof ctx.archives.getMount !== 'function') {
    throw new VfsError('ENOTSUP', '아카이브 provider가 재작성을 지원하지 않습니다.');
  }
  let archive = request.archive ?? (request.operation !== 'archive-delete' ? request.destination : undefined);
  if (!archive && request.operation === 'archive-delete') {
    archive = request.items?.find(item => item.source?.scheme === 'archive')?.source;
  }
  if (!archive) throw new VfsError('EINVAL', '대상 압축파일이 지정되지 않았습니다.');

  if (archive.scheme === 'archive') {
    const mount = ctx.archives.getMount(archive);
    if (!mount) throw error('ESTALE', '아카이브가 닫혔거나 원본이 변경되었습니다.', archive);
    ctx.mount = mount;
    ctx.host = mount.source;
    ctx.internalPath = request.internalPath ?? '/';
  } else {
    ctx.host = normalize(archive);
    ctx.internalPath = '/';
  }
  ctx.hostProvider = registry.get(ctx.host.scheme);
  requireWritableHost(ctx.hostProvider, ctx.host);

  let name = pathsFor(ctx.host).basename(ctx.host.path);
  let detected = detectArchiveFormat(name);
  if (!detected.extensionFormat && !ctx.mount && !pathsFor(ctx.host).extname(name)) {
    name += '.zip';
    ctx.host = ctx.hostProvider.join(ctx.hostProvider.parent(ctx.host), name);
    detected = detectArchiveFormat(name);
  }
  if (detected.extensionFormat && !writableFormats.has(detected.extensionFormat)) {
    throw error('ENOTSUP', `${detected.extensionFormat} 형식으로는 압축파일을 만들거나 수정할 수 없습니다.`, ctx.host);
  }
  if (!detected.extensionFormat) {
    throw error('ENOTSUP', '압축파일 확장자로 출력 형식을 결정할 수 없습니다.', ctx.host);
  }
  ctx.hostCanonical = await canonical(ctx.hostProvider, ctx.host, signal);
  ctx.rootId = hostRootId(ctx.host);

  if (!ctx.mount) {
    const current = await statOf(ctx.hostProvider, ctx.hostCanonical, signal, {missing: true});
    if (current) {
      if (current.kind !== 'file') throw error('EISDIR', '압축파일 위치에 파일이 아닌 항목이 있습니다.', ctx.host);
      const reused = ctx.archives.getMount({scheme: 'archive', rootId: ctx.rootId, path: '/'});
      if (reused && snapshotFields.every(field => Object.is(reused.snapshot[field], current[field]))) {
        ctx.mount = reused;
      } else {
        ctx.mount = await ctx.archives.mount(ctx.host, {signal});
        ctx.ownedMount = ctx.mount.root;
      }
    } else if (request.operation === 'archive-delete') {
      throw error('ENOENT', '내부 삭제할 압축파일이 없습니다.', ctx.host);
    }
  }
  if (ctx.mount && !ctx.mount.writable) {
    throw error('EROFS', '이 압축파일은 읽기 전용으로 열려 있습니다.', ctx.host);
  }
  const outputFormat = detected.extensionFormat;
  if (ctx.mount && ctx.mount.format !== outputFormat) {
    throw error('ENOTSUP', `기존 압축파일의 실제 형식(${ctx.mount.format})이 파일 이름의 형식(${outputFormat})과 달라 수정하지 않습니다.`, ctx.host);
  }
  if (request.format && request.format !== outputFormat) {
    throw error('EINVAL', `요청 형식(${request.format})이 압축파일 형식(${outputFormat})과 다릅니다.`, ctx.host);
  }
  ctx.format = outputFormat;
  ctx.hostSnapshot = ctx.mount?.snapshot ?? null;
  ctx.root = ctx.mount?.root ?? {scheme: 'archive', rootId: ctx.rootId, path: '/'};
  ctx.result.archive = ctx.host;

  ctx.existing = new Map();
  ctx.existingOrder = [];
  if (ctx.mount) {
    await walkArchive(ctx.archives, {...ctx.root, path: '/'}, signal, (entry, location) => {
      const record = {path: entry.path, kind: entry.kind, entry, location, implicit: Boolean(entry.implicit)};
      ctx.existing.set(archivePathCollisionKey(entry.path.slice(1)), record);
      ctx.existingOrder.push(record);
    });
  }
  checkInternal(ctx.internalPath, 'directory', ctx.limits);
  if (ctx.internalPath !== '/' && request.operation !== 'archive-delete') {
    const base = ctx.existing.get(archivePathCollisionKey(ctx.internalPath.slice(1)));
    if (base?.kind !== 'directory' || base.path !== ctx.internalPath) {
      throw new VfsError('ENOENT', '압축파일 안의 대상 디렉터리를 찾을 수 없습니다.', {path: ctx.internalPath});
    }
  }
}

function memberLocation(ctx, path) {
  return {...ctx.root, path};
}

async function scanSource(ctx, provider, source, entry, ancestors, depth = 1) {
  ctx.signal?.throwIfAborted();
  checkSourceKind(entry, source);
  if (depth > ctx.limits.maxDepth || ++ctx.scannedEntries > ctx.limits.maxEntries) {
    throw error('EFBIG', '원본 항목 수 또는 디렉터리 깊이가 제한을 초과했습니다.', source);
  }
  const node = {source, entry, children: []};
  ctx.progress.emit('scan', source.path);
  if (entry.kind !== 'directory') return node;
  const key = entry.identity;
  if (key !== undefined && ancestors.has(key)) throw error('ELOOP', '디렉터리 순환이 있습니다.', source);
  if (key !== undefined) ancestors.add(key);
  try {
    await recheck(provider, source, entry, ctx.signal);
    const listing = await interruptible(ctx.signal, () => provider.list(source, {signal: ctx.signal, includeDosHidden: false}));
    if (listing.error) throw listing.error;
    for (const child of listing.entries) {
      if (child.error) throw child.error;
      const location = normalize(provider.join(source, validateSegment(child.name, source)));
      if (provider === ctx.hostProvider && ctx.hostSnapshot?.identity !== undefined &&
          child.identity === ctx.hostSnapshot.identity) {
        throw error('EINVAL', '원본 디렉터리에 대상 압축파일의 하드링크가 있습니다.', location);
      }
      node.children.push(await scanSource(ctx, provider, location, child, ancestors, depth + 1));
    }
    await recheck(provider, source, entry, ctx.signal);
    return node;
  } finally {
    if (key !== undefined) ancestors.delete(key);
  }
}

function lookupMember(ctx, key) {
  const added = ctx.added.get(key);
  if (added) return added;
  const existing = ctx.existing.get(key);
  return existing && !ctx.removed.has(existing.path) ? existing : undefined;
}

/**
 * Place a scanned source node at an internal path, resolving name conflicts
 * with the transfer conflict policy. Returns false when part of it is skipped.
 */
async function placeNode(ctx, row, node, parentPath) {
  let name = node.entry.name ?? pathsFor(node.source).basename(node.source.path);
  for (;;) {
    ctx.signal?.throwIfAborted();
    const path = checkInternal(joinInternal(parentPath, validateSegment(name, node.source)), node.entry.kind, ctx.limits);
    const key = archivePathCollisionKey(path.slice(1));
    const old = lookupMember(ctx, key);
    if (!old) {
      const record = {path, kind: node.entry.kind, node, row, entry: node.entry, added: true};
      ctx.added.set(key, record);
      ctx.addedOrder.push(record);
      if (node.entry.kind === 'file') return true;
      let complete = true;
      for (const child of node.children) complete = await placeNode(ctx, row, child, path) && complete;
      return complete;
    }
    const target = old.entry;
    const item = {source: node.source, target: memberLocation(ctx, old.path), entry: node.entry};
    const directories = node.entry.kind === 'directory' && old.kind === 'directory';
    if (directories && !old.added && ctx.conflictPolicy !== 'skip_all' && await confirm(ctx, 'merge', [item])) {
      let complete = true;
      for (const child of node.children) complete = await placeNode(ctx, row, child, old.path) && complete;
      return complete;
    }
    const regular = !old.added && node.entry.kind === 'file' && old.kind === 'file';
    const resolutions = regular ? ordinary : restricted;
    let answer;
    if (ctx.conflictPolicy === 'skip_all' || (regular && ctx.conflictPolicy)) {
      answer = {resolution: ctx.conflictPolicy};
    } else if (ctx.request.onConflict) {
      answer = await interruptible(ctx.signal, () => ctx.request.onConflict({
        source: node.entry, target, item, resolutions,
      }));
    }
    const choice = answer?.resolution ?? 'skip';
    if (!resolutions.includes(choice)) return false;
    if (choice === 'cancel') throw cancelled;
    if (choice === 'rename') {
      name = validateSegment(answer.name, node.source);
      continue;
    }
    if (['overwrite_all', 'skip_all', 'newer'].includes(choice)) ctx.conflictPolicy = choice;
    if (choice === 'skip' || choice === 'skip_all') return false;
    if (choice === 'newer') {
      const a = node.entry.mtimeMs;
      const b = old.entry?.mtimeMs;
      let reason;
      if (![a, b].every(value => Number.isFinite(value) && value > 0)) reason = 'unknownModificationTime';
      else if (a === b) reason = 'equalModificationTime';
      else if (a < b) reason = 'olderSource';
      if (reason) {
        (ctx.result.skipReasons ??= []).push({item, reason});
        return false;
      }
    }
    // Overwrite an existing archive member with the new file.
    ctx.removed.set(old.path, row);
    const record = {path, kind: 'file', node, row, entry: node.entry, added: true};
    ctx.added.set(key, record);
    ctx.addedOrder.push(record);
    return true;
  }
}

function dropRow(ctx, row) {
  for (const [key, record] of ctx.added) if (record.row === row) ctx.added.delete(key);
  ctx.addedOrder = ctx.addedOrder.filter(record => record.row !== row);
  for (const [path, owner] of ctx.removed) if (owner === row) ctx.removed.delete(path);
}

function rejectOverlappingSources(rows) {
  const selected = new Map();
  const keyOf = (source, path = source.path) => JSON.stringify([
    source.scheme, source.scheme === 'local' ? null : source.rootId,
    pathsFor(source) === win32 ? path.toLowerCase() : path,
  ]);
  const reject = (row, other) => {
    row.error ??= error('EINVAL', '선택한 항목이 서로 겹칩니다.', row.source);
    other.error ??= error('EINVAL', '선택한 항목이 서로 겹칩니다.', other.source);
  };
  for (const row of rows) {
    const key = keyOf(row.source);
    const previous = selected.get(key);
    if (previous) reject(row, previous);
    else selected.set(key, row);
  }
  for (const row of rows) {
    const paths = pathsFor(row.source);
    for (let path = row.source.path; paths.dirname(path) !== path;) {
      path = paths.dirname(path);
      const ancestor = selected.get(keyOf(row.source, path));
      if (ancestor) reject(row, ancestor);
    }
  }
}

async function planAddition(ctx) {
  const {registry, request, signal} = ctx;
  for (const row of ctx.rows) {
    signal?.throwIfAborted();
    const {item} = row;
    try {
      if (item.entry?.error) throw item.entry.error;
      if (item.entry && ['drive', 'exit'].includes(item.entry.kind)) throw error('EINVAL', '압축할 수 없는 항목입니다.', item.source);
      if (item.source.scheme === 'archive') {
        throw error('ENOTSUP', '아카이브 내부 항목은 먼저 해제한 뒤 압축해야 합니다.', item.source);
      }
      const source = normalize(item.source);
      const provider = registry.get(source.scheme);
      if (!provider.capabilities?.read) throw error('ENOTSUP', '원본을 읽을 수 없습니다.', source);
      if (request.operation === 'archive-move' && !provider.capabilities?.write) {
        throw error('ENOTSUP', '원본 위치에서 삭제할 수 없어 이동 압축을 할 수 없습니다.', source);
      }
      row.provider = provider;
      row.source = await canonical(provider, source, signal);
      if (!sameLocation(source, row.source)) {
        throw error('ENOTSUP', '링크가 포함된 원본 경로는 압축할 수 없습니다.', source);
      }
      if (sameLocation(row.source, ctx.hostCanonical) || sameLocation(source, ctx.host)) {
        row.state = 'skipped';
        (ctx.result.skipReasons ??= []).push({item, reason: 'selfArchive'});
        ctx.result.warnings.push({code: 'selfArchive', message: '압축파일 자신은 입력에서 제외했습니다.', path: source.path});
        continue;
      }
      const entry = await statOf(provider, row.source, signal);
      checkSourceKind(entry, row.source);
      if (provider === ctx.hostProvider && ctx.hostSnapshot?.identity !== undefined &&
          entry.identity === ctx.hostSnapshot.identity) {
        row.state = 'skipped';
        (ctx.result.skipReasons ??= []).push({item, reason: 'selfArchive'});
        ctx.result.warnings.push({code: 'selfArchive', message: '대상 압축파일과 같은 파일을 입력에서 제외했습니다.', path: source.path});
        continue;
      }
      if (item.entry && snapshotFields.some(field => item.entry[field] !== undefined &&
          !Object.is(item.entry[field], entry[field]))) {
        throw error('ESTALE', '선택 이후 원본이 변경되었습니다.', source);
      }
      if (entry.kind === 'directory' && relation(row.source, ctx.hostCanonical) !== null) {
        throw error('EINVAL', '압축파일 목적지가 선택한 원본 디렉터리 안에 있습니다.', source);
      }
      row.node = await scanSource(ctx, provider, row.source, entry, new Set());
    } catch (cause) {
      signal?.throwIfAborted();
      row.error = errorAt(cause, item.source?.path);
    }
  }
  const ready = ctx.rows.filter(row => row.node && !row.error);
  rejectOverlappingSources(ready);
  const counts = totals(ready.filter(row => !row.error).flatMap(row => flatten(row.node)));
  ctx.progress.state.filesTotal = counts.files;
  ctx.progress.state.bytesTotal = counts.bytes;
  for (const row of ctx.rows) {
    if (!row.node || row.error) continue;
    try {
      row.state = await placeNode(ctx, row, row.node, ctx.internalPath) ? 'complete' : 'skipped';
    } catch (cause) {
      dropRow(ctx, row);
      if (cause === cancelled) throw cause;
      signal?.throwIfAborted();
      row.error = errorAt(cause, row.item.source.path);
    }
  }
  ctx.changed = ctx.addedOrder.length > 0;
}

async function planDeletion(ctx) {
  const {signal} = ctx;
  const candidates = [];
  for (const row of ctx.rows) {
    const {item} = row;
    try {
      const {source} = item;
      if (source?.scheme !== 'archive' || source.rootId !== ctx.root.rootId ||
          (source.generation !== undefined && source.generation !== ctx.root.generation)) {
        throw error('EINVAL', '현재 압축파일의 항목이 아닙니다.', source);
      }
      if (item.entry?.kind === 'exit') throw error('EPERM', '상위 폴더로 나가는 항목은 삭제할 수 없습니다.', source);
      const path = source.path;
      if (path === '/') throw error('EPERM', '압축파일의 가상 루트는 삭제할 수 없습니다.', source);
      checkInternal(path, item.entry?.kind ?? 'file', ctx.limits);
      const record = ctx.existing.get(archivePathCollisionKey(path.slice(1)));
      if (!record || record.path !== path) throw new VfsError('ENOENT', '압축파일 항목을 찾을 수 없습니다.', {path});
      row.path = path;
      row.record = record;
      candidates.push(row);
    } catch (cause) {
      row.error = errorAt(cause, item.source?.path);
    }
  }
  // A selected directory already covers its selected descendants and duplicates.
  const selected = new Map();
  for (const row of candidates) {
    if (!selected.has(row.path)) selected.set(row.path, row);
  }
  for (const row of candidates) {
    if (selected.get(row.path) !== row) row.coveredBy = selected.get(row.path);
    for (let parent = posix.dirname(row.path); parent !== '/'; parent = posix.dirname(parent)) {
      if (selected.has(parent)) row.coveredBy = selected.get(parent);
    }
    if (!row.coveredBy) row.subtree = [];
  }
  const ready = candidates.filter(row => !row.coveredBy);
  const roots = new Map(ready.map(row => [row.path, row]));
  for (const record of ctx.existingOrder) {
    for (let path = record.path; path !== '/'; path = posix.dirname(path)) {
      const root = roots.get(path);
      if (root) {
        root.subtree.push(record);
        break;
      }
    }
  }
  const count = records => {
    const result = {files: 0, directories: 0, bytes: 0};
    for (const record of records) {
      if (record.kind === 'directory') result.directories++;
      else {
        result.files++;
        result.bytes += record.entry.size ?? 0;
      }
    }
    return result;
  };
  if (!ready.length) return;
  const all = ready.flatMap(row => row.subtree);
  const itemsOf = rows => rows.map(row => ({...row.item, entry: row.record.entry}));
  if (!await confirm(ctx, 'delete', itemsOf(ready), count(all))) {
    for (const row of candidates) row.state = 'skipped';
    return;
  }
  for (const row of ready) {
    signal?.throwIfAborted();
    const descendants = row.subtree.filter(record => record !== row.record);
    if (descendants.length && !await confirm(ctx, 'recursiveDelete', itemsOf([row]), count(descendants))) {
      row.state = 'skipped';
      continue;
    }
    row.state = 'complete';
    for (const record of row.subtree) ctx.removed.set(record.path, row);
  }
  for (const row of candidates) if (row.coveredBy) row.state = row.coveredBy.state;
  ctx.changed = ctx.removed.size > 0;
}

/** Build the ordered sequence of members for the staged archive and the verification plan. */
function buildPlan(ctx) {
  const plan = [];
  for (const record of ctx.existingOrder) {
    if (record.implicit || ctx.removed.has(record.path)) continue;
    const {entry} = record;
    plan.push({
      path: record.path, kind: record.kind, size: record.kind === 'file' ? entry.size : 0,
      mtimeMs: entry.mtimeMs, mode: memberMode(record.kind, entry.mode, true),
      open: signal => ctx.archives.openReadStream(record.location, {signal}),
    });
  }
  for (const record of ctx.addedOrder) {
    const {entry} = record;
    const {node, row} = record;
    plan.push({
      path: record.path, kind: record.kind, size: record.kind === 'file' ? entry.size : 0,
      mtimeMs: entry.mtimeMs, mode: memberMode(record.kind, entry.mode, false),
      node, provider: row.provider,
    });
  }
  return plan;
}

function openPlanned(ctx, planned, signal) {
  return (async () => {
    const {node, provider} = planned;
    if (node) await recheck(provider, node.source, node.entry, signal);
    const input = node ? await provider.openReadStream(node.source, {signal}) : await planned.open(signal);
    const location = node?.source ?? {path: planned.path};
    const mismatch = () => node
      ? error('ESTALE', '읽는 동안 원본이 변경되었습니다.', location)
      : new VfsError('EBADMSG', '기존 압축파일 항목의 데이터가 예상과 다릅니다.', {path: planned.path});
    let size = 0;
    let crc = 0;
    ctx.progress.emit('transfer', location.path, true);
    const meter = new Transform({
      transform(chunk, encoding, callback) {
        size += chunk.length;
        if (size > planned.size) return callback(mismatch());
        crc = crc32.buf(chunk, crc);
        if (node) ctx.progress.state.bytesDone += chunk.length;
        ctx.progress.emit('transfer', location.path);
        callback(null, chunk);
      },
      flush(callback) {
        if (size !== planned.size) return callback(mismatch());
        const after = node ? recheck(provider, node.source, node.entry, signal) : Promise.resolve();
        after.then(() => {
          planned.crc = crc >>> 0;
          if (node) ctx.progress.state.filesDone++;
          callback();
        }, callback);
      },
    });
    pipeStreams(input, meter, () => {});
    return meter;
  })();
}

async function verifyRemovedMembers(ctx) {
  // TAR is fully read during mounting. ZIP verifies file data on demand.
  if (ctx.format !== 'zip') return;
  for (const record of ctx.existingOrder) {
    if (record.kind !== 'file' || !ctx.removed.has(record.path)) continue;
    ctx.signal?.throwIfAborted();
    const input = await ctx.archives.openReadStream(record.location, {signal: ctx.signal});
    await pipeline(input, async chunks => {
      for await (const _ of chunks) {
        ctx.signal?.throwIfAborted();
      }
    }, {signal: ctx.signal});
  }
}

async function* writeEntries(ctx, plan) {
  for (const planned of plan) {
    ctx.signal?.throwIfAborted();
    const member = {path: planned.path, kind: planned.kind, size: planned.size, mtimeMs: planned.mtimeMs, mode: planned.mode};
    if (planned.kind === 'directory') yield {member};
    else yield {member, open: ({signal} = {}) => openPlanned(ctx, planned, signal ?? ctx.signal)};
  }
}

/** Re-open the staged archive and compare its listing and data with the plan. */
async function verifyStaged(ctx, plan) {
  const {archives, signal} = ctx;
  const mount = await archives.mount(ctx.temp, {signal});
  try {
    const broken = message => new VfsError('EBADMSG', message, {path: ctx.temp.path});
    if (mount.format !== ctx.format) throw broken('임시 압축파일 형식이 예상과 다릅니다.');
    const found = new Map();
    await walkArchive(archives, {...mount.root, path: '/'}, signal, (entry, location) => {
      found.set(entry.path, {entry, location});
    });
    const expected = new Map(plan.map(planned => [planned.path, planned]));
    for (const [path, {entry}] of found) {
      if (!entry.implicit && !expected.has(path)) throw broken('임시 압축파일에 예상하지 않은 항목이 있습니다.');
    }
    ctx.progress.emit('verify', ctx.temp.path, true);
    for (const planned of plan) {
      signal?.throwIfAborted();
      const actual = found.get(planned.path);
      if (!actual || actual.entry.implicit || actual.entry.kind !== planned.kind ||
          (planned.kind === 'file' && actual.entry.size !== planned.size)) {
        throw broken('임시 압축파일 목록이 계획과 다릅니다.');
      }
      if (planned.kind !== 'file') continue;
      let crc = 0;
      let size = 0;
      for await (const chunk of await archives.openReadStream(actual.location, {signal})) {
        crc = crc32.buf(chunk, crc);
        size += chunk.length;
      }
      if (size !== planned.size || (crc >>> 0) !== planned.crc) {
        throw broken('임시 압축파일의 데이터가 원본과 다릅니다.');
      }
      ctx.progress.emit('verify', planned.path);
    }
  } finally {
    await releaseMount(ctx, mount.root);
  }
}

async function recheckHost(ctx) {
  if (!sameLocation(ctx.hostCanonical, await canonical(ctx.hostProvider, ctx.host, ctx.signal))) {
    throw error('ESTALE', '대상 압축파일의 상위 디렉터리가 변경되었습니다.', ctx.host);
  }
  const current = await statOf(ctx.hostProvider, ctx.hostCanonical, ctx.signal, {missing: true});
  if (ctx.hostSnapshot) {
    if (!current || !snapshotFields.every(field => Object.is(current[field], ctx.hostSnapshot[field]))) {
      throw error('ESTALE', '작업 중 기존 압축파일이 외부에서 변경되었습니다.', ctx.host);
    }
  } else if (current) {
    throw error('EEXIST', '작업 중 같은 이름의 파일이 생겼습니다.', ctx.host);
  }
}

async function recheckSources(ctx) {
  for (const row of ctx.rows) {
    if (!row.node || row.error) continue;
    for (const node of flatten(row.node)) {
      await recheck(row.provider, node.source, node.entry, ctx.signal);
    }
  }
}

async function checkMetadataLoss(ctx) {
  if (!ctx.mount) return;
  const {hostProvider, hostCanonical, limits, signal} = ctx;
  const features = ctx.format === 'zip'
    ? await zipMetadataLoss(hostProvider, hostCanonical, ctx.hostSnapshot.size, limits, signal)
    : await tarMetadataLoss(hostProvider, hostCanonical, ctx.format, ctx.hostSnapshot.size, limits, signal);
  if (features.confirm.length) {
    const accepted = await confirm(ctx, 'archiveMetadataLoss', [{source: ctx.host, entry: ctx.hostSnapshot}], {
      features: features.confirm, warnings: features.warn,
    });
    if (!accepted) {
      throw error('ENOTSUP', `재작성하면 보존할 수 없는 정보가 있어 변경하지 않았습니다: ${features.confirm.join(', ')}`, ctx.host);
    }
  }
  if (features.confirm.length || features.warn.length) {
    ctx.result.warnings.push({
      code: 'metadataLoss', path: ctx.host.path, features: [...features.confirm, ...features.warn],
      message: '재작성 과정에서 일부 압축파일 메타데이터가 보존되지 않습니다.',
    });
  }
}

/** Write, verify and publish the staged archive. */
async function commit(ctx) {
  const {hostProvider, signal} = ctx;
  await recheckHost(ctx);
  await checkMetadataLoss(ctx);
  await verifyRemovedMembers(ctx);
  const plan = buildPlan(ctx);
  const parent = hostProvider.parent(ctx.hostCanonical);
  if (!parent) throw error('EINVAL', '압축파일을 저장할 상위 디렉터리가 없습니다.', ctx.host);
  ctx.temp = normalize(hostProvider.join(parent, `.mdir-${randomUUID()}.tmp`));
  signal?.throwIfAborted();
  const output = await hostProvider.openWriteStream(ctx.temp, {exclusive: true, signal});
  ctx.tempCreated = true;
  ctx.progress.emit('transfer', '', true);
  try {
    const writer = ctx.format === 'zip' ? writeZip : writeTar;
    await writer(writeEntries(ctx, plan), output, {format: ctx.format, limits: ctx.limits, signal});
  } finally {
    output.destroy();
    await finished(output, {cleanup: true}).catch(() => {});
  }
  signal?.throwIfAborted();
  const staged = await statOf(hostProvider, ctx.temp, signal);
  checkSourceKind(staged, ctx.temp);
  if (staged.kind !== 'file') throw error('EIO', '임시 압축파일을 확인할 수 없습니다.', ctx.temp);
  await verifyStaged(ctx, plan);
  ctx.verified = true;
  await recheckSources(ctx);
  await recheckHost(ctx);
  await recheck(hostProvider, ctx.temp, staged, signal);
  signal?.throwIfAborted();
  const published = await hostProvider.publishFile(ctx.temp, ctx.hostCanonical, ctx.hostSnapshot
    ? {replace: true, expectedTarget: ctx.hostSnapshot, signal}
    : {replace: false, signal});
  ctx.published = true;
  ctx.staged = staged;
  ctx.result.published = true;
  ctx.result.bytesWritten = staged.size;
  if (published?.cleanupError) {
    const failure = errorAt(published.cleanupError, ctx.temp.path);
    ctx.result.cleanupErrors.push(failure);
    ctx.result.warnings.push({code: 'tempCleanupFailed', path: ctx.temp.path, message: '압축파일은 확정했지만 임시 파일을 정리하지 못했습니다.'});
  }
}

async function invalidateHost(ctx) {
  try {
    const hosts = ctx.host.path === ctx.hostCanonical.path ? [ctx.host] : [ctx.host, ctx.hostCanonical];
    for (const host of hosts) {
      const {cleanupErrors = []} = await ctx.archives.invalidate(host);
      for (const cause of cleanupErrors) ctx.result.cleanupErrors.push(errorAt(cause, host.path));
    }
  } catch (cause) {
    ctx.result.cleanupErrors.push(errorAt(cause, ctx.host.path));
  }
}

async function deleteSourceNode(ctx, provider, node) {
  const {signal, result} = ctx;
  signal?.throwIfAborted();
  try {
    ctx.progress.emit('cleanup', node.source.path);
    await recheck(provider, node.source, node.entry, signal);
    if (node.entry.kind === 'directory') {
      let complete = true;
      for (const child of node.children) complete = await deleteSourceNode(ctx, provider, child) && complete;
      if (!complete) return false;
      await recheck(provider, node.source, node.entry, signal, true);
      const listing = await interruptible(signal, () => provider.list(node.source, {signal, includeDosHidden: false}));
      if (listing.error) throw listing.error;
      if (listing.entries.length) {
        throw error('ENOTEMPTY', '최초 목록 이후 추가된 항목이 있어 디렉터리를 삭제하지 않았습니다.', node.source);
      }
    }
    signal?.throwIfAborted();
    await provider.remove(node.source, {recursive: false});
    result.deletedSources.push(node.source);
    return true;
  } catch (cause) {
    signal?.throwIfAborted();
    result.sourceCleanupFailed.push({item: {source: node.source, entry: node.entry}, error: errorAt(cause, node.source.path)});
    return false;
  }
}

async function verifyMoveSource(ctx, provider, node) {
  const {signal} = ctx;
  if (node.entry.identity === undefined || node.entry.identity === null ||
      !Number.isFinite(node.entry.mtimeMs) || !Number.isSafeInteger(node.entry.size) || node.entry.size < 0) {
    throw error('ENOTSUP', '삭제 전에 원본의 식별자와 변경 정보를 확인할 수 없습니다.', node.source);
  }
  await recheck(provider, node.source, node.entry, signal);
  if (node.entry.kind !== 'directory') return;
  const listing = await interruptible(signal, () => provider.list(node.source, {signal, includeDosHidden: false}));
  if (listing.error) throw listing.error;
  const names = new Set(node.children.map(child => child.entry.name));
  if (names.size !== listing.entries.length || listing.entries.some(entry => entry.error || !names.has(entry.name))) {
    throw error('ESTALE', '최초 목록 이후 원본 디렉터리의 항목이 변경되었습니다.', node.source);
  }
}

/** Delete move sources only after every archive and snapshot condition holds. */
async function removeMoveSources(ctx) {
  const {result, signal} = ctx;
  const rows = ctx.rows.filter(row => row.state === 'complete');
  if (!result.published || !ctx.verified || result.skipped.length || result.failed.length ||
      result.remaining.length || signal?.aborted || !rows.length || rows.length !== ctx.rows.length) {
    result.sourceDeletion = 'blocked';
    result.warnings.push({code: 'sourceDeletionBlocked', message: '모든 원본이 압축되지 않아 원본을 삭제하지 않았습니다.'});
    return;
  }
  const nodes = rows.flatMap(row => flatten(row.node));
  const counts = totals(nodes);
  const published = await statOf(ctx.hostProvider, ctx.hostCanonical, signal);
  const publishedFields = ['kind', 'size', 'identity', 'mtimeMs', 'mode'];
  if (publishedFields.some(field => !Object.is(published[field], ctx.staged[field]))) {
    throw error('ESTALE', '확정한 압축파일이 변경되었습니다.', ctx.host);
  }
  if (!await confirm(ctx, 'archiveMoveSourceDelete', result.completed, {
    ...counts, archive: ctx.host, default: false,
  })) {
    result.sourceDeletion = 'declined';
    return;
  }
  // Verify every original against the initial scan before deleting anything.
  const mismatches = [];
  for (const row of rows) {
    for (const node of flatten(row.node)) {
      try {
        await verifyMoveSource(ctx, row.provider, node);
      } catch (cause) {
        signal?.throwIfAborted();
        mismatches.push({item: {source: node.source, entry: node.entry}, error: errorAt(cause, node.source.path)});
      }
    }
  }
  if (mismatches.length) {
    result.sourceCleanupFailed.push(...mismatches);
    result.sourceDeletion = 'blocked';
    result.warnings.push({code: 'sourceChanged', message: '압축 이후 원본이 변경되어 원본을 하나도 삭제하지 않았습니다.'});
    return;
  }
  await recheck(ctx.hostProvider, ctx.hostCanonical, published, signal);
  for (const row of rows) await deleteSourceNode(ctx, row.provider, row.node);
  result.sourceDeletion = result.sourceCleanupFailed.length ? 'partial' : 'completed';
}

function owningRow(ctx, cause) {
  const path = cause?.path;
  if (!path) return undefined;
  return ctx.rows.find(row => row.source && !row.error &&
    relation(row.source, {...row.source, path}) !== null);
}

/**
 * Rewrite or create an archive for archive-add, archive-move and archive-delete.
 * @param {import('./registry.js').VfsRegistry} registry
 * @param {import('./archive-types.js').ArchiveRequest & {limits?: Partial<import('./archive-types.js').ArchiveLimits>}} request
 */
export async function rewriteArchive(registry, request) {
  if (!operations.has(request?.operation)) throw new VfsError('EINVAL', '지원하지 않는 압축 재작성 작업입니다.');
  const result = {
    status: 'completed', completed: [], skipped: [], failed: [], remaining: [], bytesWritten: 0,
    cleanupErrors: [], archive: request.archive, published: false, sourceCleanupFailed: [], warnings: [],
    deletedSources: [],
  };
  if (request.operation === 'archive-move') result.sourceDeletion = 'not-started';
  const ctx = {
    registry, request, result, signal: request.signal,
    limits: {...DEFAULT_ARCHIVE_LIMITS, ...request.limits},
    progress: progressEmitter(request),
    rows: (request.items ?? []).map(item => ({item})),
    added: new Map(), addedOrder: [], removed: new Map(), scannedEntries: 0,
  };
  let wasCancelled = false;
  let failure;
  try {
    if (!ctx.rows.length) throw new VfsError('EINVAL', '작업 대상이 없습니다.');
    ctx.progress.emit('scan', '', true);
    await prepareTarget(ctx);
    if (request.operation === 'archive-delete') await planDeletion(ctx);
    else await planAddition(ctx);
    ctx.signal?.throwIfAborted();
    if (ctx.changed) await commit(ctx);
  } catch (cause) {
    for (const cleanupError of cause?.cleanupErrors ?? []) {
      result.cleanupErrors.push(errorAt(cleanupError, ctx.temp?.path ?? ctx.host?.path));
    }
    if (cause === cancelled || ctx.signal?.aborted) wasCancelled = true;
    else failure = cause;
  } finally {
    if (ctx.tempCreated && !ctx.published) await cleanTemporary(ctx);
  }

  const finishRows = () => {
    for (const row of ctx.rows) {
      const item = row.record ? {...row.item, entry: row.record.entry} : row.node ? {...row.item, entry: row.node.entry} : row.item;
      if (row.error) result.failed.push({item: row.item, error: row.error});
      else if (row.state === 'skipped') result.skipped.push(row.item);
      else if (ctx.published && row.state === 'complete') result.completed.push(item);
      else result.remaining.push(row.item);
    }
  };

  if (failure && !ctx.published) {
    const owner = owningRow(ctx, failure);
    const error = errorAt(failure, failure?.path ?? ctx.host?.path ?? request.archive?.path);
    for (const row of ctx.rows) {
      if (row.error || row.state === 'skipped') continue;
      if (!owner || owner === row) row.error = error;
    }
  }
  finishRows();
  if (ctx.published) {
    await invalidateHost(ctx);
    if (request.operation === 'archive-move') {
      try {
        await removeMoveSources(ctx);
      } catch (cause) {
        if (ctx.signal?.aborted) wasCancelled = true;
        else {
          result.sourceCleanupFailed.push({item: {source: ctx.host}, error: errorAt(cause, ctx.host.path)});
          result.warnings.push({code: 'sourceDeletionBlocked', message: '원본 삭제를 계속할 수 없습니다.'});
        }
        result.sourceDeletion = result.deletedSources.length ? 'partial' : 'blocked';
      }
    }
  } else if (request.operation === 'archive-move') {
    result.sourceDeletion = 'blocked';
  }
  if (ctx.ownedMount && !ctx.published) await releaseMount(ctx, ctx.ownedMount);

  if (wasCancelled) result.status = 'cancelled';
  else if (failure || result.failed.length) result.status = ctx.published ? 'partial' : 'failed';
  else if (result.skipped.length || result.cleanupErrors.length || result.sourceCleanupFailed.length ||
      result.remaining.length || result.sourceDeletion === 'blocked') result.status = 'partial';
  ctx.progress.emit('cleanup', '', true);
  return result;
}
