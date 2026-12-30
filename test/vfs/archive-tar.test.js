import assert from 'node:assert/strict';
import {once} from 'node:events';
import {PassThrough, Writable} from 'node:stream';
import {buffer} from 'node:stream/consumers';
import test from 'node:test';
import {gzipSync} from 'node:zlib';
import {openTar, writeTar} from '../../src/vfs/archive-tar.js';
import {
  paxRecord, tarCache, tarEnd, tarOutput, tarRecord, tarSource, updateChecksum, writeEntry,
} from '../helpers/archive-tar-fixtures.js';

async function readArchive(bytes, options = {}) {
  const {registry, source} = tarSource('fixture.tar', bytes);
  return openTar(source, {registry, cache: tarCache(), ...options});
}

function archive(...records) {
  return Buffer.concat([...records, tarEnd]);
}

for (const [extension, format] of [['tar', 'tar'], ['tar.gz', 'tar.gz'], ['tgz', 'tar.gz']]) {
  test(`round trips .${extension} with one scan, cached reads, and explicit directories`, async () => {
    const {output, bytes} = tarOutput();
    const filePath = `/문서/${'긴'.repeat(70)}.txt`;
    const dir = writeEntry('/문서');
    dir.open = () => assert.fail('directory input was opened');
    const emptyDir = writeEntry('/빈폴더');
    const first = writeEntry(filePath, 'hello TAR', {mode: 0});
    const second = writeEntry('/empty.txt', '');

    async function* entries() {
      yield dir;
      yield first;
      yield emptyDir;
      yield second;
    }

    await writeTar(entries(), output, {format});
    assert.ok(output.writableFinished);
    const {source, registry, calls} = tarSource(`archive.${extension}`, bytes());
    const cache = tarCache();
    const reader = await openTar(source, {registry, cache});
    try {
      assert.equal(reader.format, format);
      assert.deepEqual(reader.members.map(({path, kind, size, ordinal, mtimeMs}) =>
        [path, kind, size, ordinal, mtimeMs]), [
        ['/문서', 'directory', 0, 0, 123000], [filePath, 'file', 9, 1, 123000],
        ['/빈폴더', 'directory', 0, 2, 123000], ['/empty.txt', 'file', 0, 3, 123000],
      ]);
      assert.equal(reader.members[1].mode, 0);
      assert.equal((await buffer(await reader.openMember(filePath))).toString(), 'hello TAR');
      assert.equal((await buffer(await reader.openMember(filePath, {start: 6, endExclusive: 9}))).toString(), 'TAR');
      assert.equal((await buffer(await reader.openMember('/empty.txt'))).length, 0);
      await assert.rejects(reader.openMember('/missing'), {code: 'ENOENT'});
      await assert.rejects(reader.openMember('/빈폴더'), {code: 'EISDIR'});
      assert.equal(calls.open, 1);
      assert.equal(calls.stat, 2);
      assert.equal(cache.committed.size, 2);
    } finally {
      await reader.close();
    }
    await reader.close();
    assert.equal(cache.committed.size, 0);
    await assert.rejects(reader.openMember(filePath), {code: 'ESTALE'});
  });
}

test('accepts an empty TAR and normalizes a conventional root marker', async () => {
  const empty = await readArchive(tarEnd);
  assert.deepEqual(empty.members, []);
  await empty.close();
  const reader = await readArchive(archive(tarRecord('./', {type: '5'}), tarRecord('./sub/', {type: '5'})));
  assert.deepEqual(reader.members.map(member => member.path), ['/sub']);
  await reader.close();
});

test('applies GNU long names and PAX path and size before indexing', async () => {
  const gnuName = `folder/${'a'.repeat(110)}.txt`;
  const paxName = '자료/문서.txt';
  const reader = await readArchive(archive(
    tarRecord('././@LongLink', {type: 'L', data: gnuName + '\0'}),
    tarRecord('gnu-placeholder', {data: 'gnu'}),
    tarRecord('PaxGlobal', {type: 'g', data: paxRecord({comment: 'global attribute'})}),
    tarRecord('PaxHeader', {type: 'x', data: paxRecord({path: paxName, size: 3})}),
    tarRecord('pax-placeholder', {size: 0, data: 'pax'}),
  ));
  try {
    assert.deepEqual(reader.members.map(member => member.path), ['/' + gnuName, '/' + paxName]);
    assert.equal((await buffer(await reader.openMember('/' + gnuName))).toString(), 'gnu');
    assert.equal((await buffer(await reader.openMember('/' + paxName))).toString(), 'pax');
  } finally {
    await reader.close();
  }
});

test('checks final names for traversal, collisions, encoding, and UTF-8 length', async () => {
  const pax = path => tarRecord('PaxHeader', {type: 'x', data: paxRecord({path})});
  const long = data => tarRecord('LongLink', {type: 'L', data});
  const file = tarRecord('file');
  for (const extension of [pax('../outside'), long('/absolute\0')]) {
    await assert.rejects(readArchive(archive(extension, file)), {code: 'EINVAL'});
  }
  await assert.rejects(readArchive(archive(file, pax('file'), file)), {code: 'EEXIST'});
  await assert.rejects(readArchive(archive(pax('자료'), file), {limits: {maxPathBytes: 5}}),
    {code: 'ENAMETOOLONG'});
  await assert.rejects(readArchive(archive(long(Buffer.from([0xff, 0])))), {code: 'EBADMSG'});
  await assert.rejects(readArchive(archive(tarRecord(Buffer.from([0xff])))), {code: 'EBADMSG'});
  const invalidPax = paxRecord({path: 'file'});
  invalidPax[invalidPax.length - 2] = 0xff;
  await assert.rejects(readArchive(archive(tarRecord('PaxHeader', {type: 'x', data: invalidPax}), file)),
    {code: 'EBADMSG'});
});

test('rejects corrupt or truncated TAR and gzip, including ordinary gzip files', async () => {
  const raw = archive(tarRecord('item', {data: Buffer.alloc(800)}));
  const badChecksum = Buffer.from(raw);
  badChecksum[0] ^= 1;
  const badSize = Buffer.from(raw);
  badSize[125] = 0x39;
  updateChecksum(badSize.subarray(0, 512));
  for (const invalid of [Buffer.alloc(0), badChecksum, badSize, raw.subarray(0, 800), raw.subarray(0, -512),
    Buffer.concat([raw, tarRecord('after-eof')])]) {
    await assert.rejects(readArchive(invalid), {code: 'EBADMSG'});
  }
  const zipped = gzipSync(raw);
  const damaged = Buffer.from(zipped);
  damaged[damaged.length - 8] ^= 1;
  for (const invalid of [damaged, zipped.subarray(0, -1), gzipSync('plain text'), gzipSync(Buffer.alloc(400))]) {
    await assert.rejects(readArchive(invalid, {format: 'tar.gz'}), {code: 'EBADMSG'});
  }
});

test('rejects hard links, symbolic links, devices, FIFOs, and sparse formats', async () => {
  for (const type of ['1', '2', '3', '4', '6', '7', 'S', 'K']) {
    await assert.rejects(readArchive(archive(tarRecord('special', {type, linkName: 'target'}))),
      {code: 'ENOTSUP'});
  }
  for (const [type, fields] of [['x', {'GNU.sparse.map': '0,1'}], ['g', {'SCHILY.filetype': 'sparse'}]]) {
    await assert.rejects(readArchive(archive(
      tarRecord('PaxHeader', {type, data: paxRecord(fields)}), tarRecord('file'),
    )), {code: 'ENOTSUP'});
  }
});

test('enforces individual and cumulative metadata budgets before buffering record data', async () => {
  const oversized = tarRecord('PaxHeader', {type: 'x', size: 10000});
  await assert.rejects(readArchive(oversized, {limits: {maxMetadataBytes: 5}}), {code: 'EFBIG'});
  const meta = paxRecord({path: 'renamed'});
  const first = tarRecord('PaxHeader', {type: 'x', data: meta});
  const second = tarRecord('LongLink', {type: 'L', data: 'other\0'});
  await assert.rejects(readArchive(archive(first, tarRecord('file'), second, tarRecord('file2')),
    {limits: {maxTotalMetadataBytes: meta.length + 5}}), {code: 'EFBIG'});
  for (const data of ['999 path=file\n', '12 path=file', '0 path=file\n', '11 size=3x\n']) {
    await assert.rejects(readArchive(archive(tarRecord('PaxHeader', {type: 'x', data}), tarRecord('file'))),
      {code: 'EBADMSG'});
  }
  await assert.rejects(readArchive(archive(first)), {code: 'EBADMSG'});
});

test('enforces entry, file, cumulative, cache, and gzip expansion limits', async () => {
  const raw = archive(tarRecord('first', {data: '12'}), tarRecord('second', {data: '345'}));
  for (const limits of [{maxEntryBytes: 2}, {maxTotalBytes: 4}, {maxCacheBytes: 4}, {maxEntries: 1}]) {
    const cache = tarCache();
    await assert.rejects(readArchive(raw, {cache, limits}), {code: 'EFBIG'});
    assert.equal(cache.committed.size + cache.pending.size, 0);
  }
  const rawPax = archive(tarRecord('PaxHeader', {type: 'x', data: paxRecord({size: '10000'})}), tarRecord('file'));
  await assert.rejects(readArchive(rawPax, {limits: {maxEntryBytes: 4}}), {code: 'EFBIG'});
  await assert.rejects(readArchive(gzipSync(raw), {
    format: 'tar.gz', limits: {maxCompressionRatio: 2, compressionRatioMinBytes: 1},
  }), {code: 'EFBIG'});
});

test('removes committed cache data if the provider reports a changed source', async () => {
  const bytes = archive(tarRecord('file', {data: 'value'}));
  const {source, registry} = tarSource('changing.tar', bytes, {stats: count => ({mtimeMs: count})});
  const cache = tarCache();
  await assert.rejects(openTar(source, {registry, cache}), {code: 'ESTALE'});
  assert.equal(cache.committed.size + cache.pending.size, 0);
});

test('keeps cache write errors and removes entries committed before the failure', async () => {
  const cache = tarCache();
  const createWriter = cache.createWriter;
  let writes = 0;
  const noSpace = Object.assign(new Error('Out of space'), {code: 'ENOSPC'});
  cache.createWriter = (...args) => ++writes === 1 ? createWriter(...args) : new Writable({
    write(chunk, encoding, callback) { callback(noSpace); },
  });
  const raw = archive(tarRecord('first', {data: '1'}), tarRecord('second', {data: '2'}));
  await assert.rejects(readArchive(raw, {cache}), error => error === noSpace);
  assert.equal(cache.committed.size + cache.pending.size, 0);
});

test('cancels a running scan and rolls back the cache', {timeout: 3000}, async () => {
  const controller = new AbortController();
  const stream = new PassThrough();
  const bytes = archive(tarRecord('file', {data: 'value'}));
  const {source, registry} = tarSource('cancel.tar', bytes, {stream});
  const cache = tarCache();
  const scanning = openTar(source, {registry, cache, signal: controller.signal,
    onProgress: () => controller.abort()});
  stream.write(bytes.subarray(0, 1024));
  await assert.rejects(scanning, {name: 'AbortError'});
  assert.ok(stream.destroyed);
  assert.equal(cache.committed.size + cache.pending.size, 0);
});

test('cancels an active write and destroys both the entry input and gzip output', {timeout: 3000}, async () => {
  const controller = new AbortController();
  const {output} = tarOutput();
  const input = new PassThrough();
  let notifyOpen;
  const opened = new Promise(resolve => { notifyOpen = resolve; });
  const entry = writeEntry('/file', 'expected');
  entry.open = async () => {
    notifyOpen();
    return input;
  };
  const writing = writeTar([entry], output, {format: 'tar.gz', signal: controller.signal});
  await opened;
  controller.abort();
  await assert.rejects(writing, {name: 'AbortError'});
  assert.ok(input.destroyed);
  assert.ok(output.destroyed);
});

test('stops a paused entry input if the TAR output fails', {timeout: 3000}, async () => {
  const input = new PassThrough();
  const failure = Object.assign(new Error('Output failed'), {code: 'ENOSPC'});
  const output = new Writable({write(chunk, encoding, callback) { callback(failure); }});
  const entry = writeEntry('/file', 'expected');
  entry.open = async () => input;
  await assert.rejects(writeTar([entry], output, {format: 'tar'}), error => error === failure);
  assert.ok(input.destroyed);
  assert.ok(output.destroyed);
});

test('waits for output finalization and rejects file input size changes', async () => {
  let finish;
  const output = new Writable({
    write(chunk, encoding, callback) { callback(); },
    final(callback) { finish = callback; this.emit('waiting-for-final'); },
  });
  const waiting = once(output, 'waiting-for-final');
  let resolved = false;
  const writing = writeTar([], output, {format: 'tar'}).then(() => { resolved = true; });
  await waiting;
  assert.equal(resolved, false);
  finish();
  await writing;
  for (const size of [1, 5]) {
    const target = tarOutput().output;
    await assert.rejects(writeTar([writeEntry('/file', 'abc', {size})], target, {format: 'tar'}),
      {code: 'EBADMSG'});
    assert.ok(target.destroyed);
  }
});
