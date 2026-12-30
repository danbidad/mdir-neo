import {randomUUID} from 'node:crypto';
import {addAbortListener} from 'node:events';
import {addAbortSignal, PassThrough, Readable, Transform} from 'node:stream';
import {finished, pipeline} from 'node:stream/promises';
import {createInflateRaw} from 'node:zlib';
import crc32 from 'crc-32';
import iconv from 'iconv-lite';
import yauzl from 'yauzl';
import yazl from 'yazl';
import {
  createArchiveValidationState, validateArchiveMember, validateArchiveMetadata,
} from './archive-policy.js';
import {DEFAULT_ARCHIVE_LIMITS} from './archive-types.js';
import {LocalVfs} from './local-vfs.js';
import {VfsError} from './types.js';
import {localLocation} from './uri.js';

const zipOptions = {
  lazyEntries: true, validateEntrySizes: true, strictFileNames: true,
  decodeStrings: false, autoClose: false,
};
const utf8 = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});
const stored = 0;
const deflated = 8;

function brokenZip(cause) {
  return new VfsError('EBADMSG', 'ZIP 구조 또는 데이터가 손상되었습니다.', {cause});
}

function zipError(error, signal) {
  if (signal?.aborted) return signal.reason;
  if (error instanceof VfsError || (error?.code && !error.code.startsWith('Z_'))) return error;
  return brokenZip(error);
}

function safeSize(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw brokenZip();
  return value;
}

function zip64Value(buffer, offset) {
  return safeSize(Number(buffer.readBigUInt64LE(offset)));
}

function rangeEnd(start, length, bound) {
  safeSize(start);
  safeSize(length);
  if (length > bound - start) throw brokenZip();
  return start + length;
}

function decodeName(entry, encoding) {
  try {
    const raw = entry.fileNameRaw;
    if (entry.generalPurposeBitFlag & 0x800) return utf8.decode(raw);
    for (const {id, data} of entry.extraFields) {
      if (id === 0x7075 && data.length >= 6 && data[0] === 1
          && data.readUInt32LE(1) === (crc32.buf(raw) >>> 0)) {
        try {
          const name = utf8.decode(data.subarray(5));
          if (name) return name;
        } catch {
          // Ignore invalid Unicode Path metadata and decode the original name.
        }
      }
    }
    const name = iconv.decode(raw, encoding, {stripBOM: false});
    if (name.includes('\uFFFD')) throw brokenZip();
    return name;
  } catch (error) {
    throw brokenZip(error);
  }
}

async function archiveSource(source, registry, signal) {
  if (Buffer.isBuffer(source)) {
    return {
      size: source.length,
      open: (start, end) => Readable.from([source.subarray(start, end)], {objectMode: false}),
      check: async () => {},
    };
  }
  const location = typeof source === 'string' ? localLocation(source) : source;
  const provider = registry?.get(location.scheme) ?? (location.scheme === 'local' ? new LocalVfs() : null);
  if (!provider?.capabilities.rangeRead) {
    throw new VfsError('ENOTSUP', 'ZIP 원본의 범위 읽기를 지원하지 않습니다.');
  }
  const stat = signal => provider.stat(location, {signal, includeDosHidden: false});
  const original = await stat(signal);
  signal.throwIfAborted();
  const fileType = original.mode & 0o170000;
  if (original.kind !== 'file' || (fileType && fileType !== 0o100000)) {
    throw new VfsError('ENOTSUP', 'ZIP 원본은 일반 파일이어야 합니다.');
  }
  return {
    size: safeSize(original.size),
    open: (start, endExclusive, signal) => provider.openReadStream(location, {start, endExclusive, signal}),
    async check(signal) {
      const current = await stat(signal);
      signal.throwIfAborted();
      for (const key of ['kind', 'size', 'identity', 'mtimeMs', 'ctimeMs', 'mode']) {
        if (current[key] !== original[key]) throw new VfsError('ESTALE', 'ZIP 원본이 변경되었습니다.');
      }
    },
  };
}

// Validate lengths from the ZIP headers that yauzl uses to schedule reads.
class ZipAccess extends yauzl.RandomAccessReader {
  constructor(source, limits, signal) {
    super();
    this.source = source;
    this.limits = limits;
    this.signal = signal;
    this.metadataBytes = 0;
    this.reads = new Set();
  }

  stream(start, end, signal) {
    rangeEnd(start, end - start, this.source.size);
    const controller = new AbortController();
    const activeSignal = AbortSignal.any([signal, controller.signal]);
    const output = new PassThrough({signal: activeSignal});
    output.on('error', () => {});
    output.once('close', () => {
      if (!output.readableEnded || !output.writableFinished) controller.abort();
    });
    const reading = async () => {
      activeSignal.throwIfAborted();
      const input = await this.source.open(start, end, activeSignal);
      await pipeline(input, verifyBytes(end - start), output, {signal: activeSignal});
    };
    const pending = reading().catch(error => output.destroy(error));
    this.reads.add(pending);
    pending.then(() => this.reads.delete(pending));
    return output;
  }

  close(callback) {
    Promise.allSettled(this.reads).then(() => callback());
  }

  async readBuffer(buffer, position, signal) {
    const end = rangeEnd(position, buffer.length, this.source.size);
    let bytesRead = 0;
    if (position === end) return;
    for await (const chunk of this.stream(position, end, signal)) {
      if (chunk.length > buffer.length - bytesRead) throw brokenZip();
      chunk.copy(buffer, bytesRead);
      bytesRead += chunk.length;
    }
    if (bytesRead !== buffer.length) throw brokenZip();
  }

  read(buffer, offset, length, position, callback) {
    const target = buffer.subarray(offset, offset + length);
    const read = async () => {
      await this.readBuffer(target, position, this.signal);
      this.checkDirectoryRecord(target, position);
      return length;
    };
    read().then(bytesRead => callback(null, bytesRead), callback);
  }

  checkDirectoryRecord(buffer, position) {
    if (this.indexed) return;
    if (this.footer === undefined) {
      for (let i = buffer.length - 22; i >= 0; i--) {
        if (buffer.readUInt32LE(i) !== 0x06054b50) continue;
        const footer = buffer.subarray(i);
        this.footer = position + i;
        if (footer.readUInt16LE(20) !== footer.length - 22) throw brokenZip();
        this.metadataBytes = validateArchiveMetadata(footer.length - 22, 0, this.limits);
        if (i >= 20 && buffer.readUInt32LE(i - 20) === 0x07064b50) {
          const locator = buffer.subarray(i - 20, i);
          if (locator.readUInt32LE(4) !== 0 || locator.readUInt32LE(16) !== 1) throw brokenZip();
          this.zip64 = zip64Value(locator, 8);
          rangeEnd(this.zip64, 56, this.footer - 20);
        } else {
          if (footer.readUInt32LE(4) !== 0
              || footer.readUInt16LE(8) !== footer.readUInt16LE(10)) throw brokenZip();
          this.setDirectory(footer.readUInt32LE(16), footer.readUInt32LE(12), this.footer);
        }
        return;
      }
      throw brokenZip();
    }
    if (this.directoryStart === undefined) {
      if (position !== this.zip64 || buffer.readUInt32LE(0) !== 0x06064b50
          || buffer.readBigUInt64LE(16) !== 0n || zip64Value(buffer, 24) !== zip64Value(buffer, 32)) {
        throw brokenZip();
      }
      const recordSize = zip64Value(buffer, 4);
      if (recordSize < 44 || rangeEnd(position + 12, recordSize, this.footer - 20) !== this.footer - 20) {
        throw brokenZip();
      }
      this.setDirectory(zip64Value(buffer, 48), zip64Value(buffer, 40), position);
      return;
    }
    if (position === this.nextHeader && buffer.length === 46 && buffer.readUInt32LE(0) === 0x02014b50) {
      const length = buffer.readUInt16LE(28) + buffer.readUInt16LE(30) + buffer.readUInt16LE(32);
      this.metadataBytes = validateArchiveMetadata(length, this.metadataBytes, this.limits);
      this.diskStart = buffer.readUInt16LE(34);
      if (this.diskStart === 0xffff) {
        this.zip64DiskOffset = 0;
        for (const offset of [24, 20, 42]) {
          if (buffer.readUInt32LE(offset) === 0xffffffff) this.zip64DiskOffset += 8;
        }
      }
      this.nextHeader = rangeEnd(position + 46, length, this.directoryEnd);
    }
  }

  setDirectory(start, length, bound) {
    this.directoryStart = this.nextHeader = start;
    this.directoryEnd = rangeEnd(start, length, bound);
  }
}

async function indexZip(zip, access, encoding, limits, signal) {
  if (safeSize(zip.entryCount) > limits.maxEntries) {
    throw new VfsError('EFBIG', 'ZIP 항목 수가 제한을 초과했습니다.');
  }
  const members = [];
  const records = new Map();
  const state = createArchiveValidationState();
  for await (const entry of zip.eachEntry()) {
    signal.throwIfAborted();
    const zip64 = entry.extraFields.find(({id}) => id === 1)?.data;
    const disk = access.diskStart === 0xffff
      ? zip64?.subarray(access.zip64DiskOffset, access.zip64DiskOffset + 4)
      : null;
    if (access.diskStart !== 0 && (disk?.length !== 4 || disk.readUInt32LE(0) !== 0)) throw brokenZip();
    if (entry.isEncrypted() || (entry.generalPurposeBitFlag & 0x2060)
        || (entry.compressionMethod !== stored && entry.compressionMethod !== deflated)) {
      throw new VfsError('ENOTSUP', '암호화되었거나 지원하지 않는 ZIP 항목입니다.');
    }
    const mode = entry.externalFileAttributes >>> 16;
    const flags = entry.externalFileAttributes & 0xffff;
    if (flags & 0x448) throw new VfsError('ENOTSUP', '지원하지 않는 ZIP 파일 속성입니다.');
    const name = decodeName(entry, encoding);
    const directory = name.endsWith('/') || (mode & 0o170000) === 0o040000 || Boolean(flags & 0x10);
    for (const {id, data} of entry.extraFields) {
      // PKWARE Unix variable data describes a link target or device.
      // ASi Unix attributes can specify a second file type and link target.
      if ((id === 0x000d && data.length > 12) || id === 0x756e) {
        throw new VfsError('ENOTSUP', '지원하지 않는 ZIP Unix 추가 속성입니다.');
      }
    }
    rangeEnd(entry.relativeOffsetOfLocalHeader, 30, access.directoryStart);
    const member = validateArchiveMember({
      path: name, kind: directory ? 'directory' : 'file',
      size: entry.uncompressedSize, compressedSize: entry.compressedSize,
      crc32: entry.crc32, mtimeMs: entry.getLastModDate().getTime(), ordinal: members.length,
      ...(mode && {mode}),
    }, limits, state);
    rangeEnd(entry.relativeOffsetOfLocalHeader + 30, entry.compressedSize, access.directoryStart);
    members.push({...member});
    records.set(member.path, {member, entry});
  }
  if (access.nextHeader !== access.directoryEnd) throw brokenZip();
  access.indexed = true;
  return {members, records};
}

function verifyBytes(expectedSize, expectedCrc, check = async () => {}) {
  let size = 0;
  let crc = 0;
  return new Transform({
    transform(chunk, _encoding, callback) {
      size += chunk.length;
      if (size > expectedSize) return callback(brokenZip());
      if (expectedCrc !== undefined) crc = crc32.buf(chunk, crc);
      callback(null, chunk);
    },
    flush(callback) {
      if (size !== expectedSize || (expectedCrc !== undefined && (crc >>> 0) !== expectedCrc)) {
        callback(brokenZip());
      } else {
        check().then(() => callback(), callback);
      }
    },
  });
}

function waitFor(promise, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = addAbortListener(signal, () => reject(signal.reason));
    promise.then(resolve, reject).finally(() => abort[Symbol.dispose]());
  });
}

async function openCompressed(access, entry, signal) {
  const header = Buffer.alloc(30);
  const offset = entry.relativeOffsetOfLocalHeader;
  await access.readBuffer(header, offset, signal);
  const nameLength = header.readUInt16LE(26);
  const extraLength = header.readUInt16LE(28);
  validateArchiveMetadata(nameLength + extraLength, 0, access.limits);
  if (header.readUInt32LE(0) !== 0x04034b50 || header.readUInt16LE(6) !== entry.generalPurposeBitFlag
      || header.readUInt16LE(8) !== entry.compressionMethod || nameLength !== entry.fileNameRaw.length) {
    throw brokenZip();
  }
  const start = rangeEnd(offset + 30, nameLength + extraLength, access.directoryStart);
  const end = rangeEnd(start, entry.compressedSize, access.directoryStart);
  const name = Buffer.alloc(nameLength);
  await access.readBuffer(name, offset + 30, signal);
  if (!name.equals(entry.fileNameRaw)) throw brokenZip();
  signal.throwIfAborted();
  if (start === end) return Readable.from([], {objectMode: false});
  return access.stream(start, end, signal);
}

/**
 * @param {Buffer|string|import('./types.js').VfsLocation} source
 * @returns {Promise<import('./archive-types.js').ArchiveReader>}
 */
export async function openZip(source, context = {}) {
  const limits = {...DEFAULT_ARCHIVE_LIMITS, ...context.limits};
  const {cache, registry} = context;
  const encoding = (context.nameEncoding ?? 'cp437').toLowerCase();
  if (!['cp437', 'cp949'].includes(encoding)) throw new VfsError('ENOTSUP', '지원하지 않는 ZIP 파일명 인코딩입니다.');
  if (!Number.isSafeInteger(limits.maxConcurrentReads) || limits.maxConcurrentReads < 1) {
    throw new VfsError('EINVAL', 'ZIP 동시 읽기 제한은 양의 정수여야 합니다.');
  }

  const lifetime = new AbortController();
  const signal = context.signal ? AbortSignal.any([context.signal, lifetime.signal]) : lifetime.signal;
  signal.throwIfAborted();
  const archive = await archiveSource(source, registry, signal);
  const access = new ZipAccess(archive, limits, signal);
  const zip = await yauzl.fromRandomAccessReaderPromise(access, archive.size, {...zipOptions}).catch(error => {
    access.unref();
    throw zipError(error, signal);
  });
  const zipClosed = new Promise((resolve, reject) => {
    zip.once('close', resolve);
    zip.on('error', reject);
  });
  zipClosed.catch(() => {});

  let index;
  try {
    index = await indexZip(zip, access, encoding, limits, signal);
    await archive.check(signal);
    signal.throwIfAborted();
  } catch (error) {
    zip.close();
    await zipClosed.catch(() => {});
    throw zipError(error, signal);
  }

  const active = new Set();
  const requests = new Set();
  const pendingCache = new Map();
  const cacheKeys = new Set();
  const cachedReads = new Set();
  const prefix = cache && randomUUID();
  let closePromise;

  async function startRead(record, getDestination, readSignal) {
    while (active.size >= limits.maxConcurrentReads) await waitFor(Promise.race(active), readSignal);
    readSignal.throwIfAborted();
    const {member, entry} = record;
    let release;
    const slot = new Promise(resolve => { release = resolve; });
    active.add(slot);
    const releaseSlot = () => {
      active.delete(slot);
      release();
    };
    let destination;
    try {
      await archive.check(readSignal);
      destination = await getDestination();
      destination.on('error', () => {});
      const input = await openCompressed(access, entry, readSignal);
      // Check the source again before the verifier releases EOF or the cache commits.
      const verify = verifyBytes(member.size, member.crc32, () => archive.check(readSignal));
      const streams = [input];
      if (entry.compressionMethod === deflated) streams.push(createInflateRaw());
      streams.push(verify, destination);
      const done = pipeline(streams, {signal: readSignal})
        .catch(error => { throw zipError(error, readSignal); })
        .finally(releaseSlot);
      done.catch(() => {});
      return {done};
    } catch (error) {
      if (destination) {
        destination.destroy();
        await finished(destination, {cleanup: true}).catch(() => {});
      }
      releaseSlot();
      throw zipError(error, readSignal);
    }
  }

  async function populateCache(key, record, readSignal) {
    try {
      const {done} = await startRead(record, async () => {
        const destination = await cache.createWriter(key, {signal: readSignal});
        cacheKeys.add(key);
        return destination;
      }, readSignal);
      await done;
      readSignal.throwIfAborted();
      await cache.commit(key, {size: record.member.size});
    } catch (error) {
      try {
        if (cacheKeys.has(key)) {
          await cache.remove(key);
          cacheKeys.delete(key);
        }
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'ZIP 캐시를 정리하지 못했습니다.');
      }
      throw error;
    }
  }

  async function openCached(record, readSignal) {
    const key = `${prefix}:${record.member.ordinal}`;
    while (!await cache.has(key)) {
      readSignal.throwIfAborted();
      let job = pendingCache.get(key);
      if (job?.controller.signal.aborted) {
        await waitFor(job.done.catch(() => {}), readSignal);
        continue;
      }
      if (!job) {
        // A producer may have committed while an asynchronous has() was resolving.
        if (cacheKeys.has(key) && await cache.has(key)) break;
        job = pendingCache.get(key);
        if (job) continue;
        const controller = new AbortController();
        const workSignal = AbortSignal.any([signal, controller.signal]);
        const done = populateCache(key, record, workSignal).finally(() => pendingCache.delete(key));
        done.catch(() => {});
        job = {controller, done, consumers: 0};
        pendingCache.set(key, job);
      }
      job.consumers++;
      try {
        await waitFor(job.done, readSignal);
        break;
      } finally {
        if (--job.consumers === 0) job.controller.abort();
      }
    }
    await archive.check(readSignal);
    readSignal.throwIfAborted();
    const stream = addAbortSignal(readSignal, await cache.open(key, {signal: readSignal}));
    // An error can arrive before the caller attaches its own listener.
    stream.on('error', () => {});
    const done = finished(stream, {cleanup: true}).catch(() => {});
    cachedReads.add(done);
    done.then(() => cachedReads.delete(done));
    return stream;
  }

  async function openMember(path, {signal: callerSignal} = {}) {
    const readSignal = callerSignal ? AbortSignal.any([signal, callerSignal]) : signal;
    readSignal.throwIfAborted();
    const record = index.records.get(path);
    if (!record) throw new VfsError('ENOENT', 'ZIP 항목을 찾을 수 없습니다.', {path});
    if (record.member.kind === 'directory') throw new VfsError('EISDIR', 'ZIP 항목은 디렉터리입니다.', {path});
    const request = (async () => {
      if (cache) return openCached(record, readSignal);
      let output;
      await startRead(record, () => {
        output = new PassThrough();
        return output;
      }, readSignal);
      return output;
    })();
    requests.add(request);
    try {
      return await request;
    } finally {
      requests.delete(request);
    }
  }

  function close() {
    closePromise ??= (async () => {
      lifetime.abort();
      await Promise.allSettled(requests);
      const jobs = [...pendingCache.values()].map(job => job.done);
      const results = await Promise.allSettled([...active, ...jobs, ...cachedReads]);
      zip.close();
      const cleanup = await Promise.allSettled([zipClosed, ...[...cacheKeys].map(key => cache.remove(key))]);
      const failures = [...results.filter(result => result.reason instanceof AggregateError), ...cleanup]
        .filter(result => result.status === 'rejected').map(result => result.reason);
      if (failures.length) throw new AggregateError(failures, 'ZIP 읽기 리소스를 정리하지 못했습니다.');
    })();
    return closePromise;
  }

  return {format: 'zip', members: index.members, openMember, close};
}

/** @param {Iterable<import('./archive-types.js').ArchiveWriteEntry>|AsyncIterable<import('./archive-types.js').ArchiveWriteEntry>} entries */
export async function writeZip(entries, output, context = {}) {
  const limits = {...DEFAULT_ARCHIVE_LIMITS, ...context.limits};
  const state = createArchiveValidationState();
  const zip = new yazl.ZipFile();
  const stop = new AbortController();
  const signal = context.signal ? AbortSignal.any([context.signal, stop.signal]) : stop.signal;
  const inputs = new Set();
  zip.on('error', error => zip.outputStream.destroy(error));
  const writing = pipeline(zip.outputStream, output, {signal});
  writing.catch(error => stop.abort(error));

  try {
    signal.throwIfAborted();
    for await (const entry of entries) {
      signal.throwIfAborted();
      const path = entry.member.path.replace(/^\//, '');
      const member = validateArchiveMember({...entry.member, path, compressedSize: undefined}, limits, state);
      const name = member.path.slice(1);
      const timestamp = new Date(member.mtimeMs);
      const options = {mtime: Number.isFinite(timestamp.getTime()) ? timestamp : new Date(0), mode: member.mode};
      if (member.kind === 'directory') {
        zip.addEmptyDirectory(name, options);
        continue;
      }
      if (typeof entry.open !== 'function') throw new VfsError('EINVAL', 'ZIP 파일 항목에 읽기 함수가 필요합니다.');
      zip.addReadStreamLazy(name, {
        ...options, size: member.size, compress: member.size <= limits.compressionRatioMinBytes,
      }, callback => {
        const transfer = async () => {
          signal.throwIfAborted();
          const input = await entry.open({signal});
          const checked = verifyBytes(member.size, member.crc32, () =>
            finished(input, {writable: false, cleanup: true}));
          const feeding = pipeline(input, checked, {signal});
          // Attach the yazl consumer before awaiting the input pipeline.
          if (!signal.aborted) callback(null, checked);
          await feeding;
          signal.throwIfAborted();
        };
        const task = transfer().catch(error => zip.emit('error', error));
        inputs.add(task);
        task.then(() => inputs.delete(task));
      });
    }
    zip.end();
    await writing;
    await Promise.all(inputs);
    signal.throwIfAborted();
  } catch (error) {
    stop.abort(error);
    zip.outputStream.destroy(error);
    await Promise.allSettled([writing, ...inputs]);
    throw error;
  }
}
