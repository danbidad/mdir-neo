import assert from 'node:assert/strict';
import {mkdtemp, rm, rmdir, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {test} from 'node:test';
import iconv from 'iconv-lite';
import {openViewer} from '../../src/core/viewer.js';
import {displayWidth} from '../../src/ui/layout.js';
import {LocalVfs} from '../../src/vfs/local-vfs.js';
import {VfsRegistry} from '../../src/vfs/registry.js';
import {localLocation} from '../../src/vfs/uri.js';

const location = {scheme: 'sftp', rootId: 'test', path: '/sample'};
const CHUNK_SIZE = 65536;
const rowText = page => page.rows.map(row => row.text);

function fixture(source, {size = source.length, rangeRead = true, openRead} = {}) {
  const snapshot = {kind: 'file', size, mtimeMs: 1, identity: 'test-file'};
  const reads = [];
  const streams = [];
  const provider = {
    scheme: location.scheme,
    capabilities: {read: true, rangeRead},
    async stat() { return {...snapshot}; },
    async openReadStream(_, options) {
      const {start = 0, endExclusive = size} = options;
      reads.push({start: options.start, endExclusive: options.endExclusive});
      const data = () => typeof source === 'function' ? source(start, endExclusive) : source.subarray(start, endExclusive);
      const stream = openRead ? await openRead(options, data) : Readable.from([data()]);
      streams.push(stream);
      return stream;
    },
  };
  const registry = new VfsRegistry().register(provider);
  return {registry, snapshot, reads, streams};
}

async function viewerFor(t, input, options) {
  const source = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const mock = fixture(source);
  const viewer = await openViewer(mock.registry, location, options);
  t.after(() => viewer.close());
  return {...mock, viewer};
}

test('empty file and successive text pages with a split CRLF and no final newline', async t => {
  const empty = await viewerFor(t, '');
  assert.deepEqual(rowText(await empty.viewer.readPage()), []);
  assert.equal(await empty.viewer.find({keyword: 'a'}), null);
  assert.deepEqual(empty.reads, []);
  const bomOnly = await viewerFor(t, '\ufeff', {chunkSize: 1});
  assert.deepEqual(rowText(await bomOnly.viewer.readPage()), []);

  const {viewer} = await viewerFor(t, 'abc\r\n\r\nlast', {chunkSize: 4});
  const first = await viewer.readPage({height: 1});
  assert.deepEqual(rowText(first), ['abc']);
  assert.equal(first.nextOffset, 5);
  assert.deepEqual(rowText(await viewer.readPage({offset: 4})), ['', '', 'last']);
  const last = await viewer.readPage({offset: first.nextOffset});
  assert.deepEqual(rowText(last), ['', 'last']);
  assert.equal(last.nextOffset, 11);
  assert.equal(last.eof, true);
  assert.deepEqual(rowText(await viewer.readPage({offset: 11, height: 2, direction: 'backward'})), ['', 'last']);
});

test('UTF-8 BOM, grapheme boundaries, tabs and escape strings with one-byte chunks', async t => {
  const {viewer} = await viewerFor(t, '\ufeffA\t한👩🏽‍💻e\u0301\x1b[31mZ\x1b]0;title\x07\x1bPtest\x1b\\B\u202e\x00', {
    chunkSize: 1,
  });
  const first = await viewer.readPage({width: 4, height: 1, wrap: true, tabWidth: 4});
  assert.deepEqual(rowText(first), ['A   ']);
  const rest = await viewer.readPage({offset: first.nextOffset, width: 4, wrap: true});
  assert.deepEqual(rowText(rest), ['한👩🏽‍💻', 'e\u0301ZB�', '�']);
  assert.ok(rest.rows.every(row => displayWidth(row.text) <= 4));
  const plain = await viewer.readPage({offset: 0, width: 40, tabWidth: 20});
  assert.deepEqual(rowText(plain), ['A         한👩🏽‍💻e\u0301ZB��']);
  const {offset} = await viewer.find({from: 0, keyword: '👩🏽‍💻'});
  assert.equal(offset, Buffer.byteLength('\ufeffA\t한'));
  assert.ok((await viewer.readPage({offset: offset + 1})).lines[0].text.startsWith('👩🏽‍💻'));
});

test('CP949 and strict EUC-KR cross blocks and encoding switches preserve the byte position', async t => {
  const source = iconv.encode('a갂한글\n끝', 'cp949');
  const {viewer} = await viewerFor(t, source, {chunkSize: 2});
  assert.equal(viewer.detectedEncoding.encoding, 'cp949');
  assert.deepEqual(rowText(await viewer.readPage()), ['a갂한글', '끝']);
  const hit = await viewer.find({keyword: '한글', from: source.length, direction: 'backward'});
  assert.deepEqual(hit, {offset: 3, length: 4});
  assert.deepEqual(rowText(await viewer.readPage({offset: 4})), ['한글', '끝']);
  assert.equal(viewer.offset, 4);
  await viewer.setEncoding('euc-kr');
  assert.equal(viewer.offset, 4);
  assert.deepEqual(rowText(await viewer.readPage({offset: 0})), ['a�A한글', '끝']);
  await viewer.setEncoding('utf8');
  assert.ok((await viewer.readPage({offset: 0})).lines[0].text.includes('�'));
  await viewer.setEncoding('cp949');
  assert.deepEqual(rowText(await viewer.readPage({offset: 1})), ['갂한글', '끝']);
  await viewer.setEncoding('auto');
  assert.equal((await viewer.readPage()).encoding, 'cp949');

  const shared = await viewerFor(t, iconv.encode('한글', 'euc-kr'), {chunkSize: 1});
  assert.equal(shared.viewer.detectedEncoding.ambiguous, true);
  assert.deepEqual(rowText(await shared.viewer.readPage()), ['한글']);

  const random = await viewerFor(t, iconv.encode('가나다라마바사', 'cp949'), {chunkSize: 3, encoding: 'cp949'});
  assert.deepEqual(rowText(await random.viewer.readPage({offset: 9})), ['마바사']);
});

test('search reports raw offsets, overlapping matches and line-local highlight ranges', async t => {
  const {viewer} = await viewerFor(t, '가abcabca\n한글 한글', {chunkSize: 4});
  assert.deepEqual(await viewer.find({keyword: 'abca', from: 0}), {offset: 3, length: 4});
  assert.deepEqual(await viewer.find({keyword: 'ABCA', from: 0}), {offset: 3, length: 4});
  assert.equal(await viewer.find({keyword: 'ABCA', from: 0, caseSensitive: true}), null);
  assert.deepEqual(await viewer.find({keyword: 'abca', from: 4}), {offset: 6, length: 4});
  assert.deepEqual(await viewer.find({keyword: 'abca', from: 5, direction: 'backward'}), {offset: 3, length: 4});
  const page = await viewer.readPage({offset: 0, width: 4, wrap: true});
  assert.deepEqual(rowText(page), ['가ab', 'cabc', 'a', '한글', ' 한', '글']);
  assert.deepEqual(page.lines[0].matches, [{start: 1, end: 2}, {start: 2, end: 3}]);
  assert.deepEqual(page.lines[1].matches, [{start: 0, end: 1}, {start: 1, end: 2}]);
  assert.equal(await viewer.find({keyword: '한글', from: 1, direction: 'backward'}), null);
  assert.deepEqual(await viewer.find({keyword: '한글', from: 12}), {offset: 18, length: 6});
  assert.equal(await viewer.find({keyword: 'missing', from: 0}), null);
});

test('hex layout, hex search across ranges and backward pages', async t => {
  const source = Buffer.from([0, 0x41, 0xff, 0x1b, 0x20, 0x7e, 0xff, 0x1b, 0x20, 0]);
  const {viewer} = await viewerFor(t, source, {chunkSize: 3});
  for (const [width, bytesPerRow] of [[80, 16], [50, 8], [25, 4]]) {
    assert.equal((await viewer.readPage({mode: 'hex', width, height: 1})).bytesPerRow, bytesPerRow);
  }
  const page = await viewer.readPage({mode: 'hex', offset: 0, width: 25, height: 1});
  assert.deepEqual(page.rows, [{
    offset: 0, endOffset: 4, address: '00000000', hex: '00 41 FF 1B', ascii: '.A..',
  }]);
  assert.deepEqual(page.bytes, source.subarray(0, 4));
  assert.deepEqual(await viewer.find({keyword: 'ff 1b 20', from: 0}), {offset: 2, length: 3});
  assert.deepEqual(await viewer.find({keyword: '0xFF1B20', direction: 'backward'}), {offset: 6, length: 3});
  assert.deepEqual(await viewer.find({keyword: 'FF1B20', from: 5, direction: 'backward'}), {offset: 2, length: 3});
  await assert.rejects(viewer.find({keyword: 'f'}), {code: 'EINVAL'});
  const bottom = await viewer.readPage({offset: 10, direction: 'backward', width: 25, height: 1});
  assert.equal(bottom.offset, 6);
  assert.deepEqual(bottom.bytes, source.subarray(6));
});

test('long physical line stays pageable with wrap and bounded when clipped', async t => {
  const long = 'a'.repeat(3 * CHUNK_SIZE);
  const escape = '\x1b]ignored\nsecret\x07';
  const {viewer, reads} = await viewerFor(t, long + escape + 'end');
  const first = await viewer.readPage({width: 5, height: 2, wrap: true});
  assert.deepEqual(rowText(first), ['aaaaa', 'aaaaa']);
  assert.equal(first.nextOffset, 10);
  assert.deepEqual(reads, [{start: 0, endExclusive: CHUNK_SIZE}]);
  const mid = await viewer.readPage({offset: CHUNK_SIZE + 7, width: 6, height: 1, wrap: true});
  assert.equal(mid.nextOffset, CHUNK_SIZE + 13);
  const clipped = await viewer.readPage({offset: 0, width: 5, height: 2});
  assert.deepEqual(rowText(clipped), ['aaaaa', 'end']);
  assert.equal(clipped.rows[0].endOffset, long.length + escape.indexOf('\n') + 1);
  assert.ok(clipped.lines[0].text.length < CHUNK_SIZE);
});

test('large synthetic range provider enforces 64 KiB reads and a 4 MiB LRU', async t => {
  const size = 12 * 1024 * 1024 * 1024;
  const mock = fixture((start, end) => Buffer.alloc(end - start, start / CHUNK_SIZE % 256), {size});
  const viewer = await openViewer(mock.registry, location);
  t.after(() => viewer.close());
  const page = index => viewer.readPage({offset: index * CHUNK_SIZE, width: 80, height: 1, mode: 'hex'});
  for (let index = 0; index < 64; index++) await page(index);
  assert.equal(mock.reads.length, 64);
  await page(0);
  await page(64);
  await page(0);
  assert.equal(mock.reads.length, 65);
  await page(1);
  assert.equal(mock.reads.length, 66);
  const last = await viewer.readPage({offset: size - 2, mode: 'hex'});
  assert.equal(last.bytes.length, 2);
  assert.equal(last.eof, true);
  assert.deepEqual(mock.reads.at(-1), {start: size - CHUNK_SIZE, endExclusive: size});
  assert.ok(mock.reads.every(({start, endExclusive}) => start % CHUNK_SIZE === 0 && endExclusive - start <= CHUNK_SIZE));
  assert.ok(mock.streams.every(stream => stream.destroyed));
});

test('changed or replaced file invalidates buffered data and signals a reopen', async t => {
  const {viewer, snapshot, reads} = await viewerFor(t, 'abcdef', {chunkSize: 2});
  await viewer.readPage();
  const count = reads.length;
  snapshot.mtimeMs++;
  await assert.rejects(viewer.readPage(), {code: 'ESTALE'});
  await assert.rejects(viewer.find({keyword: 'abc'}), {code: 'ESTALE'});
  assert.equal(reads.length, count);

  let mock;
  mock = fixture(Buffer.alloc(CHUNK_SIZE * 2, 0x61), {
    openRead({start}, data) {
      if (start) mock.snapshot.identity = 'replacement';
      return Readable.from([data()]);
    },
  });
  const changedDuringRead = await openViewer(mock.registry, location);
  t.after(() => changedDuringRead.close());
  await assert.rejects(changedDuringRead.readPage({offset: CHUNK_SIZE, height: 1}), {code: 'ESTALE'});
  assert.ok(mock.streams.every(stream => stream.destroyed));
});

test('find cancellation and close destroy active streams and settle outstanding work', async t => {
  let started;
  const mock = fixture(Buffer.alloc(CHUNK_SIZE * 2, 0x61), {
    openRead({start}, data) {
      if (!start) return Readable.from([data()]);
      return new Readable({read() { started(); }});
    },
  });
  const viewer = await openViewer(mock.registry, location);
  t.after(() => viewer.close());
  const abort = new AbortController();
  const first = new Promise(resolve => { started = resolve; });
  const search = viewer.find({keyword: 'z', signal: abort.signal});
  await first;
  abort.abort();
  await assert.rejects(search, {name: 'AbortError'});
  assert.equal(mock.streams.at(-1).destroyed, true);
  const second = new Promise(resolve => { started = resolve; });
  const page = viewer.readPage({offset: CHUNK_SIZE, mode: 'hex'});
  await second;
  await viewer.close();
  await assert.rejects(page, {name: 'AbortError'});
  assert.ok(mock.streams.every(stream => stream.destroyed));
  await assert.rejects(viewer.setEncoding('auto'), {name: 'AbortError'});
});

test('bounded sequential fallback advertises unavailable random access', async t => {
  const source = Buffer.alloc(CHUNK_SIZE * 2, 0x61);
  const mock = fixture(source, {rangeRead: false});
  const viewer = await openViewer(mock.registry, location);
  t.after(() => viewer.close());
  assert.equal(viewer.seekable, false);
  assert.equal(viewer.truncated, true);
  assert.equal(viewer.size, CHUNK_SIZE);
  assert.deepEqual(mock.reads, [{start: undefined, endExclusive: undefined}]);
  assert.deepEqual(rowText(await viewer.readPage({offset: viewer.size - 2, width: 2})), ['aa']);
  assert.deepEqual(rowText(await viewer.readPage({offset: source.length - 2})), []);
  assert.ok(mock.streams.every(stream => stream.destroyed));
});

test('LocalVfs range integration uses the same byte offsets as the model', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mdir-viewer-'));
  const path = join(dir, 'view.txt');
  await writeFile(path, '한\r\nsecond');
  const viewer = await openViewer(new VfsRegistry().register(new LocalVfs()), localLocation(path), {chunkSize: 4});
  t.after(async () => {
    await viewer.close();
    await rm(path, {force: true});
    await rmdir(dir);
  });
  assert.deepEqual(rowText(await viewer.readPage()), ['한', 'second']);
  assert.deepEqual(await viewer.find({keyword: 'second', from: 0}), {offset: 5, length: 6});
});
