import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {text} from 'node:stream/consumers';
import test from 'node:test';
import {LocalVfs} from '../../src/vfs/local-vfs.js';
import {enterArchive, VfsRegistry} from '../../src/vfs/registry.js';
import {VfsError} from '../../src/vfs/types.js';
import {localLocation} from '../../src/vfs/uri.js';

async function fixture(t) {
  const root = localLocation(await fs.mkdtemp(path.join(tmpdir(), 'mdir-publish-')));
  t.after(() => fs.rm(root.path, {recursive: true, force: true}));
  const vfs = new LocalVfs();
  const target = vfs.join(root, 'target');
  const temp = vfs.join(root, 'first.tmp');
  await fs.writeFile(temp.path, 'complete');
  return {root, vfs, target, temp};
}

test('exclusive publication preserves an existing file and gives one contender the final name', async t => {
  const {vfs, root, target, temp} = await fixture(t);
  assert.equal(vfs.capabilities.safePublish, true);
  await fs.writeFile(target.path, 'existing');
  await assert.rejects(vfs.publishFile(temp, target, {replace: false}), {code: 'EEXIST'});
  await assert.rejects(vfs.publishFile(temp, target, {replace: true, expectedTarget: null}), {code: 'EEXIST'});
  assert.equal(await fs.readFile(target.path, 'utf8'), 'existing');
  assert.equal(await fs.readFile(temp.path, 'utf8'), 'complete');
  await fs.unlink(target.path);

  const other = vfs.join(root, 'second.tmp');
  await fs.writeFile(other.path, 'other');
  const candidates = [temp, other];
  const results = await Promise.allSettled(candidates.map(file => vfs.publishFile(file, target)));
  const winner = results.findIndex(result => result.status === 'fulfilled');
  assert.notEqual(winner, -1);
  assert.equal(results[winner].value, undefined);
  const loser = 1 - winner;
  assert.equal(results[loser].status, 'rejected');
  assert.equal(results[loser].reason.code, 'EEXIST');
  const contents = ['complete', 'other'];
  assert.equal(await fs.readFile(target.path, 'utf8'), contents[winner]);
  assert.equal(await fs.readFile(candidates[loser].path, 'utf8'), contents[loser]);
  await assert.rejects(fs.lstat(candidates[winner].path), {code: 'ENOENT'});
});

test('replacement checks identity and metadata and retains both paths when the target changes', async t => {
  const {vfs, root, target, temp} = await fixture(t);
  await fs.writeFile(target.path, 'old');
  const expectedTarget = await vfs.stat(target);
  await fs.writeFile(target.path, 'modified');
  await assert.rejects(vfs.publishFile(temp, target, {replace: true, expectedTarget}), {code: 'ESTALE'});
  assert.equal(await fs.readFile(target.path, 'utf8'), 'modified');
  assert.equal(await fs.readFile(temp.path, 'utf8'), 'complete');

  const previous = vfs.join(root, 'previous');
  const snapshot = await vfs.stat(target);
  await fs.rename(target.path, previous.path);
  await assert.rejects(vfs.publishFile(temp, target, {replace: true, expectedTarget: snapshot}), {code: 'ESTALE'});
  await fs.writeFile(target.path, 'outsider');
  assert.notEqual((await vfs.stat(target)).identity, snapshot.identity);
  await assert.rejects(vfs.publishFile(temp, target, {replace: true, expectedTarget: snapshot}), {code: 'ESTALE'});
  assert.equal(await fs.readFile(target.path, 'utf8'), 'outsider');
  assert.equal(await fs.readFile(temp.path, 'utf8'), 'complete');

  await vfs.publishFile(temp, target, {replace: true, expectedTarget: await vfs.stat(target)});
  await assert.rejects(fs.lstat(temp.path), {code: 'ENOENT'});
  assert.equal(await fs.readFile(target.path, 'utf8'), 'complete');
  assert.equal(await fs.readFile(previous.path, 'utf8'), 'modified');
});

test('replacement serializes publishers and preserves hard-link aliases and cancelled results', async t => {
  const {vfs, root, target, temp} = await fixture(t);
  await fs.link(temp.path, target.path);
  const expectedTarget = await vfs.stat(target);
  assert.equal(expectedTarget.identity, (await vfs.stat(temp)).identity);
  await assert.rejects(vfs.publishFile(temp, target, {replace: true, expectedTarget}), {code: 'EINVAL'});
  await fs.unlink(target.path);
  await fs.writeFile(target.path, 'old');

  const reason = new Error('cancel publication');
  const signal = AbortSignal.abort(reason);
  await assert.rejects(vfs.publishFile(temp, target, {signal}), error => error === reason);
  assert.equal(await fs.readFile(temp.path, 'utf8'), 'complete');
  assert.equal(await fs.readFile(target.path, 'utf8'), 'old');

  const other = vfs.join(root, 'second.tmp');
  await fs.writeFile(other.path, 'other');
  const approval = await vfs.stat(target);
  const candidates = [temp, other];
  const outcomes = await Promise.allSettled([
    vfs.publishFile(temp, target, {replace: true, expectedTarget: approval}),
    new LocalVfs().publishFile(other, target, {replace: true, expectedTarget: approval}),
  ]);
  const winner = outcomes.findIndex(result => result.status === 'fulfilled');
  assert.notEqual(winner, -1);
  const loser = 1 - winner;
  assert.equal(outcomes[loser].status, 'rejected');
  assert.equal(outcomes[loser].reason.code, 'ESTALE');
  const contents = ['complete', 'other'];
  assert.equal(await fs.readFile(target.path, 'utf8'), contents[winner]);
  assert.equal(await fs.readFile(candidates[loser].path, 'utf8'), contents[loser]);
  await assert.rejects(fs.lstat(candidates[winner].path), {code: 'ENOENT'});
});

test('publication reports unavailable atomic creation and post-commit cleanup separately', async t => {
  const {vfs, target, temp} = await fixture(t);
  const link = t.mock.method(fs, 'link', async () => {
    throw Object.assign(new Error('hard links unsupported'), {code: 'EOPNOTSUPP'});
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(vfs.publishFile(temp, target), {code: 'ENOTSUP'});
    assert.equal(await fs.readFile(temp.path, 'utf8'), 'complete');
    await assert.rejects(fs.lstat(target.path), {code: 'ENOENT'});
  } finally {
    link.mock.restore();
    syncBuiltinESMExports();
  }

  const unlink = t.mock.method(fs, 'unlink', async () => {
    throw Object.assign(new Error('cannot remove temporary name'), {code: 'EACCES'});
  });
  syncBuiltinESMExports();
  try {
    const result = await vfs.publishFile(temp, target);
    assert.equal(result.cleanupError.code, 'EACCES');
    assert.equal(result.cleanupError.path, temp.path);
    assert.equal(await fs.readFile(target.path, 'utf8'), 'complete');
    assert.equal(await fs.readFile(temp.path, 'utf8'), 'complete');
  } finally {
    unlink.mock.restore();
    syncBuiltinESMExports();
  }
});

test('registry supports legacy archive and SFTP providers with optional Phase 4 capabilities', async () => {
  /** @type {import('../../src/vfs/types.js').VfsProvider} */
  const archive = {
    scheme: 'archive',
    capabilities: {read: true, write: false, mkdir: false, rename: false, chmod: false, watch: false, shell: false},
    async list() { return {entries: []}; },
    async stat(loc) {
      return {
        name: path.posix.basename(loc.path), path: loc.path, kind: 'file', size: 7, mtimeMs: 0,
        isHidden: false, isExecutable: false, isReadOnly: true,
      };
    },
    async openReadStream() { return Readable.from(['archive']); },
    async openWriteStream() { throw new VfsError('ENOTSUP', 'Read-only archive'); },
    async mkdir() { throw new VfsError('ENOTSUP', 'Read-only archive'); },
    async remove() { throw new VfsError('ENOTSUP', 'Read-only archive'); },
    async rename() { throw new VfsError('ENOTSUP', 'Read-only archive'); },
    parent(loc) { return loc.path === '/' ? null : {...loc, path: path.posix.dirname(loc.path)}; },
    join(loc, name) { return {...loc, path: path.posix.join(loc.path, name)}; },
  };
  const registry = new VfsRegistry().register(archive);
  const home = localLocation(tmpdir());
  const archiveRoot = enterArchive('docs.zip', home);
  const entry = archive.join(archiveRoot, 'doc');
  assert.equal(registry.get(archiveRoot.scheme), archive);
  assert.equal(registry.parent(archiveRoot), home);
  assert.deepEqual(registry.parent(entry), archiveRoot);
  assert.equal((await archive.stat(entry, {includeDosHidden: false})).size, 7);
  assert.equal(await text(await archive.openReadStream(entry)), 'archive');
  assert.equal(archive.capabilities.rangeRead, undefined);
  assert.equal(archive.publishFile, undefined);
  assert.throws(() => registry.get('sftp'), {code: 'ENOTSUP'});

  /** @type {import('../../src/vfs/types.js').VfsProvider} */
  const sftp = {
    ...archive,
    scheme: 'sftp',
    capabilities: {...archive.capabilities, safePublish: false},
    async publishFile() { throw new VfsError('ENOTSUP', 'Server cannot publish safely'); },
  };
  registry.register(sftp);
  const remote = {scheme: 'sftp', rootId: 'test', path: '/'};
  const provider = registry.get(remote.scheme);
  assert.equal(provider, sftp);
  assert.equal(provider.capabilities.safePublish, false);
  await assert.rejects(provider.publishFile(provider.join(remote, 'temp'), provider.join(remote, 'target')),
    {code: 'ENOTSUP'});
});
