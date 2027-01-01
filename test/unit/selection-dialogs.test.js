import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MdirApp } from '../../src/app.js';
import { renderInputModal } from '../../src/ui/modals/CommonModals.js';
import { TextEditorBuffer } from '../../src/core/text-editor-buffer.js';
import { ScreenBuffer } from '../../src/renderer/screen-buffer.js';
import { resolveTheme } from '../../src/config/themes/index.js';
import { createInitialState, reducer } from '../../src/core/state.js';

const key = (keyName, extra = {}) => ({
  key: keyName,
  text: keyName.length === 1 ? keyName : '',
  shift: false,
  ctrl: false,
  alt: false,
  meta: false,
  ...extra,
});

async function createTestApp() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mdir-select-dialogs-'));
  const workDir = path.join(dir, 'work');
  const cfgDir = path.join(dir, '_cfg');
  await fs.mkdir(workDir, { recursive: true });
  await fs.mkdir(path.join(workDir, 'alpha-dir'), { recursive: true });
  await fs.mkdir(path.join(workDir, 'beta-dir'), { recursive: true });
  await fs.writeFile(path.join(workDir, 'a.js'), 'console.log(1);');
  await fs.writeFile(path.join(workDir, 'b.js'), 'console.log(2);');
  await fs.writeFile(path.join(workDir, 'note.txt'), 'hello');

  const stdin = new PassThrough();
  const stdout = {
    isTTY: false,
    columns: 80,
    rows: 24,
    write: () => {},
    on: () => {},
    off: () => {},
  };
  const app = new MdirApp({
    startPath: workDir,
    noAnimation: true,
    stdin,
    stdout,
    env: {},
    configPaths: { config: cfgDir, cache: path.join(cfgDir, 'cache'), state: path.join(cfgDir, 'state') },
  });
  await app.init();
  await app.loadLocation(app.ws.location, { recordHistory: true });
  app.closeIntroModal();
  return {
    app,
    workDir,
    cleanup: async () => {
      app.stop?.();
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

function selectedNames(app) {
  return [...app.ws.selection].map(p => path.basename(p)).sort();
}

test('renderInputModal renders checkbox option and hides input cursor when checkbox is focused', () => {
  const theme = resolveTheme('mdir');
  const modal = {
    type: 'input',
    title: 'Select Pattern',
    prompt: '와일드카드 패턴 입력 (예: *.js, *.log)',
    editor: new TextEditorBuffer('*', { multiline: false }),
    checkbox: { label: '디렉터리 포함', checked: false },
    focus: 'input',
  };

  const buf1 = new ScreenBuffer(80, 24);
  const cur1 = renderInputModal(buf1, modal, theme, {});
  assert.ok(cur1 && cur1.visible === true);
  assert.match(buf1.toPlainLines().join('\n'), /\[ \] 디렉터리 포함/);

  modal.checkbox.checked = true;
  modal.focus = 'checkbox';
  const buf2 = new ScreenBuffer(80, 24);
  const cur2 = renderInputModal(buf2, modal, theme, {});
  assert.equal(cur2, null);
  assert.match(buf2.toPlainLines().join('\n'), /\[x\] 디렉터리 포함/);
});

test('select-pattern (+) toggles directory inclusion; deselect-pattern (-) has no checkbox and deselects any match', async () => {
  const { app, cleanup } = await createTestApp();
  try {
    // 1. Default (+) excludes directories
    await app.executeFileListAction({ type: 'select-pattern' });
    assert.equal(app.modal?.type, 'input');
    assert.equal(app.modal.checkbox?.checked, false);
    await app.handleModalKey(key('enter'));
    assert.deepEqual(selectedNames(app), ['a.js', 'b.js', 'note.txt']);

    // 2. (+) with checkbox toggled via Tab + Space includes directories and remembers for session
    app.ws.selection.clear();
    await app.executeFileListAction({ type: 'select-pattern' });
    assert.equal(app.modal?.focus, 'input');
    await app.handleModalKey(key('tab'));
    assert.equal(app.modal?.focus, 'checkbox');
    await app.handleModalKey(key('space'));
    assert.equal(app.modal.checkbox?.checked, true);
    await app.handleModalKey(key('enter'));
    assert.deepEqual(selectedNames(app), ['a.js', 'alpha-dir', 'b.js', 'beta-dir', 'note.txt']);
    assert.equal(app.selectionIncludeDirs, true);

    // 3. (-) opens plain input modal without checkbox and deselects matching selected entries (files & dirs)
    await app.executeFileListAction({ type: 'deselect-pattern' });
    assert.equal(app.modal?.type, 'input');
    assert.equal(app.modal.checkbox, null);
    await app.handleModalKey(key('enter'));
    assert.deepEqual(selectedNames(app), []);
  } finally {
    await cleanup();
  }
});

test('invert-selection (*) runs immediately without modal and follows session selectionIncludeDirs', async () => {
  const { app, workDir, cleanup } = await createTestApp();
  try {
    // Pre-select one file and one directory
    app.ws.selection.add(path.join(workDir, 'a.js'));
    app.ws.selection.add(path.join(workDir, 'alpha-dir'));

    // 1. Default (selectionIncludeDirs=false): directories stay untouched, files invert immediately
    await app.executeFileListAction({ type: 'invert-selection' });
    assert.equal(app.modal, null);
    assert.deepEqual(selectedNames(app), ['alpha-dir', 'b.js', 'note.txt']);

    // 2. Enable includeDirs via (+) dialog, then (*) inverts both files and directories immediately
    await app.executeFileListAction({ type: 'select-pattern' });
    await app.handleModalKey(key('tab'));
    await app.handleModalKey(key('space'));
    await app.handleModalKey(key('enter'));
    assert.equal(app.selectionIncludeDirs, true);
    assert.deepEqual(selectedNames(app), ['a.js', 'alpha-dir', 'b.js', 'beta-dir', 'note.txt']);

    app.ws.selection.delete(path.join(workDir, 'b.js'));
    app.ws.selection.delete(path.join(workDir, 'beta-dir'));
    await app.executeFileListAction({ type: 'invert-selection' });
    assert.equal(app.modal, null);
    assert.deepEqual(selectedNames(app), ['b.js', 'beta-dir']);
  } finally {
    await cleanup();
  }
});

test('invert-selection via (=) always includes directories regardless of selectionIncludeDirs', async () => {
  const { app, workDir, cleanup } = await createTestApp();
  try {
    assert.equal(app.selectionIncludeDirs, false);
    app.ws.selection.add(path.join(workDir, 'a.js'));
    app.ws.selection.add(path.join(workDir, 'alpha-dir'));

    // (=) passes includeDirs: true, so both files and directories invert even when selectionIncludeDirs is false
    await app.executeFileListAction({ type: 'invert-selection', includeDirs: true });
    assert.equal(app.modal, null);
    assert.deepEqual(selectedNames(app), ['b.js', 'beta-dir', 'note.txt']);
    // Does not mutate selectionIncludeDirs for (*)
    assert.equal(app.selectionIncludeDirs, false);
  } finally {
    await cleanup();
  }
});

test('directory symlinks/junctions follow includeDirs in +, *, = while file symlinks behave as files', async () => {
  const { app, workDir, cleanup } = await createTestApp();
  try {
    app.visibleEntries = [
      ...app.visibleEntries,
      { name: 'dir-link', path: path.join(workDir, 'dir-link'), kind: 'symlink', linkTargetKind: 'directory', size: 0, mtimeMs: 0 },
      { name: 'file-link', path: path.join(workDir, 'file-link'), kind: 'symlink', size: 0, mtimeMs: 0 },
    ];

    // Default includeDirs=false: (*) selects files and file-link, but skips dirs and dir-link
    await app.executeFileListAction({ type: 'invert-selection' });
    assert.deepEqual(selectedNames(app), ['a.js', 'b.js', 'file-link', 'note.txt']);

    // (=) always includes dirs and dir-link
    await app.executeFileListAction({ type: 'invert-selection', includeDirs: true });
    assert.deepEqual(selectedNames(app), ['alpha-dir', 'beta-dir', 'dir-link']);
  } finally {
    await cleanup();
  }
});

test('F12 quits unconditionally from pulldown menu, input modal, and active command line', async () => {
  const { app, cleanup } = await createTestApp();
  try {
    let shutdownCount = 0;
    app.shutdown = async () => { shutdownCount += 1; };

    // 1. From pulldown menu
    await app.executeFileListAction({ type: 'pulldown-menu' });
    assert.equal(app.modal?.type, 'pulldown');
    await app.handleKey(key('f12'));
    assert.equal(shutdownCount, 1);

    // 2. From an open text input modal mid-typing
    app.modal = null;
    await app.executeFileListAction({ type: 'select-pattern' });
    assert.equal(app.modal?.type, 'input');
    await app.handleKey(key('f12'));
    assert.equal(shutdownCount, 2);

    // 3. From focused command line mid-typing
    app.modal = null;
    app.cmdline.focus();
    await app.handleKey({ key: 'a', text: 'a', ctrl: false, alt: false, shift: false, raw: 'a' });
    await app.handleKey(key('f12'));
    assert.equal(shutdownCount, 3);
  } finally {
    await cleanup();
  }
});

test('select-same-ext action is removed and no longer mutates selection', async () => {
  const { app, cleanup } = await createTestApp();
  try {
    const fileIdx = app.visibleEntries.findIndex(e => e.name === 'a.js');
    assert.ok(fileIdx >= 0);
    app.ws.cursor = fileIdx;
    await app.executeFileListAction({ type: 'select-same-ext' });
    assert.deepEqual(selectedNames(app), []);
  } finally {
    await cleanup();
  }
});

test('core state reducer supports includeDirs option for +, -, * actions', () => {
  const entries = [
    { name: '..', path: '/work', kind: 'parent', size: 0 },
    { name: 'dirA', path: '/work/dirA', kind: 'directory', size: 0 },
    { name: 'a.js', path: '/work/a.js', kind: 'file', size: 10 },
    { name: 'b.txt', path: '/work/b.txt', kind: 'file', size: 20 },
  ];
  let state = {
    ...createInitialState(),
    entries,
    visibleEntries: entries,
    selection: new Set(),
  };

  state = reducer(state, { type: 'select-pattern', pattern: '*', includeDirs: false });
  assert.deepEqual([...state.selection].sort(), ['/work/a.js', '/work/b.txt']);

  state = reducer(state, { type: 'invert-selection', includeDirs: false });
  assert.deepEqual([...state.selection].sort(), []);

  state = reducer(state, { type: 'invert-selection', includeDirs: true });
  assert.deepEqual([...state.selection].sort(), ['/work/a.js', '/work/b.txt', '/work/dirA']);

  state = reducer(state, { type: 'deselect-pattern', pattern: '*', includeDirs: false });
  assert.deepEqual([...state.selection].sort(), ['/work/dirA']);
});

test('MC-style Shift+Arrow toggles only the passed-over item(s) and moves cursor; Shift+Home/End include endpoints', async () => {
  const { app, cleanup } = await createTestApp();
  try {
    // Entries are: .., alpha-dir, beta-dir, a.js, b.js, note.txt (sorted dirs then files)
    const names = app.visibleEntries.map(e => e.name);
    assert.equal(names[0], '..');
    const firstFileIdx = names.indexOf('a.js');
    assert.ok(firstFileIdx >= 1);

    // Single Shift+Down on a.js toggles ONLY a.js (1 file) and moves cursor to b.js
    app.ws.cursor = firstFileIdx;
    await app.executeFileListAction({ type: 'select-down' });
    assert.equal(app.ws.cursor, firstFileIdx + 1);
    assert.deepEqual(selectedNames(app), ['a.js']);

    // Second Shift+Down on b.js toggles b.js and moves cursor to note.txt
    await app.executeFileListAction({ type: 'select-down' });
    assert.equal(app.ws.cursor, firstFileIdx + 2);
    assert.deepEqual(selectedNames(app), ['a.js', 'b.js']);

    // Shift+Down on last item (note.txt) toggles note.txt in place
    await app.executeFileListAction({ type: 'select-down' });
    assert.equal(app.ws.cursor, firstFileIdx + 2);
    assert.deepEqual(selectedNames(app), ['a.js', 'b.js', 'note.txt']);

    // Shift+Up on selected note.txt toggles note.txt off and moves cursor to b.js
    await app.executeFileListAction({ type: 'select-up' });
    assert.equal(app.ws.cursor, firstFileIdx + 1);
    assert.deepEqual(selectedNames(app), ['a.js', 'b.js']);

    // Starting on '..' skips '..' without selecting it and moves to index 1
    app.ws.selection.clear();
    app.ws.cursor = 0;
    await app.executeFileListAction({ type: 'select-down' });
    assert.equal(app.ws.cursor, 1);
    assert.deepEqual(selectedNames(app), []);

    // Shift+End toggles from cursor through last item inclusive; Shift+Home toggles from cursor through top (skipping '..')
    app.ws.cursor = firstFileIdx;
    await app.executeFileListAction({ type: 'select-end' });
    assert.equal(app.ws.cursor, names.length - 1);
    assert.deepEqual(selectedNames(app), ['a.js', 'b.js', 'note.txt']);

    app.ws.selection.clear();
    app.ws.cursor = firstFileIdx;
    await app.executeFileListAction({ type: 'select-home' });
    assert.equal(app.ws.cursor, 0);
    assert.deepEqual(selectedNames(app), ['a.js', 'alpha-dir', 'beta-dir']);
  } finally {
    await cleanup();
  }
});
