import {addAbortListener} from 'node:events';
import {createReadStream, createWriteStream} from 'node:fs';
import {chmod, mkdir, mkdtemp, rm, rmdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve, join} from 'node:path';
import {Readable, Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {DEFAULT_ARCHIVE_LIMITS} from './archive-types.js';
import {toVfsError, VfsError} from './types.js';

function validOffset(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

async function waitForConsumer(task, signal) {
  if (!signal) return task;
  signal.throwIfAborted();
  let subscription;
  const aborted = new Promise((_, reject) => {
    subscription = addAbortListener(signal, () => reject(signal.reason));
  });
  try {
    return await Promise.race([task, aborted]);
  } finally {
    subscription[Symbol.dispose]();
  }
}

/**
 * Each cache owns one temporary directory. Keys are used only in memory.
 * @param {{tempRoot?: string, limits?: Partial<import('./archive-types.js').ArchiveLimits>}} [options]
 */
export async function createArchiveCache({
  tempRoot = tmpdir(),
  limits: {maxCacheBytes = DEFAULT_ARCHIVE_LIMITS.maxCacheBytes} = {},
} = {}) {
  if (!validOffset(maxCacheBytes)) throw new VfsError('EINVAL', 'Invalid archive cache limit');

  await mkdir(tempRoot, {recursive: true});
  const directory = await mkdtemp(resolve(tempRoot, 'mdir-archive-'));
  const posix = process.platform !== 'win32';
  if (posix) {
    try {
      await chmod(directory, 0o700);
    } catch (error) {
      try {
        await rmdir(directory);
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Archive cache setup and cleanup failed');
      }
      throw error;
    }
  }

  const entries = new Map();
  const flights = new Set();
  const cleanupErrors = [];
  let nextFile = 0;
  let bytes = 0;
  let closing;

  function requireOpen() {
    if (closing) throw new VfsError('EBADF', 'Archive cache is closed');
  }

  function discard(entry, reason) {
    if (entry.removal) return entry.removal;
    // Publish removal before aborting the producer or waiting on any stream.
    entry.removal = Promise.resolve().then(async () => {
      entry.abortListener?.[Symbol.dispose]();
      entry.controller?.abort(reason);
      entry.writer?.destroy(reason);
      await entry.written.catch(() => {});
      await Promise.all(entry.readers.values());
      try {
        await rm(entry.path, {force: true});
      } catch (error) {
        const failure = toVfsError(error, entry.path);
        cleanupErrors.push(failure);
        throw failure;
      }
      bytes -= entry.bytes;
      entries.delete(entry.key);
    });
    return entry.removal;
  }

  function stage(key, signal) {
    signal?.throwIfAborted();
    if (entries.has(key)) throw new VfsError('EEXIST', 'Archive cache entry already exists');

    const entry = {key, path: join(directory, String(nextFile++)), bytes: 0, readers: new Map()};
    entry.writer = new Transform({
      transform(chunk, encoding, callback) {
        if (chunk.length > maxCacheBytes - bytes) {
          callback(new VfsError('EFBIG', 'Archive cache limit exceeded'));
          return;
        }
        // Reserve bytes before forwarding them to disk, including concurrent writers.
        bytes += chunk.length;
        entry.bytes += chunk.length;
        callback(null, chunk);
      },
    });
    entries.set(key, entry);
    entry.written = pipeline(entry.writer, createWriteStream(entry.path, {flags: 'wx', mode: 0o600}));
    if (posix) entry.written = entry.written.then(() => chmod(entry.path, 0o600));
    // Failed writes are discarded even if the caller never attempts to commit.
    entry.written.catch(() => discard(entry).catch(() => {}));
    if (signal) {
      entry.abortListener = addAbortListener(signal, () => {
        const error = new VfsError('ABORT_ERR', 'Archive cache write aborted', {cause: signal.reason});
        discard(entry, error).catch(() => {});
      });
    }
    return entry;
  }

  function createWriter(key, {signal} = {}) {
    requireOpen();
    return stage(key, signal).writer;
  }

  async function publish(entry, metadata) {
    await entry.written;
    requireOpen();
    if (entry.removal) throw new VfsError('ENOENT', 'Archive cache entry was removed');
    if (entry.metadata) return entry.metadata;
    if (metadata?.size !== undefined && metadata.size !== entry.bytes) {
      await discard(entry).catch(() => {});
      throw new VfsError('EBADMSG', 'Archive cache entry size does not match verified size');
    }
    entry.abortListener?.[Symbol.dispose]();
    entry.abortListener = undefined;
    entry.writer = undefined;
    entry.metadata = {...metadata, size: entry.bytes};
    return entry.metadata;
  }

  /** Call after the adapter has validated the member. */
  async function commit(key, metadata) {
    requireOpen();
    const entry = entries.get(key);
    if (!entry || entry.removal) throw new VfsError('ENOENT', 'Archive cache entry not found');
    if (entry.flight) throw new VfsError('EBUSY', 'Archive cache producer owns this entry');
    return publish(entry, metadata);
  }

  /**
   * The producer writes and ends the stream, validates the member, then returns metadata.
   * Aborting a consumer cancels its wait. Generation continues until completion,
   * removal, or cache closure. The producer receives the cache-owned signal.
   */
  async function getOrCreate(key, produce, {signal} = {}) {
    requireOpen();
    signal?.throwIfAborted();
    const existing = entries.get(key);
    if (existing && !existing.removal) {
      if (existing.metadata) return existing.metadata;
      if (existing.flight) return waitForConsumer(existing.flight, signal);
    }

    const entry = stage(key);
    entry.controller = new AbortController();
    const producerSignal = entry.controller.signal;
    entry.flight = (async () => {
      // Allow subsequent calls to join before invoking user-supplied code.
      await Promise.resolve();
      try {
        requireOpen();
        if (entry.removal) throw new VfsError('ENOENT', 'Archive cache entry was removed');
        producerSignal.throwIfAborted();
        const metadata = await produce(entry.writer, {signal: producerSignal});
        return await publish(entry, metadata);
      } catch (error) {
        await discard(entry).catch(() => {});
        throw error;
      }
    })();
    flights.add(entry.flight);
    const untrack = () => {
      flights.delete(entry.flight);
      entry.flight = undefined;
      entry.controller = undefined;
    };
    entry.flight.then(untrack, untrack);
    return waitForConsumer(entry.flight, signal);
  }

  function has(key) {
    const entry = entries.get(key);
    return !closing && Boolean(entry?.metadata && !entry.removal);
  }

  async function open(key, {start = 0, endExclusive, signal} = {}) {
    requireOpen();
    signal?.throwIfAborted();
    if (!validOffset(start) || (endExclusive !== undefined &&
        (!validOffset(endExclusive) || endExclusive < start))) {
      throw new VfsError('EINVAL', 'Invalid byte range');
    }
    const entry = entries.get(key);
    if (!entry?.metadata || entry.removal) throw new VfsError('ENOENT', 'Archive cache entry not found');
    const end = Math.min(entry.bytes, endExclusive ?? entry.bytes);
    const stream = start >= end
      ? Readable.from([], {objectMode: false, signal})
      : createReadStream(entry.path, {start, end: end - 1, signal});
    // Observe close even when a caller leaves a stream paused or aborts before reading.
    stream.on('error', () => {});
    const ended = new Promise(resolveClose => {
      stream.once('close', () => {
        entry.readers.delete(stream);
        resolveClose();
      });
    });
    entry.readers.set(stream, ended);
    return stream;
  }

  async function remove(key) {
    const entry = entries.get(key);
    if (!entry) return false;
    await discard(entry);
    return true;
  }

  function close() {
    closing ??= (async () => {
      const removals = [];
      for (const entry of entries.values()) {
        for (const stream of entry.readers.keys()) stream.destroy();
        removals.push(discard(entry));
      }
      await Promise.allSettled([...removals, ...flights]);
      try {
        await rm(directory, {recursive: true, force: true});
      } catch (error) {
        cleanupErrors.push(toVfsError(error, directory));
      }
      entries.clear();
      return {cleanupErrors};
    })();
    return closing;
  }

  return {createWriter, commit, open, has, remove, close, getOrCreate};
}
