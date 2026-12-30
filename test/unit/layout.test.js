import assert from 'node:assert/strict';
import test from 'node:test';
import {displayWidth, fileGrid, fitMiddle, fitText, moveInGrid, padText, pageStart} from '../../src/ui/layout.js';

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
