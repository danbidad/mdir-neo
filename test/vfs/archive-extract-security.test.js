import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import test from 'node:test';
import {extractArchive} from '../../src/vfs/archive-extract.js';
import {ArchiveVfs} from '../../src/vfs/archive-vfs.js';
import {LocalVfs} from '../../src/vfs/local-vfs.js';
import {VfsRegistry} from '../../src/vfs/registry.js';
import {localLocation} from '../../src/vfs/uri.js';
import {tarEnd, tarRecord} from '../helpers/archive-tar-fixtures.js';
import {makeZip, nameZip} from '../helpers/archive-zip-fixtures.js';

const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';

async function setup(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'mdir-extract-sec-'));
  const cacheRoot = path.join(root, 'cache');
  await fs.mkdir(cacheRoot);
  const local = new LocalVfs();
  const registry = new VfsRegistry().register(local);
  const archives = new ArchiveVfs(registry, {tempRoot: cacheRoot});
  registry.register(archives);

  t.after(async () => {
    try {
      assert.deepEqual(await archives.close(), {cleanupErrors: []});
      assert.deepEqual(await fs.readdir(cacheRoot), []);
    } finally {
      await fs.rm(root, {recursive: true, force: true});
    }
  });

  const loc = (...parts) => localLocation(path.join(root, ...parts));
  const writeFileAt = async (rel, data) => {
    const target = loc(rel);
    await fs.mkdir(path.dirname(target.path), {recursive: true});
    await fs.writeFile(target.path, data);
    return target;
  };
  const noTempFiles = async dir => {
    const entries = await fs.readdir(dir, {withFileTypes: true});
    for (const entry of entries) {
      assert.ok(!entry.name.startsWith('.mdir-'), `Unexpected temp file: ${entry.name}`);
      if (entry.isDirectory()) await noTempFiles(path.join(dir, entry.name));
    }
  };

  return {root, local, registry, archives, loc, writeFileAt, noTempFiles};
}

test('rejects dangerous archive paths and link entries in crafted ZIP and TAR archives', async t => {
  const {registry, loc, writeFileAt} = await setup(t);
  const sentinel = await writeFileAt('outside.txt', 'keep-me');

  const dangerousNames = [
    '../outside.txt',
    'sub/../../outside.txt',
    '/absolute.txt',
    'C:/drive.txt',
    'C:rel-drive.txt',
    'win\\backslash.txt',
    'ads.txt:hidden',
    'CON.txt',
    'NUL',
    'COM1.log',
    'trailing-dot.',
    'trailing-space ',
  ];

  for (const [index, rawName] of dangerousNames.entries()) {
    await t.test(`tar:${rawName}`, async () => {
      const tarBytes = Buffer.concat([tarRecord(rawName, {data: 'evil'}), tarEnd]);
      const archiveLoc = await writeFileAt(`bad-tar-${index}.tar`, tarBytes);
      const dest = loc(`dest-tar-${index}`);
      await fs.mkdir(dest.path);

      const result = await extractArchive(registry, {
        operation: 'archive-extract',
        items: [{source: archiveLoc}],
        destination: dest,
      });

      assert.equal(result.status, 'failed');
      assert.equal(result.completed.length, 0);
      assert.equal(result.failed.length, 1);
      assert.equal(result.failed[0].error.code, 'EINVAL');
      assert.deepEqual(await fs.readdir(dest.path), []);
      assert.equal(await fs.readFile(sentinel.path, 'utf8'), 'keep-me');
    });

    await t.test(`zip:${rawName}`, async () => {
      const zipBytes = await nameZip(Buffer.from(rawName, 'utf8'), {utf8: true});
      const archiveLoc = await writeFileAt(`bad-zip-${index}.zip`, zipBytes);
      const dest = loc(`dest-zip-${index}`);
      await fs.mkdir(dest.path);

      const result = await extractArchive(registry, {
        operation: 'archive-extract',
        items: [{source: archiveLoc}],
        destination: dest,
      });

      assert.equal(result.status, 'failed');
      assert.equal(result.completed.length, 0);
      assert.equal(result.failed.length, 1);
      assert.ok(['EINVAL', 'EBADMSG'].includes(result.failed[0].error.code));
      assert.deepEqual(await fs.readdir(dest.path), []);
      assert.equal(await fs.readFile(sentinel.path, 'utf8'), 'keep-me');
    });
  }

  // Symlink and hardlink entries inside TAR are rejected
  for (const [label, type] of [['symlink', '2'], ['hardlink', '1'], ['char-device', '3']]) {
    await t.test(`tar-special:${label}`, async () => {
      const tarBytes = Buffer.concat([tarRecord('evil', {type, linkName: '../outside.txt'}), tarEnd]);
      const archiveLoc = await writeFileAt(`bad-special-${label}.tar`, tarBytes);
      const dest = loc(`dest-special-${label}`);
      await fs.mkdir(dest.path);

      const result = await extractArchive(registry, {
        operation: 'archive-extract',
        items: [{source: archiveLoc}],
        destination: dest,
      });

      assert.equal(result.status, 'failed');
      assert.equal(result.failed[0].error.code, 'ENOTSUP');
      assert.deepEqual(await fs.readdir(dest.path), []);
    });
  }
});

test('independently rejects dangerous paths and symlinks even from a malicious mock archive provider', async t => {
  const {loc, writeFileAt} = await setup(t);
  const outsideFile = await writeFileAt('outside-mock.txt', 'untouched');
  const dest = loc('mock-dest');
  await fs.mkdir(dest.path);

  const mockEntries = [
    {path: '/../outside-mock.txt', name: 'outside-mock.txt', kind: 'file', size: 4, mtimeMs: 1000},
    {path: '/C:ads.txt', name: 'C:ads.txt', kind: 'file', size: 4, mtimeMs: 1000},
    {path: '/dir\\evil.txt', name: 'dir\\evil.txt', kind: 'file', size: 4, mtimeMs: 1000},
    {path: '/CON.txt', name: 'CON.txt', kind: 'file', size: 4, mtimeMs: 1000},
    {path: '/link.txt', name: 'link.txt', kind: 'symlink', size: 0, mtimeMs: 1000, linkTarget: '../outside-mock.txt'},
  ];

  const root = {scheme: 'archive', rootId: 'mock', path: '/', parentLocation: dest};
  const mockProvider = {
    scheme: 'archive',
    capabilities: {read: true},
    getMount: () => ({root, source: localLocation(path.join(dest.path, 'mock.zip'))}),
    async list() { return {entries: mockEntries}; },
    async stat(location) {
      return mockEntries.find(e => e.path === location.path) ?? {path: location.path, name: 'x', kind: 'file', size: 4, mtimeMs: 1000};
    },
    async openReadStream() { return Readable.from([Buffer.from('evil')], {objectMode: false}); },
    parent: () => null,
    join: (location, segment) => ({...location, path: `${location.path === '/' ? '' : location.path}/${segment}`}),
  };
  const registry = new VfsRegistry().register(new LocalVfs()).register(mockProvider);

  const result = await extractArchive(registry, {
    operation: 'archive-extract',
    archive: root,
    all: true,
    items: [],
    destination: dest,
  });

  assert.equal(result.status, 'failed');
  assert.equal(result.completed.length, 0);
  assert.equal(result.failed.length, mockEntries.length);
  assert.deepEqual(await fs.readdir(dest.path), []);
  assert.equal(await fs.readFile(outsideFile.path, 'utf8'), 'untouched');
});

test('rejects symlink/junction destination root, ancestor, and parent directory without touching outside', async t => {
  const {archives, registry, loc, writeFileAt} = await setup(t);
  const outside = loc('outside-dir');
  await fs.mkdir(outside.path);
  await writeFileAt('outside-dir/secret.txt', 'secret');
  const archiveLoc = await writeFileAt('payload.zip', await makeZip([
    {path: 'sub/pwn.txt', data: Buffer.from('owned')},
    {path: 'secret.txt', data: Buffer.from('overwritten')},
  ]));

  // Case A: destination root itself is a junction/symlink
  const linkRoot = loc('link-root');
  await fs.symlink(outside.path, linkRoot.path, dirLinkType);
  const resRoot = await extractArchive(registry, {
    operation: 'archive-extract',
    items: [{source: archiveLoc}],
    destination: linkRoot,
    onConflict: async () => ({resolution: 'overwrite_all'}),
  });
  assert.equal(resRoot.status, 'failed');
  assert.equal(resRoot.failed[0].error.code, 'ELOOP');
  assert.equal(await fs.readFile(path.join(outside.path, 'secret.txt'), 'utf8'), 'secret');
  await assert.rejects(fs.lstat(path.join(outside.path, 'sub')), {code: 'ENOENT'});

  // Case B: ancestor of a non-existent destination root is a junction/symlink
  const resAncestor = await extractArchive(registry, {
    operation: 'archive-extract',
    items: [{source: archiveLoc}],
    destination: loc('link-root', 'new-nested'),
  });
  assert.equal(resAncestor.status, 'failed');
  assert.equal(resAncestor.failed[0].error.code, 'ELOOP');
  await assert.rejects(fs.lstat(path.join(outside.path, 'new-nested')), {code: 'ENOENT'});

  // Case C: parent subdirectory inside destination is a junction/symlink (tree + flat mode)
  const safeDest = loc('safe-dest');
  await fs.mkdir(safeDest.path);
  await fs.symlink(outside.path, path.join(safeDest.path, 'sub'), dirLinkType);

  const mount = await archives.mount(archiveLoc);
  const resParentFlat = await extractArchive(registry, {
    operation: 'archive-extract',
    archive: mount.root,
    flat: true,
    items: [{source: {...mount.root, path: '/sub/pwn.txt'}}],
    destination: safeDest,
    onConflict: async () => ({resolution: 'overwrite_all'}),
  });
  assert.equal(resParentFlat.status, 'failed');
  assert.equal(resParentFlat.failed[0].error.code, 'ELOOP');
  await assert.rejects(fs.lstat(path.join(outside.path, 'pwn.txt')), {code: 'ENOENT'});

  const resParentTree = await extractArchive(registry, {
    operation: 'archive-extract',
    archive: mount.root,
    items: [{source: {...mount.root, path: '/sub'}}],
    destination: safeDest,
    onConfirm: async () => true,
    onConflict: async () => ({resolution: 'overwrite_all'}),
  });
  assert.equal(resParentTree.status, 'failed');
  assert.equal(resParentTree.failed[0].error.code, 'ELOOP');
  await assert.rejects(fs.lstat(path.join(outside.path, 'pwn.txt')), {code: 'ENOENT'});

  // Case D: sibling directory sharing string prefix (e.g. out vs out-sibling) is NOT treated as contained
  const prefixDest = loc('prefix-out');
  const prefixSibling = loc('prefix-out-sibling');
  await fs.mkdir(prefixDest.path);
  await fs.mkdir(prefixSibling.path);
  await fs.symlink(prefixSibling.path, path.join(prefixDest.path, 'sub'), dirLinkType);
  const resPrefix = await extractArchive(registry, {
    operation: 'archive-extract',
    archive: mount.root,
    flat: true,
    items: [{source: {...mount.root, path: '/sub/pwn.txt'}}],
    destination: prefixDest,
  });
  assert.equal(resPrefix.status, 'failed');
  assert.equal(resPrefix.failed[0].error.code, 'ELOOP');
  await assert.rejects(fs.lstat(path.join(prefixSibling.path, 'pwn.txt')), {code: 'ENOENT'});
});

test('rejects overwriting an existing link target regardless of overwrite choice', async t => {
  const {registry, loc, writeFileAt, noTempFiles} = await setup(t);
  const outside = loc('outside-target');
  await fs.mkdir(outside.path);
  await writeFileAt('outside-target/keep.txt', 'keep');

  const dest = loc('dest-existing-link');
  await fs.mkdir(dest.path);
  const linkTarget = path.join(dest.path, 'victim');
  await fs.symlink(outside.path, linkTarget, dirLinkType);

  const archiveLoc = await writeFileAt('overwrite-link.zip', await makeZip([
    {path: 'victim', data: Buffer.from('replacement')},
  ]));

  let conflictCalled = false;
  const result = await extractArchive(registry, {
    operation: 'archive-extract',
    items: [{source: archiveLoc}],
    destination: dest,
    onConflict: async () => {
      conflictCalled = true;
      return {resolution: 'overwrite_all'};
    },
  });

  assert.equal(result.status, 'failed');
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].error.code, 'ELOOP');
  assert.equal(conflictCalled, false);
  assert.ok((await fs.lstat(linkTarget)).isSymbolicLink());
  assert.equal(await fs.readFile(path.join(outside.path, 'keep.txt'), 'utf8'), 'keep');
  await noTempFiles(dest.path);
});

test('re-verifies parent before publishFile and blocks mid-transfer symlink swap', async t => {
  const {registry, loc, writeFileAt, noTempFiles} = await setup(t);
  const outside = loc('toctou-outside');
  await fs.mkdir(outside.path);
  const dest = loc('toctou-dest');
  const subDir = path.join(dest.path, 'sub');
  await fs.mkdir(subDir, {recursive: true});

  const archiveLoc = await writeFileAt('toctou.zip', await makeZip([
    {path: 'sub/data.bin', data: Buffer.alloc(128 * 1024, 0x42)},
  ]));

  let swapped = false;
  const localProvider = registry.get('local');
  const origPublish = localProvider.publishFile.bind(localProvider);
  let publishCalled = false;
  localProvider.publishFile = async (...args) => {
    publishCalled = true;
    return origPublish(...args);
  };

  // Swap destination root's sibling check by swapping sub after temp write starts
  const origOpenWrite = localProvider.openWriteStream.bind(localProvider);
  localProvider.openWriteStream = async (location, options) => {
    const stream = await origOpenWrite(location, options);
    const origEnd = stream.end.bind(stream);
    stream.end = (...args) => {
      if (!swapped && location.path.includes('.mdir-')) {
        swapped = true;
        // Replace sibling target name with a junction right before publish
        const targetLink = path.join(subDir, 'data.bin');
        return void fs.symlink(outside.path, targetLink, dirLinkType)
          .then(() => origEnd(...args));
      }
      return origEnd(...args);
    };
    return stream;
  };

  const result = await extractArchive(registry, {
    operation: 'archive-extract',
    items: [{source: archiveLoc}],
    destination: dest,
    onConfirm: async () => true,
    onConflict: async () => ({resolution: 'overwrite_all'}),
  });

  assert.equal(swapped, true);
  assert.equal(publishCalled, false);
  assert.equal(result.status, 'failed');
  assert.ok(['ELOOP', 'ESTALE'].includes(result.failed[0].error.code));
  assert.ok((await fs.lstat(path.join(subDir, 'data.bin'))).isSymbolicLink());
  assert.deepEqual(await fs.readdir(outside.path), []);
  await noTempFiles(dest.path);
});

test('enforces safe restricted permissions (0600 files, 0700 dirs) and never restores setuid/setgid/exec bits', async t => {
  const {local, registry, loc, writeFileAt} = await setup(t);

  // Craft a TAR containing a file with mode 0o4755 (setuid + rwxr-xr-x) and dir with mode 0o2777
  const fileRec = tarRecord('script.sh', {data: '#!/bin/sh\necho hi\n'});
  fileRec.write('0004755\0', 100);
  // Recalculate checksum
  fileRec.fill(32, 148, 156);
  const fileSum = fileRec.subarray(0, 512).reduce((a, b) => a + b, 0);
  fileRec.write(`${fileSum.toString(8).padStart(6, '0')}\0 `, 148);

  const dirRec = tarRecord('restricted/', {type: '5'});
  dirRec.write('0002777\0', 100);
  dirRec.fill(32, 148, 156);
  const dirSum = dirRec.subarray(0, 512).reduce((a, b) => a + b, 0);
  dirRec.write(`${dirSum.toString(8).padStart(6, '0')}\0 `, 148);

  const archiveLoc = await writeFileAt('perms.tar', Buffer.concat([dirRec, fileRec, tarEnd]));
  const dest = loc('perms-out');

  const observedWriteModes = [];
  const origOpenWrite = local.openWriteStream.bind(local);
  local.openWriteStream = async (location, options) => {
    observedWriteModes.push(options?.mode);
    return origOpenWrite(location, options);
  };

  const result = await extractArchive(registry, {
    operation: 'archive-extract',
    items: [{source: archiveLoc}],
    destination: dest,
  });

  assert.equal(result.status, 'completed');
  assert.deepEqual(observedWriteModes, [0o600]);

  if (process.platform !== 'win32') {
    const fileStat = await fs.lstat(path.join(dest.path, 'script.sh'));
    const dirStat = await fs.lstat(path.join(dest.path, 'restricted'));
    assert.equal(fileStat.mode & 0o7777, 0o600);
    assert.equal(dirStat.mode & 0o7777, 0o700);
  }
});
