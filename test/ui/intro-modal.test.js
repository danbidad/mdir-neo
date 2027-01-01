import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { MdirApp } from '../../src/app.js';
import { ScreenBuffer } from '../../src/renderer/screen-buffer.js';
import { displayWidth } from '../../src/ui/layout.js';
import { renderIntroModal } from '../../src/ui/modals/CommonModals.js';
import mdirTheme from '../../src/config/themes/mdir.js';

const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));

test('renderIntroModal draws Mdir NEO splash with package version, author, and magenta/white DOS style', () => {
  const buf = new ScreenBuffer(80, 24, { fg: 'white', bg: 'black' });
  const cursor = renderIntroModal(buf, { type: 'intro' }, mdirTheme, { ascii: false, noColor: false });

  assert.equal(cursor, null);
  const plain = buf.toPlainLines().join('\n');
  const expectedTitle = `Mdir NEO v${pkg.version}, 한재윤`;
  assert.ok(plain.includes(expectedTitle), `expected title "${expectedTitle}"`);
  assert.ok(plain.includes('한국의 전설, Mdir III의 후속을 자처합니다.'));
  assert.ok(plain.includes('누구든 사용하셔도 좋습니다.'));
  assert.match(plain, /┌─+┐/);
  assert.match(plain, /└─+┘/);

  const titleRow = buf.toPlainLines().findIndex(line => line.includes(expectedTitle));
  const titleCol = buf.toPlainLines()[titleRow].indexOf('M');
  const titleCell = buf.getCell(titleCol, titleRow);
  assert.equal(titleCell.fg, 'black');
  assert.equal(titleCell.bg, 'whiteBright');

  const bodyRow = buf.toPlainLines().findIndex(line => line.includes('한국의 전설'));
  assert.equal(bodyRow, titleRow + 2);
  const bodyCol = buf.toPlainLines()[bodyRow].indexOf('한');
  const bodyCell = buf.getCell(bodyCol, bodyRow);
  assert.equal(bodyCell.fg, 'whiteBright');
  assert.equal(bodyCell.bg, 'magenta');

  const highlightRow = buf.toPlainLines().findIndex(line => line.includes('누구든 사용하셔도 좋습니다.'));
  assert.equal(highlightRow, titleRow + 3);
  const highlightCol = buf.toPlainLines()[highlightRow].indexOf('누');
  const highlightCell = buf.getCell(highlightCol, highlightRow);
  assert.equal(highlightCell.fg, 'yellowBright');
  assert.equal(highlightCell.bg, 'magenta');
  assert.equal(highlightCell.bold, true);

  // Verify no outer magenta margin outside the single-line border.
  const topRow = buf.toPlainLines().findIndex(line => line.includes('┌'));
  const leftCol = buf.toPlainLines()[topRow].indexOf('┌');
  assert.equal(buf.getCell(leftCol - 1, topRow).bg, 'black');
});

test('renderIntroModal handles ascii borders and narrow terminals cleanly', () => {
  const buf = new ScreenBuffer(40, 12, { fg: 'white', bg: 'black' });
  renderIntroModal(buf, { type: 'intro' }, mdirTheme, { ascii: true, noColor: true });

  const plain = buf.toPlainLines().join('\n');
  assert.match(plain, /\+-+\+/);
  assert.ok(buf.toPlainLines().every(line => displayWidth(line) === 40));
});

test('MdirApp dismisses intro modal on any key press, cancels timer, and executes the key', async () => {
  const cases = [
    { ev: { key: 'f10', ctrl: false, alt: false, shift: false }, expectedType: 'mcd' },
    { ev: { key: 'f1', ctrl: false, alt: false, shift: false }, expectedType: 'help' },
    { ev: { key: 'down', ctrl: false, alt: false, shift: false }, expectedType: 'down' },
    { ev: { key: 'enter', ctrl: false, alt: false, shift: false }, expectedType: 'open' },
    { ev: { key: 'space', ctrl: false, alt: false, shift: false }, expectedType: 'toggle-selection' },
    { ev: { key: 'escape', ctrl: false, alt: false, shift: false }, expectedType: 'escape' },
    { ev: { key: 'a', ctrl: false, alt: false, shift: false }, expectedType: 'jump-search' },
  ];

  for (const { ev, expectedType } of cases) {
    const app = new MdirApp({
      startPath: os.tmpdir(),
      configPaths: {
        config: path.join(os.tmpdir(), 'mdir-intro-test-cfg'),
        state: path.join(os.tmpdir(), 'mdir-intro-test-state'),
        cache: path.join(os.tmpdir(), 'mdir-intro-test-cache'),
      },
      stdout: { isTTY: false, columns: 80, rows: 24, write() {} },
      stdin: { isTTY: false },
    });
    let renderCount = 0;
    const executed = [];
    app.requestRender = () => { renderCount += 1; };
    app.syncImePolicy = () => {};
    app.executeFileListAction = async action => {
      executed.push(action);
    };

    app.openIntroModal(5000);
    assert.equal(app.modal?.type, 'intro');
    assert.notEqual(app.introTimer, null);

    await app.handleKey(ev);
    assert.equal(app.modal, null, `intro modal should close on key=${ev.key}`);
    assert.equal(app.introTimer, null, `intro timer should be cleared on key=${ev.key}`);
    assert.equal(executed.length, 1, `underlying action should execute on key=${ev.key}`);
    assert.equal(executed[0].type, expectedType, `expected action ${expectedType} on key=${ev.key}`);
    assert.equal(renderCount, 1, `should re-render on key=${ev.key}`);
  }
});

test('MdirApp dismisses intro modal and re-renders even on an unbound key', async () => {
  const app = new MdirApp({
    startPath: os.tmpdir(),
    configPaths: {
      config: path.join(os.tmpdir(), 'mdir-intro-test-cfg'),
      state: path.join(os.tmpdir(), 'mdir-intro-test-state'),
      cache: path.join(os.tmpdir(), 'mdir-intro-test-cache'),
    },
    stdout: { isTTY: false, columns: 80, rows: 24, write() {} },
    stdin: { isTTY: false },
  });
  let renderCount = 0;
  let executedCount = 0;
  app.requestRender = () => { renderCount += 1; };
  app.syncImePolicy = () => {};
  app.executeFileListAction = async () => { executedCount += 1; };

  app.openIntroModal(5000);
  await app.handleKey({ key: ';', ctrl: false, alt: false, shift: false });

  assert.equal(app.modal, null);
  assert.equal(app.introTimer, null);
  assert.equal(executedCount, 0);
  assert.equal(renderCount, 1);
});

test('MdirApp auto-closes intro modal after the configured timeout and re-renders', async () => {
  const app = new MdirApp({
    startPath: os.tmpdir(),
    configPaths: {
      config: path.join(os.tmpdir(), 'mdir-intro-test-cfg'),
      state: path.join(os.tmpdir(), 'mdir-intro-test-state'),
      cache: path.join(os.tmpdir(), 'mdir-intro-test-cache'),
    },
    stdout: { isTTY: false, columns: 80, rows: 24, write() {} },
    stdin: { isTTY: false },
  });
  let renderCount = 0;
  app.requestRender = () => { renderCount += 1; };

  app.openIntroModal(40);
  assert.equal(app.modal?.type, 'intro');

  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(app.modal, null);
  assert.equal(app.introTimer, null);
  assert.equal(renderCount, 1);
});
