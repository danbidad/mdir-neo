import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {text} from 'node:stream/consumers';
import test from 'node:test';
import {ArchiveVfs} from '../../src/vfs/archive-vfs.js';
import {LocalVfs} from '../../src/vfs/local-vfs.js';
import {VfsRegistry} from '../../src/vfs/registry.js';
import {formatVfsUri, localLocation, parseVfsUri} from '../../src/vfs/uri.js';
import {makeZip} from '../helpers/archive-zip-fixtures.js';

async function fixture(t, options) {
  const directory = await mkdtemp(join(tmpdir(), 'mdir-archive-vfs-test-'));
  const tempRoot = join(directory, 'cache');
  await mkdir(tempRoot);
  const registry = new VfsRegistry().register(new LocalVfs());
  const archives = new ArchiveVfs(registry, {tempRoot, ...options});
  registry.register(archives);
  t.after(async () => {
    try {
      assert.deepEqual(await archives.close(), {cleanupErrors: []});
      assert.deepEqual(await readdir(tempRoot), []);
    } finally {
      await rm(directory, {recursive: true, force: true});
    }
  });
  return {
    archives, registry, tempRoot,
    async source(name, data) {
      const location = localLocation(join(directory, name));
      await writeFile(location.path, data);
      return location;
    },
  };
}

test('root, explicit and synthesized directories, and flat files preserve internal paths', async t => {
  const {archives, registry, source} = await fixture(t);
  const file = await source('tree.zip', await makeZip([
    {path: 'a/b/same.txt', data: Buffer.from('abc')},
    {path: 'a/', directory: true},
    {path: 'c/same.txt', data: Buffer.from('defg')},
    {path: 'empty/', directory: true},
    {path: 'exit', data: Buffer.from('real file')},
  ]));
  const progress = [];
  const parentLocation = registry.get('local').parent(file);
  const mount = await archives.mount(file, {parentLocation, onProgress: event => progress.push(event)});
  const {root} = mount;
  assert.equal(root.rootId, file.path);
  assert.equal(mount.format, 'zip');
  assert.equal(mount.writable, true);
  assert.equal(mount.entryCount, 5);
  assert.equal(mount.totalBytes, 16);
  assert.deepEqual(progress.map(event => event.entryCount), [1, 2, 3, 4, 5]);
  assert.equal(archives.getMount(root), mount);
  assert.equal(archives.getMount(parseVfsUri(formatVfsUri(root))), mount);
  assert.equal(archives.parent(root), null);
  assert.deepEqual(registry.parent(root), parentLocation);
  assert.equal((await archives.stat(root)).kind, 'directory');

  const listing = await archives.list(root);
  assert.deepEqual(listing.entries.map(entry => [entry.path, entry.kind]).sort(), [
    ['/a', 'directory'], ['/c', 'directory'], ['/empty', 'directory'], ['/exit', 'file'],
  ]);
  const a = archives.join(root, 'a');
  assert.equal((await archives.stat(a)).implicit, undefined);
  const b = archives.join(a, 'b');
  assert.equal((await archives.stat(b)).implicit, true);
  assert.notEqual((await archives.stat(a)).identity, (await archives.stat(b)).identity);
  assert.deepEqual(archives.parent(b), a);
  assert.deepEqual(await archives.list(archives.join(root, 'empty')), {entries: []});
  const flat = (await archives.list(b, {flat: true})).entries;
  assert.deepEqual(flat.map(entry => [entry.name, entry.path, entry.kind]), [
    ['same.txt', '/a/b/same.txt', 'file'], ['same.txt', '/c/same.txt', 'file'], ['exit', '/exit', 'file'],
  ]);
  const member = archives.join(b, 'same.txt');
  assert.equal(await text(await archives.openReadStream(member, {start: 1, endExclusive: 2})), 'b');
  await assert.rejects(archives.list(member), {code: 'ENOTDIR'});
  await assert.rejects(archives.openReadStream(b), {code: 'EISDIR'});
  await assert.rejects(archives.stat(archives.join(root, 'absent')), {code: 'ENOENT'});
  for (const segment of ['', '.', '..', '../x', 'a/b', 'a\\b', 'C:thing', 'NUL.txt', 'x.', 'x ']) {
    assert.throws(() => archives.join(root, segment), {code: 'EINVAL'});
  }
});

test('external replacement retires the generation and ends paused reads with ESTALE', async t => {
  const {archives, source, tempRoot} = await fixture(t);
  const file = await source('changed.zip', await makeZip([{path: 'file', data: Buffer.from('before')}]));
  const first = await archives.mount(file);
  const oldMember = archives.join(first.root, 'file');
  const stream = await archives.openReadStream(oldMember);
  const pausedRead = new Promise(resolve => stream.once('error', resolve));
  await writeFile(file.path, await makeZip([{path: 'file', data: Buffer.from('replacement contents')}]));
  await assert.rejects(archives.stat(oldMember), {code: 'ESTALE'});
  assert.equal((await pausedRead).code, 'ESTALE');
  assert.equal(archives.getMount(first.root), undefined);
  assert.deepEqual(await readdir(tempRoot), []);
  const second = await archives.mount(file);
  const newMember = archives.join(second.root, 'file');
  assert.ok(second.generation > first.generation);
  assert.deepEqual(await archives.unmount(first.root), {cleanupErrors: []});
  assert.equal(await text(await archives.openReadStream(newMember)), 'replacement contents');
  await assert.rejects(archives.openReadStream(oldMember), {code: 'ESTALE'});
  assert.deepEqual(await archives.invalidate(file), {cleanupErrors: []});
  await assert.rejects(archives.list(second.root), {code: 'ESTALE'});
  assert.deepEqual(await readdir(tempRoot), []);
});

test('an aborted mount is cleaned up and caller cancellation is detached after a successful mount', async t => {
  const {archives, source, tempRoot} = await fixture(t);
  const file = await source('cancel.zip', await makeZip([{path: 'file', data: Buffer.from('value')}]));
  const cancellation = new AbortController();
  await assert.rejects(archives.mount(file, {
    signal: cancellation.signal, onProgress: () => cancellation.abort(),
  }), {name: 'AbortError'});
  assert.deepEqual(await readdir(tempRoot), []);

  const finished = new AbortController();
  const {root} = await archives.mount(file, {signal: finished.signal});
  finished.abort();
  assert.equal(await text(await archives.openReadStream(archives.join(root, 'file'))), 'value');
  assert.deepEqual(await archives.unmount(root), {cleanupErrors: []});
  await assert.rejects(archives.stat(root), {code: 'ESTALE'});
  assert.deepEqual(await readdir(tempRoot), []);
});

test('overlapping mounts of the same source publish only the latest generation', async t => {
  const {archives, source} = await fixture(t);
  const file = await source('overlap.zip', await makeZip());
  const first = archives.mount(file);
  const second = archives.mount(file);
  await assert.rejects(first, {code: 'ESTALE'});
  const mount = await second;
  assert.equal(archives.getMount(mount.root), mount);
  assert.deepEqual(await archives.list(mount.root), {entries: []});
});

test('close ends active streams and the write methods reject with ENOTSUP', async t => {
  const {archives, source, tempRoot} = await fixture(t);
  assert.deepEqual(archives.capabilities, {
    read: true, rangeRead: true, write: false, mkdir: false, rename: false, chmod: false,
    watch: false, shell: false, exclusiveCreate: false, safePublish: false, attributeKeys: [],
  });
  for (const operation of ['openWriteStream', 'mkdir', 'remove', 'rename']) {
    await assert.rejects(archives[operation](), {code: 'ENOTSUP'});
  }
  const file = await source('close.zip', await makeZip([{path: 'file', data: Buffer.from('value')}]));
  const {root} = await archives.mount(file);
  const member = archives.join(root, 'file');
  const stream = await archives.openReadStream(member);
  const streamError = new Promise(resolve => stream.once('error', resolve));
  assert.deepEqual(await archives.close(), {cleanupErrors: []});
  assert.equal((await streamError).code, 'ESTALE');
  await assert.rejects(archives.openReadStream(member), {code: 'ESTALE'});
  await assert.rejects(archives.mount(file), {code: 'ESTALE'});
  assert.deepEqual(await readdir(tempRoot), []);
});
