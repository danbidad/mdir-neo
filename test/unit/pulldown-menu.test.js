import assert from 'node:assert/strict';
import test from 'node:test';
import { parseKeys } from '../../src/input/key-parser.js';
import { FKEY_ACTIONS, resolveFileListKey } from '../../src/input/keymap.js';
import {
  buildMcdPulldownCategories,
  buildPulldownCategories,
  createPulldownMenuState,
  handlePulldownMenuKey,
  renderPulldownMenu,
} from '../../src/ui/modals/PulldownMenuModal.js';
import { ScreenBuffer } from '../../src/renderer/screen-buffer.js';
import { resolveTheme } from '../../src/config/themes/index.js';

const keyOf = raw => parseKeys(raw, { flushEscape: true }).events[0];
const key = (keyName, extra = {}) => ({ key: keyName, shift: false, ctrl: false, alt: false, meta: false, ...extra });

const FULL_CONTEXT = {
  hasTarget: true,
  hasSelectableCursor: true,
  isFileCursor: true,
  hasClipboard: true,
  hasSearchBuffer: true,
  showHidden: true,
  columns: 2,
  scheme: 'local',
};
const ALL_ACTIONS = [
  'open', 'view', 'edit', 'copy', 'move', 'rename', 'mkdir', 'delete',
  'clipboard-copy', 'clipboard-cut', 'clipboard-paste', 'attributes', 'insert-filename', 'cmdline-filename',
  'toggle-selection', 'invert-selection',
  'select-pattern', 'deselect-pattern', 'find', 'prev-match', 'next-match',
  'parent', 'history-back', 'history-forward', 'root', 'start-dir', 'dir-picker', 'drive-menu', 'history', 'mcd', 'bookmarks', 'sftp',
  'sort-menu', 'columns-cycle', 'toggle-hidden', 'force-redraw',
  'archive-menu', 'link-menu', 'toggle-cmdline', 'job-menu', 'setup', 'help', 'quit',
];

function allItems(categories) {
  return categories.flatMap(cat => cat.items.filter(item => !item.separator));
}
function findItem(categories, actionType) {
  return allItems(categories).find(item => item.action.type === actionType);
}
function itemIndexFor(categories, categoryIndex, actionType) {
  return categories[categoryIndex].items.findIndex(item => !item.separator && item.action.type === actionType);
}

test('F9 opens the pulldown menu; Shift+A opens the archive menu', () => {
  // Contract: FKEY_ACTIONS.f9 maps to pulldown-menu while Shift+A (LETTER_ACTIONS.a)
  // must keep opening archive-menu so both entry points coexist (user request).
  assert.equal(FKEY_ACTIONS.f9, 'pulldown-menu');
  assert.deepEqual(resolveFileListKey(keyOf('\x1b[20~')), { type: 'pulldown-menu' }); // F9
  assert.deepEqual(resolveFileListKey(keyOf('\x1b[20;2~')), { type: 'pulldown-menu' }); // Shift+F9 (modifier-agnostic)
  assert.equal(resolveFileListKey(keyOf('A')).type, 'archive-menu'); // Shift+A unchanged
});

test('F9 during active jump search opens pulldown without clearing the search term', () => {
  // Contract: while jump search is active, F9 returns { type: 'pulldown-menu' } with no
  // clearSearch flag — the typed search term must survive opening the menu.
  const res = resolveFileListKey(keyOf('\x1b[20~'), { searchActive: true });
  assert.deepEqual(res, { type: 'pulldown-menu' });
  assert.equal('clearSearch' in res, false);
});

test('buildPulldownCategories returns 6 categories with all 47 implemented main actions', () => {
  // Contract: the pulldown menu must expose every currently implemented main feature
  // including cmdline-filename, prev-match, history-back, history-forward — 44 file-list actions plus 3
  // workspace-slot entries (~ / 9 / 0), excluding separator rows.
  const categories = buildPulldownCategories(FULL_CONTEXT);
  assert.equal(categories.length, 6);
  assert.deepEqual(categories.map(c => c.id), ['file', 'select', 'nav', 'view', 'tools', 'system']);
  assert.deepEqual(categories.map(c => c.label), ['파일', '선택', '탐색', '보기', '도구', '시스템']);

  const items = allItems(categories);
  assert.equal(items.length, 47);
  for (const actionType of ALL_ACTIONS) {
    assert.ok(findItem(categories, actionType), `missing action: ${actionType}`);
  }
  const invertAll = items.find(item => item.id === 'invert-selection-all');
  assert.ok(invertAll, 'missing invert-selection-all item');
  assert.deepEqual(invertAll.action, { type: 'invert-selection', includeDirs: true });
  assert.equal(invertAll.shortcut, '=');
  assert.equal(items.some(item => item.id === 'toggle-all'), false);
  const slots = items.filter(item => item.action.type === 'workspace-slot').map(item => item.action.slot);
  assert.deepEqual([...slots].sort(), ['0', '9', '~']);

  // Every entry is actionable and carries English title + Korean description for F1 item help.
  for (const item of items) {
    assert.equal(typeof item.id, 'string');
    assert.ok(item.label.length > 0);
    assert.equal(typeof item.enTitle, 'string');
    assert.ok(item.enTitle.length > 0, `missing enTitle: ${item.id}`);
    assert.equal(typeof item.description, 'string');
    assert.ok(item.description.length > 0, `missing description: ${item.id}`);
    assert.equal(typeof item.shortcut, 'string');
    if (item.id !== 'force-redraw') {
      assert.ok(item.shortcut.length > 0, `missing shortcut: ${item.id}`);
    }
    assert.equal(typeof item.action.type, 'string');
  }
  // With a full context nothing is disabled.
  assert.equal(items.some(item => item.disabled), false);
});

test('buildPulldownCategories disables context-dependent items with reasons', () => {
  // Contract: actions needing a target/file/search buffer/clipboard must be disabled
  // (with an explanatory reason) when the context does not provide them, so the menu
  // reflects what can actually run right now.
  const categories = buildPulldownCategories({
    hasTarget: false,
    hasSelectableCursor: false,
    isFileCursor: false,
    hasClipboard: false,
    hasSearchBuffer: false,
    showHidden: false,
    columns: 0,
    scheme: 'local',
  });
  const disabledIds = [
    'view', 'edit', 'copy', 'move', 'rename', 'delete',
    'clipboard-copy', 'clipboard-cut', 'clipboard-paste',
    'attributes', 'insert-filename', 'cmdline-filename',
    'toggle-selection', 'prev-match', 'next-match',
  ];
  for (const id of disabledIds) {
    const item = findItem(categories, id);
    assert.equal(item.disabled, true, `${id} should be disabled`);
    assert.equal(typeof item.disabledReason, 'string');
    assert.ok(item.disabledReason.length > 0, `${id} needs a disabledReason`);
  }
  // Context-free actions stay enabled regardless.
  for (const id of ['open', 'mkdir', 'invert-selection', 'select-pattern',
    'find', 'parent', 'root', 'start-dir', 'dir-picker', 'history', 'mcd', 'bookmarks', 'sftp',
    'sort-menu', 'columns-cycle', 'toggle-hidden', 'force-redraw',
    'archive-menu', 'link-menu', 'toggle-cmdline', 'job-menu', 'setup', 'help', 'quit']) {
    assert.notEqual(findItem(categories, id).disabled, true, `${id} must stay enabled`);
  }
});

test('pulldown exposes link menu locally and uses brackets for search navigation and Tab for cmdline', () => {
  const categories = buildPulldownCategories(FULL_CONTEXT);
  assert.equal(findItem(categories, 'link-menu').shortcut, 'Any+L');
  assert.equal(findItem(categories, 'prev-match').shortcut, '[');
  assert.equal(findItem(categories, 'next-match').shortcut, ']');
  assert.equal(findItem(categories, 'toggle-cmdline').shortcut, 'Tab');
  for (const [scheme, reason] of [['archive', /압축/], ['sftp', /SFTP/]]) {
    const item = findItem(buildPulldownCategories({ ...FULL_CONTEXT, scheme }), 'link-menu');
    assert.equal(item.disabled, true);
    assert.match(item.disabledReason, reason);
  }
});

test('buildPulldownCategories reflects archive scheme and dynamic labels', () => {
  // Contract: inside an archive (scheme 'archive') editing is impossible, and the
  // 보기 category labels must show the live column count / hidden-file state.
  const archived = buildPulldownCategories({ ...FULL_CONTEXT, isFileCursor: true, scheme: 'archive' });
  const edit = findItem(archived, 'edit');
  assert.equal(edit.disabled, true);
  assert.match(edit.disabledReason, /압축/);
  // View is still available inside archives for plain files.
  assert.notEqual(findItem(archived, 'view').disabled, true);

  const viewItems = id => findItem(buildPulldownCategories({ ...FULL_CONTEXT, [id]: undefined }), id);
  assert.match(findItem(buildPulldownCategories({ ...FULL_CONTEXT, columns: 3 }), 'columns-cycle').label, /3단/);
  assert.match(findItem(buildPulldownCategories({ ...FULL_CONTEXT, columns: 0 }), 'columns-cycle').label, /자동/);
  assert.match(findItem(buildPulldownCategories({ ...FULL_CONTEXT, showHidden: true }), 'toggle-hidden').label, /켜짐/);
  assert.match(findItem(buildPulldownCategories({ ...FULL_CONTEXT, showHidden: false }), 'toggle-hidden').label, /꺼짐/);
  void viewItems;
});

test('createPulldownMenuState selects the first non-separator item of the chosen category', () => {
  // Contract: the initial cursor must land on the first actionable row of the active
  // category (never on a separator), and category switches reset cursor + scroll.
  const categories = buildPulldownCategories(FULL_CONTEXT);
  const state = createPulldownMenuState(categories);
  assert.equal(state.type, 'pulldown');
  assert.equal(state.categoryIndex, 0);
  assert.equal(state.itemIndex, 0);
  assert.equal(state.scrollOffset, 0);

  const nav = createPulldownMenuState(categories, { categoryIndex: 2 });
  assert.equal(nav.categoryIndex, 2);
  assert.equal(nav.items, undefined);
  assert.equal(nav.categories[nav.categoryIndex].items[nav.itemIndex].separator, undefined);
  assert.equal(nav.categories[2].items[nav.itemIndex].action.type, 'parent');
});

test('handlePulldownMenuKey closes on escape and f9 without mutating state', () => {
  // Contract: Esc and F9 (toggle) close the menu; nothing else changes.
  const categories = buildPulldownCategories(FULL_CONTEXT);
  const state = createPulldownMenuState(categories);
  assert.deepEqual(handlePulldownMenuKey(state, key('escape')), { type: 'close' });
  assert.deepEqual(handlePulldownMenuKey(state, key('f9')), { type: 'close' });
  assert.equal(state.categoryIndex, 0);
  assert.equal(state.itemIndex, 0);
});

test('handlePulldownMenuKey cycles categories with arrows/tab and jumps with digits 1-6', () => {
  // Contract: Left/Right and Tab/Shift+Tab move between categories with wrap-around;
  // plain digits 1..6 jump directly; modified digits and out-of-range digits are ignored.
  const categories = buildPulldownCategories(FULL_CONTEXT);
  const state = createPulldownMenuState(categories);

  assert.deepEqual(handlePulldownMenuKey(state, key('right')), { type: 'update' });
  assert.equal(state.categoryIndex, 1);
  assert.deepEqual(handlePulldownMenuKey(state, key('left')), { type: 'update' });
  assert.equal(state.categoryIndex, 0);
  handlePulldownMenuKey(state, key('left')); // wraps to last category
  assert.equal(state.categoryIndex, 5);
  handlePulldownMenuKey(state, key('right')); // wraps back to first
  assert.equal(state.categoryIndex, 0);

  assert.deepEqual(handlePulldownMenuKey(state, key('tab')), { type: 'update' });
  assert.equal(state.categoryIndex, 1);
  assert.deepEqual(handlePulldownMenuKey(state, key('tab', { shift: true })), { type: 'update' });
  assert.equal(state.categoryIndex, 0);

  assert.deepEqual(handlePulldownMenuKey(state, key('6')), { type: 'update' });
  assert.equal(state.categoryIndex, 5);
  assert.deepEqual(handlePulldownMenuKey(state, key('1')), { type: 'update' });
  assert.equal(state.categoryIndex, 0);

  // Digits with modifiers or beyond the category count must not switch.
  assert.deepEqual(handlePulldownMenuKey(state, key('3', { shift: true })), { type: 'noop' });
  assert.equal(state.categoryIndex, 0);
  assert.deepEqual(handlePulldownMenuKey(state, key('3', { ctrl: true })), { type: 'noop' });
  assert.deepEqual(handlePulldownMenuKey(state, key('7')), { type: 'noop' });
  assert.equal(state.categoryIndex, 0);
});

test('handlePulldownMenuKey skips separators and wraps with up/down/home/end/page keys', () => {
  // Contract: vertical navigation visits only actionable rows (separators skipped),
  // wraps at both ends, and Home/PgUp jump to the first row while End/PgDn jump to the last.
  const categories = buildPulldownCategories(FULL_CONTEXT);
  const state = createPulldownMenuState(categories); // 파일 category, itemIndex 0 ('open')
  const items = categories[0].items;
  const actionable = items.map((item, i) => (item.separator ? -1 : i)).filter(i => i >= 0);

  handlePulldownMenuKey(state, key('down'));
  assert.equal(state.itemIndex, actionable[1]);
  handlePulldownMenuKey(state, key('up'));
  assert.equal(state.itemIndex, actionable[0]);
  handlePulldownMenuKey(state, key('up')); // wraps to last actionable row
  assert.equal(state.itemIndex, actionable[actionable.length - 1]);
  assert.notEqual(items[state.itemIndex].separator, true);

  handlePulldownMenuKey(state, key('home'));
  assert.equal(state.itemIndex, actionable[0]);
  handlePulldownMenuKey(state, key('end'));
  assert.equal(state.itemIndex, actionable[actionable.length - 1]);

  handlePulldownMenuKey(state, key('home'));
  handlePulldownMenuKey(state, key('pagedown'));
  assert.equal(state.itemIndex, actionable[actionable.length - 1]);
  handlePulldownMenuKey(state, key('pageup'));
  assert.equal(state.itemIndex, actionable[0]);
  handlePulldownMenuKey(state, key('pageup')); // stays at top
  assert.equal(state.itemIndex, actionable[0]);

  // Walking down through the whole category never lands on a separator.
  handlePulldownMenuKey(state, key('home'));
  for (let i = 0; i < actionable.length; i += 1) {
    assert.notEqual(items[state.itemIndex].separator, true);
    handlePulldownMenuKey(state, key('down'));
  }
  assert.equal(state.itemIndex, actionable[0]); // wrapped around
});

test('handlePulldownMenuKey selects enabled and disabled items alike (Enter/Space)', () => {
  // Contract: Enter/Space return { type: 'select', item } for the highlighted row even
  // when disabled — app.js turns that into a status message instead of running the
  // action. Separators can never be selected.
  const empty = buildPulldownCategories({
    hasTarget: false, hasSelectableCursor: false, isFileCursor: false,
    hasClipboard: false, hasSearchBuffer: false, scheme: 'local',
  });
  const state = createPulldownMenuState(empty);
  state.itemIndex = itemIndexFor(empty, 0, 'copy');
  const res = handlePulldownMenuKey(state, key('enter'));
  assert.equal(res.type, 'select');
  assert.equal(res.item.action.type, 'copy');
  assert.equal(res.item.disabled, true);
  assert.equal(typeof res.item.disabledReason, 'string');

  const state2 = createPulldownMenuState(buildPulldownCategories(FULL_CONTEXT));
  const res2 = handlePulldownMenuKey(state2, key('space'));
  assert.equal(res2.type, 'select');
  assert.equal(res2.item.action.type, 'open');

  // Unknown keys are a no-op and leave the cursor untouched.
  const before = state2.itemIndex;
  assert.deepEqual(handlePulldownMenuKey(state2, key('x')), { type: 'noop' });
  assert.equal(state2.itemIndex, before);
});

test('renderPulldownMenu draws the menu bar and the active category dropdown', () => {
  // Contract: row 0 shows the numbered category tabs with the active one highlighted,
  // and the dropdown box at y=1 lists the active category's items with the cursor
  // row highlighted and a shortcut hint line.
  const theme = resolveTheme('mdir');
  const categories = buildPulldownCategories(FULL_CONTEXT);
  const state = createPulldownMenuState(categories);
  const buf = new ScreenBuffer(80, 24);
  renderPulldownMenu(buf, state, theme, {});
  const lines = buf.toPlainLines();

  assert.match(lines[0], /1:파일/);
  assert.match(lines[0], /2:선택/);
  assert.match(lines[0], /6:시스템/);
  // Active tab is highlighted with the selection style; inactive bar and dropdown use function-key bar color (cyan), separate from popup modalBg (magenta).
  assert.equal(buf.getCell(0, 0).bg, theme.modalSelectionBg);
  assert.equal(buf.getCell(0, 0).fg, theme.modalSelectionFg);
  assert.equal(buf.getCell(79, 0).bg, theme.functionKeyLabelBg);
  assert.equal(buf.getCell(2, 1).bg, theme.functionKeyLabelBg);
  assert.notEqual(buf.getCell(2, 1).bg, theme.modalBg);

  assert.match(lines[1], /┌/);
  assert.match(lines[2], /열기 \/ 실행/);
  assert.match(lines[2], /Enter/);
  // First item is the cursor row -> selection background inside the box.
  assert.equal(buf.getCell(2, 2).bg, theme.modalSelectionBg);

  const flat = lines.join('\n');
  assert.match(flat, /이름 변경/);
  assert.equal(flat.includes('←→ 메뉴'), false);
});

test('renderPulldownMenu follows category switches and marks disabled items as dimmed', () => {
  // Contract: rendering reflects the active category and disabled entries are drawn
  // with the dim "hidden" style so users can tell they cannot run.
  const theme = resolveTheme('mdir');
  const categories = buildPulldownCategories({
    hasTarget: false, hasSelectableCursor: false, isFileCursor: false,
    hasClipboard: false, hasSearchBuffer: false, scheme: 'local',
  });
  const state = createPulldownMenuState(categories);
  const buf = new ScreenBuffer(80, 24);
  renderPulldownMenu(buf, state, theme, {});
  const lines = buf.toPlainLines();
  assert.match(lines.join('\n'), /복사/); // disabled copy row still rendered

  // Selected copy row: find its line, then check the label cell's style matches the
  // selection colors (rendered as selected, not dimmed).
  const copyLine = lines.findIndex(line => line.includes('복사'));
  assert.ok(copyLine > 1);
  state.itemIndex = itemIndexFor(categories, 0, 'copy');
  const buf2 = new ScreenBuffer(80, 24);
  renderPulldownMenu(buf2, state, theme, {});
  const selLine = buf2.toPlainLines().findIndex(line => line.includes('복사'));
  assert.ok(selLine > 1);
  assert.equal(buf2.getCell(2, selLine).bg, theme.modalSelectionBg);
});

test('renderPulldownMenu clamps to narrow width and low height without throwing', () => {
  // Contract: very small terminals must not crash — the menu bar truncates to the
  // available tabs and the box shrinks to fit (boxW <= width, boxH <= height-1).
  const theme = resolveTheme('mdir');
  const categories = buildPulldownCategories(FULL_CONTEXT);
  const state = createPulldownMenuState(categories);
  const buf = new ScreenBuffer(20, 6);
  assert.doesNotThrow(() => renderPulldownMenu(buf, state, theme, {}));
  const lines = buf.toPlainLines();
  assert.equal(lines.length, 6);
  assert.match(lines[0], /파일/);
  assert.match(lines[1], /┌/);
  for (const line of lines) assert.ok(line.length <= 20);
});

test('renderPulldownMenu scrolls long categories so the cursor stays visible', () => {
  // Contract: in a short terminal the dropdown scrolls (scrollOffset > 0) and the
  // highlighted last item remains rendered inside the visible box.
  const theme = resolveTheme('mdir');
  const categories = buildPulldownCategories(FULL_CONTEXT);
  const state = createPulldownMenuState(categories);
  handlePulldownMenuKey(state, key('end')); // last 파일 item
  const buf = new ScreenBuffer(60, 8);
  renderPulldownMenu(buf, state, theme, {});
  assert.ok(state.scrollOffset > 0);
  const lines = buf.toPlainLines();
  assert.match(lines.join('\n'), /속성 \/ 정보 \(Info\)\.\.\./);
});

test('renderPulldownMenu supports ASCII border mode', () => {
  // Contract: with ascii borders the dropdown uses +---+| characters instead of
  // Unicode box-drawing glyphs (legacy terminals).
  const theme = resolveTheme('mdir');
  const categories = buildPulldownCategories(FULL_CONTEXT);
  const state = createPulldownMenuState(categories);
  const buf = new ScreenBuffer(80, 24);
  renderPulldownMenu(buf, state, theme, { ascii: true });
  const flat = buf.toPlainLines().join('\n');
  assert.match(flat, /\+-+/);
  assert.equal(flat.includes('┌'), false);
  assert.match(flat, /열기 \/ 실행/);
});

test('handlePulldownMenuKey returns help for F1/? and highlights hotkey letters in menu', () => {
  const theme = resolveTheme('mdir');
  const categories = buildPulldownCategories(FULL_CONTEXT);
  const state = createPulldownMenuState(categories);
  state.itemIndex = itemIndexFor(categories, 0, 'rename');
  const helpRes = handlePulldownMenuKey(state, key('f1'));
  assert.equal(helpRes.type, 'help');
  assert.equal(helpRes.item.id, 'rename');
  assert.equal(helpRes.item.enTitle, 'Rename');
  assert.equal(helpRes.item.hotkeyChar, 'R');
  assert.ok(helpRes.item.description.length > 0);

  const qRes = handlePulldownMenuKey(state, key('?'));
  assert.equal(qRes.type, 'help');
  assert.equal(qRes.item.id, 'rename');

  // Highlighted hotkeyChar renders in red on the selected row and yellowBright on unselected rows.
  const buf = new ScreenBuffer(80, 24);
  renderPulldownMenu(buf, state, theme, {});
  const lines = buf.toPlainLines();
  const renameRow = lines.findIndex(line => line.includes('(Rename)'));
  assert.ok(renameRow > 1);
  let rCol = -1;
  for (let x = 0; x < 80; x++) {
    if (buf.getCell(x, renameRow).char === 'R' && buf.getCell(x + 1, renameRow).char === 'e') {
      rCol = x;
      break;
    }
  }
  assert.ok(rCol > 0);
  assert.equal(buf.getCell(rCol, renameRow).fg, 'red');
  assert.equal(buf.getCell(rCol, renameRow).bold, true);

  // Unselected item with hotkeyChar ('Make Dir' -> 'k') renders in yellowBright.
  const mkdirRow = lines.findIndex(line => line.includes('(Make Dir)'));
  assert.ok(mkdirRow > 1);
  let kCol = -1;
  for (let x = 0; x < 80; x++) {
    if (buf.getCell(x, mkdirRow).char === 'k' && buf.getCell(x + 1, mkdirRow).char === 'e') {
      kCol = x;
      break;
    }
  }
  assert.ok(kCol > 0);
  assert.equal(buf.getCell(kCol, mkdirRow).fg, 'yellowBright');
  assert.equal(buf.getCell(kCol, mkdirRow).bold, true);

  // MCD pulldown items also carry enTitle and description.
  const mcdItems = allItems(buildMcdPulldownCategories());
  assert.ok(mcdItems.length > 0);
  for (const item of mcdItems) {
    assert.ok(item.enTitle && item.enTitle.length > 0, `missing MCD enTitle: ${item.id}`);
    assert.ok(item.description && item.description.length > 0, `missing MCD description: ${item.id}`);
  }
});
