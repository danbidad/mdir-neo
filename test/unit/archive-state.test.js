import assert from 'node:assert/strict';
import test from 'node:test';
import {createInitialState, reducer} from '../../src/core/state.js';
import {enterArchive} from '../../src/vfs/registry.js';

const local = path => ({scheme: 'local', rootId: 'disk', path});
const parent = local('/home');
const host = local('/home/downloads');
const root = enterArchive('mount', host);
const sub = {...root, path: '/a'};
const other = {...root, path: '/b'};
const entry = (path, kind = 'file', name = path.split('/').at(-1)) => ({path, kind, name});
const exit = entry('/', 'exit', '<EXIT>');
const flatExit = {...exit, name: '<Exit>'};
const first = entry('/a/report.txt');
const second = entry('/b/report.txt');
const archive = entry('/home/downloads/files.zip');
const sibling = entry('/home/downloads/readme.txt');
const hostEntries = [archive, sibling];
const apply = (state, type, fields) => reducer(state, {type, ...fields});
const current = state => state.visibleEntries[state.cursor];
const start = (state, location, entries) => apply(state, 'enter-archive', {
  location, entries, format: 'zip', generation: 1, writable: true, hostFilePath: archive.path,
});

test('excludes both exit entries from space, pattern and inverted selections', () => {
  let state = start(createInitialState({location: host, entries: hostEntries}), root, [first, exit]);
  for (const marker of [exit, flatExit]) {
    assert.equal(current(state).name, marker.name);
    state = apply(state, 'toggle-selection');
    assert.deepEqual([...state.selection], []);
    state = apply(state, 'select-pattern', {pattern: '*'});
    assert.deepEqual([...state.selection], [first.path]);
    state = apply(state, 'invert-selection');
    assert.deepEqual([...state.selection], []);
    if (marker === exit) {
      state = apply(state, 'set-cursor', {cursor: 0});
      state = apply(state, 'set-archive-flat', {flat: true, entries: [first, flatExit]});
    }
  }
  state = apply(state, 'set-filter', {spec: '*.zip'});
  assert.deepEqual(state.visibleEntries, [flatExit]);
});

test('round-trips flat mode by member path and falls back to the previous directory on exit row', () => {
  let state = start(createInitialState({location: host}), sub, [exit, first]);
  state = apply(state, 'set-cursor', {cursor: 1});
  state = apply(state, 'toggle-selection');
  state = apply(state, 'set-archive-flat', {flat: true, entries: [flatExit, second, first]});
  assert.equal(state.location.path, '/');
  assert.deepEqual(state.archiveSession.treeLocation, sub);
  assert.equal(current(state), first);
  assert.deepEqual([...state.selection], [first.path]);

  state = apply(state, 'set-cursor', {cursor: 0});
  state = apply(state, 'set-archive-flat', {flat: false, entries: [exit, first]});
  assert.deepEqual(state.location, sub);
  assert.equal(current(state), first);

  state = apply(state, 'set-archive-flat', {flat: true, entries: [flatExit, second, first]});
  state = apply(state, 'set-cursor', {cursor: 1});
  state = apply(state, 'toggle-selection');
  state = apply(state, 'set-cursor', {cursor: 1});
  state = apply(state, 'set-archive-flat', {flat: false, entries: [exit, second]});
  assert.deepEqual(state.location, other);
  assert.equal(current(state), second);
  assert.deepEqual([...state.selection], [first.path, second.path]);
});

test('leaves the virtual location out of history and restores host selection and cursor', () => {
  let state = createInitialState({location: parent});
  state = apply(state, 'apply-navigation', {mode: 'push', location: host, entries: hostEntries});
  const {history} = state;
  state = apply(state, 'toggle-selection');
  assert.equal(current(state), sibling);
  state = start(state, root, [exit]);
  assert.equal(state.archiveSession.hostFilePath, archive.path);
  assert.equal(state.lastLocalLocation, host);
  state = apply(state, 'apply-navigation', {mode: 'push', location: sub, entries: [exit, first]});
  assert.deepEqual(state.archiveSession.treeLocation, sub);
  state = apply(state, 'apply-navigation', {mode: 'push', location: root, entries: [exit]});
  state = apply(state, 'leave-archive', {entries: [sibling, archive]});
  assert.equal(state.archiveSession, null);
  assert.equal(state.location, host);
  assert.equal(state.lastLocalLocation, host);
  assert.equal(state.lastLocation, parent);
  assert.equal(state.history, history);
  assert.equal(current(state), sibling);
  assert.deepEqual([...state.selection], [archive.path]);
});

test('refresh rejects stale listings and invalidation returns to the host', () => {
  let state = start(createInitialState({location: host, entries: hostEntries}), sub, [exit, first]);
  state = apply(state, 'select-pattern', {pattern: '*'});
  state = apply(state, 'refresh-archive', {location: sub, flat: false, entries: [exit, first], generation: 2});
  assert.deepEqual([...state.selection], [first.path]);
  assert.equal(state.archiveSession.generation, 2);
  for (const stale of [{rootId: 'old'}, {generation: 1}, {location: root}, {flat: true}]) {
    assert.equal(apply(state, 'refresh-archive', {...stale, entries: [exit]}), state);
  }
  state = apply(state, 'refresh-archive', {entries: [exit]});
  assert.deepEqual([...state.selection], []);
  assert.equal(apply(state, 'invalidate-archive', {generation: 1}), state);
  state = apply(state, 'invalidate-archive', {entries: [sibling], message: 'Archive changed'});
  assert.equal(state.location, host);
  assert.equal(state.archiveSession, null);
  assert.equal(state.statusMessage, 'Archive changed');
});
