import assert from 'node:assert/strict';
import test from 'node:test';
import {compileFileSpec, filterEntries, findNextMatch} from '../../src/core/filtering.js';
import {sortEntries} from '../../src/core/sorting.js';
import {createInitialState, reducer} from '../../src/core/state.js';
import {snapshotFileSelection} from '../../src/core/file-operations.js';
import {renderShellInit} from '../../src/shell/shell-init.js';
import {formatVfsUri} from '../../src/vfs/uri.js';

const entry = (name, overrides = {}) => Object.freeze({
  name, path: '/' + name, kind: 'file', size: 0, mtimeMs: 0,
  isHidden: false, isExecutable: false, isReadOnly: false, ...overrides,
});
const names = entries => entries.map(item => item.name);
const apply = (state, type, fields) => reducer(state, {type, ...fields});
const location = path => ({scheme: 'local', rootId: '/', path});

test('Mdir sorting uses VFS fields, natural names, and stable unsorted groups', () => {
  const entries = Object.freeze([
    entry('파일10.js', {size: 12, mtimeMs: 10}),
    entry('자료', {kind: 'directory'}),
    entry('파일2.md', {size: 2, mtimeMs: 20}),
    entry('파일1.js', {size: 2, mtimeMs: 30}),
  ]);
  assert.deepEqual(names(sortEntries(entries, {mode: 'N'})), ['자료', '파일1.js', '파일2.md', '파일10.js']);
  assert.deepEqual(names(sortEntries(entries, {mode: 'name', descending: true})), ['자료', '파일10.js', '파일2.md', '파일1.js']);
  assert.deepEqual(names(sortEntries(entries, {mode: 'E'})), ['자료', '파일1.js', '파일10.js', '파일2.md']);
  assert.deepEqual(names(sortEntries(entries, {mode: 'S'})), ['자료', '파일1.js', '파일2.md', '파일10.js']);
  assert.deepEqual(names(sortEntries(entries, {mode: 'T'})), ['자료', '파일10.js', '파일2.md', '파일1.js']);
  assert.deepEqual(names(sortEntries(entries, {mode: 'O'})), ['자료', '파일10.js', '파일2.md', '파일1.js']);
});

test('parent and bookmarks stay at the edges through filtering and sorting and cannot be selected', () => {
  const parent = entry('..', {kind: 'parent', path: '/', isHidden: true});
  const directory = entry('docs', {kind: 'directory', path: '/work/docs'});
  const bookmarks = [
    {id: 'older', name: 'Z saved', path: directory.path},
    {id: 'newer', name: 'A saved', path: '/other'},
  ];
  const initial = createInitialState({location: location('/work'), entries: [entry('notes.txt'), directory, parent], bookmarks});
  assert.deepEqual(names(initial.visibleEntries), ['..', 'docs', 'notes.txt', 'Z saved', 'A saved']);
  assert.equal(initial.entries.some(entry => entry.kind === 'bookmark'), false);
  assert.equal(snapshotFileSelection(initial).items.length, 0);
  assert.equal(apply(initial, 'toggle-selection').selection.size, 0);
  const focused = apply(initial, 'set-cursor', {cursor: 3});
  assert.equal(snapshotFileSelection(focused).items.length, 0);
  assert.equal(apply(focused, 'toggle-selection').selection.size, 0);
  let state = apply(focused, 'set-filter', {spec: '*.exe'});
  state = apply(state, 'toggle-executables');
  for (const mode of ['name', 'ext', 'size', 'time', 'order']) {
    state = apply(state, 'set-sort', {mode, descending: true});
    assert.deepEqual(names(state.visibleEntries), ['..', 'docs', 'Z saved', 'A saved']);
    assert.equal(state.visibleEntries[state.cursor].bookmarkId, 'older');
  }
  assert.deepEqual([...apply(state, 'invert-selection').selection], [directory.path]);
  assert.equal(findNextMatch(state.visibleEntries, 'Z saved'), -1);
  state = apply(state, 'set-bookmarks', {bookmarks: [bookmarks[1], {...bookmarks[0], name: 'Renamed'}]});
  assert.equal(state.visibleEntries[state.cursor].name, 'Renamed');
  state = apply(state, 'apply-navigation', {mode: 'replace', location: initial.location,
    entries: [parent, directory], selectPath: directory.path});
  assert.equal(state.visibleEntries[state.cursor], directory);
  const archive = apply(state, 'enter-archive', {location: {scheme: 'archive', rootId: 'zip', path: '/'},
    entries: [entry('', {kind: 'exit', path: '/'})]});
  assert.deepEqual(archive.visibleEntries.map(entry => entry.kind), ['exit']);
  assert.deepEqual(names(sortEntries(filterEntries([state.visibleEntries.at(-1), directory, parent,
    state.visibleEntries.at(-2)], {spec: '*.exe', executablesOnly: true}), {mode: 'name', descending: true})),
  ['..', 'docs', 'Renamed', 'A saved']);
});

test('DOS file specs, case options, hidden entries, and executable flag combine', () => {
  const entries = [
    entry('README.MD'), entry('app.js', {isExecutable: true}), entry('readme'),
    entry('.private.js', {isHidden: true, isExecutable: true}),
    entry('.cache', {kind: 'directory', isHidden: true}),
    entry('docs', {kind: 'directory'}), entry('..', {kind: 'exit'}),
  ];
  const spec = '*.js; .md';
  assert.deepEqual(names(filterEntries(entries, {spec, caseSensitive: false})), ['README.MD', 'app.js', 'docs', '..']);
  assert.deepEqual(names(filterEntries(entries, {spec, caseSensitive: true})), ['app.js', 'docs', '..']);
  assert.deepEqual(names(filterEntries(entries, {spec, showHidden: true, executablesOnly: true})), [
    'app.js', '.private.js', '.cache', 'docs', '..',
  ]);
  assert.equal(compileFileSpec('*.*')('readme'), true);
  assert.equal(compileFileSpec('a')('abc'), true);
  assert.equal(compileFileSpec('a.')('abc'), false);
  assert.equal(compileFileSpec('a?.[x]')('ab.[x]'), true);
});

test('speed search offers prefix and substring matching with wraparound', () => {
  const entries = [entry('Alpha'), entry('Beta Alpha'), entry('alphabet'), entry('가나다')];
  assert.equal(findNextMatch(entries, 'AL'), 0);
  assert.equal(findNextMatch(entries, 'al', 0), 2);
  assert.equal(findNextMatch(entries, 'al', 2), 0);
  assert.equal(findNextMatch(entries, 'al', 0, {mode: 'substring'}), 1);
  assert.equal(findNextMatch(entries, '가'), 3);
  assert.equal(findNextMatch(entries, 'xyz'), -1);
});

test('selection commands preserve old states and select by path across sorting and filters', () => {
  const entries = [entry('a.md'), entry('b.js'), entry('c.js'), entry('d.txt')];
  const initial = createInitialState({entries, height: 1, columns: 2});
  const first = apply(initial, 'toggle-selection');
  assert.deepEqual([...initial.selection], []);
  assert.deepEqual([...first.selection], ['/a.md']);
  assert.equal(first.cursor, 1);
  let state = apply(first, 'select-pattern', {pattern: '*.js'});
  assert.deepEqual([...state.selection], ['/a.md', '/b.js', '/c.js']);
  state = apply(state, 'deselect-pattern', {pattern: 'b.js'});
  assert.deepEqual([...state.selection], ['/a.md', '/c.js']);
  state = apply(state, 'invert-selection');
  assert.deepEqual([...state.selection], ['/b.js', '/d.txt']);
  state = apply(state, 'set-filter', {spec: '*.js'});
  assert.deepEqual([...state.selection], ['/b.js', '/d.txt']);
  state = apply(state, 'set-entries', {entries: entries.slice(0, 3)});
  assert.deepEqual([...state.selection], ['/b.js']);
  assert.equal(apply(state, 'toggle-all').selection.size, 0);
});

test('working directory swaps, history navigation, and stale listing results', () => {
  const a = location('/a');
  const b = location('/b');
  let state = createInitialState({location: a, entries: [entry('old')]});
  state = apply(state, 'working-directory');
  assert.equal(state.workLocation, a);
  state = apply(state, 'navigate', {location: b});
  assert.deepEqual(state.entries, []);
  assert.equal(apply(state, 'set-entries', {location: a, entries: [entry('stale')]}), state);
  state = apply(state, 'working-directory');
  assert.equal(state.location, a);
  assert.equal(state.workLocation, b);
  state = apply(state, 'history-back');
  assert.equal(state.location, b);
  state = apply(state, 'history-forward');
  assert.equal(state.location, a);
  assert.equal(apply(state, 'release-working-directory').workLocation, null);
});

test('reducer updates search, pagination, view options, and modals', () => {
  const entries = ['가1', '나', '가2', '가3'].map(name => entry(name));
  let state = createInitialState({entries, height: 1, columns: 2});
  state = apply(state, 'speed-search', {text: '가'});
  state = apply(apply(state, 'next-match'), 'next-match');
  assert.equal(state.cursor, 3);
  assert.equal(state.pageStart, 2);
  state = apply(state, 'parent');
  assert.equal(state.search.buffer, '');
  state = apply(state, 'columns-1');
  assert.equal(state.pageStart, 3);
  state = apply(state, 'columns-auto');
  assert.equal(state.grid.columns, 4);
  assert.equal(state.pageStart, 0);
  state = apply(apply(state, 'toggle-dividers'), 'toggle-vertical-divider');
  assert.equal(state.horizontalDivider, false);
  assert.equal(state.verticalDivider, false);
  state = apply(state, 'filter');
  assert.equal(state.modal, 'input');
  assert.equal(apply(state, 'close').modal, 'none');
  assert.equal(apply(state, 'set-status', {message: '완료'}).statusMessage, '완료');
});

test('navigation commits location, loaded entries, and selected path together', () => {
  const a = location('/a');
  const b = location('/b');
  const remote = {scheme: 'sftp', rootId: 'example', path: '/'};
  const navigate = (state, mode, location, entries = [], selectPath) =>
    apply(state, 'apply-navigation', {mode, location, entries, selectPath});
  assert.equal(createInitialState({location: remote}).lastLocalLocation, null);
  let initial = createInitialState({location: a, entries: [entry('old')], height: 1, columns: 1});
  initial = apply(apply(initial, 'toggle-selection'), 'speed-search', {text: 'old'});
  initial = apply(initial, 'set-modal', {modal: 'tree'});
  const loaded = [entry('first'), entry('target')];
  let state = navigate(initial, 'push', b, loaded, '/target');
  assert.equal(state.location, b);
  assert.equal(state.lastLocation, a);
  assert.equal(state.lastLocalLocation, b);
  assert.deepEqual(state.entries, loaded);
  assert.equal(state.cursor, 1);
  assert.equal(state.pageStart, 1);
  assert.equal(state.selection.size, 0);
  assert.equal(state.modal, 'none');
  assert.equal(state.search.buffer, '');
  assert.equal(initial.location, a);
  assert.deepEqual(names(initial.entries), ['old']);
  assert.deepEqual(state.history, {back: [a], forward: []});

  assert.equal(navigate(state, 'back', remote), state);
  state = navigate(state, 'back', a, [entry('old')]);
  assert.deepEqual(state.history, {back: [], forward: [b]});
  assert.equal(state.lastLocation, b);
  assert.deepEqual(names(state.entries), ['old']);
  state = navigate(state, 'forward', b, loaded);
  assert.deepEqual(state.history, {back: [a], forward: []});
  state = navigate(state, 'replace', remote);
  assert.equal(state.lastLocalLocation, b);
  assert.equal(state.lastLocation, b);
  assert.deepEqual(state.history, {back: [a], forward: []});
  state = navigate(state, 'replace', {...remote});
  assert.equal(state.lastLocation, b);

  state = navigate(state, 'toggle-previous', b, loaded);
  assert.equal(state.location, b);
  assert.deepEqual(state.lastLocation, remote);
  state = navigate(state, 'toggle-previous', remote);
  assert.equal(state.location, remote);
  assert.deepEqual(state.history, {back: [a], forward: []});
  state = apply(state, 'set-working-directory', {location: a});
  state = navigate(state, 'swap-work', a, [entry('old')]);
  assert.equal(state.location, a);
  assert.equal(state.workLocation, remote);
  assert.equal(state.lastLocalLocation, a);
  assert.deepEqual(state.history, {back: [a, remote], forward: []});

  const withoutPrevious = {...initial, location: b, history: {back: [a], forward: []}};
  assert.deepEqual(navigate(withoutPrevious, 'toggle-previous', a).history, {back: [], forward: [b]});
});

test('reducer accepts the phase 2 modals', () => {
  const state = createInitialState();
  for (const modal of ['qcd', 'drives', 'fuzzy', 'confirm']) {
    assert.equal(apply(state, 'set-modal', {modal}).modal, modal);
  }
  assert.equal(apply(state, 'set-modal', {modal: 'unsupported'}), state);
});

test('reducer opens and closes phase 3 modals', () => {
  const initial = createInitialState();
  for (const modal of ['output', 'cmd-history']) {
    const opened = apply(initial, 'set-modal', {modal});
    assert.equal(opened.modal, modal);
    assert.equal(apply(opened, 'close').modal, 'none');
    assert.equal(initial.modal, 'none');
  }
});

test('reducer tracks phase 4 screens and modals independently', () => {
  let state = createInitialState();
  assert.equal(state.screen, 'files');
  for (const screen of ['tree', 'search', 'viewer', 'files']) {
    state = apply(state, 'set-screen', {screen});
    assert.equal(state.screen, screen);
  }
  assert.equal(apply(state, 'set-screen', {screen: 'unknown'}), state);
  for (const modal of ['conflict', 'progress', 'attributes', 'search-input', 'rename-preview']) {
    state = apply(state, 'set-modal', {modal});
    assert.equal(state.modal, modal);
    assert.equal(state.screen, 'files');
    assert.equal(apply(state, 'close').modal, 'none');
  }
});

test('partial and cancelled work deselect only completed top-level sources', () => {
  const entries = [
    entry('done', {kind: 'directory'}), entry('done/child'), entry('failed'), entry('remaining'), entry('skipped'),
  ];
  let state = createInitialState({location: location('/'), entries});
  state = apply(state, 'invert-selection');
  const item = entry => ({entry, source: location(entry.path)});
  const [done, child, failed, remaining, skipped] = entries.map(item);
  for (const status of ['partial', 'cancelled']) {
    const next = apply(state, 'deselect-completed', {
      status, completed: [done], failed: [{item: failed}], remaining: [remaining], skipped: [skipped],
    });
    assert.deepEqual(next.selection, new Set([child, failed, remaining, skipped].map(item => item.source.path)));
    assert.equal(state.selection.size, entries.length);
  }
});

test('MFF preserves selection URIs and cursor ID across batches and reorder', () => {
  const panelEntry = entry('same.txt');
  const a = {id: 'a', entry: panelEntry, location: location('/a/same.txt')};
  const b = {id: 'b', entry: panelEntry, location: location('/b/same.txt')};
  const c = {id: 'c', entry: entry('third.js'), location: location('/third.js')};
  let state = createInitialState({entries: [panelEntry]});
  state = apply(apply(state, 'toggle-selection'), 'speed-search', {text: 'same'});
  state = apply(state, 'set-screen', {screen: 'search'});
  state = apply(state, 'start-job', {slot: 'searchSession'});
  const {jobId} = state.searchSession;
  state = apply(state, 'set-search-hits', {jobId, hits: [a, b]});
  state = apply(state, 'down');
  state = apply(state, 'toggle-selection');
  state = apply(state, 'set-search-hits', {jobId, hits: [a, b, c]});
  state = apply(state, 'finish-search', {jobId});
  assert.equal(apply(state, 'set-search-hits', {jobId, hits: []}), state);
  state = apply(state, 'reorder-search-hits', {jobId, hits: [b, a, c]});
  const aUri = formatVfsUri(a.location);
  const bUri = formatVfsUri(b.location);
  assert.equal(state.searchSession.cursor, 0);
  assert.deepEqual(state.searchSession.selection, new Set([bUri]));
  assert.equal(state.searchSession.running, false);
  assert.equal(apply(state, 'end').searchSession.cursor, 2);

  state = apply(state, 'toggle-all');
  assert.equal(state.searchSession.selection.size, 3);
  assert.equal(apply(state, 'toggle-all').searchSession.selection.size, 0);
  state = apply(state, 'deselect-completed', {scope: 'search', completed: [{source: b.location}]});
  assert.equal(state.searchSession.selection.has(bUri), false);
  assert.equal(state.searchSession.selection.has(aUri), true);
  assert.deepEqual(apply(state, 'invert-selection').searchSession.selection, new Set([bUri]));
  state = apply(state, 'deselect-pattern', {pattern: '*.txt'});
  assert.deepEqual(state.searchSession.selection, new Set([formatVfsUri(c.location)]));
  assert.deepEqual(state.selection, new Set([panelEntry.path]));
  assert.equal(state.search.buffer, 'same');
});

test('job resets and replacements reject stale events without reusing IDs', () => {
  let state = apply(createInitialState(), 'start-job', {slot: 'searchSession'});
  const firstSearch = state.searchSession.jobId;
  state = apply(state, 'start-job', {slot: 'searchSession'});
  assert.equal(apply(state, 'set-search-hits', {jobId: firstSearch, hits: []}), state);
  assert.equal(apply(state, 'finish-search', {jobId: firstSearch}), state);
  const searchId = state.searchSession.jobId;

  const slot = 'operation';
  state = apply(state, 'start-job', {slot, snapshot: {status: 'running'}});
  const jobId = state.operation.jobId;
  assert.ok(jobId > searchId);
  state = apply(state, 'update-job', {slot, jobId, snapshot: {progress: 5}});
  assert.equal(state.operation.progress, 5);
  state = apply(state, 'reset-job', {slot, jobId});
  assert.equal(state.operation, null);
  assert.equal(apply(state, 'update-job', {slot, jobId, snapshot: {progress: 10}}), state);
  state = apply(state, 'start-job', {slot});
  assert.ok(state.operation.jobId > jobId);
  assert.equal(state.searchSession.jobId, searchId);
  assert.equal(apply(state, 'reset-job', {slot, jobId}), state);
  assert.equal(apply(state, 'deselect-completed', {jobId, completed: []}), state);
});

test('shell init generates wrappers for both shell families', () => {
  const unix = renderShellInit('bash');
  assert.equal(renderShellInit('zsh'), unix);
  assert.ok(unix.includes('command m --print-cwd-file "$cwd_file" "$@"'));
  assert.ok(unix.includes('builtin cd -- "$target"'));
  const powershell = renderShellInit('pwsh');
  assert.equal(renderShellInit('powershell'), powershell);
  assert.ok(powershell.includes('& $mdir --print-cwd-file $cwdFile @args'));
  assert.ok(powershell.includes('Set-Location -LiteralPath $target'));
  assert.throws(() => renderShellInit('fish'), /Unsupported shell: fish/);
});
