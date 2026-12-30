import {addAbortSignal, Readable, Writable} from 'node:stream';
import {VfsError} from '../../src/vfs/types.js';

export const tarEnd = Buffer.alloc(1024);

export function updateChecksum(header) {
  header.fill(32, 148, 156);
  const checksum = header.reduce((total, byte) => total + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148);
  return header;
}

export function tarRecord(name, {type = '0', data = Buffer.alloc(0), size, linkName = ''} = {}) {
  const body = Buffer.from(data);
  const header = Buffer.alloc(512);
  Buffer.from(name).copy(header, 0, 0, 100);
  header.write('0000644\0', 100);
  header.write('0000000\0', 108);
  header.write('0000000\0', 116);
  header.write(`${(size ?? body.length).toString(8).padStart(11, '0')}\0`, 124);
  header.write('00000000000\0', 136);
  header.write(type, 156);
  header.write(linkName, 157);
  header.write('ustar\0' + '00', 257);
  return Buffer.concat([updateChecksum(header), body, Buffer.alloc((512 - body.length % 512) % 512)]);
}

export function paxRecord(fields) {
  const rows = Object.entries(fields).map(([key, value]) => {
    const tail = ` ${key}=${value}\n`;
    let length = Buffer.byteLength(tail) + 1;
    while (length !== Buffer.byteLength(tail) + String(length).length) {
      length = Buffer.byteLength(tail) + String(length).length;
    }
    return length + tail;
  });
  return Buffer.from(rows.join(''));
}

export function tarSource(name, bytes, {chunkSize = 173, stream, stats} = {}) {
  const source = {scheme: 'remote', rootId: 'test', path: '/' + name};
  const calls = {open: 0, stat: 0};
  const provider = {
    async stat() {
      calls.stat++;
      return {kind: 'file', size: bytes.length, mtimeMs: 1000, ...stats?.(calls.stat)};
    },
    async openReadStream() {
      calls.open++;
      if (stream) return stream;
      return Readable.from((function* () {
        for (let i = 0; i < bytes.length; i += chunkSize) yield bytes.subarray(i, i + chunkSize);
      })(), {objectMode: false});
    },
  };
  return {source, calls, registry: {get: () => provider}};
}

export function tarCache() {
  const pending = new Map();
  const committed = new Map();
  return {
    pending, committed,
    async createWriter(key, {signal} = {}) {
      signal?.throwIfAborted();
      const chunks = [];
      pending.set(key, chunks);
      return new Writable({write(chunk, encoding, callback) {
        chunks.push(Buffer.from(chunk));
        callback();
      }});
    },
    async commit(key, {size}) {
      const bytes = Buffer.concat(pending.get(key));
      if (bytes.length !== size) throw new Error('Incorrect cache metadata');
      pending.delete(key);
      committed.set(key, bytes);
    },
    async open(key, {start, endExclusive, signal} = {}) {
      signal?.throwIfAborted();
      if (!committed.has(key)) throw new VfsError('ENOENT', 'Cache key missing');
      const stream = Readable.from([committed.get(key).subarray(start, endExclusive)], {objectMode: false});
      return signal ? addAbortSignal(signal, stream) : stream;
    },
    async remove(key) {
      pending.delete(key);
      committed.delete(key);
    },
  };
}

export function tarOutput() {
  const chunks = [];
  const output = new Writable({write(chunk, encoding, callback) {
    chunks.push(Buffer.from(chunk));
    callback();
  }});
  return {output, bytes: () => Buffer.concat(chunks)};
}

export function writeEntry(path, data, options = {}) {
  const bytes = data === undefined ? null : Buffer.from(data);
  const member = {path, kind: bytes ? 'file' : 'directory', size: bytes?.length ?? 0, mtimeMs: 123000};
  return {member: {...member, ...options}, ...(bytes && {
    open: async () => Readable.from([bytes], {objectMode: false}),
  })};
}
