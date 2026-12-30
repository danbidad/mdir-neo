import assert from 'node:assert/strict';
import {mkdtemp, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {text} from 'node:stream/consumers';
import test from 'node:test';
import {gzipSync} from 'node:zlib';
import {searchFiles} from '../../src/core/search.js';
import {openViewer} from '../../src/core/viewer.js';
import {ArchiveVfs} from '../../src/vfs/archive-vfs.js';
import {LocalVfs} from '../../src/vfs/local-vfs.js';
import {VfsRegistry} from '../../src/vfs/registry.js';
import {formatVfsUri, localLocation} from '../../src/vfs/uri.js';
import {tarEnd, tarRecord} from '../helpers/archive-tar-fixtures.js';
import {makeZip} from '../helpers/archive-zip-fixtures.js';

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'mdir-archive-readers-test-'));
  const registry = new VfsRegistry().register(new LocalVfs());
  const archives = new ArchiveVfs(registry, {tempRoot: directory});
  registry.register(archives);
  t.after(async () => {
    try {
      assert.deepEqual(await archives.close(), {cleanupErrors: []});
      assert.ok((await readdir(directory)).every(name => !name.startsWith('mdir-archive-')));
    } finally {
      await rm(directory, {recursive: true, force: true});
    }
  });
  return {
    registry, archives,
    async write(name, bytes) {
      const file = localLocation(join(directory, name));
      await writeFile(file.path, bytes);
      return file;
    },
  };
}

const body = Buffer.from('first line\nsecond line\n');
const tar = Buffer.concat([
  tarRecord('notes/a.txt', {data: body}),
  tarRecord('other/a.txt', {data: 'different'}),
  tarRecord('empty', {type: '5'}),
  tarEnd,
]);

for (const [extension, format, makeBytes] of [
  ['zip', 'zip', () => makeZip([
    {path: 'notes/a.txt', data: body}, {path: 'other/a.txt', data: Buffer.from('different')},
    {path: 'empty', directory: true},
  ])],
  ['tar', 'tar', () => tar],
  ['tar.gz', 'tar.gz', () => gzipSync(tar)],
  ['tgz', 'tar.gz', () => gzipSync(tar)],
]) {
  test(`${extension} supports cached ranges, VV and content search`, async t => {
    const {archives, registry, write} = await setup(t);
    const file = await write(`notes.${extension}`, await makeBytes());
    const mount = await archives.mount(file);
    assert.equal(mount.format, format);
    assert.equal(mount.entryCount, 3);
    const notes = archives.join(mount.root, 'notes');
    const member = archives.join(notes, 'a.txt');
    assert.equal((await archives.stat(member)).size, body.length);

    const ranges = [
      [{start: 0, endExclusive: 5}, 'first'],
      [{start: 11, endExclusive: 17}, 'second'],
      [{start: 21, endExclusive: 200}, 'e\n'],
      [{start: 5, endExclusive: 5}, ''],
      [{start: 100}, ''],
    ];
    const result = await Promise.all(ranges.map(async ([options, expected]) => {
      return [await text(await archives.openReadStream(member, options)), expected];
    }));
    for (const [actual, expected] of result) assert.equal(actual, expected);
    await assert.rejects(archives.openReadStream(member, {start: -1}), {code: 'EINVAL'});
    await assert.rejects(archives.openReadStream(member, {start: 9, endExclusive: 6}), {code: 'EINVAL'});

    const viewer = await openViewer(registry, member, {chunkSize: 4});
    t.after(() => viewer.close());
    assert.equal(viewer.seekable, true);
    assert.deepEqual(await viewer.find({keyword: 'second', from: 0}), {offset: 11, length: 6});
    const hits = [];
    for await (const event of searchFiles(registry, {
      root: mount.root, pattern: '*.txt', mode: 'glob', content: 'second', includeHidden: false,
    })) {
      if (event.type === 'batch') hits.push(...event.hits);
      if (event.type === 'warning') assert.fail(event.error.message);
    }
    assert.deepEqual(hits.map(hit => [hit.id, hit.relativePath, hit.parent.path, hit.location.generation]), [
      [formatVfsUri(member), 'notes/a.txt', '/notes', mount.generation],
    ]);
    await archives.unmount(mount.root);
    await assert.rejects(viewer.readPage(), {code: 'ESTALE'});
  });
}

test('signature detection accepts actual formats and rejects unsupported or corrupt archives', async t => {
  const {archives, write} = await setup(t);
  const misnamed = await write('mismatch.zip', tarEnd);
  const mount = await archives.mount(misnamed);
  assert.equal(mount.format, 'tar');
  assert.equal(mount.snapshot.archiveFormat, 'zip');
  assert.deepEqual(await archives.list(mount.root), {entries: []});
  await archives.unmount(mount.root);
  for (const [name, bytes, code, message] of [
    ['data.tar.bz2', Buffer.from('BZh9'), 'ENOTSUP', /tar\.bz2/],
    ['data.tar.xz', Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]), 'ENOTSUP', /tar\.xz/],
    ['corrupt.zip', Buffer.from('PK\x03\x04'), 'EBADMSG', /Broken file/],
    ['corrupt.tar', Buffer.from('garbage'), 'EBADMSG', /Broken file/],
    ['ordinary.tar.gz', gzipSync('text outside a TAR'), 'EBADMSG', /Broken file/],
  ]) {
    const file = await write(name, bytes);
    await assert.rejects(archives.mount(file), {code, message});
  }
});

test('a cached TAR stream detects a source change before releasing EOF', async t => {
  const {archives, write} = await setup(t);
  const source = await write('rewritten.tar', tar);
  const {root} = await archives.mount(source);
  const member = {...root, path: '/notes/a.txt'};
  const stream = await archives.openReadStream(member);
  await write('rewritten.tar', tarEnd);
  await assert.rejects(text(stream), {code: 'ESTALE'});
  assert.equal(archives.getMount(root), undefined);
});

test('a sequential read-only host can mount TAR without receiving range options', async t => {
  const {archives, registry} = await setup(t);
  const source = {scheme: 'sftp', rootId: 'example.test:22', path: '/dir/content.tar'};
  const parentLocation = {...source, path: '/dir'};
  let reads = 0;
  registry.register({
    scheme: 'sftp',
    capabilities: {read: true, rangeRead: false, write: true, exclusiveCreate: true, safePublish: true},
    parent: () => parentLocation,
    async stat() {
      return {name: 'content.tar', kind: 'file', size: tar.length, mtimeMs: 1};
    },
    async openReadStream(location, {signal, ...range}) {
      assert.deepEqual(location, source);
      assert.deepEqual(range, {});
      reads++;
      return Readable.from([tar], {objectMode: false, signal});
    },
  });
  const mount = await archives.mount(source);
  assert.equal(mount.writable, false);
  assert.equal(mount.root.rootId, formatVfsUri(source));
  assert.deepEqual(registry.parent(mount.root), parentLocation);
  assert.equal(await text(await archives.openReadStream({
    ...mount.root, path: '/notes/a.txt',
  }, {start: 11, endExclusive: 17})), 'second');
  assert.equal(reads, 2);
});
