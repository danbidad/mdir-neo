import assert from 'node:assert/strict';
import {once} from 'node:events';
import {setImmediate} from 'node:timers/promises';
import {PassThrough, Readable, Writable} from 'node:stream';
import {buffer, text} from 'node:stream/consumers';
import test from 'node:test';
import iconv from 'iconv-lite';
import {openZip, writeZip} from '../../src/vfs/archive-zip.js';
import {centralOffset, makeZip, memoryCache, nameZip, unicodeNameField} from '../helpers/archive-zip-fixtures.js';

async function readerFor(t, zip, context) {
  const reader = await openZip(zip, context);
  t.after(() => reader.close());
  return reader;
}

function writeEntry(path, data, extra = {}) {
  const directory = data === undefined;
  return {
    member: {path, kind: directory ? 'directory' : 'file', size: data?.length ?? 0, mtimeMs: 0},
    open: async () => Readable.from([data], {objectMode: false}),
    ...extra,
  };
}

function rangedSource(zip) {
  const location = {scheme: 'mock', rootId: 'test', path: '/file.zip'};
  const snapshot = {kind: 'file', size: zip.length, mtimeMs: 0};
  const provider = {
    capabilities: {rangeRead: true},
    stat: async () => ({...snapshot}),
    async openReadStream(_location, {start, endExclusive, signal}) {
      return Readable.from([zip.subarray(start, endExclusive)], {objectMode: false, signal});
    },
  };
  return {location, provider, snapshot, registry: {get: () => provider}};
}

test('opens empty ZIP files and round trips empty output', async t => {
  assert.deepEqual((await readerFor(t, await makeZip())).members, []);
  const output = new PassThrough();
  const result = buffer(output);
  await writeZip([], output);
  assert.deepEqual((await readerFor(t, await result)).members, []);
});

test('indexes Korean directories and same basenames, then reads Store and Deflate lazily', async t => {
  const stored = Buffer.from('stored');
  const deflated = Buffer.from('압축 자료'.repeat(20000));
  const zip = await makeZip([
    {path: '빈 폴더', directory: true},
    {path: '문서/파일.txt', data: stored, compress: false},
    {path: '백업/파일.txt', data: deflated},
  ]);
  const reader = await readerFor(t, zip);
  assert.equal(reader.format, 'zip');
  assert.deepEqual(reader.members.map(({path, name, kind}) => [path, name, kind]), [
    ['/빈 폴더', '빈 폴더', 'directory'],
    ['/문서/파일.txt', '파일.txt', 'file'],
    ['/백업/파일.txt', '파일.txt', 'file'],
  ]);
  assert.equal(reader.members[1].compressedSize, stored.length);
  assert.ok(reader.members[2].compressedSize < deflated.length);
  assert.deepEqual(await buffer(await reader.openMember('/문서/파일.txt')), stored);
  assert.deepEqual(await buffer(await reader.openMember('/백업/파일.txt')), deflated);
  await assert.rejects(reader.openMember('/빈 폴더'), {code: 'EISDIR'});
  await assert.rejects(reader.openMember('/missing'), {code: 'ENOENT'});
});

test('decodes CP437, CP949 and valid Unicode Path with UTF-8 flag precedence', async t => {
  const cp437 = iconv.encode('café', 'cp437');
  const cp949 = iconv.encode('한글', 'cp949');
  const encoded = Buffer.from('UTF-8 이름');
  const cases = [
    [cp437, {}, {}, '/café'],
    [cp949, {}, {nameEncoding: 'CP949'}, '/한글'],
    [cp437, {extra: unicodeNameField(cp437, '한글')}, {}, '/한글'],
    [cp437, {extra: unicodeNameField(cp437, '한글', {validCrc: false})}, {}, '/café'],
    [encoded, {utf8: true, extra: unicodeNameField(encoded, '다른 이름')}, {}, '/UTF-8 이름'],
  ];
  for (const [raw, options, context, path] of cases) {
    const reader = await readerFor(t, await nameZip(raw, options), context);
    assert.equal(reader.members[0].path, path);
    assert.equal(await text(await reader.openMember(path)), 'data');
  }
  await assert.rejects(openZip(await nameZip(Buffer.from([0xff]), {utf8: true})), {code: 'EBADMSG'});
  await assert.rejects(openZip(await nameZip(Buffer.from([0x81])), {nameEncoding: 'cp949'}), {code: 'EBADMSG'});
});

test('rejects encryption, unsupported methods, links and special entries during indexing', async () => {
  for (const mode of [0o120777, 0o010600, 0o060600, 0o140600]) {
    await assert.rejects(openZip(await makeZip([{path: 'entry', mode}])), {code: 'ENOTSUP'});
  }
  for (const [offset, value] of [[8, 0x801], [10, 99]]) {
    const zip = await makeZip([{path: 'entry'}]);
    zip.writeUInt16LE(value, centralOffset(zip) + offset);
    await assert.rejects(openZip(zip), {code: 'ENOTSUP'});
  }
});

test('validates ZIP64 sizes and footer offsets', async t => {
  const zip = await makeZip([{path: 'file', data: Buffer.from('zip64'), forceZip64Format: true}], {
    forceZip64Format: true,
  });
  const reader = await readerFor(t, zip);
  assert.equal(await text(await reader.openMember('/file')), 'zip64');
  const oversizedEntry = Buffer.from(zip);
  const central = centralOffset(zip);
  const start = central + 46 + oversizedEntry.readUInt16LE(central + 28);
  const end = start + oversizedEntry.readUInt16LE(central + 30);
  let extra = start;
  while (extra < end && oversizedEntry.readUInt16LE(extra) !== 1) {
    extra += 4 + oversizedEntry.readUInt16LE(extra + 2);
  }
  assert.ok(extra < end);
  oversizedEntry.writeBigUInt64LE(2n ** 53n, extra + 4);
  await assert.rejects(openZip(oversizedEntry), {code: 'EINVAL'});
  const oversizedFooter = Buffer.from(zip);
  const footer = oversizedFooter.length - 22 - 20 - 56;
  oversizedFooter.writeBigUInt64LE(2n ** 53n, footer + 48);
  await assert.rejects(openZip(oversizedFooter), {code: 'EBADMSG'});
});

test('enforces sizes, entry count, depth, metadata and compression-ratio limits', async t => {
  const zip = await makeZip([
    {path: 'one/item', data: Buffer.from('abc')},
    {path: 'two/item', data: Buffer.from('abc')},
  ]);
  for (const limits of [{maxEntries: 1}, {maxEntryBytes: 2}, {maxTotalBytes: 5}, {maxMetadataBytes: 1}]) {
    await assert.rejects(openZip(zip, {limits}), {code: 'EFBIG'});
  }
  await assert.rejects(openZip(zip, {limits: {maxDepth: 0}}), {code: 'ENAMETOOLONG'});
  const sixteenMiB = 16 * 1024 ** 2;
  await readerFor(t, await makeZip([{path: 'file', data: Buffer.alloc(sixteenMiB)}]));
  await assert.rejects(openZip(await makeZip([{path: 'file', data: Buffer.alloc(sixteenMiB + 1)}])),
    {code: 'EFBIG'});
});

test('rejects corrupt CRC and actual size, and discards failed cache staging', async t => {
  for (const [offset, value] of [[16, 0], [24, 1], [24, 10000]]) {
    const cache = memoryCache();
    const zip = await makeZip([{path: 'file', data: Buffer.from('contents'.repeat(300))}]);
    zip.writeUInt32LE(value, centralOffset(zip) + offset);
    const reader = await readerFor(t, zip, {cache});
    await assert.rejects(reader.openMember('/file'), {code: 'EBADMSG'});
    assert.deepEqual(cache.calls, {create: 1, commit: 0, remove: 1});
    assert.equal(cache.staged.size, 0);
  }
  const zip = await makeZip([{path: 'file', data: Buffer.from('contents'), compress: false}]);
  zip[34] ^= 1;
  const reader = await readerFor(t, zip);
  await assert.rejects(async () => buffer(await reader.openMember('/file')), {code: 'EBADMSG'});
});

test('shares cache population, isolates consumer cancellation, and cleans up on close', async t => {
  const zip = await makeZip([{path: 'file', data: Buffer.from('contents')}]);
  const cache = memoryCache();
  const reader = await readerFor(t, zip, {cache});
  const controller = new AbortController();
  const first = reader.openMember('/file', {signal: controller.signal});
  const second = reader.openMember('/file');
  await Promise.resolve();
  controller.abort();
  await assert.rejects(first, {name: 'AbortError'});
  assert.equal(await text(await second), 'contents');
  assert.equal(await text(await reader.openMember('/file')), 'contents');
  assert.deepEqual(cache.calls, {create: 1, commit: 1, remove: 0});
  const paused = await reader.openMember('/file');
  await reader.close();
  assert.ok(paused.destroyed);
  assert.equal(cache.committed.size, 0);
});

test('limits simultaneous reads and releases queued readers after cancellation', async t => {
  const zip = await makeZip([
    {path: 'first', data: Buffer.alloc(256 * 1024), compress: false},
    {path: 'second', data: Buffer.from('second')},
  ]);
  const reader = await readerFor(t, zip, {limits: {maxConcurrentReads: 1}});
  const controller = new AbortController();
  const first = await reader.openMember('/first', {signal: controller.signal});
  let opened = false;
  const second = reader.openMember('/second').then(stream => {
    opened = true;
    return stream;
  });
  await setImmediate();
  assert.equal(opened, false);
  const cancelled = assert.rejects(buffer(first), {name: 'AbortError'});
  controller.abort();
  await cancelled;
  assert.equal(await text(await second), 'second');
});

test('accesses VFS locations by range and rejects changes to the source snapshot', async t => {
  const zip = await makeZip([{path: 'file', data: Buffer.from('contents')}]);
  const {location, registry, snapshot} = rangedSource(zip);
  const reader = await readerFor(t, location, {registry});
  assert.equal(await text(await reader.openMember('/file')), 'contents');
  snapshot.mtimeMs++;
  await assert.rejects(reader.openMember('/file'), {code: 'ESTALE'});
});

test('writes directory entries, opens sources serially and waits for destination finalization', async t => {
  const chunks = [];
  let finalCallback;
  const output = new Writable({
    write(chunk, _encoding, callback) { chunks.push(chunk); callback(); },
    final(callback) { finalCallback = callback; this.emit('finalizing'); },
  });
  const finalizing = once(output, 'finalizing');
  let opened = 0;
  let active = 0;
  function entry(path, data) {
    return writeEntry(path, data, {
      open: async () => {
        opened++;
        assert.equal(++active, 1);
        return Readable.from((async function* () {
          try { yield data; } finally { active--; }
        })(), {objectMode: false});
      },
    });
  }
  async function* entries() {
    yield writeEntry('/빈 폴더');
    yield entry('/문서/a.txt', Buffer.from('first'));
    yield entry('/백업/a.txt', Buffer.from('second'));
  }
  let finished = false;
  const writing = writeZip(entries(), output).then(() => { finished = true; });
  await finalizing;
  assert.equal(finished, false);
  finalCallback();
  await writing;
  assert.equal(opened, 2);
  const reader = await readerFor(t, Buffer.concat(chunks));
  assert.equal(reader.members[0].kind, 'directory');
  assert.equal(await text(await reader.openMember('/문서/a.txt')), 'first');
  assert.equal(await text(await reader.openMember('/백업/a.txt')), 'second');
});

test('rejects input and destination failures and aborts an active writer', async () => {
  const drain = () => new Writable({write(_chunk, _encoding, callback) { callback(); }});
  const error = new Error('source failed');
  const inputFailure = writeEntry('/file', Buffer.from('x'), {open: async () => { throw error; }});
  await assert.rejects(writeZip([inputFailure], drain()), error);
  const mismatch = writeEntry('/file', Buffer.from('xx'), {
    open: async () => Readable.from([Buffer.from('x')]),
  });
  await assert.rejects(writeZip([mismatch], drain()), {code: 'EBADMSG'});
  const outputError = new Error('destination failed');
  const failing = new Writable({write(_chunk, _encoding, callback) { callback(outputError); }});
  await assert.rejects(writeZip([], failing), outputError);

  const controller = new AbortController();
  const source = new PassThrough();
  const output = drain();
  const entry = writeEntry('/file', Buffer.from('x'), {open: async () => {
    queueMicrotask(() => controller.abort());
    return source;
  }});
  await assert.rejects(writeZip([entry], output, {signal: controller.signal}), {name: 'AbortError'});
  assert.ok(source.destroyed);
  assert.ok(output.destroyed);
});
