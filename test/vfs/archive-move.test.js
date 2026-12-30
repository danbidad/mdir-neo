import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {text} from 'node:stream/consumers';
import test from 'node:test';
import {rewriteArchive} from '../../src/vfs/archive-rewrite.js';
import {ArchiveVfs} from '../../src/vfs/archive-vfs.js';
import {LocalVfs} from '../../src/vfs/local-vfs.js';
import {VfsRegistry} from '../../src/vfs/registry.js';
import {localLocation} from '../../src/vfs/uri.js';
import {makeZip} from '../helpers/archive-zip-fixtures.js';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'mdir-move-'));
  const cache = join(directory, 'cache');
  await mkdir(cache);
  const local = new LocalVfs();
  const registry = new VfsRegistry().register(local);
  const archives = new ArchiveVfs(registry, {tempRoot: cache});
  registry.register(archives);
  const location = name => localLocation(join(directory, name));
  const archive = location('out.zip');
  const removals = [];
  const remove = local.remove.bind(local);
  local.remove = (target, options) => {
    if (!target.path.endsWith('.tmp')) removals.push({target, options});
    return remove(target, options);
  };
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
    local, archive, archives, location, removals,
    move: (sources, options) => rewriteArchive(registry, {
      operation: 'archive-move', archive, items: sources.map(source => ({source})), ...options,
    }),
    async file(name, data) {
      const target = location(name);
      await writeFile(target.path, data);
      return target;
    },
    async contents(path) {
      const {root} = await archives.mount(archive);
      return text(await archives.openReadStream({...root, path}));
    },
  };
}

test('move confirms after verification and publication, then deletes only listed sources bottom-up', async t => {
  const {local, archive, archives, location, file, removals, move, contents} = await fixture(t);
  const tree = location('tree');
  const empty = location('tree/empty');
  await mkdir(empty.path, {recursive: true});
  const item = await file('tree/item', 'payload');
  const mount = archives.mount.bind(archives);
  let stagedRoot;
  archives.mount = async (source, options) => {
    assert.deepEqual(removals, []);
    const mounted = await mount(source, options);
    if (source.path.endsWith('.tmp')) stagedRoot = mounted.root.rootId;
    return mounted;
  };
  const open = archives.openReadStream.bind(archives);
  let readStaged = false;
  archives.openReadStream = (source, options) => {
    if (source.rootId === stagedRoot) {
      assert.deepEqual(removals, []);
      readStaged = true;
    }
    return open(source, options);
  };
  const publish = local.publishFile.bind(local);
  local.publishFile = async (temp, target, options) => {
    assert.equal(readStaged, true);
    assert.deepEqual(removals, []);
    assert.equal(options.replace, false);
    await publish(temp, target, options);
  };
  const result = await move([tree], {
    async onConfirm({kind, files, directories, bytes, default: defaultChoice}) {
      assert.equal(kind, 'archiveMoveSourceDelete');
      assert.deepEqual({files, directories, bytes, defaultChoice}, {files: 1, directories: 2, bytes: 7, defaultChoice: false});
      assert.ok((await readFile(archive.path)).length > 0);
      assert.deepEqual(removals, []);
      return true;
    },
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.published, true);
  assert.equal(result.sourceDeletion, 'completed');
  assert.equal(removals.at(-1).target.path, tree.path);
  assert.deepEqual(new Set(removals.map(({target}) => target.path)), new Set([item.path, empty.path, tree.path]));
  assert.ok(removals.every(({options}) => options.recursive === false));
  await assert.rejects(readFile(item.path), {code: 'ENOENT'});
  // Inspect the published archive after source cleanup.
  archives.mount = mount;
  assert.equal(await contents('/tree/item'), 'payload');
});

test('move defaults to retaining the sources when deletion is unconfirmed', async t => {
  const {file, removals, move, contents} = await fixture(t);
  const item = await file('item', 'payload');
  const result = await move([item]);
  assert.equal(result.published, true);
  assert.equal(result.sourceDeletion, 'declined');
  assert.deepEqual(removals, []);
  assert.equal(await readFile(item.path, 'utf8'), 'payload');
  assert.equal(await contents('/item'), 'payload');
});

test('staged verification failure and verification cancellation leave all move sources intact', async t => {
  const {archive, archives, file, removals, move} = await fixture(t);
  const item = await file('item', 'payload');
  const mount = archives.mount.bind(archives);
  archives.mount = async (source, options) => {
    if (source.path.endsWith('.tmp')) await writeFile(source.path, 'invalid archive');
    return mount(source, options);
  };
  const unexpected = () => assert.fail('must not prompt for deletion before publication');
  const failed = await move([item], {onConfirm: unexpected});
  assert.equal(failed.status, 'failed');
  assert.equal(failed.published, false);
  assert.deepEqual(removals, []);
  await assert.rejects(readFile(archive.path), {code: 'ENOENT'});
  archives.mount = mount;
  const cancel = new AbortController();
  const cancelled = await move([item], {
    signal: cancel.signal, onConfirm: unexpected,
    onProgress: ({phase}) => { if (phase === 'verify') cancel.abort(); },
  });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.published, false);
  assert.deepEqual(removals, []);
  assert.equal(await readFile(item.path, 'utf8'), 'payload');
});

test('one skipped entry blocks all move source deletions even after partial publication', async t => {
  const {archive, file, removals, move, contents} = await fixture(t);
  await writeFile(archive.path, await makeZip([{path: 'collision', data: Buffer.from('archive')}]));
  const collision = await file('collision', 'source');
  const extra = await file('extra', 'extra');
  const result = await move([collision, extra], {
    onConfirm: () => assert.fail('must not prompt to delete partially archived sources'),
  });
  assert.equal(result.status, 'partial');
  assert.equal(result.published, true);
  assert.equal(result.skipped.length, 1);
  assert.equal(result.sourceDeletion, 'blocked');
  assert.deepEqual(removals, []);
  assert.equal(await readFile(collision.path, 'utf8'), 'source');
  assert.equal(await contents('/collision'), 'archive');
  assert.equal(await contents('/extra'), 'extra');
});

test('a changed original or new directory entry after publication blocks all deletion', async t => {
  for (const change of ['replace file', 'add child']) {
    await t.test(change, async t => {
      const {location, file, removals, move, contents} = await fixture(t);
      const tree = location('tree');
      await mkdir(tree.path);
      const inside = await file('tree/inside', 'original');
      const first = await file('first', 'first');
      const result = await move([first, tree], {
        async onConfirm() {
          if (change === 'replace file') await writeFile(inside.path, 'externally replaced');
          else await file('tree/new', 'new child');
          return true;
        },
      });
      assert.equal(result.status, 'partial');
      assert.equal(result.published, true);
      assert.equal(result.sourceDeletion, 'blocked');
      assert.deepEqual(result.sourceCleanupFailed.map(({error}) => error.code), ['ESTALE']);
      assert.deepEqual(removals, []);
      assert.equal(await readFile(first.path, 'utf8'), 'first');
      assert.equal(await contents('/tree/inside'), 'original');
    });
  }
});

test('a read-time source change prevents publication and every move deletion', async t => {
  const {local, file, removals, move} = await fixture(t);
  const item = await file('item', 'payload');
  const open = local.openReadStream.bind(local);
  local.openReadStream = async (source, options) => {
    if (source.path === item.path) await writeFile(item.path, 'changed payload');
    return open(source, options);
  };
  const result = await move([item], {onConfirm: () => assert.fail('unexpected confirmation')});
  assert.equal(result.failed[0].error.code, 'ESTALE');
  assert.equal(result.published, false);
  assert.deepEqual(removals, []);
  assert.equal(await readFile(item.path, 'utf8'), 'changed payload');
});

test('cleanup failure reports partial success and the confirmed archive remains readable', async t => {
  const {local, file, move, contents} = await fixture(t);
  const first = await file('first', 'first');
  const second = await file('second', 'second');
  const remove = local.remove.bind(local);
  local.remove = async (target, options) => {
    if (target.path === second.path) throw Object.assign(new Error('source cleanup failed'), {code: 'EACCES'});
    return remove(target, options);
  };
  const result = await move([first, second], {onConfirm: () => true});
  assert.equal(result.published, true);
  assert.equal(result.status, 'partial');
  assert.equal(result.sourceDeletion, 'partial');
  assert.deepEqual(result.deletedSources.map(source => source.path), [first.path]);
  assert.equal(result.sourceCleanupFailed[0].item.source.path, second.path);
  assert.equal(result.sourceCleanupFailed[0].error.code, 'EACCES');
  assert.equal(await readFile(second.path, 'utf8'), 'second');
  assert.equal(await contents('/first'), 'first');
  assert.equal(await contents('/second'), 'second');
});

test('a child added after cleanup starts is preserved and cleanup is partial', async t => {
  const {local, location, file, removals, move, contents} = await fixture(t);
  const tree = location('tree');
  await mkdir(tree.path);
  const item = await file('tree/item', 'initial');
  const remove = local.remove.bind(local);
  local.remove = async (target, options) => {
    if (target.path === item.path) await file('tree/new', 'new child');
    return remove(target, options);
  };
  const result = await move([tree], {onConfirm: () => true});
  assert.equal(result.status, 'partial');
  assert.equal(result.published, true);
  assert.equal(result.sourceDeletion, 'partial');
  assert.deepEqual(removals.map(({target}) => target.path), [item.path]);
  assert.equal(result.sourceCleanupFailed[0].error.code, 'ENOTEMPTY');
  assert.equal(await readFile(location('tree/new').path, 'utf8'), 'new child');
  assert.equal(await contents('/tree/item'), 'initial');
});

test('external replacement of the published archive during confirmation blocks source deletion', async t => {
  const {archive, file, move, removals} = await fixture(t);
  const item = await file('item', 'initial');
  const replacement = await makeZip([{path: 'external'}]);
  const result = await move([item], {
    async onConfirm() {
      await writeFile(archive.path, replacement);
      return true;
    },
  });
  assert.equal(result.status, 'partial');
  assert.equal(result.published, true);
  assert.equal(result.sourceDeletion, 'blocked');
  assert.equal(result.sourceCleanupFailed[0].error.code, 'ESTALE');
  assert.deepEqual(removals, []);
  assert.equal(await readFile(item.path, 'utf8'), 'initial');
  assert.deepEqual(await readFile(archive.path), replacement);
});
