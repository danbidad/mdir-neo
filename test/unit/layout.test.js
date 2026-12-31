import assert from 'node:assert/strict';
import test from 'node:test';
import {displayWidth, fileGrid, fitMiddle, fitText, moveInGrid, padText, pageStart} from '../../src/ui/layout.js';
import {MdirApp} from '../../src/app.js';

test('uses terminal cell widths and truncates at grapheme boundaries', () => {
  assert.equal(displayWidth('한字A'), 5);
  assert.equal(displayWidth('e\u0301👩‍💻'), 3);
  assert.deepEqual(fitText('한글ABC', 4), {text: '한…', width: 3});
  assert.deepEqual(fitText('e\u0301👩‍💻글', 4), {text: 'e\u0301👩‍💻…', width: 4});
  assert.deepEqual(fitText('한', 0), {text: '', width: 0});
  assert.equal(padText('한글ABC', 4), '한… ');
  assert.equal(padText('한', 4), '한  ');
});

test('middle ellipsis preserves extension when it fits, including wide extensions', () => {
  assert.deepEqual(fitMiddle('보고서최종본.txt', 9, {preserveExt: true}), {text: '보고….txt', width: 9});
  assert.deepEqual(fitMiddle('보고서최종본.한', 6, {preserveExt: true}), {text: '보….한', width: 6});
  assert.deepEqual(fitMiddle('filename.txt', 5, {preserveExt: true}), {text: '….txt', width: 5});
  assert.deepEqual(fitMiddle('.hidden', 4, {preserveExt: true}), {text: '.h…n', width: 4});
  assert.deepEqual(fitMiddle('abc.👩‍💻', 4), {text: 'ab…', width: 3});
});

test('grid chooses 1–6 columns, divides terminal cells, and counts pages', () => {
  const automatic = fileGrid(100, 80, 10);
  assert.equal(automatic.columns, 6);
  assert.equal(automatic.rows, 10);
  assert.equal(automatic.capacity, 60);
  assert.equal(automatic.pages, 2);
  assert.deepEqual(automatic.widths, [13, 13, 13, 12, 12, 12]);
  assert.equal(fileGrid(4, 80, 10).columns, 1);
  assert.equal(fileGrid(100, 24, 10).columns, 1);
  assert.equal(fileGrid(1, 80, 10, 6).columns, 6);
  assert.equal(fileGrid(100, 3, 10, 6).columns, 2);
  assert.deepEqual(fileGrid(10, 5, 2, 3, {verticalDivider: false}).widths, [2, 2, 1]);
  assert.equal(fileGrid(0, 80, 10).pages, 0);
  assert.equal(fileGrid(10, 80, 0).capacity, 0);
});

test('column-major navigation wraps smoothly across column boundaries (Spec 2 D3)', () => {
  const grid = fileGrid(14, 40, 3, 3);
  assert.equal(moveInGrid({rightArrow: true}, 1, 14, grid), 4);
  assert.equal(moveInGrid({downArrow: true}, 2, 14, grid), 3);
  assert.equal(moveInGrid({upArrow: true}, 3, 14, grid), 2);
  assert.equal(moveInGrid({pageDown: true}, 1, 14, grid), 10);
  assert.equal(moveInGrid({pageDown: true}, 8, 14, grid), 13);
  assert.equal(moveInGrid({end: true}, 0, 0, grid), 0);
  assert.equal(pageStart(10, grid.capacity), 9);
  assert.equal(pageStart(10, 0), 0);
});

test('Any+PageUp/PageDown/Home/End move to current screen edge first, then fall through to original movement', () => {
  // capacity = 9 (3 rows x 3 cols), count = 30 -> pages: [0..8], [9..17], [18..26], [27..29]
  const grid = fileGrid(30, 40, 3, 3);
  assert.equal(grid.capacity, 9);

  // Any+PageUp: page 2 (18..26), cursor 22 -> 18 (screen top) -> 9 (previous page top)
  assert.equal(moveInGrid({screenPageUp: true}, 22, 30, grid), 18);
  assert.equal(moveInGrid({screenPageUp: true}, 18, 30, grid), 9);
  assert.equal(moveInGrid({screenPageUp: true}, 0, 30, grid), 0);

  // Any+Home: page 2 (18..26), cursor 22 -> 18 (screen top) -> 0 (list start)
  assert.equal(moveInGrid({screenHome: true}, 22, 30, grid), 18);
  assert.equal(moveInGrid({screenHome: true}, 18, 30, grid), 0);

  // Any+PageDown: page 1 (9..17), cursor 12 -> 17 (screen bottom) -> 26 (next page bottom) -> 29 (clamped end)
  assert.equal(moveInGrid({screenPageDown: true}, 12, 30, grid), 17);
  assert.equal(moveInGrid({screenPageDown: true}, 17, 30, grid), 26);
  assert.equal(moveInGrid({screenPageDown: true}, 26, 30, grid), 29);

  // Any+End: page 1 (9..17), cursor 12 -> 17 (screen bottom) -> 29 (list end)
  assert.equal(moveInGrid({screenEnd: true}, 12, 30, grid), 17);
  assert.equal(moveInGrid({screenEnd: true}, 17, 30, grid), 29);
});

test('Any+W cycles fixed columns +1 from current displayed count, per-directory and session-only (never persists or returns to auto)', async () => {
  const app = Object.create(MdirApp.prototype);
  app.platform = 'linux';
  app.dirColumnModes = new Map();
  app.cmdline = { focused: false, hasContent: false };
  app.renderer = { width: 100, height: 24 };
  // 40 entries in 18 grid rows -> auto displays 3 columns
  app.visibleEntries = Array.from({ length: 40 }, (_, i) => ({ kind: 'file', name: `f${i}.txt`, path: `/dirA/f${i}.txt` }));
  app.workspaces = { current: { cursor: 0, location: { scheme: 'local', rootId: '/', path: '/dirA' } } };
  app.statusMessage = '';
  app.setStatus = msg => { app.statusMessage = msg; };
  let persisted = false;
  app.store = { setConfig: () => { persisted = true; } };

  // Starts in auto, displaying 3 columns
  assert.equal(app.getCurrentColumnMode(), 'auto');
  assert.equal(app.getRenderedColumnCount(), 3);

  // First Any+W jumps directly from 3 -> fixed 4 (never resets to 1, never persists to config)
  await app.executeFileListAction({ type: 'columns-cycle' });
  assert.equal(app.getCurrentColumnMode(), 4);
  assert.equal(persisted, false);

  // Subsequent presses: 4 -> 5 -> 6 -> 1 (wraps directly 6 -> 1, never returns to auto)
  await app.executeFileListAction({ type: 'columns-cycle' });
  assert.equal(app.getCurrentColumnMode(), 5);
  await app.executeFileListAction({ type: 'columns-cycle' });
  assert.equal(app.getCurrentColumnMode(), 6);
  await app.executeFileListAction({ type: 'columns-cycle' });
  assert.equal(app.getCurrentColumnMode(), 1);

  // Moving to another folder starts in auto
  app.workspaces.current = { cursor: 0, location: { scheme: 'local', rootId: '/', path: '/dirB' } };
  assert.equal(app.getCurrentColumnMode(), 'auto');

  // Returning to /dirA at the same width (regardless of height or +-2 col jitter) keeps fixed count (1)
  app.workspaces.current = { cursor: 0, location: { scheme: 'local', rootId: '/', path: '/dirA' } };
  assert.equal(app.getCurrentColumnMode(), 1);
  app.renderer = { width: 100, height: 35 };
  assert.equal(app.getCurrentColumnMode(), 1);
  app.renderer = { width: 102, height: 35 };
  assert.equal(app.getCurrentColumnMode(), 1);
  app.renderer = { width: 98, height: 35 };
  assert.equal(app.getCurrentColumnMode(), 1);

  // Width change > 2 columns ignores the saved override and falls back to auto
  app.renderer = { width: 103, height: 35 };
  assert.equal(app.getCurrentColumnMode(), 'auto');
  app.renderer = { width: 97, height: 35 };
  assert.equal(app.getCurrentColumnMode(), 'auto');
});
