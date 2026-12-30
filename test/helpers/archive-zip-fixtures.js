import {Readable, Writable} from 'node:stream';
import {buffer} from 'node:stream/consumers';
import crc32 from 'crc-32';
import yazl from 'yazl';

export async function makeZip(entries = [], options = {}) {
  const zip = new yazl.ZipFile();
  for (const {path, data = Buffer.alloc(0), directory, ...entryOptions} of entries) {
    if (directory) zip.addEmptyDirectory(path, entryOptions);
    else zip.addBuffer(data, path, entryOptions);
  }
  zip.end(options);
  return buffer(zip.outputStream);
}

export function centralOffset(zip) {
  return zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
}

export function unicodeNameField(raw, name, {validCrc = true} = {}) {
  const bytes = Buffer.from(name);
  const field = Buffer.alloc(9 + bytes.length);
  field.writeUInt16LE(0x7075, 0);
  field.writeUInt16LE(5 + bytes.length, 2);
  field[4] = 1;
  field.writeUInt32LE((crc32.buf(raw) ^ Number(!validCrc)) >>> 0, 5);
  bytes.copy(field, 9);
  return field;
}

// Reuse a valid stored-file fixture and replace the local and central name bytes.
export async function nameZip(raw, {utf8 = false, extra = Buffer.alloc(0)} = {}) {
  const zip = await makeZip([{path: 'x'.repeat(raw.length), data: Buffer.from('data'), compress: false}]);
  const central = centralOffset(zip);
  const nameStart = central + 46;
  const extraStart = nameStart + raw.length;
  const footer = zip.length - 22;
  zip.writeUInt16LE(utf8 ? 0x800 : 0, 6);
  zip.writeUInt16LE(utf8 ? 0x800 : 0, central + 8);
  raw.copy(zip, 30);
  raw.copy(zip, nameStart);
  zip.writeUInt16LE(zip.readUInt16LE(central + 30) + extra.length, central + 30);
  zip.writeUInt32LE(zip.readUInt32LE(footer + 12) + extra.length, footer + 12);
  return Buffer.concat([zip.subarray(0, extraStart), extra, zip.subarray(extraStart)]);
}

export function memoryCache() {
  const staged = new Map();
  const committed = new Map();
  const calls = {create: 0, commit: 0, remove: 0};
  return {
    calls, staged, committed,
    createWriter(key) {
      calls.create++;
      const chunks = [];
      staged.set(key, chunks);
      return new Writable({
        write(chunk, _encoding, callback) {
          chunks.push(Buffer.from(chunk));
          callback();
        },
      });
    },
    commit(key, metadata) {
      assertStaged(key);
      const data = Buffer.concat(staged.get(key));
      if (data.length !== metadata.size) throw new Error('Unexpected cache size');
      calls.commit++;
      committed.set(key, data);
      staged.delete(key);
    },
    has(key) { return committed.has(key); },
    open(key) {
      if (!committed.has(key)) throw new Error('Cache read before commit');
      return Readable.from([committed.get(key)], {objectMode: false});
    },
    remove(key) {
      calls.remove++;
      staged.delete(key);
      committed.delete(key);
    },
  };

  function assertStaged(key) {
    if (!staged.has(key) || committed.has(key)) throw new Error('Invalid cache commit');
  }
}
