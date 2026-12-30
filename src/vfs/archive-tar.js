import {randomUUID} from 'node:crypto';
import {addAbortSignal} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {createGunzip, createGzip} from 'node:zlib';
import tar from 'tar-stream';
import {
  createArchiveValidationState,
  detectArchiveFormat,
  validateArchiveMember,
  validateArchiveMetadata,
} from './archive-policy.js';
import {DEFAULT_ARCHIVE_LIMITS} from './archive-types.js';
import {VfsError} from './types.js';

const blockSize = 512;
const utf8 = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});
const snapshotFields = ['kind', 'size', 'identity', 'mtimeMs', 'ctimeMs', 'mode'];

function badTar(cause) {
  return new VfsError('EBADMSG', 'TAR 아카이브가 손상되었거나 불완전합니다.', {cause});
}

function unsupportedEntry() {
  return new VfsError('ENOTSUP', 'TAR에 지원하지 않는 항목 또는 확장 속성이 있습니다.');
}

function checkFormat(format) {
  if (format !== 'tar' && format !== 'tar.gz') {
    throw new VfsError('ENOTSUP', '지원하지 않는 TAR 형식입니다.');
  }
}

function decodeUtf8(bytes) {
  try {
    return utf8.decode(bytes);
  } catch (cause) {
    throw badTar(cause);
  }
}

function tarString(bytes) {
  const nul = bytes.indexOf(0);
  return decodeUtf8(nul === -1 ? bytes : bytes.subarray(0, nul));
}

function tarSize(bytes) {
  let size;
  if (bytes[0] === 0x80) {
    size = 0;
    for (const byte of bytes.subarray(1)) size = size * 256 + byte;
  } else {
    const octal = /^ *([0-7]*)[\0 ]*$/.exec(bytes.toString('latin1'))?.[1];
    if (octal === undefined) throw badTar();
    size = Number.parseInt(octal || '0', 8);
  }
  if (!Number.isSafeInteger(size) || size < 0) throw badTar();
  return size;
}

function checkChecksum(header) {
  let checksum = 0;
  for (let i = 0; i < header.length; i++) {
    checksum += i >= 148 && i < 156 ? 32 : header[i];
  }
  if (checksum !== tarSize(header.subarray(148, 156))) throw badTar();
}

function readPax(bytes, global) {
  const fields = new Map();
  let offset = 0;
  while (offset < bytes.length) {
    const space = bytes.indexOf(32, offset);
    if (space === -1 || space - offset > 16) throw badTar();
    const digits = bytes.toString('latin1', offset, space);
    const length = Number(digits);
    const end = offset + length;
    if (!/^[1-9][0-9]*$/.test(digits) || !Number.isSafeInteger(length) ||
        end > bytes.length || end <= space + 2 || bytes[end - 1] !== 10) throw badTar();
    const record = decodeUtf8(bytes.subarray(space + 1, end - 1));
    const equals = record.indexOf('=');
    if (equals <= 0 || record.includes('\0')) throw badTar();
    const key = record.slice(0, equals);
    const value = record.slice(equals + 1);
    if (key.startsWith('GNU.sparse.') || key === 'SCHILY.realsize' ||
        (key === 'SCHILY.filetype' && value === 'sparse') || key === 'SUN.holesdata') {
      throw unsupportedEntry();
    }
    if (key === 'path' || key === 'size' || key === 'linkpath') {
      if (global) throw badTar();
      if (key === 'size' && value && (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(Number(value)))) {
        throw badTar();
      }
      fields.set(key, value);
    }
    offset = end;
  }
  if (fields.get('linkpath')) throw unsupportedEntry();
  return fields;
}

// tar-stream hides extension records and accepts EOF without end blocks.
// Check framing and metadata budgets before handing those records to tar-stream.
async function* checkedTar(input, limits, checkOutputSize) {
  let chunk = Buffer.alloc(0);
  let offset = 0;
  let total = 0;
  let metadataBytes = 0;
  let memberCount = 0;
  let endBlocks = 0;
  let pax;
  let longName;
  const source = input[Symbol.asyncIterator]();

  async function take(size) {
    while (offset === chunk.length) {
      const {value, done} = await source.next();
      if (done) return null;
      chunk = value;
      offset = 0;
      total += chunk.length;
      checkOutputSize(total);
    }
    const start = offset;
    offset = Math.min(start + size, chunk.length);
    return chunk.subarray(start, offset);
  }

  async function readBlock(size) {
    const first = await take(size);
    if (!first || first.length === size) return first;
    const result = Buffer.allocUnsafe(size);
    first.copy(result);
    let read = first.length;
    while (read < size) {
      const bytes = await take(size - read);
      if (!bytes) throw badTar();
      bytes.copy(result, read);
      read += bytes.length;
    }
    return result;
  }

  try {
    for (let header; (header = await readBlock(blockSize));) {
      if (header.every(byte => byte === 0)) {
        if (pax || longName) throw badTar();
        endBlocks++;
        yield header;
        continue;
      }
      if (endBlocks) throw badTar();
      checkChecksum(header);
      const type = header[156];
      const rawSize = tarSize(header.subarray(124, 136));
      if (type === 0x78 || type === 0x67 || type === 0x4c) { // x, g, L
        metadataBytes = validateArchiveMetadata(rawSize, metadataBytes, limits);
        if (!rawSize || (type === 0x78 && pax) || (type === 0x4c && longName)) throw badTar();
        const bytes = await readBlock(Math.ceil(rawSize / blockSize) * blockSize);
        if (!bytes) throw badTar();
        const data = bytes.subarray(0, rawSize);
        if (type === 0x4c) {
          longName = tarString(data);
          const nul = data.indexOf(0);
          if (!longName || (nul !== -1 && data.subarray(nul).some(byte => byte !== 0))) throw badTar();
        } else {
          const fields = readPax(data, type === 0x67);
          if (type === 0x78) pax = fields;
        }
        yield header;
        yield bytes;
        continue;
      }
      // The raw type is authoritative, including rejection of old GNU sparse 'S'.
      if (![0, 0x30, 0x35].includes(type) || header[157] !== 0) throw unsupportedEntry();
      if (++memberCount > limits.maxEntries) {
        throw new VfsError('EFBIG', 'TAR 항목 수가 제한을 초과했습니다.');
      }
      if (!pax?.get('path') && !longName) {
        tarString(header.subarray(0, 100));
        if (header[262] === 0) tarString(header.subarray(345, 500));
      }
      const size = pax?.get('size') ? Number(pax.get('size')) : rawSize;
      pax = longName = undefined;
      yield header;
      for (let remaining = Math.ceil(size / blockSize) * blockSize; remaining > 0;) {
        const bytes = await take(remaining);
        if (!bytes) throw badTar();
        yield bytes;
        remaining -= bytes.length;
      }
    }
    if (endBlocks < 2) throw badTar();
  } finally {
    await source.return?.();
  }
}

function exactSize(expected) {
  return async function* (input) {
    let size = 0;
    for await (const chunk of input) {
      size += Buffer.byteLength(chunk);
      if (size > expected) throw badTar();
      yield chunk;
    }
    if (size !== expected) throw badTar();
  };
}

async function removeCached(cache, keys) {
  const errors = [];
  for (const key of keys) {
    try {
      await cache.remove(key);
    } catch (error) {
      if (error.code !== 'ENOENT') errors.push(error);
    }
  }
  return errors;
}

/**
 * Scan a VFS location once. The caller owns the cache, and the reader owns its keys.
 * @returns {Promise<import('./archive-types.js').ArchiveReader>}
 */
export async function openTar(source, context) {
  const {registry, cache, signal, onProgress} = context;
  const limits = {...DEFAULT_ARCHIVE_LIMITS, ...context.limits};
  const format = context.format ?? detectArchiveFormat(source.path).format;
  checkFormat(format);
  signal?.throwIfAborted();
  const provider = registry.get(source.scheme);
  const snapshot = {...await provider.stat(source, {signal})};
  if (snapshot.kind !== 'file') throw unsupportedEntry();
  signal?.throwIfAborted();

  const controller = new AbortController();
  const scanSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const state = createArchiveValidationState();
  const members = [];
  const index = new Map();
  const keys = new Set();
  const prefix = randomUUID();
  const gunzip = format === 'tar.gz' ? createGunzip() : null;
  const extract = tar.extract();
  let pending;
  let entryError;
  let inputBytes = 0;
  let outputBytes = 0;
  // Each member can have a local PAX and a GNU name record. Allow record
  // headers, block padding, and traditional TAR end-of-record padding.
  const maxOutput = limits.maxTotalBytes + limits.maxTotalMetadataBytes +
    (limits.maxEntries * 3 + 20) * blockSize * 2;

  function checkOutputSize(bytes, compressedSize = snapshot.size) {
    outputBytes = bytes;
    if (bytes > maxOutput || (gunzip && compressedSize > 0 &&
        bytes > limits.compressionRatioMinBytes && bytes / compressedSize > limits.maxCompressionRatio)) {
      throw new VfsError('EFBIG', 'TAR 해제 크기 또는 압축률이 제한을 초과했습니다.');
    }
  }

  async function* countInput(chunks) {
    for await (const chunk of chunks) {
      inputBytes += chunk.length;
      if (snapshot.size >= 0 && inputBytes > snapshot.size) {
        throw new VfsError('ESTALE', '읽는 동안 TAR 원본이 변경되었습니다.');
      }
      yield chunk;
    }
  }

  async function readEntry(header, stream) {
    scanSignal.throwIfAborted();
    const mtimeMs = header.mtime.getTime();
    if (!Number.isFinite(mtimeMs)) throw badTar();
    const root = header.type === 'directory' && /^(?:\.\/)*\.(?:\/)?$/.test(header.name);
    const member = validateArchiveMember({
      path: root ? 'root' : header.name,
      kind: header.type,
      size: header.size,
      mode: header.mode,
      mtimeMs,
      ordinal: members.length,
      linkTarget: header.linkname,
    }, root ? DEFAULT_ARCHIVE_LIMITS : limits, root ? undefined : state);
    if (state.totalBytes > limits.maxCacheBytes) {
      throw new VfsError('EFBIG', 'TAR 캐시 크기가 제한을 초과했습니다.');
    }
    if (member.kind === 'file') {
      const key = `${prefix}-${member.ordinal}`;
      keys.add(key);
      const writer = await cache.createWriter(key, {signal: scanSignal});
      await pipeline(stream, exactSize(member.size), writer, {signal: scanSignal});
      await cache.commit(key, {size: member.size});
      index.set(member.path, {member, key});
    } else {
      for await (const unused of stream) throw badTar();
      if (!root) index.set(member.path, {member});
    }
    scanSignal.throwIfAborted();
    if (!root) {
      members.push(member);
      onProgress?.({member, entryCount: state.entryCount, totalBytes: state.totalBytes});
    }
  }

  extract.on('entry', (header, stream, next) => {
    pending = readEntry(header, stream).then(() => next(), error => {
      entryError = error;
      next(error);
    });
  });

  try {
    const input = await provider.openReadStream(source, {signal: scanSignal});
    await pipeline(input, countInput, ...(gunzip ? [gunzip] : []),
      chunks => checkedTar(chunks, limits, checkOutputSize), extract, {signal: scanSignal});
    await pending;
    if (entryError) throw entryError;
    const current = await provider.stat(source, {signal: scanSignal});
    scanSignal.throwIfAborted();
    if ((snapshot.size >= 0 && inputBytes !== snapshot.size) ||
        snapshotFields.some(field => snapshot[field] !== current[field])) {
      throw new VfsError('ESTALE', '읽는 동안 TAR 원본이 변경되었습니다.');
    }
    if (gunzip) {
      if (gunzip.bytesWritten !== inputBytes) throw badTar();
      checkOutputSize(outputBytes, gunzip.bytesWritten);
    }
  } catch (error) {
    controller.abort(error);
    await pending;
    let primary = error;
    if (signal?.aborted) primary = signal.reason;
    else if (!error?.code || String(error.code).startsWith('Z_')) primary = badTar(error);
    const cleanupErrors = await removeCached(cache, keys);
    if (cleanupErrors.length) {
      const failure = new VfsError(primary?.code ?? 'EIO', 'TAR 스캔과 캐시 정리에 실패했습니다.', {cause: primary});
      failure.cleanupErrors = cleanupErrors;
      throw failure;
    }
    throw primary;
  }

  let closing;
  return {
    format,
    members,
    async openMember(path, {start, endExclusive, signal: readSignal} = {}) {
      if (closing) throw new VfsError('ESTALE', 'TAR 리더가 닫혔습니다.');
      readSignal?.throwIfAborted();
      const record = index.get(path);
      if (!record) throw new VfsError('ENOENT', 'TAR 항목이 없습니다.', {path});
      if (!record.key) throw new VfsError('EISDIR', 'TAR 항목이 디렉터리입니다.', {path});
      const memberSignal = readSignal ? AbortSignal.any([readSignal, scanSignal]) : scanSignal;
      return cache.open(record.key, {start, endExclusive, signal: memberSignal});
    },
    close() {
      closing ??= (async () => {
        controller.abort();
        const errors = await removeCached(cache, keys);
        if (errors.length) throw new AggregateError(errors, 'TAR 캐시 정리에 실패했습니다.');
      })();
      return closing;
    },
  };
}

/** Write sequential entries to the caller's writable stream. */
export async function writeTar(entries, output, context) {
  const {format, signal, onProgress} = context;
  checkFormat(format);
  const limits = {...DEFAULT_ARCHIVE_LIMITS, ...context.limits};
  const state = createArchiveValidationState();
  const pack = tar.pack();
  const controller = new AbortController();
  const writeSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const stages = format === 'tar.gz' ? [createGzip()] : [];
  let outputError;
  const outputDone = pipeline(pack, ...stages, output, {signal: writeSignal}).catch(error => {
    outputError = error;
    controller.abort(error);
  });

  try {
    writeSignal.throwIfAborted();
    for await (const {member: candidate, open} of entries) {
      writeSignal.throwIfAborted();
      const member = validateArchiveMember({
        ...candidate,
        path: candidate.path.startsWith('/') ? candidate.path.slice(1) : candidate.path,
        compressedSize: undefined,
      }, limits, state);
      const directory = member.kind === 'directory';
      if (!directory && typeof open !== 'function') throw new VfsError('EINVAL', 'TAR 파일 입력 스트림이 없습니다.');
      const mtime = new Date(member.mtimeMs);
      const header = {
        name: member.path.slice(1),
        type: member.kind,
        size: member.size,
        mode: (member.mode ?? (directory ? 0o755 : 0o644)) | (directory ? 0o040000 : 0o100000),
        mtime: Number.isFinite(mtime.getTime()) ? mtime : new Date(0),
      };
      const sink = pack.entry(header);
      // Install the entry pipeline before awaiting open(), so it owns the sink
      // even if the output fails before the input stream becomes available.
      await pipeline(async function* () {
        if (directory) return;
        writeSignal.throwIfAborted();
        const input = await open({signal: writeSignal});
        yield* exactSize(member.size)(addAbortSignal(writeSignal, input));
      }, sink, {signal: writeSignal});
      onProgress?.({member, entryCount: state.entryCount, totalBytes: state.totalBytes});
    }
    writeSignal.throwIfAborted();
    pack.finalize();
    await outputDone;
    if (outputError) throw outputError;
  } catch (error) {
    pack.destroy(error);
    await outputDone;
    throw signal?.aborted ? signal.reason : outputError ?? error;
  }
}
