import assert from 'node:assert/strict';
import {tmpdir} from 'node:os';
import {join, posix} from 'node:path';
import test from 'node:test';
import {
  confirmArchiveMoveSourceDeletion, planArchiveOperation, runArchiveOperation, snapshotArchiveSelection,
} from '../../src/core/archive-operations.js';
import {LocalVfs} from '../../src/vfs/local-vfs.js';
import {enterArchive, VfsRegistry} from '../../src/vfs/registry.js';
import {localLocation} from '../../src/vfs/uri.js';

const host = localLocation(join(tmpdir(), 'host'));
const work = localLocation(join(tmpdir(), 'work'));
const root = enterArchive('test', host);
const entry = (path, kind = 'file') => ({path, name: posix.basename(path), kind});
const folder = entry('/dir', 'directory');
const child = entry('/dir/child.txt');
const exit = entry('/exit', 'exit');
const other = entry('/dir-sibling.txt');
const children = [exit, folder, other];

function panel(entries, paths = [], overrides = {}) {
  return {location: root, entries, visibleEntries: entries, cursor: 0, selection: new Set(paths),
    archiveSession: {hostLocation: host, format: 'zip', writable: true}, ...overrides};
}

function registry() {
  return new VfsRegistry().register(new LocalVfs()).register({
    scheme: 'archive',
    list: async location => {
      assert.equal(location.path, '/');
      return {entries: children};
    },
    stat: async location => {
      assert.equal(location.path, other.path);
      return other;
    },
  });
}

test('snapshot freezes selection and excludes exit and covered descendants', () => {
  const mutable = {...child};
  const state = panel([exit, mutable, folder, other], [exit.path, child.path, folder.path, other.path]);
  const snapshot = snapshotArchiveSelection(state);
  state.selection.clear();
  mutable.path = '/changed';
  state.location = host;
  assert.deepEqual(snapshot.items.map(item => item.source.path), [folder.path, other.path]);
  assert.deepEqual(snapshot.location, root);
  assert.deepEqual(snapshotArchiveSelection(panel(children)).items, []);
});

test('mounted extraction uses the work location for relative inputs and preserves tree and flat paths', async () => {
  const tree = panel([child], [], {location: {...root, path: '/dir'}, workLocation: work});
  const {request} = await planArchiveOperation(registry(), {
    operation: 'archive-extract', selection: snapshotArchiveSelection(tree), destination: 'out',
  });
  assert.deepEqual(request.destination, localLocation(join(work.path, 'out')));
  assert.equal(request.internalPath, '/dir');
  assert.equal(request.all, false);
  assert.equal(request.preservePaths, true);
  const flat = panel([child], [], {archiveSession: {...tree.archiveSession, flat: true}, workLocation: root});
  const plan = await planArchiveOperation(registry(), {
    operation: 'archive-extract', selection: snapshotArchiveSelection(flat), preservePaths: false,
  });
  assert.deepEqual(plan.request.destination, host);
  assert.equal(plan.request.internalPath, '/');
  assert.equal(plan.request.preservePaths, false);
  await assert.rejects(planArchiveOperation(registry(), {
    operation: 'archive-extract', selection: snapshotArchiveSelection(flat), destination: root,
  }), {code: 'EINVAL'});
});

test('whole extraction uses mounted root children or selected local archives', async () => {
  const {request} = await planArchiveOperation(registry(), {
    operation: 'archive-extract',
    selection: snapshotArchiveSelection(panel([exit], [], {location: {...root, path: '/dir'}})),
    all: true,
  });
  assert.deepEqual(request.items.map(item => item.entry), [folder, other]);
  assert.deepEqual(request.archive, root);
  assert.equal(request.internalPath, '/');
  const files = ['one.zip', 'two.tgz'].map(name => ({...entry(join(host.path, name)), name}));
  const local = panel(files, files.map(file => file.path), {location: host, archiveSession: undefined});
  const plan = await planArchiveOperation(registry(), {
    operation: 'archive-extract', selection: snapshotArchiveSelection(local),
  });
  assert.equal(plan.request.all, true);
  assert.deepEqual(plan.request.items.map(item => item.entry), files);
  assert.deepEqual(plan.request.destination, host);
});

test('delete plans retain offscreen archive selections and reject the root', async () => {
  const tree = panel([child], [child.path, other.path], {location: {...root, path: '/dir'}});
  const {request, hiddenCount} = await planArchiveOperation(registry(), {
    operation: 'archive-delete', selection: snapshotArchiveSelection(tree),
  });
  assert.equal(hiddenCount, 1);
  assert.deepEqual(request.items.map(item => item.entry), [child, other]);
  assert.deepEqual(request.archive, root);
  const selection = snapshotArchiveSelection(panel([entry('/', 'directory')]));
  await assert.rejects(planArchiveOperation(registry(), {operation: 'archive-delete', selection}), {code: 'EINVAL'});
});

test('create and add plan output formats, reject overlaps, and support explicit local move inputs', async () => {
  const directory = {...entry(join(host.path, 'src'), 'directory'), name: 'src'};
  const selection = snapshotArchiveSelection(panel([directory], [], {location: host, archiveSession: undefined}));
  const plan = destination => planArchiveOperation(registry(), {operation: 'archive-add', selection, destination});
  const {request} = await plan('new');
  assert.deepEqual(request.archive, localLocation(join(host.path, 'new.zip')));
  assert.equal(request.format, 'zip');
  assert.equal((await plan('existing.TGZ')).request.format, 'tar.gz');
  await assert.rejects(plan('unsupported.tar.xz'), {code: 'ENOTSUP'});
  await assert.rejects(plan(join('src', 'self.zip')), {code: 'EINVAL'});
  const mounted = await planArchiveOperation(registry(), {
    operation: 'archive-move',
    selection: snapshotArchiveSelection(panel([child], [], {location: {...root, path: '/dir'}})),
    items: selection.items,
  });
  assert.equal(mounted.request.internalPath, '/dir');
  assert.deepEqual(mounted.request.items, selection.items);
  assert.equal(await runArchiveOperation(registry(), mounted.request, {
    rewrite: async (_, request) => request.archive.rootId,
  }), root.rootId);
});

test('move source cleanup requires publication, complete coverage and explicit approval', async () => {
  const items = [{source: localLocation(join(host.path, 'file')), entry: entry('file')}];
  const request = {operation: 'archive-move', items};
  const result = {status: 'completed', published: true, completed: items, skipped: [], failed: [], remaining: []};
  assert.equal(await confirmArchiveMoveSourceDeletion(request, result), false);
  const invalid = [{published: false}, {completed: []}, {skipped: items}, {status: 'cancelled'}, {failed: items}, {remaining: items}];
  for (const patch of invalid) {
    assert.equal(await confirmArchiveMoveSourceDeletion({...request, onConfirm: assert.fail}, {...result, ...patch}), false);
  }
  assert.equal(await confirmArchiveMoveSourceDeletion({...request, onConfirm: async confirmation => {
    assert.equal(confirmation.kind, 'archiveMoveSourceDelete');
    assert.equal(confirmation.files, 1);
    assert.equal(confirmation.items, items);
    return true;
  }}, result), true);
  const controller = new AbortController();
  assert.equal(await confirmArchiveMoveSourceDeletion({...request, signal: controller.signal, onConfirm: async () => {
    controller.abort();
    return true;
  }}, result), false);
});
