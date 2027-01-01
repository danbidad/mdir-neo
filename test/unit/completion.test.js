import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MdirApp } from '../../src/app.js';
import { ScreenBuffer } from '../../src/renderer/screen-buffer.js';
import { renderCompletionModal } from '../../src/ui/modals/CommonModals.js';
import mdirTheme from '../../src/config/themes/mdir.js';
import {
  clearExecutableCache,
  filterCompletionCandidates,
  formatCompletedToken,
  listPathCandidates,
  listPathExecutables,
  longestCommonPrefix,
  parseCompletionContext,
} from '../../src/shell/completion.js';

test('parseCompletionContext distinguishes command position, piped commands, and path arguments', () => {
  const cmdCtx = parseCompletionContext('gi', 2, { platform: 'win32', dialect: 'powershell' });
  assert.equal(cmdCtx.mode, 'command');
  assert.equal(cmdCtx.prefix, 'gi');
  assert.equal(cmdCtx.tokenStart, 0);

  const emptyCmd = parseCompletionContext('', 0, { platform: 'linux', dialect: 'posix' });
  assert.equal(emptyCmd.mode, 'command');
  assert.equal(emptyCmd.prefix, '');

  const pipeCmd = parseCompletionContext('ls -la | gr', 11, { platform: 'linux', dialect: 'posix' });
  assert.equal(pipeCmd.mode, 'command');
  assert.equal(pipeCmd.prefix, 'gr');
  assert.equal(pipeCmd.tokenStart, 9);

  const pathArg = parseCompletionContext('cat src/ui/mo', 13, { platform: 'linux', dialect: 'posix' });
  assert.equal(pathArg.mode, 'path');
  assert.equal(pathArg.dirPart, 'src/ui/');
  assert.equal(pathArg.prefix, 'mo');
  assert.equal(pathArg.tokenStart, 4);

  const localExec = parseCompletionContext('.\\scr', 5, { platform: 'win32', dialect: 'powershell' });
  assert.equal(localExec.mode, 'path');
  assert.equal(localExec.dirPart, '.\\');
  assert.equal(localExec.prefix, 'scr');
});

test('listPathExecutables full-searches PATH directories and deduplicates with shell builtins', async () => {
  clearExecutableCache();
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mdir-path-'));
  try {
    const binA = path.join(tmp, 'binA');
    const binB = path.join(tmp, 'binB');
    await fs.mkdir(binA);
    await fs.mkdir(binB);
    await fs.writeFile(path.join(binA, 'mytool.exe'), '');
    await fs.writeFile(path.join(binA, 'alpha.cmd'), '');
    await fs.writeFile(path.join(binA, 'readme.txt'), '');
    await fs.writeFile(path.join(binB, 'MYTOOL.EXE'), '');
    await fs.writeFile(path.join(binB, 'beta.ps1'), '');

    const items = await listPathExecutables({
      env: { PATH: `${binA};${binB}`, PATHEXT: '.EXE;.CMD;.BAT' },
      platform: 'win32',
      dialect: 'powershell',
      bypassCache: true,
    });
    const names = items.map(i => i.value.toLowerCase());
    assert.ok(names.includes('mytool'));
    assert.ok(names.includes('alpha'));
    assert.ok(names.includes('beta'));
    assert.ok(names.includes('get-childitem')); // PowerShell builtin
    assert.ok(!names.includes('readme'));
    assert.equal(names.filter(n => n === 'mytool').length, 1);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('filterCompletionCandidates ranks prefix before substring and formatCompletedToken escapes paths', () => {
  const pool = [
    { value: 'my-git', label: 'my-git', kind: 'command' },
    { value: 'git', label: 'git', kind: 'command' },
    { value: 'gitk', label: 'gitk', kind: 'command' },
  ];
  const filtered = filterCompletionCandidates(pool, 'git');
  assert.deepEqual(filtered.map(i => i.value), ['git', 'gitk', 'my-git']);
  assert.equal(longestCommonPrefix(['git-diff', 'git-log', 'git-status']), 'git-');

  const fileCtx = { mode: 'path', dirPart: 'docs/' };
  assert.equal(
    formatCompletedToken({ value: 'my notes.txt', isDir: false }, fileCtx, { dialect: 'posix', platform: 'linux' }),
    "'docs/my notes.txt' ",
  );
  assert.equal(
    formatCompletedToken({ value: 'sub', isDir: true }, fileCtx, { dialect: 'posix', platform: 'linux' }),
    'docs/sub/',
  );
});

test('MdirApp F5 completion completes single match inline, opens filterable modal for multiple matches, and full-searches commands', async () => {
  clearExecutableCache();
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mdir-comp-app-'));
  try {
    const binDir = path.join(tmp, 'bin');
    const workDir = path.join(tmp, 'work');
    await fs.mkdir(binDir);
    await fs.mkdir(workDir);
    await fs.writeFile(path.join(binDir, 'zalpha.exe'), '');
    await fs.writeFile(path.join(binDir, 'zbeta.exe'), '');
    await fs.writeFile(path.join(binDir, 'zgamma.cmd'), '');
    await fs.writeFile(path.join(workDir, 'unique-file.txt'), 'hi');
    await fs.writeFile(path.join(workDir, 'report-2025.txt'), 'a');
    await fs.writeFile(path.join(workDir, 'report-2026.txt'), 'b');

    const app = new MdirApp({
      startPath: workDir,
      env: { ...process.env, PATH: binDir, PATHEXT: '.EXE;.CMD' },
      platform: 'win32',
      configPaths: {
        config: path.join(tmp, 'cfg'),
        state: path.join(tmp, 'state'),
        cache: path.join(tmp, 'cache'),
      },
      stdout: { isTTY: false, columns: 80, rows: 24, write() {} },
      stdin: { isTTY: false },
    });
    app.requestRender = () => {};
    app.syncImePolicy = () => {};
    app.workspaces = { current: { location: { scheme: 'local', path: workDir } } };

    // 1. Single path match completes immediately inline via F5
    app.cmdline.prefill('type uni', null, { focus: true });
    await app.handleKey({ key: 'f5', ctrl: false, alt: false, shift: false });
    assert.equal(app.modal, null);
    assert.equal(app.cmdline.text, 'type unique-file.txt ');

    // Tab inside command line switches back to file list preserving text (does not trigger completion)
    await app.handleKey({ key: 'tab', ctrl: false, alt: false, shift: false });
    assert.equal(app.modal, null);
    assert.equal(app.cmdline.focused, false);
    assert.equal(app.cmdline.text, 'type unique-file.txt ');

    // 2. Multiple command matches -> full-search PATH and open filterable completion modal via F5
    app.cmdline.prefill('z', null, { focus: true });
    await app.handleKey({ key: 'f5', ctrl: false, alt: false, shift: false });
    assert.equal(app.modal?.type, 'completion');
    assert.equal(app.modal.title, 'Select Command');
    assert.equal(app.modal.titleHotkey, undefined);
    assert.deepEqual(app.modal.items.map(i => i.value), ['zalpha', 'zbeta', 'zgamma']);

    // Render completion modal cleanly
    const buf = new ScreenBuffer(80, 24, { fg: 'white', bg: 'black' });
    const cursorPos = renderCompletionModal(buf, app.modal, mdirTheme, { ascii: false, noColor: false });
    assert.equal(cursorPos.visible, true);
    const plainLines = buf.toPlainLines();
    const filterRow = plainLines.findIndex(line => line.includes('Filter:'));
    assert.ok(filterRow >= 2);
    assert.equal(plainLines[filterRow - 1].replace(/[│|\s]/g, ''), '');
    assert.equal(plainLines.join('\n').includes('범위 좁히기'), false);

    // Clearing Filter to empty shows no items
    await app.handleKey({ key: 'backspace', ctrl: false, alt: false, shift: false });
    assert.equal(app.modal.editor.getText(), '');
    assert.deepEqual(app.modal.items, []);
    const emptyBuf = new ScreenBuffer(80, 24, { fg: 'white', bg: 'black' });
    renderCompletionModal(emptyBuf, app.modal, mdirTheme, { ascii: false, noColor: false });
    assert.equal(emptyBuf.toPlainLines().join('\n').includes('일치하는 항목 없음'), false);

    // Re-type 'z' and 'b' inside modal to narrow down to 'zbeta'
    await app.handleKey({ key: 'z', text: 'z', ctrl: false, alt: false, shift: false });
    await app.handleKey({ key: 'b', text: 'b', ctrl: false, alt: false, shift: false });
    assert.equal(app.modal.editor.getText(), 'zb');
    assert.deepEqual(app.modal.items.map(i => i.value), ['zbeta']);

    // Backspace widens list back to all 'z*' commands
    await app.handleKey({ key: 'backspace', ctrl: false, alt: false, shift: false });
    assert.equal(app.modal.items.length, 3);

    // End moves to last item ('zgamma'), Home moves back to first ('zalpha'), Down moves to 'zbeta'
    await app.handleKey({ key: 'end', ctrl: false, alt: false, shift: false });
    assert.equal(app.modal.cursor, 2);
    await app.handleKey({ key: 'home', ctrl: false, alt: false, shift: false });
    assert.equal(app.modal.cursor, 0);
    await app.handleKey({ key: 'down', ctrl: false, alt: false, shift: false });
    assert.equal(app.modal.cursor, 1);

    // Enter applies 'zbeta ' to command line and returns focus
    await app.handleKey({ key: 'enter', ctrl: false, alt: false, shift: false });
    assert.equal(app.modal, null);
    assert.equal(app.cmdline.focused, true);
    assert.equal(app.cmdline.text, 'zbeta ');
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('History/menu modal supports Home, End, PageUp, and PageDown navigation', async () => {
  const app = new MdirApp({
    startPath: os.tmpdir(),
    configPaths: {
      config: path.join(os.tmpdir(), 'mdir-menu-nav-cfg'),
      state: path.join(os.tmpdir(), 'mdir-menu-nav-state'),
      cache: path.join(os.tmpdir(), 'mdir-menu-nav-cache'),
    },
    stdout: { isTTY: false, columns: 80, rows: 24, write() {} },
    stdin: { isTTY: false },
  });
  app.requestRender = () => {};
  app.syncImePolicy = () => {};
  const entries = Array.from({ length: 30 }, (_, i) => `cmd-${30 - i}`);
  app.refreshCommandHistory = async () => entries;

  await app.openCommandHistoryModal();
  assert.equal(app.modal.cursor, 29);

  await app.handleKey({ key: 'home', ctrl: false, alt: false, shift: false });
  assert.equal(app.modal.cursor, 0);

  await app.handleKey({ key: 'pagedown', ctrl: false, alt: false, shift: false });
  assert.ok(app.modal.cursor > 0 && app.modal.cursor < 29);

  await app.handleKey({ key: 'end', ctrl: false, alt: false, shift: false });
  assert.equal(app.modal.cursor, 29);

  await app.handleKey({ key: 'pageup', ctrl: false, alt: false, shift: false });
  assert.ok(app.modal.cursor < 29 && app.modal.cursor > 0);
});

test('Command-line mode handles F1 help, F3 history, F4 completion, and ignores F9', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mdir-cmd-fkeys-'));
  try {
    await fs.writeFile(path.join(tmp, 'file1.txt'), '1');
    await fs.writeFile(path.join(tmp, 'file2.txt'), '2');

    const app = new MdirApp({
      startPath: tmp,
      configPaths: {
        config: path.join(tmp, '.cfg'),
        state: path.join(tmp, '.state'),
        cache: path.join(tmp, '.cache'),
      },
      stdout: { isTTY: false, columns: 100, rows: 24, write() {} },
      stdin: { isTTY: false },
    });
    app.requestRender = () => {};
    app.syncImePolicy = () => {};
    app.refreshCommandHistory = async () => ['git status', 'ls -la'];
    await app.init();
    await app.loadLocation(app.ws.location, { recordHistory: false });
    app.closeIntroModal();

    app.cmdline.focus();

    // F9 does not open pulldown menu in command-line mode
    await app.handleKey({ key: 'f9', ctrl: false, alt: false, shift: false });
    assert.equal(app.modal, null);
    assert.equal(app.cmdline.focused, true);

    // F1 opens command-line help modal and Esc returns focus to command line
    await app.handleKey({ key: 'f1', ctrl: false, alt: false, shift: false });
    assert.equal(app.modal?.type, 'menu');
    assert.equal(app.modal.title, 'Command Help');
    assert.equal(app.modal.readOnly, true);
    await app.handleKey({ key: 'escape', ctrl: false, alt: false, shift: false });
    assert.equal(app.modal, null);
    assert.equal(app.cmdline.focused, true);

    // F3 opens command history modal (same as Alt+H)
    await app.handleKey({ key: 'f3', ctrl: false, alt: false, shift: false });
    assert.equal(app.modal?.type, 'menu');
    assert.equal(app.modal.title, 'History');
    await app.handleKey({ key: 'escape', ctrl: false, alt: false, shift: false });
    assert.equal(app.modal, null);
    assert.equal(app.cmdline.focused, true);

    // F4 opens unified Job menu (same as Ctrl/Alt+J) and Esc returns focus to command line
    app.ws.cursor = app.visibleEntries.findIndex(e => e.name === 'file1.txt');
    await app.handleKey({ key: 'f4', ctrl: false, alt: false, shift: false });
    assert.equal(app.modal?.type, 'job-menu');
    await app.handleKey({ key: 'escape', ctrl: false, alt: false, shift: false });
    assert.equal(app.modal, null);
    assert.equal(app.cmdline.focused, true);

    // F5 triggers select file/folder completion
    app.cmdline.editor.setText('cat file');
    await app.handleKey({ key: 'f5', ctrl: false, alt: false, shift: false });
    assert.equal(app.modal?.type, 'completion');
    assert.equal(app.modal.items.length, 2);
    await app.handleKey({ key: 'escape', ctrl: false, alt: false, shift: false });
    assert.equal(app.modal, null);
    assert.equal(app.cmdline.focused, true);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
