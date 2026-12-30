import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import * as fs from 'node:fs/promises';
import {homedir, tmpdir} from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {finished, pipeline} from 'node:stream/promises';
import {buffer, text} from 'node:stream/consumers';
import test from 'node:test';
import {copyDirectory, measureDirectorySize, moveDirectory} from '../../src/vfs/dir-ops.js';
import {LocalVfs} from '../../src/vfs/local-vfs.js';
import {enterArchive, leaveArchive, VfsRegistry} from '../../src/vfs/registry.js';
import {VfsError} from '../../src/vfs/types.js';
import {formatVfsUri, localLocation, normalizePosixPath, parseVfsUri} from '../../src/vfs/uri.js';

const windows = process.platform === 'win32';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'mdir-vfs-'));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  return {vfs: new LocalVfs(), location: localLocation(root)};
}

test('URI round trips for POSIX, drive-letter, UNC, archive, and SFTP paths', () => {
  for (const [value, platform] of [
    ['/자료/a #?%.txt', 'linux'],
    ['c:\\자료\\a #%.txt', 'win32'],
    ['\\\\server\\share\\자료 #.txt', 'win32'],
  ]) {
    const location = localLocation(value, platform);
    const uri = formatVfsUri(location, {platform});
    assert.match(uri, /^file:\/\//);
    assert.deepEqual(parseVfsUri(uri, {platform}), location);
  }
  const archive = {scheme: 'archive', rootId: 'D:\\자료\\x #.zip', path: '/서류/notes #1'};
  assert.deepEqual(parseVfsUri(formatVfsUri(archive)), archive);
  const sftp = parseVfsUri('sftp://a%40b@[::1]:2222/dir/%23name');
  assert.deepEqual(sftp, {scheme: 'sftp', rootId: 'a@b@[::1]:2222', path: '/dir/#name'});
  assert.deepEqual(parseVfsUri(formatVfsUri(sftp)), sftp);
  assert.equal(parseVfsUri('sftp://alice@HOST/').rootId, 'alice@host:22');
  assert.equal(normalizePosixPath('/../../a//b/../'), '/a');
  assert.throws(() => parseVfsUri('archive:///empty'), {code: 'EINVAL'});
  assert.throws(() => parseVfsUri('sftp://user:secret@host/'), {code: 'EINVAL'});
  assert.throws(() => parseVfsUri('file:///bad%2Fname'), {code: 'EINVAL'});
});

test('registry dispatch and nested archive return locations', () => {
  const local = new LocalVfs();
  const registry = new VfsRegistry().register(local).register({
    scheme: 'archive',
    parent: location => ({scheme: 'archive', rootId: location.rootId, path: '/'}),
  });
  assert.equal(registry.get('local'), local);
  assert.throws(() => registry.get('sftp'), {code: 'ENOTSUP'});
  const home = localLocation(homedir());
  const outer = enterArchive('outer.zip', home);
  const insideOuter = {...outer, path: '/inner-folder'};
  const inner = enterArchive('inner.tar', insideOuter);
  assert.equal(registry.parent(inner), insideOuter);
  assert.deepEqual(registry.parent(insideOuter), outer);
  assert.equal(registry.parent(outer), home);
  assert.equal(leaveArchive(home), null);
});

test('list reads metadata in a batch and reports available disk space', async t => {
  const {vfs, location} = await fixture(t);
  const fileName = windows ? '.한글.CMD' : '.한글.sh';
  const file = vfs.join(location, fileName);
  await fs.writeFile(file.path, 'sample', {mode: 0o755});
  await vfs.mkdir(vfs.join(location, 'folder'));
  const archive = vfs.join(location, 'package.TGZ');
  await fs.writeFile(archive.path, '');
  await vfs.setAttributes(archive, {readOnly: true});
  await Promise.all(Array.from({length: 22}, (_, i) => fs.writeFile(path.join(location.path, `entry${i}`), '')));

  const listing = await vfs.list(location).finally(() => vfs.setAttributes(archive, {readOnly: false}));
  assert.equal(listing.error, undefined);
  assert.equal(listing.entries.length, 25);
  assert.equal(listing.entries[0].kind, 'directory');
  const entry = listing.entries.find(entry => entry.name === fileName);
  assert.equal(entry.isHidden, true);
  assert.equal(entry.isExecutable, true);
  assert.equal(entry.size, 6);
  assert.ok(entry.mtimeMs > 0);
  assert.equal(typeof entry.mode, 'number');
  const archived = listing.entries.find(entry => entry.path === archive.path);
  assert.equal(archived.archiveFormat, 'tar.gz');
  assert.equal(archived.isReadOnly, true);
  if (listing.diskSpace) {
    assert.ok(listing.diskSpace.total > 0);
    assert.ok(listing.diskSpace.free >= 0 && listing.diskSpace.free <= listing.diskSpace.total);
  } else {
    await assert.rejects(fs.statfs(location.path));
  }
});

test('native Windows hidden attribute is detected by list and stat', {skip: !windows}, async t => {
  const {vfs, location} = await fixture(t);
  const file = vfs.join(location, '숨김 [자료].txt');
  await fs.writeFile(file.path, '');
  execFileSync('attrib.exe', ['+H', file.path], {windowsHide: true});
  assert.equal((await vfs.list(location)).entries[0].isHidden, true);
  assert.equal((await vfs.stat(file)).isHidden, true);
  assert.equal((await vfs.stat(file, {includeDosHidden: false})).isHidden, false);
  await fs.writeFile(vfs.join(location, '.dotfile').path, '');
  const {entries} = await vfs.list(location, {includeDosHidden: false});
  assert.equal(entries.find(entry => entry.name === path.basename(file.path)).isHidden, false);
  assert.equal(entries.find(entry => entry.name === '.dotfile').isHidden, true);
});

test('symlinks retain their targets and report a broken target per entry', async t => {
  const {vfs, location} = await fixture(t);
  const target = vfs.join(location, 'target');
  const link = vfs.join(location, 'link');
  await vfs.mkdir(target);
  try {
    await fs.symlink(target.path, link.path, 'junction');
  } catch (error) {
    if (windows && ['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) return t.skip(error.code);
    throw error;
  }
  const present = await vfs.stat(link);
  assert.equal(present.kind, 'symlink');
  assert.equal(path.normalize(present.linkTarget), target.path);
  assert.equal(present.error, undefined);
  assert.deepEqual(await vfs.realPath(link), await vfs.realPath(target));
  assert.notEqual(present.identity, (await vfs.stat(target)).identity);
  await vfs.remove(target);
  const {entries} = await vfs.list(location);
  assert.equal(entries[0].kind, 'symlink');
  assert.equal(entries[0].linkTarget, present.linkTarget);
  assert.equal(entries[0].error?.code, 'ENOENT');
  await vfs.remove(link);
});

test('stream, mkdir, rename, attributes, navigation, and remove operations', async t => {
  const {vfs, location} = await fixture(t);
  const folder = vfs.join(location, '문서');
  const file = vfs.join(folder, 'sample.txt');
  const moved = vfs.join(folder, 'renamed.txt');
  await vfs.mkdir(folder);
  assert.deepEqual(vfs.parent(file), folder);
  const root = localLocation(path.parse(location.path).root);
  assert.equal(vfs.parent(root), null);
  await assert.rejects(vfs.remove(root), {code: 'EPERM'});
  assert.throws(() => vfs.join(location, '../escape'), {code: 'EINVAL'});
  await pipeline(Readable.from(['hello', ' world']), await vfs.openWriteStream(file, {mode: 0o644}));
  await vfs.rename(file, moved);
  assert.equal(await text(await vfs.openReadStream(moved)), 'hello world');
  await vfs.setAttributes(moved, {readOnly: true});
  assert.equal((await vfs.stat(moved)).isReadOnly, true);
  await vfs.setAttributes(moved, {readOnly: false});
  assert.equal((await vfs.stat(moved)).isReadOnly, false);
  await assert.rejects(vfs.remove(folder), error => error instanceof VfsError);
  await vfs.remove(folder, {recursive: true});
  const result = await vfs.list(folder);
  assert.equal(result.error?.code, 'ENOENT');
  assert.deepEqual(result.entries, []);
  await assert.rejects(vfs.stat(moved), {code: 'ENOENT'});
  await assert.rejects(vfs.openReadStream(moved), {code: 'ENOENT'});
  assert.equal(await vfs.diskSpace(folder), undefined);
});

test('list and root enumeration honor AbortSignal and report usable roots', async t => {
  const {vfs, location} = await fixture(t);
  const reason = new Error('stop');
  const signal = AbortSignal.abort(reason);
  await assert.rejects(vfs.list(location, {signal}), error => error === reason);
  await assert.rejects(vfs.listRoots({signal}), error => error === reason);
  const controller = new AbortController();
  const listing = vfs.list(location, {signal: controller.signal});
  controller.abort(reason);
  await assert.rejects(listing, error => error === reason);
  const roots = await vfs.listRoots();
  assert.ok(roots.every(root => root.kind === 'drive'));
  assert.equal(new Set(roots.map(root => root.path)).size, roots.length);
  if (windows) {
    const drive = path.parse(location.path).root;
    assert.ok(roots.some(root => root.path.toLowerCase() === drive.toLowerCase()) || drive.startsWith('\\\\'));
  } else {
    assert.ok(roots.some(root => root.path === '/'));
    assert.ok(roots.some(root => root.path === homedir()));
  }
});

test('read streams use half-open byte ranges, including empty ranges and EOF', async t => {
  const {vfs, location} = await fixture(t);
  const file = vfs.join(location, 'ranges');
  const data = Buffer.from('한글\0abc');
  await fs.writeFile(file.path, data);
  for (const [options, expected] of [
    [{endExclusive: 1}, data.subarray(0, 1)],
    [{start: 1, endExclusive: 5}, data.subarray(1, 5)],
    [{start: 6}, data.subarray(6)],
    [{start: 6, endExclusive: 100}, data.subarray(6)],
    [{endExclusive: 0}, Buffer.alloc(0)],
    [{start: 2, endExclusive: 2}, Buffer.alloc(0)],
    [{start: data.length}, Buffer.alloc(0)],
    [{start: data.length + 30, endExclusive: data.length + 40}, Buffer.alloc(0)],
  ]) {
    assert.deepEqual(await buffer(await vfs.openReadStream(file, options)), expected);
  }
  for (const options of [{start: -1}, {start: 3, endExclusive: 2}, {endExclusive: 0.5}]) {
    await assert.rejects(vfs.openReadStream(file, options), {code: 'EINVAL'});
  }

  const empty = vfs.join(location, 'empty');
  await assert.rejects(vfs.openReadStream(empty, {endExclusive: 0}), {code: 'ENOENT'});
  await fs.writeFile(empty.path, '');
  assert.equal(await text(await vfs.openReadStream(empty, {endExclusive: 9})), '');
});

test('stat and streams honor cancellation before and after opening', async t => {
  const {vfs, location} = await fixture(t);
  const file = vfs.join(location, 'existing');
  const other = vfs.join(location, 'new');
  await fs.writeFile(file.path, 'preserve');
  const reason = new Error('stop');
  const signal = AbortSignal.abort(reason);
  await assert.rejects(vfs.stat(file, {signal}), error => error === reason);
  await assert.rejects(vfs.openReadStream(file, {signal}), error => error === reason);
  await assert.rejects(vfs.openWriteStream(file, {signal}), error => error === reason);
  await assert.rejects(vfs.openWriteStream(other, {exclusive: true, signal}), error => error === reason);
  assert.equal(await fs.readFile(file.path, 'utf8'), 'preserve');
  await assert.rejects(fs.stat(other.path), {code: 'ENOENT'});

  const metadata = new AbortController();
  const pending = vfs.stat(file, {signal: metadata.signal, includeDosHidden: false});
  metadata.abort(reason);
  await assert.rejects(pending, error => error === reason);

  const read = new AbortController();
  const reading = text(await vfs.openReadStream(file, {signal: read.signal}));
  read.abort(reason);
  await assert.rejects(reading, {code: 'ABORT_ERR', cause: reason});

  const write = new AbortController();
  const writing = finished(await vfs.openWriteStream(other, {exclusive: true, signal: write.signal}));
  write.abort(reason);
  await assert.rejects(writing, {code: 'ABORT_ERR', cause: reason});

  const duringOpen = new AbortController();
  const temp = vfs.join(location, 'owned-temp');
  const opening = vfs.openWriteStream(temp, {exclusive: true, signal: duringOpen.signal});
  duringOpen.abort(reason);
  await assert.rejects(finished(await opening), {code: 'ABORT_ERR', cause: reason});
  assert.equal((await fs.stat(temp.path)).size, 0);
});

test('exclusive streams preserve existing content and unsupported attributes fail before chmod', async t => {
  const {vfs, location} = await fixture(t);
  assert.equal(vfs.capabilities.rangeRead, true);
  assert.equal(vfs.capabilities.exclusiveCreate, true);
  assert.deepEqual(vfs.capabilities.attributeKeys, windows ? ['readOnly'] : ['mode', 'readOnly']);
  const file = vfs.join(location, 'exclusive');
  await pipeline(Readable.from(['original']), await vfs.openWriteStream(file, {mode: 0o600, exclusive: true}));
  await assert.rejects(vfs.openWriteStream(file, {exclusive: true}), {code: 'EEXIST'});
  assert.equal(await fs.readFile(file.path, 'utf8'), 'original');
  for (const key of ['hidden', 'archive', 'system']) {
    await assert.rejects(vfs.setAttributes(file, {readOnly: true, [key]: false}), {code: 'ENOTSUP'});
    assert.equal((await vfs.stat(file)).isReadOnly, false);
  }
});

test('root enumeration populates disk space only when requested', async t => {
  const {vfs} = await fixture(t);
  const capacity = {total: 200, free: 50};
  const diskSpace = t.mock.method(vfs, 'diskSpace', async () => capacity);
  const roots = await vfs.listRoots();
  assert.ok(roots.length > 0);
  assert.equal(diskSpace.mock.callCount(), roots.length);
  assert.ok(roots.every(root => root.diskSpace === capacity));
  const lightweight = await vfs.listRoots({includeDiskSpace: false});
  assert.equal(diskSpace.mock.callCount(), roots.length);
  assert.ok(lightweight.every(root => !Object.hasOwn(root, 'diskSpace')));
});

test('directory measurement counts bytes and directories, skips cycles, and honors cancellation', async t => {
  const {vfs, location} = await fixture(t);
  const folder = vfs.join(location, 'folder');
  await vfs.mkdir(folder);
  await fs.writeFile(vfs.join(folder, 'sample').path, 'hello');
  await fs.symlink(location.path, vfs.join(folder, 'cycle').path, 'junction');
  const snapshots = [];
  const measured = await measureDirectorySize(vfs, location, {onProgress: value => snapshots.push(value)});
  assert.deepEqual(measured, {bytes: 5, files: 1, directories: 2, errors: 0});
  assert.deepEqual(snapshots.at(-1), measured);
  const reason = new Error('stop measuring');
  const controller = new AbortController();
  await assert.rejects(measureDirectorySize(vfs, location, {
    signal: controller.signal,
    onProgress: () => controller.abort(reason),
  }), error => error === reason);
  const neverRead = {stat: () => assert.fail('Canceled measurement read metadata')};
  await assert.rejects(measureDirectorySize(neverRead, location, {signal: controller.signal}), error => error === reason);
  assert.deepEqual(await measureDirectorySize(vfs, vfs.join(location, 'missing')),
    {bytes: 0, files: 0, directories: 0, errors: 1});
});

test('directory copy streams nested data and rejects paths inside the source', async t => {
  const {vfs, location} = await fixture(t);
  const source = vfs.join(location, 'source');
  const folder = vfs.join(source, 'folder');
  const target = vfs.join(location, 'source-copy');
  const alias = vfs.join(location, 'alias');
  await vfs.mkdir(source);
  await vfs.mkdir(folder);
  const data = Buffer.from([0, 252, 253, 254, 255]);
  await fs.writeFile(vfs.join(folder, 'sample').path, data);
  await fs.symlink(source.path, alias.path, 'junction');

  for (const destination of [source, vfs.join(folder, 'child'), vfs.join(alias, 'child')]) {
    await assert.rejects(copyDirectory(vfs, source, destination), {code: 'EINVAL'});
    await assert.rejects(moveDirectory(vfs, source, destination), {code: 'EINVAL'});
  }
  const snapshots = [];
  const copied = await copyDirectory(vfs, source, target, {onProgress: value => snapshots.push(value)});
  assert.deepEqual(copied, {files: 1, directories: 2});
  assert.deepEqual(snapshots.at(-1), copied);
  assert.deepEqual(await fs.readFile(path.join(target.path, 'folder', 'sample')), data);
  await assert.rejects(copyDirectory(vfs, source, target), {code: 'EEXIST'});
  assert.deepEqual(await fs.readFile(path.join(target.path, 'folder', 'sample')), data);
});

test('directory move tries rename, falls back on EXDEV, and preserves source on failed copy', async t => {
  const {vfs, location} = await fixture(t);
  const source = vfs.join(location, 'source');
  const renamed = vfs.join(location, 'renamed');
  const target = vfs.join(location, 'target');
  await vfs.mkdir(source);
  await fs.writeFile(vfs.join(source, 'file').path, 'payload');
  await moveDirectory(vfs, source, renamed);
  await assert.rejects(fs.stat(source.path), {code: 'ENOENT'});
  let renameCode = 'EPERM';
  const rename = t.mock.method(vfs, 'rename', async () => { throw new VfsError(renameCode, 'rename failed'); });
  await assert.rejects(moveDirectory(vfs, renamed, target), {code: 'EPERM'});
  renameCode = 'EXDEV';

  const link = vfs.join(renamed, 'link');
  await fs.symlink(location.path, link.path, 'junction');
  await assert.rejects(moveDirectory(vfs, renamed, target), {code: 'ENOTSUP'});
  assert.ok((await fs.lstat(link.path)).isSymbolicLink());
  await assert.rejects(fs.stat(target.path), {code: 'ENOENT'});
  await fs.unlink(link.path);

  const controller = new AbortController();
  const reason = new Error('stop copying');
  await assert.rejects(moveDirectory(vfs, renamed, target, {
    signal: controller.signal,
    onProgress: ({files}) => { if (files) controller.abort(reason); },
  }), error => error === reason);
  assert.equal(await fs.readFile(path.join(renamed.path, 'file'), 'utf8'), 'payload');
  await assert.rejects(fs.stat(target.path), {code: 'ENOENT'});

  await moveDirectory(vfs, renamed, target);
  assert.equal(rename.mock.callCount(), 4);
  assert.equal(await fs.readFile(path.join(target.path, 'file'), 'utf8'), 'payload');
  await assert.rejects(fs.stat(renamed.path), {code: 'ENOENT'});
});
