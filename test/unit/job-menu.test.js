import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MdirApp } from '../../src/app.js';
import { normalizeConfig } from '../../src/config/schema.js';
import { resolveTheme } from '../../src/config/themes/index.js';
import { ScreenBuffer } from '../../src/renderer/screen-buffer.js';
import { renderJobMenuModal } from '../../src/ui/modals/JobMenuModal.js';

const key = (k, opts = {}) => ({
  key: k,
  text: k.length === 1 && !opts.ctrl && !opts.alt ? k : '',
  ctrl: Boolean(opts.ctrl),
  alt: Boolean(opts.alt),
  shift: Boolean(opts.shift),
  meta: false,
  raw: k,
});

async function createTestApp() {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mdir-jobmenu-'));
  const workDir = path.join(tmp, 'work');
  await fs.mkdir(path.join(workDir, 'sub-dir'), { recursive: true });
  await fs.writeFile(path.join(workDir, 'alpha.txt'), 'hello\n');
  await fs.writeFile(path.join(workDir, 'beta.txt'), 'world\n');

  const app = new MdirApp({
    startPath: workDir,
    configPaths: {
      config: path.join(tmp, 'cfg'),
      state: path.join(tmp, 'state'),
      cache: path.join(tmp, 'cache'),
    },
    stdout: { isTTY: false, columns: 100, rows: 30, write() {} },
    stdin: { isTTY: false },
  });
  app.requestRender = () => {};
  app.syncImePolicy = () => {};
  await app.init();
  await app.loadLocation(app.ws.location, { recordHistory: false });
  app.closeIntroModal();
  return {
    app,
    workDir,
    cleanup: () => fs.rm(tmp, { recursive: true, force: true }),
  };
}

test('normalizeConfig migrates legacy myMenu entries into unified jobs with folders', () => {
  const cfg = normalizeConfig({
    jobs: [{ id: 'j1', name: 'Count', template: 'wc -l {{files}}', target: 'multi-file', mode: 'confirm' }],
    myMenu: [{ id: 'm1', name: 'Status', template: 'git status', mode: 'confirm' }],
  });
  assert.equal('myMenu' in cfg, false);
  assert.deepEqual(cfg.jobs.map(j => j.id), ['j1', 'm1']);
  assert.equal(cfg.jobs[0].folder, '');
  assert.equal(cfg.jobs[1].folder, '');
});

test('Unified Job Menu supports folders, immediate-run vs edit-in-cmdline, and saving from command line', async () => {
  const { app, cleanup } = await createTestApp();
  try {
    // Cursor on alpha.txt (single file)
    app.ws.cursor = app.visibleEntries.findIndex(e => e.name === 'alpha.txt');
    app.openJobMenu();
    assert.equal(app.modal?.type, 'job-menu');
    assert.equal(app.modal.currentFolder, '');
    assert.deepEqual([...app.modal.items.map(i => i.name)].sort(), ['Git', '파일']);

    // Render check: shows folders and hint bar
    const buf = new ScreenBuffer(90, 24);
    renderJobMenuModal(buf, app.modal, resolveTheme('mdir'));
    const rendered = buf.toPlainLines().join('\n');
    assert.match(rendered, /My Job Templates \(\/\)/);
    assert.match(rendered, /Git\//);
    assert.match(rendered, /파일\//);

    // Enter '파일' folder
    app.modal.cursor = app.modal.items.findIndex(i => i.name === '파일');
    await app.handleModalKey(key('enter'));
    assert.equal(app.modal.currentFolder, '파일');
    assert.equal(app.modal.items[0].kind, 'parent');

    // Check canRunNow flags for single file target alpha.txt
    const byId = id => app.modal.items.find(i => i.id === id);
    assert.equal(byId('job-grep').canRunNow, false); // has {{cursor}}
    assert.equal(byId('job-wc').canRunNow, true);    // {{files}} satisfied by cursor file
    assert.equal(byId('job-du').canRunNow, false);   // {{dir}} not satisfied by regular file

    // Pressing Enter on canRunNow=true (job-wc) opens immediate command confirm modal
    const wcIdx = app.modal.items.findIndex(i => i.id === 'job-wc');
    app.modal.cursor = wcIdx;
    await app.handleModalKey(key('enter'));
    assert.equal(app.modal?.type, 'cmd-confirm');
    assert.match(app.modal.command, /^wc -l .*alpha\.txt/);

    // Reopen '파일' folder and press 'e' on job-wc -> loads into command line for editing instead of immediate confirm
    app.openJobMenu({ folder: '파일' });
    app.modal.cursor = app.modal.items.findIndex(i => i.id === 'job-wc');
    await app.handleModalKey(key('e'));
    assert.equal(app.modal, null);
    assert.equal(app.cmdline.focused, true);
    assert.match(app.cmdline.text, /^wc -l .*alpha\.txt/);

    // Press Enter on canRunNow=false (job-grep with {{cursor}}) -> loads into command line at cursor marker
    app.openJobMenu({ folder: '파일' });
    app.modal.cursor = app.modal.items.findIndex(i => i.id === 'job-grep');
    await app.handleModalKey(key('enter'));
    assert.equal(app.modal, null);
    assert.equal(app.cmdline.focused, true);
    assert.match(app.cmdline.text, /^grep -n "" .*alpha\.txt/);
    assert.equal(app.cmdline.getCursorOffset(), 9);

    // Save current command-line content directly to Job Menu via Ctrl+S in command-line mode
    app.cmdline.editor.setText('rg --hidden TODO {{files}}');
    await app.handleKey(key('s', { ctrl: true }));
    assert.equal(app.modal?.type, 'input');
    app.modal.editor.setText('검색/TODO 찾기');
    await app.handleModalKey(key('enter'));
    assert.equal(app.modal, null);
    assert.equal(app.cmdline.focused, true);
    const saved = app.config.jobs.find(j => j.name === 'TODO 찾기');
    assert.ok(saved);
    assert.equal(saved.folder, '검색');
    assert.equal(saved.template, 'rg --hidden TODO {{files}}');
    assert.ok(app.config.jobFolders.includes('검색'));

    // Create a new folder via 'k' inside Job Menu, then delete it via 'delete'
    app.openJobMenu();
    await app.handleModalKey(key('k'));
    assert.equal(app.modal?.type, 'input');
    app.modal.editor.setText('임시폴더');
    await app.handleModalKey(key('enter'));
    assert.equal(app.modal?.type, 'job-menu');
    assert.ok(app.config.jobFolders.includes('임시폴더'));

    const tempIdx = app.modal.items.findIndex(i => i.kind === 'folder' && i.name === '임시폴더');
    assert.ok(tempIdx >= 0);
    app.modal.cursor = tempIdx;
    await app.handleModalKey(key('delete'));
    assert.equal(app.modal?.type, 'confirm');
    await app.handleModalKey(key('enter'));
    assert.equal(app.modal?.type, 'job-menu');
    assert.equal(app.config.jobFolders.includes('임시폴더'), false);
  } finally {
    await cleanup();
  }
});
