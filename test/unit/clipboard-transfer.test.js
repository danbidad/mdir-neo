import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MdirApp } from '../../src/app.js';
import { TextEditorBuffer } from '../../src/core/text-editor-buffer.js';
import mdirTheme from '../../src/config/themes/mdir.js';
import { sgrTransition } from '../../src/renderer/ansi.js';
import { ScreenBuffer } from '../../src/renderer/screen-buffer.js';
import { renderMainScreen } from '../../src/ui/views/MainScreenView.js';
import { localLocation } from '../../src/vfs/uri.js';

function createTestApp(startDir, cfgDir) {
  const stdin = new PassThrough();
  const stdout = {
    isTTY: false,
    columns: 100,
    rows: 24,
    write: () => {},
    on: () => {},
    off: () => {},
  };
  return new MdirApp({
    startPath: startDir,
    noAnimation: true,
    stdin,
    stdout,
    env: {},
    configPaths: {
      config: cfgDir,
      cache: path.join(cfgDir, 'cache'),
      state: path.join(cfgDir, 'state'),
    },
  });
}

test('sgrTransition emits SGR 9 for strikethrough and resets when clearing it', () => {
  // Contract: turning strikethrough on emits SGR 9; turning it off triggers a reset.
  const base = { fg: 'white', bg: 'black', bold: false, inverse: false, underline: false, strikethrough: false };
  const struck = { ...base, fg: 'blackBright', strikethrough: true };

  const enter = sgrTransition(base, struck, false, false);
  assert.match(enter, /\x1b\[[0-9;]*9[0-9;]*m/);

  const leave = sgrTransition(struck, base, false, false);
  assert.match(leave, /\x1b\[0;/);
  assert.doesNotMatch(leave, /;9[;m]/);
});

test('MainScreenView dims and strikes through cut clipboard items while keeping copy items normal', () => {
  // Contract: cut items in the current location render with strikethrough=true and
  // dimmed fg (theme.hidden) when unfocused, and keep strikethrough=true under cursor.
  const loc = localLocation('/work', 'linux');
  const entries = [
    { name: 'alpha.txt', path: '/work/alpha.txt', kind: 'file', size: 10, mtimeMs: 0 },
    { name: 'beta.txt', path: '/work/beta.txt', kind: 'file', size: 20, mtimeMs: 0 },
  ];

  // Cut mode with cursor on alpha.txt (index 0) and beta.txt also cut
  const cutBuf = new ScreenBuffer(80, 20);
  renderMainScreen(cutBuf, {
    location: loc,
    workspaceBadge: '[~]',
    displayPath: '/work',
    visibleEntries: entries,
    cursor: 0,
    selection: new Set(),
    columnMode: 1,
    clipboard: { mode: 'cut', sourceSlot: '~', sourceLocation: loc, items: entries },
    cmdline: { active: false },
  }, mdirTheme, { ascii: true });

  const lines = cutBuf.toPlainLines();
  const alphaRow = lines.findIndex(l => l.includes('alpha.txt'));
  const betaRow = lines.findIndex(l => l.includes('beta.txt'));
  assert.ok(alphaRow >= 0 && betaRow >= 0);

  const alphaCol = lines[alphaRow].indexOf('alpha.txt');
  const betaCol = lines[betaRow].indexOf('beta.txt');
  assert.equal(cutBuf.getCell(alphaCol, alphaRow).strikethrough, true);
  assert.equal(cutBuf.getCell(0, alphaRow).strikethrough, false);
  assert.equal(cutBuf.getCell(alphaCol + 'alpha.txt'.length + 1, alphaRow).strikethrough, false);
  assert.equal(cutBuf.getCell(betaCol, betaRow).strikethrough, true);
  assert.equal(cutBuf.getCell(betaCol, betaRow).fg, mdirTheme.hidden);

  // Copy mode should NOT strike through or dim
  const copyBuf = new ScreenBuffer(80, 20);
  renderMainScreen(copyBuf, {
    location: loc,
    workspaceBadge: '[~]',
    displayPath: '/work',
    visibleEntries: entries,
    cursor: 0,
    selection: new Set(),
    columnMode: 1,
    clipboard: { mode: 'copy', sourceSlot: '~', sourceLocation: loc, items: entries },
    cmdline: { active: false },
  }, mdirTheme, { ascii: true });

  assert.equal(copyBuf.getCell(betaCol, betaRow).strikethrough, false);
  assert.notEqual(copyBuf.getCell(betaCol, betaRow).fg, mdirTheme.hidden);
});

test('clipboard copy, cut, paste, conflict resolution, and ESC clear work end-to-end on disk', async () => {
  // Contract: Shift+C/X/V transfers real files via runVfsTransfer with per-item target paths,
  // clears cut clipboard only after successful move, prompts on conflicts, and clears on ESC.
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mdir-clip-'));
  const srcDir = path.join(root, 'src');
  const dstDir = path.join(root, 'dst');
  const cfgDir = path.join(root, '_cfg');
  await fs.mkdir(srcDir);
  await fs.mkdir(dstDir);
  await fs.writeFile(path.join(srcDir, 'hello.txt'), 'hello-v1', 'utf8');
  await fs.writeFile(path.join(srcDir, 'move-me.txt'), 'move-body', 'utf8');

  const app = createTestApp(srcDir, cfgDir);
  try {
    await app.init();
    await app.loadLocation(localLocation(srcDir, app.platform));

    // 1. Copy hello.txt -> dstDir
    const helloIdx = app.visibleEntries.findIndex(e => e.name === 'hello.txt');
    assert.ok(helloIdx >= 0);
    app.ws.cursor = helloIdx;
    await app.executeFileListAction({ type: 'clipboard-copy' });
    assert.equal(app.workspaces.clipboard?.mode, 'copy');

    await app.loadLocation(localLocation(dstDir, app.platform));
    const copyRes = await app.pasteFromClipboard();
    assert.equal(copyRes?.completed.length, 1);
    assert.equal(await fs.readFile(path.join(dstDir, 'hello.txt'), 'utf8'), 'hello-v1');
    assert.equal(await fs.readFile(path.join(srcDir, 'hello.txt'), 'utf8'), 'hello-v1');

    // 2. Conflict on paste: modify src hello.txt, paste again into dstDir, choose overwrite ('o')
    await fs.writeFile(path.join(srcDir, 'hello.txt'), 'hello-v2', 'utf8');
    await app.loadLocation(localLocation(srcDir, app.platform));
    app.ws.cursor = app.visibleEntries.findIndex(e => e.name === 'hello.txt');
    await app.executeFileListAction({ type: 'clipboard-copy' });
    await app.loadLocation(localLocation(dstDir, app.platform));

    const conflictPaste = app.pasteFromClipboard();
    // Wait until conflict menu modal appears
    for (let i = 0; i < 50 && app.modal?.type !== 'menu'; i++) {
      await new Promise(r => setTimeout(r, 10));
    }
    assert.equal(app.modal?.type, 'menu');
    await app.handleModalKey({ key: 'o', ctrl: false, alt: false, shift: false });
    const overwriteRes = await conflictPaste;
    assert.equal(overwriteRes?.completed.length, 1);
    assert.equal(await fs.readFile(path.join(dstDir, 'hello.txt'), 'utf8'), 'hello-v2');

    // 3. Cut move-me.txt -> same folder paste should be rejected and keep clipboard
    await app.loadLocation(localLocation(srcDir, app.platform));
    app.ws.cursor = app.visibleEntries.findIndex(e => e.name === 'move-me.txt');
    await app.executeFileListAction({ type: 'clipboard-cut' });
    assert.equal(app.workspaces.clipboard?.mode, 'cut');

    const sameDirRes = await app.pasteFromClipboard();
    assert.equal(sameDirRes, null);
    assert.equal(app.workspaces.clipboard?.mode, 'cut');

    // 4. Paste cut file into dstDir -> actually moves and clears clipboard
    await app.loadLocation(localLocation(dstDir, app.platform));
    const moveRes = await app.pasteFromClipboard();
    assert.equal(moveRes?.completed.length, 1);
    assert.equal(app.workspaces.clipboard, null);
    assert.equal(await fs.readFile(path.join(dstDir, 'move-me.txt'), 'utf8'), 'move-body');
    await assert.rejects(() => fs.stat(path.join(srcDir, 'move-me.txt')), { code: 'ENOENT' });

    // 5. ESC clears clipboard when selection is empty
    await app.loadLocation(localLocation(srcDir, app.platform));
    app.ws.cursor = app.visibleEntries.findIndex(e => e.name === 'hello.txt');
    await app.executeFileListAction({ type: 'clipboard-cut' });
    assert.equal(app.workspaces.clipboard?.mode, 'cut');
    await app.executeFileListAction({ type: 'escape' });
    assert.equal(app.workspaces.clipboard, null);
  } finally {
    await app.cleanupResources();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('TextEditorBuffer deletes previous word on Ctrl+Backspace', () => {
  // Contract: Ctrl+Backspace removes the word to the left of the cursor.
  const buf = new TextEditorBuffer('hello world foo', { multiline: false });
  buf.moveEnd();
  buf.handleKey({ key: 'backspace', ctrl: true, alt: false, shift: false });
  assert.equal(buf.getText(), 'hello world ');
  buf.handleKey({ key: 'backspace', ctrl: true, alt: false, shift: false });
  assert.equal(buf.getText(), 'hello ');
});

test('Alt+Left/Right and Ctrl+Backspace navigate directory history back and forward', async () => {
  // Contract: loadLocation records per-workspace navHistory; history-back (Alt+Left / Ctrl+Backspace)
  // and history-forward (Alt+Right) step backward/forward through visited folders.
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mdir-navhist-'));
  const dirA = path.join(root, 'a');
  const dirB = path.join(root, 'b');
  const dirC = path.join(root, 'c');
  const cfgDir = path.join(root, '_cfg');
  await fs.mkdir(dirA);
  await fs.mkdir(dirB);
  await fs.mkdir(dirC);

  const app = createTestApp(dirA, cfgDir);
  try {
    await app.init();
    await app.loadLocation(localLocation(dirA, app.platform));
    await app.loadLocation(localLocation(dirB, app.platform));
    await app.loadLocation(localLocation(dirC, app.platform));

    assert.equal(app.ws.location.path, dirC);

    await app.executeFileListAction({ type: 'history-back' });
    assert.equal(app.ws.location.path, dirB);

    await app.executeFileListAction({ type: 'history-back' });
    assert.equal(app.ws.location.path, dirA);

    await app.executeFileListAction({ type: 'history-forward' });
    assert.equal(app.ws.location.path, dirB);

    await app.executeFileListAction({ type: 'history-forward' });
    assert.equal(app.ws.location.path, dirC);
  } finally {
    await app.cleanupResources();
    await fs.rm(root, { recursive: true, force: true });
  }
});
