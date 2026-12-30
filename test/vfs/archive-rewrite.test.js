import assert from 'node:assert/strict';
import {link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, posix} from 'node:path';
import {text} from 'node:stream/consumers';
import test from 'node:test';
import {rewriteArchive} from '../../src/vfs/archive-rewrite.js';
import {ArchiveVfs} from '../../src/vfs/archive-vfs.js';
import {LocalVfs} from '../../src/vfs/local-vfs.js';
import {VfsRegistry} from '../../src/vfs/registry.js';
import {localLocation} from '../../src/vfs/uri.js';
import {makeZip} from '../helpers/archive-zip-fixtures.js';

async function fixture(t, host = new LocalVfs()) {
  const directory = await mkdtemp(join(tmpdir(), 'mdir-rewrite-'));
  const cache = join(directory, 'cache');
  await mkdir(cache);
  const registry = new VfsRegistry().register(host);
  const archives = new ArchiveVfs(registry, {tempRoot: cache});
  registry.register(archives);
  const location = name => localLocation(join(directory, name));
  const run = (operation, archive, sources, options) => rewriteArchive(registry, {
    operation, archive, items: sources.map(source => ({source})), ...options,
  });
  t.after(async () => {
    try {
      assert.deepEqual(await archives.close(), {cleanupErrors: []});
      assert.deepEqual(await readdir(cache), []);
      assert.deepEqual((await readdir(directory)).filter(name => name.startsWith('.mdir-')), []);
    } finally {
      await rm(directory, {recursive: true, force: true});
    }
  });
  return {
    host, registry, archives, location, run,
    async file(name, data) {
      const target = location(name);
      await writeFile(target.path, data);
      return target;
    },
    async contents(root, path) {
      return text(await archives.openReadStream({...root, path}));
    },
  };
}

function assertCompleted(result) {
  assert.equal(result.status, 'completed', JSON.stringify(result.failed.map(({error}) => error.message)));
  assert.equal(result.published, true);
}

for (const [extension, format] of [['zip', 'zip'], ['tar', 'tar'], ['tar.gz', 'tar.gz'], ['tgz', 'tar.gz']]) {
  test(`${extension} supports create, add, replace, recursive delete and a valid empty archive`, async t => {
    const {archives, file, location, run, contents} = await fixture(t);
    const host = location(`work.${extension}`);
    const directory = location('tree');
    await mkdir(join(directory.path, 'empty'), {recursive: true});
    await file('tree/original.txt', 'before');
    assertCompleted(await run('archive-add', host, [directory]));
    const first = await archives.mount(host);
    assert.equal(first.format, format);
    assert.equal(await contents(first.root, '/tree/original.txt'), 'before');
    assert.deepEqual((await archives.list({...first.root, path: '/tree/empty'})).entries, []);

    const extra = await file('extra.txt', 'extra');
    assertCompleted(await run('archive-add', first.root, [extra], {internalPath: '/tree'}));
    assert.equal(archives.getMount(first.root), undefined);
    const second = await archives.mount(host);
    assert.equal(await contents(second.root, '/tree/extra.txt'), 'extra');
    await writeFile(extra.path, 'replacement');
    const conflict = [];
    assertCompleted(await run('archive-add', second.root, [extra], {
      internalPath: '/tree',
      onConflict(request) {
        conflict.push(request.item.target.path);
        return {resolution: 'overwrite'};
      },
    }));
    assert.deepEqual(conflict, ['/tree/extra.txt']);
    const third = await archives.mount(host);
    assert.equal(await contents(third.root, '/tree/extra.txt'), 'replacement');
    assert.equal(await contents(third.root, '/tree/original.txt'), 'before');

    const folder = {...third.root, path: '/tree'};
    const selected = [{...third.root, path: '/tree/extra.txt'}, folder, folder];
    const declined = await run('archive-delete', third.root, selected, {
      onConfirm: ({kind}) => kind === 'delete',
    });
    assert.equal(declined.published, false);
    assert.equal(declined.skipped.length, 3);
    const prompts = [];
    assertCompleted(await run('archive-delete', third.root, selected, {
      onConfirm({kind, files, directories, bytes}) {
        prompts.push({kind, files, directories, bytes});
        return true;
      },
    }));
    assert.deepEqual(prompts, [
      {kind: 'delete', files: 2, directories: 2, bytes: 17},
      {kind: 'recursiveDelete', files: 2, directories: 1, bytes: 17},
    ]);
    const empty = await archives.mount(host);
    assert.equal(empty.format, format);
    assert.equal(empty.entryCount, 0);
    assert.deepEqual((await archives.list(empty.root)).entries, []);
  });
}

test('default extension, default conflict skip, explicit rename and format mismatch', async t => {
  const {archives, file, location, run, contents} = await fixture(t);
  const extensionless = location('work');
  const source = await file('item', 'before');
  const first = await run('archive-add', extensionless, [source]);
  assertCompleted(first);
  assert.equal(first.archive.path, location('work.zip').path);
  await writeFile(source.path, 'after');
  const skipped = await run('archive-add', first.archive, [source]);
  assert.equal(skipped.published, false);
  assert.equal(skipped.skipped.length, 1);
  assertCompleted(await run('archive-add', first.archive, [source], {
    onConflict: () => ({resolution: 'rename', name: 'renamed'}),
  }));
  const mount = await archives.mount(first.archive);
  assert.equal(await contents(mount.root, '/item'), 'before');
  assert.equal(await contents(mount.root, '/renamed'), 'after');

  const bytes = await readFile(first.archive.path);
  const mismatch = await file('mismatch.tar', bytes);
  const result = await run('archive-add', mismatch, [source]);
  assert.equal(result.failed[0].error.code, 'ENOTSUP');
  assert.deepEqual(await readFile(mismatch.path), bytes);
});

test('cancellation, writer failure and provider publication failure preserve the existing archive', async t => {
  const {file, run, host} = await fixture(t);
  const before = await makeZip([{path: 'original', data: Buffer.from('original')}]);
  const archive = await file('work.zip', before);
  const source = await file('new', 'new file');
  const cancel = new AbortController();
  const cancelled = await run('archive-add', archive, [source], {
    signal: cancel.signal,
    onProgress: ({phase}) => { if (phase === 'transfer') cancel.abort(); },
  });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.published, false);
  assert.deepEqual(await readFile(archive.path), before);
  const read = host.openReadStream.bind(host);
  host.openReadStream = async (location, options) => {
    if (location.path === source.path) throw Object.assign(new Error('read failed'), {code: 'EIO'});
    return read(location, options);
  };
  const failed = await run('archive-add', archive, [source]);
  assert.equal(failed.failed[0].error.code, 'EIO');
  assert.equal(failed.published, false);
  assert.deepEqual(await readFile(archive.path), before);

  host.openReadStream = read;
  host.publishFile = async () => { throw Object.assign(new Error('publish failed'), {code: 'EIO'}); };
  const rejected = await run('archive-add', archive, [source]);
  assert.equal(rejected.failed[0].error.code, 'EIO');
  assert.equal(rejected.published, false);
  assert.deepEqual(await readFile(archive.path), before);
  assert.equal(await readFile(source.path, 'utf8'), 'new file');
});

test('external replacement during conflict resolution keeps the new host bytes', async t => {
  const {file, run} = await fixture(t);
  const archive = await file('work.zip', await makeZip([{path: 'item'}]));
  const source = await file('item', 'new file');
  const external = await makeZip([{path: 'external', data: Buffer.from('external')}]);
  const result = await run('archive-add', archive, [source], {
    async onConflict() {
      await writeFile(archive.path, external);
      return {resolution: 'overwrite'};
    },
  });
  assert.equal(result.failed[0].error.code, 'ESTALE');
  assert.equal(result.published, false);
  assert.deepEqual(await readFile(archive.path), external);
});

test('self, hardlink alias, destinations within a source, symbolic links and special modes are excluded', async t => {
  const {file, location, run, host} = await fixture(t);
  const before = await makeZip([{path: 'before'}]);
  const archive = await file('work.zip', before);
  const self = await run('archive-add', archive, [archive]);
  assert.equal(self.skipped.length, 1);
  const alias = location('alias.zip');
  await link(archive.path, alias.path);
  assert.equal((await run('archive-add', archive, [alias])).skipped.length, 1);
  await mkdir(location('source').path);
  const nested = await run('archive-add', location('source/out.zip'), [location('source')]);
  assert.equal(nested.failed[0].error.code, 'EINVAL');

  const junction = location('junction');
  await symlink(location('source').path, junction.path, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal((await run('archive-add', archive, [junction])).failed[0].error.code, 'ENOTSUP');
  const child = await file('source/file', 'file');
  assert.equal((await run('archive-add', archive, [location('junction/file')])).failed[0].error.code, 'ENOTSUP');
  const stat = host.stat.bind(host);
  host.stat = async (target, options) => {
    const entry = await stat(target, options);
    return target.path === child.path ? {...entry, mode: 0o010644} : entry;
  };
  assert.equal((await run('archive-add', archive, [child])).failed[0].error.code, 'ENOTSUP');
  assert.deepEqual(await readFile(archive.path), before);
});

test('root and exit items cannot be deleted', async t => {
  const {archives, file, registry} = await fixture(t);
  const bytes = await makeZip([{path: 'member'}]);
  const archive = await file('work.zip', bytes);
  const {root} = await archives.mount(archive);
  const result = await rewriteArchive(registry, {
    operation: 'archive-delete', archive: root,
    items: [{source: root}, {source: {...root, path: '/member'}, entry: {kind: 'exit'}}],
    onConfirm: () => assert.fail('invalid targets must never be presented for deletion'),
  });
  assert.deepEqual(result.failed.map(({error}) => error.code), ['EPERM', 'EPERM']);
  assert.deepEqual(await readFile(archive.path), bytes);
});

test('deleting the only stored entry leaves a valid empty ZIP even under an implicit directory', async t => {
  const {archives, file, run} = await fixture(t);
  const archive = await file('work.zip', await makeZip([{path: 'implicit/last'}]));
  const {root} = await archives.mount(archive);
  assertCompleted(await run('archive-delete', root, [{...root, path: '/implicit/last'}], {onConfirm: () => true}));
  const empty = await archives.mount(archive);
  assert.equal(empty.entryCount, 0);
  assert.deepEqual((await archives.list(empty.root)).entries, []);
});

test('a ZIP comment needs explicit confirmation and CRC-corrupt removed data prevents rewriting', async t => {
  const {archives, file, run} = await fixture(t);
  const data = Buffer.from('UNIQUE_DATA');
  const before = await makeZip([{path: 'item', data, compress: false}], {comment: 'preserve me'});
  const archive = await file('work.zip', before);
  const source = await file('other', 'new source');
  const denied = await run('archive-add', archive, [source]);
  assert.equal(denied.failed[0].error.code, 'ENOTSUP');
  assert.deepEqual(await readFile(archive.path), before);
  assertCompleted(await run('archive-add', archive, [source], {
    onConfirm({kind, features}) {
      assert.equal(kind, 'archiveMetadataLoss');
      assert.deepEqual(features, ['zipComment']);
      return true;
    },
  }));

  const corrupt = Buffer.from(before);
  corrupt[corrupt.indexOf(data)] ^= 1;
  const broken = await file('broken.zip', corrupt);
  const {root} = await archives.mount(broken);
  const result = await run('archive-delete', root, [{...root, path: '/item'}], {onConfirm: () => true});
  assert.equal(result.published, false);
  assert.equal(result.failed[0].error.code, 'EBADMSG');
  assert.deepEqual(await readFile(broken.path), corrupt);
});

test('capabilities gate writing and cleanup errors are reported after publication', async t => {
  const {archives, file, host, location, run} = await fixture(t);
  const archive = location('work.zip');
  const source = await file('item', 'payload');
  const capabilities = host.capabilities;
  host.capabilities = {...capabilities, safePublish: false};
  const denied = await run('archive-add', archive, [source]);
  assert.equal(denied.failed[0].error.code, 'EROFS');
  assert.equal(denied.published, false);
  host.capabilities = capabilities;
  const publish = host.publishFile.bind(host);
  host.publishFile = async (temp, target, options) => {
    await publish(temp, target, options);
    return {cleanupError: Object.assign(new Error('cleanup failed'), {code: 'EACCES'})};
  };
  const result = await run('archive-add', archive, [source]);
  assert.equal(result.status, 'partial');
  assert.equal(result.published, true);
  assert.equal(result.cleanupErrors[0].code, 'EACCES');
  assert.equal(result.warnings[0].code, 'tempCleanupFailed');
  assert.equal((await archives.mount(archive)).entryCount, 1);
});

test('a nonlocal host with safe publication can create and replace an archive', async t => {
  const {archives, file, host, location, registry, run, contents} = await fixture(t);
  const at = path => ({scheme: 'sftp', rootId: 'example.test', path});
  const local = remote => location(remote.path.slice(1));
  const publications = [];
  registry.register({
    scheme: 'sftp',
    capabilities: host.capabilities,
    join: (base, name) => at(posix.join(base.path, name)),
    parent: target => target.path === '/' ? null : at(posix.dirname(target.path)),
    stat: (target, options) => host.stat(local(target), options),
    openReadStream: (target, options) => host.openReadStream(local(target), options),
    openWriteStream: (target, options) => {
      assert.equal(options.exclusive, true);
      return host.openWriteStream(local(target), options);
    },
    remove: (target, options) => host.remove(local(target), options),
    publishFile(temp, target, options) {
      assert.equal(posix.dirname(temp.path), posix.dirname(target.path));
      publications.push(options);
      return host.publishFile(local(temp), local(target), options);
    },
  });
  const archive = at('/remote.zip');
  const source = await file('item', 'initial');
  assertCompleted(await run('archive-add', archive, [source]));
  const before = await archives.mount(archive);
  await writeFile(source.path, 'replacement');
  assertCompleted(await run('archive-add', before.root, [source], {onConflict: () => ({resolution: 'overwrite'})}));
  assert.equal(publications[0].replace, false);
  assert.equal(publications[1].replace, true);
  assert.equal(publications[1].expectedTarget, before.snapshot);
  assert.equal(archives.getMount(before.root), undefined);
  assert.equal(await contents((await archives.mount(archive)).root, '/item'), 'replacement');
});
