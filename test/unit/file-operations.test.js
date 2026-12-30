import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename, join} from 'node:path';
import test from 'node:test';
import {createFileOperations, planFileOperation, snapshotFileSelection} from '../../src/core/file-operations.js';
import {LocalVfs} from '../../src/vfs/local-vfs.js';
import {VfsRegistry} from '../../src/vfs/registry.js';
import {localLocation} from '../../src/vfs/uri.js';

const entry = (path, kind = 'file') => ({path, name: basename(path), kind});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'mdir-operations-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const provider = new LocalVfs();
  const registry = new VfsRegistry().register(provider);
  const location = name => localLocation(join(root, name));
  return {registry, provider, location};
}

test('selection snapshot retains filtered selections and excludes special and error entries', () => {
  const location = localLocation(tmpdir());
  const visible = entry(join(location.path, 'a.txt'));
  const hidden = entry(join(location.path, 'b.txt'));
  const drive = entry(location.rootId, 'drive');
  const exit = entry(join(location.path, 'exit'), 'exit');
  const bad = {...entry(join(location.path, 'bad')), error: new Error()};
  const selection = new Set([hidden, drive, exit, bad].map(item => item.path));
  const state = {location, entries: [visible, hidden, drive, exit, bad], visibleEntries: [visible, drive], cursor: 0, selection};
  const snapshot = snapshotFileSelection(state);
  assert.deepEqual(snapshot.items.map(item => item.source.path), [hidden.path]);
  assert.equal(snapshot.hiddenCount, 1);
  selection.clear();
  hidden.name = 'changed';
  assert.equal(snapshot.items[0].entry.name, 'b.txt');
  assert.deepEqual(snapshotFileSelection(state).items.map(item => item.source.path), [visible.path]);
  assert.deepEqual(snapshotFileSelection({...state, cursor: 1}).items, []);
  selection.add(bad.path);
  assert.deepEqual(snapshotFileSelection(state).items, []);
});

test('planning uses the work directory and preserves names without writing files', async t => {
  const {registry, location} = await fixture(t);
  const a = location('a.txt');
  const b = location('b.txt');
  const workLocation = location('work');
  await Promise.all([writeFile(a.path, 'a'), writeFile(b.path, 'b'), mkdir(workLocation.path)]);
  const entries = [entry(a.path), entry(b.path)];
  const selection = snapshotFileSelection({
    location: location(''), workLocation, entries, visibleEntries: entries.slice(0, 1), cursor: 0,
    selection: new Set(entries.map(item => item.path)),
  });
  const copy = await planFileOperation(registry, {operation: 'copy', selection});
  assert.equal(copy.hiddenCount, 1);
  assert.deepEqual(copy.items.map(({target}) => target.path), [join(workLocation.path, 'a.txt'), join(workLocation.path, 'b.txt')]);
  await assert.rejects(readFile(copy.items[0].target.path), {code: 'ENOENT'});
  await assert.rejects(planFileOperation(registry, {
    operation: 'move', selection, destination: location('missing'),
  }), {code: 'ENOTDIR'});

  const rename = await planFileOperation(registry, {operation: 'rename', selection, renamePattern: '*.bak'});
  assert.deepEqual(rename.request.items.map(({target}) => target.path), [location('a.bak').path, location('b.bak').path]);
  assert.deepEqual(rename.failed, []);
  assert.equal(await readFile(a.path, 'utf8'), 'a');
  const create = await planFileOperation(registry, {operation: 'mkdir', selection, name: 'folder'});
  assert.deepEqual(create.request.items, [{source: location(''), target: location('folder')}]);
  assert.equal(create.hiddenCount, 0);
});

test('collision answers resume work once and stale job and prompt IDs are rejected', {timeout: 5000}, async t => {
  const {registry, location} = await fixture(t);
  const source = location('source.txt');
  const target = location('target.txt');
  await Promise.all([writeFile(source.path, 'new'), writeFile(target.path, 'original')]);
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const manager = createFileOperations(registry, {onSnapshot(snapshot) {
    if (snapshot?.pending) (snapshot.pending.requestId === 1 ? first : second).resolve(snapshot);
  }});
  t.after(() => manager.shutdown());
  const {jobId, completion} = manager.start({operation: 'copy', items: [{source, target}]}, {jobId: 7});
  assert.throws(() => manager.start({operation: 'copy', items: []}), {code: 'EBUSY'});
  const prompt = (await first.promise).pending;
  assert.equal(prompt.kind, 'conflict');
  assert.equal(manager.answer(jobId - 1, prompt.requestId, {resolution: 'overwrite'}), false);
  assert.equal(manager.answer(jobId, prompt.requestId, {resolution: 'rename', name: 'target.txt'}), true);
  const next = (await second.promise).pending;
  assert.equal(manager.answer(jobId, prompt.requestId, {resolution: 'overwrite'}), false);
  assert.equal(manager.answer(jobId, next.requestId, {resolution: 'rename', name: 'kept.txt'}), true);
  assert.equal(manager.answer(jobId, next.requestId, {resolution: 'overwrite'}), false);
  const result = await completion;
  assert.equal(result.jobId, 7);
  assert.equal(result.status, 'completed');
  assert.equal(result.completed[0].target.path, location('kept.txt').path);
  assert.equal(await readFile(location('kept.txt').path, 'utf8'), 'new');
  assert.equal(await readFile(target.path, 'utf8'), 'original');
  assert.equal(manager.snapshot, null);
  assert.equal(manager.start({operation: 'copy', items: []}).jobId, 8);
});

test('cancellation releases a pending confirmation and preserves only completed top-level items', {timeout: 5000}, async t => {
  const {registry, location} = await fixture(t);
  const file = location('file.txt');
  const folder = location('folder');
  const child = location('folder/child.txt');
  await mkdir(folder.path);
  await Promise.all([writeFile(file.path, 'first'), writeFile(child.path, 'keep')]);
  const recursive = Promise.withResolvers();
  const manager = createFileOperations(registry, {onSnapshot(snapshot) {
    const pending = snapshot?.pending;
    if (pending?.request.kind === 'delete') manager.answer(snapshot.jobId, pending.requestId, true);
    if (pending?.request.kind === 'recursiveDelete') recursive.resolve(snapshot);
  }});
  t.after(() => manager.shutdown());
  const controller = new AbortController();
  const {jobId, completion} = manager.start({
    operation: 'delete', items: [{source: file}, {source: folder}], signal: controller.signal,
  });
  const {pending} = await recursive.promise;
  assert.equal(manager.cancel(jobId - 1), false);
  controller.abort();
  assert.equal(manager.snapshot.phase, 'cleanup');
  assert.equal(manager.snapshot.pending, null);
  assert.equal(manager.answer(jobId, pending.requestId, true), false);
  const result = await completion;
  assert.equal(result.status, 'cancelled');
  assert.deepEqual(result.completed.map(item => item.source), [file]);
  assert.deepEqual(result.remaining, [{source: folder}]);
  await assert.rejects(readFile(file.path), {code: 'ENOENT'});
  assert.equal(await readFile(child.path, 'utf8'), 'keep');
});

test('Esc releases a pending collision and keeps the existing destination', {timeout: 5000}, async t => {
  const {registry, location} = await fixture(t);
  const source = location('source.txt');
  const target = location('target.txt');
  await Promise.all([writeFile(source.path, 'new'), writeFile(target.path, 'existing')]);
  const prompt = Promise.withResolvers();
  const manager = createFileOperations(registry, {onSnapshot(snapshot) {
    if (snapshot?.pending) prompt.resolve(snapshot.pending);
  }});
  t.after(() => manager.shutdown());
  const {jobId, completion} = manager.start({operation: 'copy', items: [{source, target}]});
  const pending = await prompt.promise;
  assert.equal(pending.kind, 'conflict');
  assert.equal(manager.cancel(jobId), true);
  assert.equal(manager.answer(jobId, pending.requestId, {resolution: 'overwrite'}), false);
  assert.equal((await completion).status, 'cancelled');
  assert.equal(await readFile(target.path, 'utf8'), 'existing');
});

test('shutdown shares the completion promise and waits for an in-flight mutation', {timeout: 5000}, async t => {
  const {registry, provider, location} = await fixture(t);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const mkdirLocal = provider.mkdir.bind(provider);
  provider.mkdir = async target => {
    entered.resolve();
    await release.promise;
    return mkdirLocal(target);
  };
  const manager = createFileOperations(registry);
  const target = location('created');
  const {completion} = manager.start({operation: 'mkdir', items: [{source: location(''), target}]});
  try {
    await entered.promise;
    assert.equal(manager.shutdown(), completion);
    assert.equal(manager.shutdown(), completion);
    assert.equal(manager.snapshot.phase, 'cleanup');
    assert.equal(manager.snapshot.cancelling, true);
    assert.throws(() => manager.start({operation: 'copy', items: []}), {code: 'EBUSY'});
  } finally {
    release.resolve();
    await manager.shutdown();
  }
  const result = await completion;
  assert.deepEqual(result.completed.map(item => item.target), [target]);
  assert.equal(manager.snapshot, null);
  assert.throws(() => manager.start({operation: 'copy', items: []}), {code: 'EBUSY'});
});

test('failed targets do not join completed items', async t => {
  const {registry, location} = await fixture(t);
  const source = location('source');
  await writeFile(source.path, 'data');
  const missing = location('missing');
  const {completion} = createFileOperations(registry).start({operation: 'copy', items: [
    {source, target: location('copy')},
    {source: missing, target: location('missing-copy')},
  ]});
  const result = await completion;
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.completed.map(item => item.source), [source]);
  assert.deepEqual(result.failed.map(({item, error}) => [item.source, error.code]), [[missing, 'ENOENT']]);
});

test('completed items retain the selection path through a junction', async t => {
  const {registry, location} = await fixture(t);
  const real = location('real');
  const alias = location('alias');
  await mkdir(real.path);
  await symlink(real.path, alias.path, process.platform === 'win32' ? 'junction' : 'dir');
  await writeFile(location('real/file.txt').path, 'data');
  const source = location('alias/file.txt');
  const {completion} = createFileOperations(registry).start({
    operation: 'copy', items: [{source, target: location('copy')}],
  });
  const {completed} = await completion;
  assert.equal(completed[0].entry.path, source.path);
});

test('an injected executor shares the lock, confirmation IDs and shutdown wait', {timeout: 5000}, async t => {
  const {registry, location} = await fixture(t);
  const prompt = Promise.withResolvers();
  const release = Promise.withResolvers();
  const source = location('selection.txt');
  const request = {operation: 'archive-move', items: [{source}]};
  const manager = createFileOperations(registry, {onSnapshot(snapshot) {
    if (snapshot?.pending) prompt.resolve(snapshot.pending);
  }});
  const {jobId, completion} = manager.start(request, {jobId: 42, async execute(receivedRegistry, input) {
    assert.equal(receivedRegistry, registry);
    assert.equal(input.items, request.items);
    const progress = {phase: 'transfer'};
    input.onProgress(progress);
    try {
      await input.onConfirm({kind: 'archiveMoveSourceDelete', items: input.items});
      assert.fail('Shutdown must reject the pending confirmation');
    } catch (error) {
      assert.equal(error, input.signal.reason);
    }
    await release.promise;
    return {status: 'partial', published: true, completed: [{source, entry: entry(location('resolved').path)}]};
  }});
  try {
    const pending = await prompt.promise;
    assert.equal(manager.snapshot.phase, 'transfer');
    assert.equal(pending.kind, 'confirm');
    assert.equal(manager.answer(jobId - 1, pending.requestId, true), false);
    assert.throws(() => manager.start(request), {code: 'EBUSY'});
    assert.equal(manager.shutdown(), completion);
    assert.equal(manager.answer(jobId, pending.requestId, true), false);
    assert.equal(manager.snapshot.phase, 'cleanup');
  } finally {
    release.resolve();
    await manager.shutdown();
  }
  const result = await completion;
  assert.equal(result.jobId, jobId);
  assert.equal(result.published, true);
  assert.equal(result.completed[0].entry.path, source.path);
  assert.equal(manager.snapshot, null);
});
