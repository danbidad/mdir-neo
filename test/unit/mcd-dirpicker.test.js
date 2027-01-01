import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  computeDirectorySize,
  expandEllipsisNode,
  filterSpatialRows,
  findBestNodeForPath,
  flattenSpatialMap,
  insertDirectoryNode,
  jumpSearchMap,
  loadMcdCache,
  moveFirstChild,
  moveParent,
  moveSameDepth,
  refreshDepthFourChildren,
  removeDirectoryNode,
  renameDirectoryNode,
  saveMcdCache,
  scanSpatialMap,
} from '../../src/core/mcd-map.js';
import { MillerColumnsState } from '../../src/core/miller-columns.js';
import { DirPickerController } from '../../src/ui/modals/DirPickerModal.js';
import {
  buildNcdLayout,
  computeMcdScrollPlan,
  findMcdDiagonalTarget,
  findMcdPageTarget,
  renderMcdView,
  selectMcdFunctionKeys,
  wrapLabelLines,
} from '../../src/ui/views/McdSpatialView.js';
import { ScreenBuffer } from '../../src/renderer/screen-buffer.js';
import { resolveTheme } from '../../src/config/themes/index.js';
import { parseKeys } from '../../src/input/key-parser.js';

const keyOf = raw => parseKeys(raw, { flushEscape: true }).events[0];

test('scanSpatialMap preserves depth-1 folders, excludes depth-2+ noise, and caches to disk', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mdir-mcd-'));
  const cacheDir = path.join(root, '_cache');
  try {
    await fs.mkdir(path.join(root, 'alpha', 'sub1', 'deep1', 'deeper'), { recursive: true });
    await fs.mkdir(path.join(root, 'alpha', 'node_modules', 'pkg'), { recursive: true });
    await fs.mkdir(path.join(root, 'alpha', '.git', 'objects'), { recursive: true });
    await fs.mkdir(path.join(root, 'beta', 'sub2'), { recursive: true });
    await fs.mkdir(path.join(root, '.sysroot'), { recursive: true }); // depth 1 preserved!

    const map = await scanSpatialMap(root, { maxDepth: 2 });
    const rows = flattenSpatialMap(map.tree);
    const names = rows.map(r => r.node.name);
    assert.ok(names.includes('.sysroot'), 'Depth-1 folder must be preserved');
    assert.ok(names.includes('sub1'));
    assert.ok(!names.includes('node_modules'), 'Depth-2+ node_modules must be excluded');
    assert.ok(!names.includes('.git'), 'Depth-2+ .git must be excluded');

    // Same-depth cousin traversal: sub1 -> sub2 directly via Down
    const sub1Idx = rows.findIndex(r => r.node.name === 'sub1');
    const sub2Idx = rows.findIndex(r => r.node.name === 'sub2');
    assert.equal(moveSameDepth(rows, sub1Idx, 1), sub2Idx);
    assert.equal(moveSameDepth(rows, sub2Idx, -1), sub1Idx);

    // Parent traversal
    const alphaIdx = rows.findIndex(r => r.node.name === 'alpha');
    assert.equal(moveParent(rows, sub1Idx), alphaIdx);

    // End-of-depth Right triggers Miller Columns handoff
    const handoff = moveFirstChild(rows, sub1Idx, 2);
    assert.equal(handoff.enterMiller, true);
    assert.equal(handoff.node.name, 'sub1');

    // Whole-map jump search (prefix first, then contains)
    assert.equal(jumpSearchMap(rows, 'bet'), rows.findIndex(r => r.node.name === 'beta'));
    assert.equal(jumpSearchMap(rows, 'ub2'), sub2Idx);

    // Deep path selects deepest ancestor on map
    const best = findBestNodeForPath(rows, path.join(root, 'alpha', 'sub1', 'deep1', 'deeper'));
    assert.equal(best.index, sub1Idx);
    assert.equal(best.isDeeper, true);

    // Disk cache round-trip
    await saveMcdCache(cacheDir, map);
    const loaded = await loadMcdCache(cacheDir, root, 2);
    assert.equal(loaded.rootPath, root);
    assert.equal(loaded.tree.children.length, map.tree.children.length);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('MillerColumnsState lazily traverses columns and exits back to map at base', async () => {
  const tree = {
    '/a': [{ name: 'b', path: '/a/b' }, { name: 'c', path: '/a/c' }],
    '/a/b': [{ name: 'd', path: '/a/b/d' }],
    '/a/b/d': [],
  };
  const miller = new MillerColumnsState({
    basePath: '/a',
    listDirs: async p => tree[p] ?? [],
  });
  await miller.init('/a/b/d');
  assert.equal(miller.selectedPath, '/a/b/d');
  assert.equal(miller.leaveParent().exitToMap, false);
  assert.equal(miller.leaveParent().exitToMap, true);
});

test('DirPickerController separates Selection Hub & Input Mode with Dual History and Delete', () => {
  const deletedVisited = [];
  const deletedOp = [];
  const picker = new DirPickerController({
    title: '복사 대상 경로',
    initialPath: '/initial',
    visitedHistory: ['/v1', '/v2', '/v3'],
    operationHistory: ['/o1', '/o2'],
    onResolveWorkspaceSlot: (slot, { preferHome }) => (preferHome ? `/home/${slot}` : `/curr/${slot}`),
    onDeleteVisited: p => deletedVisited.push(p),
    onDeleteOperation: p => deletedOp.push(p),
  });

  // Up moves into visited history (newest first = /v1)
  picker.handleKey(keyOf('\x1b[A'));
  assert.equal(picker.focusZone, 'visited');
  assert.equal(picker.value, '/v1');

  // Delete removes /v1 and updates value to /v2
  picker.handleKey(keyOf('\x1b[3~'));
  assert.deepEqual(deletedVisited, ['/v1']);
  assert.equal(picker.value, '/v2');

  // Smart End from visited returns to center
  picker.handleKey(keyOf('\x1b[F'));
  assert.equal(picker.focusZone, 'center');

  // Down moves into operation history (/o1)
  picker.handleKey(keyOf('\x1b[B'));
  assert.equal(picker.focusZone, 'operation');
  assert.equal(picker.value, '/o1');

  // Smart Home from operation returns to center
  picker.handleKey(keyOf('\x1b[H'));
  assert.equal(picker.focusZone, 'center');

  // Workspace fill: first press = current, second press = home
  picker.handleKey(keyOf('!')); // Shift+1
  assert.equal(picker.value, '/curr/1');
  picker.handleKey(keyOf('!'));
  assert.equal(picker.value, '/home/1');

  // Shift+T calls MCD without conflict in Selection Hub
  assert.equal(picker.handleKey(keyOf('T')).action, 'open-mcd');

  // Switch to Input Mode via 'e' -> uppercase 'T' types literal 'T' instead of opening MCD!
  picker.handleKey(keyOf('e'));
  assert.equal(picker.inputMode, true);
  assert.equal(picker.handleKey(keyOf('T')).action, 'none');
  assert.ok(picker.value.endsWith('T'));

  // Esc returns to Selection Hub preserving text
  picker.handleKey(keyOf('\x1b'));
  assert.equal(picker.inputMode, false);
  assert.ok(picker.value.endsWith('T'));
});

test('scanSpatialMap expands all depths without limit, showing up to 3 children and collapsing 4+ to ...', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mdir-mcd-deep-'));
  try {
    // Branch A: depth 3 has 3 children at depth 4 -> all 3 shown directly
    for (const name of ['d4a', 'd4b', 'd4c']) {
      await fs.mkdir(path.join(root, 'a1', 'a2', 'a3', name), { recursive: true });
    }
    // Deep chain extending through depth 5 -> 6 -> 7, then 2 children (shown directly) and inside splitA 4 children (-> top 3 + '...')
    await fs.mkdir(path.join(root, 'a1', 'a2', 'a3', 'd4a', 'only5', 'only6', 'only7', 'splitA', 'g1'), { recursive: true });
    await fs.mkdir(path.join(root, 'a1', 'a2', 'a3', 'd4a', 'only5', 'only6', 'only7', 'splitA', 'g2'), { recursive: true });
    await fs.mkdir(path.join(root, 'a1', 'a2', 'a3', 'd4a', 'only5', 'only6', 'only7', 'splitA', 'g3'), { recursive: true });
    await fs.mkdir(path.join(root, 'a1', 'a2', 'a3', 'd4a', 'only5', 'only6', 'only7', 'splitA', 'g4'), { recursive: true });
    await fs.mkdir(path.join(root, 'a1', 'a2', 'a3', 'd4a', 'only5', 'only6', 'only7', 'splitB'), { recursive: true });

    // Branch B: depth 3 has 5 children at depth 4 -> top 3 + '...'
    for (const name of ['b4a', 'b4b', 'b4c', 'b4d', 'b4e']) {
      await fs.mkdir(path.join(root, 'b1', 'b2', 'b3', name), { recursive: true });
    }

    const map = await scanSpatialMap(root, { maxDepth: 3 });
    assert.equal(map.version, 3);
    const rows = flattenSpatialMap(map.tree);

    // Branch A depth 4: all 3 shown, no '...'
    const a3Idx = rows.findIndex(r => r.node.name === 'a3');
    const a3Children = rows.filter(r => r.parentIndex === a3Idx).map(r => r.node.name);
    assert.deepEqual(a3Children, ['d4a', 'd4b', 'd4c']);

    // Deep chain at depth 5 -> 6 -> 7 expanded continuously; 2 children at depth 8 shown directly (no '....')
    assert.ok(rows.some(r => r.node.name === 'only5' && r.depth === 5));
    assert.ok(rows.some(r => r.node.name === 'only6' && r.depth === 6));
    assert.ok(rows.some(r => r.node.name === 'only7' && r.depth === 7));
    const only7Idx = rows.findIndex(r => r.node.name === 'only7');
    const only7Children = rows.filter(r => r.parentIndex === only7Idx);
    assert.deepEqual(only7Children.map(r => r.node.name), ['splitA', 'splitB']);

    // Depth 9 (4 children under splitA): top 3 + '...'
    const splitAIdx = rows.findIndex(r => r.node.name === 'splitA');
    const splitAChildren = rows.filter(r => r.parentIndex === splitAIdx);
    assert.deepEqual(splitAChildren.map(r => r.node.name), ['g1', 'g2', 'g3', '...']);
    assert.equal(splitAChildren[3].node.kind, 'ellipsis');
    assert.equal(splitAChildren[3].node.totalChildren, 4);
    assert.equal(moveFirstChild(rows, splitAChildren[3].index, 3).enterMiller, true);

    // Branch B depth 4: top 3 + '...'
    const b3Idx = rows.findIndex(r => r.node.name === 'b3');
    const b3Children = rows.filter(r => r.parentIndex === b3Idx);
    assert.deepEqual(b3Children.map(r => r.node.name), ['b4a', 'b4b', 'b4c', '...']);
    const ellipsis = b3Children[3];
    assert.equal(ellipsis.node.kind, 'ellipsis');
    assert.equal(ellipsis.node.totalChildren, 5);
    assert.equal(moveFirstChild(rows, ellipsis.index, 3).enterMiller, true);

    // Jump search & best-node lookup skip virtual ellipsis nodes
    assert.equal(jumpSearchMap(rows, '...'), -1);
    assert.equal(findBestNodeForPath(rows, path.join(root, 'b1', 'b2', 'b3', 'b4e')).index, b3Idx);

    // Selection count promotes frequently chosen folders into the top 3 over alphabetical order
    const b3Path = path.join(root, 'b1', 'b2', 'b3');
    const b4ePath = path.join(b3Path, 'b4e');
    const b4dPath = path.join(b3Path, 'b4d');
    const counts = {
      [b4ePath.toLowerCase()]: { count: 5, rank: 5 },
      [b4dPath.toLowerCase()]: { count: 2, rank: 2 },
    };
    const updated = await refreshDepthFourChildren(map, b3Path, { selectionCounts: counts });
    assert.equal(updated, true);
    const rankedRows = flattenSpatialMap(map.tree);
    const rankedB3Idx = rankedRows.findIndex(r => r.node.name === 'b3');
    const rankedNames = rankedRows.filter(r => r.parentIndex === rankedB3Idx).map(r => r.node.name);
    assert.deepEqual(rankedNames, ['b4e', 'b4d', 'b4a', '...']);

    // Inline expansion of deep '...' at depth 9 replaces it with all 4 actual child folders
    const splitAPath = path.join(root, 'a1', 'a2', 'a3', 'd4a', 'only5', 'only6', 'only7', 'splitA');
    const expDeep = await expandEllipsisNode(map, splitAPath);
    assert.equal(expDeep.expanded, true);
    assert.equal(expDeep.addedCount, 1);
    const expDeepRows = flattenSpatialMap(map.tree);
    const expDeepParent = expDeepRows.findIndex(r => r.node.name === 'splitA');
    assert.deepEqual(expDeepRows.filter(r => r.parentIndex === expDeepParent).map(r => r.node.name), ['g1', 'g2', 'g3', 'g4']);

    // Inline expansion of '...' keeps already-shown ranked folders in front and appends the rest
    const exp3 = await expandEllipsisNode(map, b3Path);
    assert.equal(exp3.expanded, true);
    assert.equal(exp3.addedCount, 2);
    const exp3Rows = flattenSpatialMap(map.tree);
    const exp3Parent = exp3Rows.findIndex(r => r.node.name === 'b3');
    assert.deepEqual(exp3Rows.filter(r => r.parentIndex === exp3Parent).map(r => r.node.name), ['b4e', 'b4d', 'b4a', 'b4b', 'b4c']);

    // Directional non-wrapping search: searches downward from cursor, '['/'{' searches upward only
    const b4eIdx = exp3Rows.findIndex(r => r.node.name === 'b4e');
    const b4cIdx = exp3Rows.findIndex(r => r.node.name === 'b4c');
    assert.equal(jumpSearchMap(exp3Rows, 'only5', b4eIdx, { direction: 1, wrap: false, includeCurrent: true }), -1);
    assert.equal(jumpSearchMap(exp3Rows, 'b4c', b4eIdx, { direction: 1, wrap: false, includeCurrent: true }), b4cIdx);
    assert.equal(jumpSearchMap(exp3Rows, 'b4e', b4cIdx, { direction: -1, wrap: false, includeCurrent: false }), b4eIdx);
    assert.equal(jumpSearchMap(exp3Rows, 'b4c', b4eIdx, { direction: -1, wrap: false, includeCurrent: false }), -1);

    // Hidden/system filtering hides dot, '$' and system dirs cleanly while keeping parentIndex valid
    const sysTree = {
      name: 'C:\\', path: 'C:\\', depth: 0, hasSubdirs: true, children: [
        { name: '$Recycle.Bin', path: 'C:\\$Recycle.Bin', depth: 1, hasSubdirs: true, children: [{ name: 'nested', path: 'C:\\$Recycle.Bin\\nested', depth: 2, hasSubdirs: false, children: [] }] },
        { name: 'System Volume Information', path: 'C:\\System Volume Information', depth: 1, hasSubdirs: true, children: [] },
        { name: '.hidden', path: 'C:\\.hidden', depth: 1, hasSubdirs: false, children: [] },
        { name: 'Work', path: 'C:\\Work', depth: 1, hasSubdirs: true, children: [
          { name: 'WinSxS', path: 'C:\\Work\\WinSxS', depth: 2, hasSubdirs: true, children: [] },
          { name: 'App', path: 'C:\\Work\\App', depth: 2, hasSubdirs: false, children: [] },
        ] },
      ],
    };
    const rawSysRows = flattenSpatialMap(sysTree);
    const hiddenOff = filterSpatialRows(rawSysRows, { showHidden: false });
    assert.deepEqual(hiddenOff.map(r => r.node.name), ['C:\\', 'Work', 'App']);
    assert.equal(hiddenOff[1].parentIndex, 0);
    assert.equal(hiddenOff[2].parentIndex, 1);
    const hiddenOn = filterSpatialRows(rawSysRows, { showHidden: true });
    assert.equal(hiddenOn.length, rawSysRows.length);

    // Collapsed paths hide descendants, mark parent hasHiddenDeeper=true, and keep parentIndex valid
    const collapsed = filterSpatialRows(rawSysRows, { showHidden: true, collapsedPaths: ['C:\\Work'], platform: 'win32' });
    const workRow = collapsed.find(r => r.node.name === 'Work');
    assert.ok(workRow);
    assert.equal(workRow.hasHiddenDeeper, true);
    assert.ok(!collapsed.some(r => r.node.name === 'App'));
    assert.ok(!collapsed.some(r => r.node.name === 'WinSxS'));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('computeMcdScrollPlan moves directly within one screen and animates intermediate frames across pages', () => {
  const sameScreen = computeMcdScrollPlan(5, 18, 0, 20, 100);
  assert.equal(sameScreen.animate, false);
  assert.equal(sameScreen.targetTop, 0);

  const jumpDown = computeMcdScrollPlan(2, 60, 0, 20, 100);
  assert.equal(jumpDown.animate, true);
  assert.ok(jumpDown.frames.length >= 5);
  assert.equal(jumpDown.frames[jumpDown.frames.length - 1], 41);
  assert.ok(jumpDown.frames[0] > 0 && jumpDown.frames[0] < 41);

  const jumpUp = computeMcdScrollPlan(60, 2, 41, 20, 100);
  assert.equal(jumpUp.animate, true);
  assert.equal(jumpUp.frames[jumpUp.frames.length - 1], 2);
  assert.ok(jumpUp.frames[0] < 41 && jumpUp.frames[0] > 2);
});

test('findMcdDiagonalTarget moves to immediate line above or nearest visible up+right node for Shift/Ctrl/Alt Up and Right', () => {
  // Tree layout (y by row):
  // y=0: / -> home -> ubuntu -> devenv -> cli
  // y=1:                        work   -> app
  // y=2:                               -> docs
  // y=3:      media
  // y=4:      mnt
  // y=5:      opt  -> containerd
  const tree = {
    name: '/', path: '/', depth: 0, hasSubdirs: true, children: [
      {
        name: 'home', path: '/home', depth: 1, hasSubdirs: true, children: [
          {
            name: 'ubuntu', path: '/home/ubuntu', depth: 2, hasSubdirs: true, children: [
              {
                name: 'devenv', path: '/home/ubuntu/devenv', depth: 3, hasSubdirs: true, children: [
                  { name: 'cli', path: '/home/ubuntu/devenv/cli', depth: 4, hasSubdirs: false, children: [] },
                ],
              },
              {
                name: 'work', path: '/home/ubuntu/work', depth: 3, hasSubdirs: true, children: [
                  { name: 'app', path: '/home/ubuntu/work/app', depth: 4, hasSubdirs: false, children: [] },
                  { name: 'docs', path: '/home/ubuntu/work/docs', depth: 4, hasSubdirs: false, children: [] },
                ],
              },
            ],
          },
        ],
      },
      { name: 'media', path: '/media', depth: 1, hasSubdirs: false, children: [] },
      { name: 'mnt', path: '/mnt', depth: 1, hasSubdirs: false, children: [] },
      {
        name: 'opt', path: '/opt', depth: 1, hasSubdirs: true, children: [
          { name: 'containerd', path: '/opt/containerd', depth: 2, hasSubdirs: false, children: [] },
        ],
      },
    ],
  };

  const rows = flattenSpatialMap(tree);
  const idxOf = name => rows.findIndex(r => r.node.name === name);
  const layout = buildNcdLayout(rows, 120, 4);
  const viewport = { scrollTop: 0, height: 20, scrollX: 0, width: 120 };

  // Up: immediately 1 line above in same column ('mnt' at y=4 -> 'media' at y=3)
  assert.equal(findMcdDiagonalTarget(rows, idxOf('mnt'), layout, viewport, 'up'), idxOf('media'));

  // Up: gap above in same column ('media' at d=1, y=3 -> 'docs' at d=4, y=2 is nearest visible up+right)
  assert.equal(findMcdDiagonalTarget(rows, idxOf('media'), layout, viewport, 'up'), idxOf('docs'));

  // Right: leaf node with no direct child ('containerd' at d=2, y=5 -> nearest right column d=3 up is 'work' at y=1)
  assert.equal(findMcdDiagonalTarget(rows, idxOf('containerd'), layout, viewport, 'right'), idxOf('work'));

  // Right: leaf node at d=1 ('media' at d=1, y=3 -> nearest right column d=2 up is 'ubuntu' at y=0)
  assert.equal(findMcdDiagonalTarget(rows, idxOf('media'), layout, viewport, 'right'), idxOf('ubuntu'));

  // Viewport clipping: when scrollTop=3, nodes at y<3 are off-screen so no visible up+right candidate for 'media'
  assert.equal(
    findMcdDiagonalTarget(rows, idxOf('media'), layout, { scrollTop: 3, height: 10, scrollX: 0, width: 120 }, 'up'),
    -1,
  );
  assert.equal(
    findMcdDiagonalTarget(rows, idxOf('containerd'), layout, { scrollTop: 3, height: 10, scrollX: 0, width: 120 }, 'right'),
    -1,
  );
});

test('renderMcdView centers M/C/D header and formats footer shortcuts with Any+ and :', () => {
  const children = Array.from({ length: 20 }, (_, i) => ({
    name: `dir${String(i).padStart(2, '0')}`,
    path: `/dir${String(i).padStart(2, '0')}`,
    depth: 1,
    hasSubdirs: false,
    children: [],
  }));
  const tree = { name: '/', path: '/', depth: 0, hasSubdirs: true, children };
  const rows = flattenSpatialMap(tree);
  const theme = resolveTheme('mdir');
  const buf = new ScreenBuffer(80, 16);

  renderMcdView(buf, {
    stage: 'map',
    rows,
    cursor: 10,
    scrollTop: 5,
    maxDepth: 3,
    rootPath: '/',
  }, theme);

  const lines = buf.toPlainLines();
  const title = 'MdirNEO Change Directory';
  const expectedCol = Math.floor((80 - title.length) / 2);
  assert.equal(lines[0].slice(expectedCol, expectedCol + title.length), title);
  assert.equal(buf.getCell(expectedCol, 0).fg, 'red');      // M
  assert.equal(buf.getCell(expectedCol + 1, 0).fg, 'black'); // d
  assert.equal(buf.getCell(expectedCol + 8, 0).fg, 'red');   // C
  assert.equal(buf.getCell(expectedCol + 9, 0).fg, 'black'); // h
  assert.equal(buf.getCell(expectedCol + 15, 0).fg, 'red');  // D
  assert.equal(buf.getCell(expectedCol + 16, 0).fg, 'black'); // i
  assert.ok(lines[0].endsWith('-숨김'));
  const offStartCol = 80 - 5; // '-' (1) + 2 Hangul chars (4)
  assert.equal(buf.getCell(offStartCol, 0).char, '-');
  assert.equal(buf.getCell(offStartCol, 0).fg, theme.hidden);
  assert.equal(buf.getCell(offStartCol, 0).bg, theme.mcdHeaderBg);
  assert.equal(buf.getCell(offStartCol, 0).bold, false);

  // showHidden badge renders in gray (+숨김 / -숨김) at the far-right corner of the title bar (row 0), not the status bar
  const hiddenBuf = new ScreenBuffer(80, 16);
  renderMcdView(hiddenBuf, {
    stage: 'map',
    rows,
    cursor: 10,
    scrollTop: 5,
    maxDepth: 3,
    rootPath: '/',
    showHidden: true,
  }, theme);
  const hiddenLines = hiddenBuf.toPlainLines();
  assert.ok(hiddenLines[0].endsWith('+숨김'));
  assert.ok(!hiddenLines[14].includes('숨김'));
  const badgeStartCol = 80 - 5; // '+' (1) + 2 Hangul chars (4)
  assert.equal(hiddenBuf.getCell(badgeStartCol, 0).char, '+');
  assert.equal(hiddenBuf.getCell(badgeStartCol, 0).fg, theme.hidden);
  assert.equal(hiddenBuf.getCell(badgeStartCol, 0).bg, theme.mcdHeaderBg);
  assert.equal(hiddenBuf.getCell(badgeStartCol, 0).bold, false);

  // No arrow glyphs on vertical tree lines
  assert.ok(!lines[1].includes('▲'));
  assert.ok(!lines[13].includes('▼'));

  // Footer uses MainScreenView slot+divider structure; on 80 cols (10 keys), drops F1 and F12
  const footer = lines[15];
  assert.ok(footer.includes('│'));
  assert.ok(footer.startsWith('F2이름'));
  assert.ok(footer.includes('11북'));
  assert.ok(!footer.includes('도움'));
  assert.ok(!footer.includes('종료'));

  // Wide terminal (96 cols) shows all 12 function keys starting with F1도움 and ending with 12종료
  const wideBuf = new ScreenBuffer(96, 16);
  renderMcdView(wideBuf, { stage: 'map', rows, cursor: 10, scrollTop: 5, maxDepth: 3, rootPath: '/' }, theme);
  const wideFooter = wideBuf.toPlainLines()[15];
  assert.ok(wideFooter.startsWith('F1도움'));
  assert.ok(wideFooter.includes('│'));
  assert.ok(wideFooter.includes('9메뉴'));
  assert.ok(wideFooter.includes('12종료'));

  // Exact width-narrowing drop order: F1 -> F12..F9 -> F3, F4 -> F8..F5
  assert.deepEqual(selectMcdFunctionKeys(96).map(([n]) => n), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.deepEqual(selectMcdFunctionKeys(88).map(([n]) => n), [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.deepEqual(selectMcdFunctionKeys(80).map(([n]) => n), [2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  assert.deepEqual(selectMcdFunctionKeys(72).map(([n]) => n), [2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.deepEqual(selectMcdFunctionKeys(64).map(([n]) => n), [2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(selectMcdFunctionKeys(56).map(([n]) => n), [2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(selectMcdFunctionKeys(48).map(([n]) => n), [2, 4, 5, 6, 7, 8]);
  assert.deepEqual(selectMcdFunctionKeys(40).map(([n]) => n), [2, 5, 6, 7, 8]);
  assert.deepEqual(selectMcdFunctionKeys(32).map(([n]) => n), [2, 5, 6, 7]);
  assert.deepEqual(selectMcdFunctionKeys(24).map(([n]) => n), [2, 5, 6]);
});

test('findMcdPageTarget jumps by viewport height within same depth and MillerColumns supports Home/End/PageUp/PageDown', async () => {
  const children = Array.from({ length: 30 }, (_, i) => ({
    name: `d${String(i).padStart(2, '0')}`,
    path: `/d${String(i).padStart(2, '0')}`,
    depth: 1,
    hasSubdirs: false,
    children: [],
  }));
  const tree = { name: '/', path: '/', depth: 0, hasSubdirs: true, children };
  const rows = flattenSpatialMap(tree);
  const layout = buildNcdLayout(rows, 100, 3);

  // PageDown from d00 (index 1, y=0) by pageHeight=10 -> step=9 -> d09 (index 10, y=9)
  assert.equal(findMcdPageTarget(rows, 1, layout, 10, 1), 10);
  // PageUp from d15 (index 16, y=15) by pageHeight=10 -> step=9 -> d06 (index 7, y=6)
  assert.equal(findMcdPageTarget(rows, 16, layout, 10, -1), 7);
  // Clamps to edges
  assert.equal(findMcdPageTarget(rows, 25, layout, 10, 1), 30);
  assert.equal(findMcdPageTarget(rows, 3, layout, 10, -1), 1);

  const miller = new MillerColumnsState({
    basePath: '/root',
    listDirs: async () => Array.from({ length: 20 }, (_, i) => ({ name: `f${i}`, path: `/root/f${i}` })),
  });
  await miller.init('/root');
  miller.moveEnd();
  assert.equal(miller.selectedPath, '/root/f19');
  miller.movePageUp(5);
  assert.equal(miller.selectedPath, '/root/f14');
  miller.moveHome();
  assert.equal(miller.selectedPath, '/root/f0');
  miller.movePageDown(6);
  assert.equal(miller.selectedPath, '/root/f6');
});

test('renameDirectoryNode rewrites subtree paths and computeDirectorySize supports direct vs recursive modes', async () => {
  const mapData = {
    tree: {
      name: '/', path: '/', depth: 0, hasSubdirs: true, children: [
        {
          name: 'old', path: '/old', depth: 1, hasSubdirs: true, children: [
            { name: 'child', path: '/old/child', depth: 2, hasSubdirs: false, children: [] },
          ],
        },
        { name: 'alpha', path: '/alpha', depth: 1, hasSubdirs: false, children: [] },
      ],
    },
  };
  const res = renameDirectoryNode(mapData, '/old', 'beta', { platform: 'linux' });
  assert.equal(res.renamed, true);
  assert.equal(mapData.tree.children[1].name, 'beta');
  assert.equal(mapData.tree.children[1].children[0].path, '/beta/child');

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mdir-size-'));
  try {
    await fs.writeFile(path.join(tmp, 'a.bin'), Buffer.alloc(100));
    await fs.mkdir(path.join(tmp, 'sub'));
    await fs.writeFile(path.join(tmp, 'sub', 'b.bin'), Buffer.alloc(250));
    const direct = await computeDirectorySize(tmp, { recursive: false });
    assert.deepEqual(direct, { bytes: 100, files: 1, dirs: 0 });
    const recursive = await computeDirectorySize(tmp, { recursive: true });
    assert.deepEqual(recursive, { bytes: 350, files: 2, dirs: 1 });
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('insertDirectoryNode inserts new folder in sorted order before ellipsis and updates hasSubdirs', () => {
  const mapData = {
    tree: {
      name: '/', path: '/', depth: 0, hasSubdirs: true, children: [
        {
          name: 'work', path: '/work', depth: 1, hasSubdirs: true, children: [
            { name: 'alpha', path: '/work/alpha', depth: 2, hasSubdirs: false, children: [] },
            { name: 'zeta', path: '/work/zeta', depth: 2, hasSubdirs: false, children: [] },
            { name: '...', path: '/work', depth: 2, kind: 'ellipsis', totalChildren: 5, children: [] },
          ],
        },
        { name: 'empty', path: '/empty', depth: 1, hasSubdirs: false, children: [] },
      ],
    },
  };

  const res1 = insertDirectoryNode(mapData, '/work', 'beta', { platform: 'linux' });
  assert.equal(res1.inserted, true);
  assert.deepEqual(mapData.tree.children[0].children.map(c => c.name), ['alpha', 'beta', 'zeta', '...']);

  const res2 = insertDirectoryNode(mapData, '/empty', 'sub', { platform: 'linux' });
  assert.equal(res2.inserted, true);
  assert.equal(mapData.tree.children[1].hasSubdirs, true);
  assert.deepEqual(mapData.tree.children[1].children.map(c => c.name), ['sub']);
});

test('removeDirectoryNode removes target folder in-place, updates parent hasSubdirs, and protects root', () => {
  const mapData = {
    tree: {
      name: '/', path: '/', depth: 0, hasSubdirs: true, children: [
        {
          name: 'work', path: '/work', depth: 1, hasSubdirs: true, children: [
            { name: 'temp', path: '/work/temp', depth: 2, hasSubdirs: false, children: [] },
          ],
        },
        { name: 'keep', path: '/keep', depth: 1, hasSubdirs: false, children: [] },
      ],
    },
  };

  // Root cannot be removed
  assert.deepEqual(removeDirectoryNode(mapData, '/', { platform: 'linux' }), { removed: false, parentPath: null });

  // Removing only child updates parent.hasSubdirs to false
  assert.deepEqual(removeDirectoryNode(mapData, '/work/temp', { platform: 'linux' }), { removed: true, parentPath: '/work' });
  assert.equal(mapData.tree.children[0].children.length, 0);
  assert.equal(mapData.tree.children[0].hasSubdirs, false);

  // Removing non-existent path returns removed: false
  assert.deepEqual(removeDirectoryNode(mapData, '/work/temp', { platform: 'linux' }), { removed: false, parentPath: null });
});

test('MCD Stage 1 (Spatial Map) and Stage 2 (Miller Columns) browse search results with [, {, ], }', async () => {
  const { MdirApp } = await import('../../src/app.js');

  // 1. MillerColumnsState jumpSearch starts from nearest next item after cursor, and prevMatch / nextMatch cycle
  const entries = [
    { name: 'alpha', path: '/alpha' },
    { name: 'app', path: '/app' },
    { name: 'archive', path: '/archive' },
    { name: 'beta', path: '/beta' },
  ];
  const miller = new MillerColumnsState({ basePath: '/', listDirs: async () => entries });
  await miller.init('/'); // cursor = 0 (alpha)
  assert.equal(miller.jumpSearch('a'), 1); // nearest next after alpha -> app
  assert.equal(miller.nextMatch(), 2);     // archive
  assert.equal(miller.nextMatch(), 0);     // wrap -> alpha
  assert.equal(miller.prevMatch(), 2);     // archive
  assert.equal(miller.prevMatch(), 1);     // app
  assert.equal(miller.prevMatch(), 0);     // alpha

  // 2. App handleMcdKey in Stage 1 (Spatial Map) and Stage 2 (Miller Columns)
  const app = new MdirApp({ startPath: '/', platform: 'linux' });
  app.renderer = { height: 24, width: 80, asciiBorders: false };
  app.screen = 'mcd';

  const tree = {
    name: '/', path: '/', depth: 0, hasSubdirs: true, children: [
      { name: 'alpha', path: '/alpha', depth: 1, hasSubdirs: false, children: [] },
      { name: 'app', path: '/app', depth: 1, hasSubdirs: false, children: [] },
      { name: 'archive', path: '/archive', depth: 1, hasSubdirs: false, children: [] },
      { name: 'beta', path: '/beta', depth: 1, hasSubdirs: false, children: [] },
    ],
  };
  const rows = flattenSpatialMap(tree);
  app.mcdState = {
    stage: 'map',
    scheme: 'local',
    rootPath: '/',
    maxDepth: 3,
    rows,
    allRows: rows,
    cursor: 0,
    scrollTop: 0,
    searchBuffer: '',
    searchOriginCursor: null,
    showHidden: false,
    miller: null,
  };

  // Start search with 'a' from root (0) -> cursor moves to nearest next match alpha (index 1)
  await app.handleMcdKey({ key: 'a', text: 'a', ctrl: false, alt: false, shift: false, meta: false });
  assert.equal(app.mcdState.searchBuffer, 'a');
  assert.equal(app.mcdState.cursor, 1);

  // ']' -> app (2), '}' (Shift+]) -> archive (3)
  await app.handleMcdKey({ key: ']', text: ']', ctrl: false, alt: false, shift: false, meta: false });
  assert.equal(app.mcdState.cursor, 2);
  await app.handleMcdKey({ key: ']', text: '}', ctrl: false, alt: false, shift: true, meta: false });
  assert.equal(app.mcdState.cursor, 3);

  // '[' -> app (2), '{' (Shift+[) -> alpha (1)
  await app.handleMcdKey({ key: '[', text: '[', ctrl: false, alt: false, shift: false, meta: false });
  assert.equal(app.mcdState.cursor, 2);
  await app.handleMcdKey({ key: '[', text: '{', ctrl: false, alt: false, shift: true, meta: false });
  assert.equal(app.mcdState.cursor, 1);

  // Starting a fresh search from mid-tree cursor (app = 2) finds nearest next match (archive = 3), not alpha (1)
  app.mcdState.searchBuffer = '';
  app.mcdState.searchOriginCursor = null;
  app.mcdState.cursor = 2; // app
  await app.handleMcdKey({ key: 'a', text: 'a', ctrl: false, alt: false, shift: false, meta: false });
  assert.equal(app.mcdState.cursor, 3); // archive (nearest next after app)
  // Refining 'a' -> 'ar' keeps archive (3); backspace back to 'a' still keeps archive (3)
  await app.handleMcdKey({ key: 'r', text: 'r', ctrl: false, alt: false, shift: false, meta: false });
  assert.equal(app.mcdState.cursor, 3);
  await app.handleMcdKey({ key: 'backspace', text: '', ctrl: false, alt: false, shift: false, meta: false });
  assert.equal(app.mcdState.cursor, 3);

  // Stage 2 (Miller Columns): starting from cursor 0 (alpha), 'a' jumps to nearest next match (/app)
  const miller2 = new MillerColumnsState({ basePath: '/', listDirs: async () => entries });
  await miller2.init('/');
  app.mcdState.stage = 'miller';
  app.mcdState.miller = miller2;
  app.mcdState.searchBuffer = '';

  await app.handleMcdKey({ key: 'a', text: 'a', ctrl: false, alt: false, shift: false, meta: false });
  assert.equal(app.mcdState.searchBuffer, 'a');
  assert.equal(miller2.selectedPath, '/app');

  await app.handleMcdKey({ key: ']', text: ']', ctrl: false, alt: false, shift: false, meta: false });
  assert.equal(miller2.selectedPath, '/archive');
  await app.handleMcdKey({ key: ']', text: '}', ctrl: false, alt: false, shift: true, meta: false });
  assert.equal(miller2.selectedPath, '/alpha');
  await app.handleMcdKey({ key: '[', text: '[', ctrl: false, alt: false, shift: false, meta: false });
  assert.equal(miller2.selectedPath, '/archive');
  await app.handleMcdKey({ key: '[', text: '{', ctrl: false, alt: false, shift: true, meta: false });
  assert.equal(miller2.selectedPath, '/app');
});

test('showHidden defaults to false on win32 and true on linux, and MCD Any+Z syncs back to file list immediately', async () => {
  const { normalizeConfig } = await import('../../src/config/schema.js');
  const { MdirApp } = await import('../../src/app.js');

  assert.equal(normalizeConfig({}, { platform: 'win32' }).showHidden, false);
  assert.equal(normalizeConfig({}, { platform: 'linux' }).showHidden, true);
  assert.equal(normalizeConfig({ showHidden: true }, { platform: 'win32' }).showHidden, true);
  assert.equal(normalizeConfig({ showHidden: false }, { platform: 'linux' }).showHidden, false);

  const app = new MdirApp({ startPath: '/', platform: 'linux' });
  app.renderer = { height: 24, width: 80, asciiBorders: false };
  let storedConfig = normalizeConfig({ showHidden: false }, { platform: 'linux' });
  app.store = {
    get config() { return storedConfig; },
    setConfig(next) { storedConfig = normalizeConfig(next, { platform: 'linux' }); },
  };
  app.registry = { parent: () => null };
  app.workspaces = {
    current: {
      location: { scheme: 'local', path: '/' },
      entries: [
        { kind: 'file', name: 'visible.txt', path: '/visible.txt', size: 1, mtimeMs: 0, isHidden: false },
        { kind: 'file', name: '.secret', path: '/.secret', size: 1, mtimeMs: 0, isHidden: true },
      ],
      filter: { spec: '' },
      sort: { mode: 'name', descending: false },
      cursor: 0,
      scrollOffset: 0,
      selection: new Set(),
    },
  };
  app.rebuildVisibleEntries();
  assert.equal(app.visibleEntries.some(e => e.name === '.secret'), false);

  const tree = {
    name: '/', path: '/', depth: 0, hasSubdirs: true, children: [
      { name: 'work', path: '/work', depth: 1, hasSubdirs: false, children: [] },
    ],
  };
  const rows = flattenSpatialMap(tree);
  app.screen = 'mcd';
  app.mcdState = {
    stage: 'map',
    scheme: 'local',
    rootPath: '/',
    maxDepth: 3,
    rows,
    allRows: rows,
    cursor: 0,
    scrollTop: 0,
    searchBuffer: '',
    searchOriginCursor: null,
    showHidden: false,
    miller: null,
  };

  // Toggle hidden in MCD with Shift+Z, then cancel out with Esc -> file list immediately shows .secret
  await app.handleMcdKey({ key: 'z', text: 'Z', ctrl: false, alt: false, shift: true, meta: false });
  assert.equal(app.mcdState.showHidden, true);
  assert.equal(app.config.showHidden, true);
  await app.handleMcdKey({ key: 'escape', text: '', ctrl: false, alt: false, shift: false, meta: false });
  assert.equal(app.screen, 'files');
  assert.equal(app.visibleEntries.some(e => e.name === '.secret'), true);
});

test('renderMcdView indents continuation lines of multi-line directory names by 1 cell', () => {
  const longName = 'very_long_directory_name_for_wrapping_test';
  const tree = {
    name: '/', path: '/', depth: 0, hasSubdirs: true, children: [
      {
        name: longName,
        path: `/${longName}`,
        depth: 1,
        hasSubdirs: true,
        children: [
          { name: 'child1', path: `/${longName}/child1`, depth: 2, hasSubdirs: false, children: [] },
          { name: 'child2', path: `/${longName}/child2`, depth: 2, hasSubdirs: false, children: [] },
          { name: 'child3', path: `/${longName}/child3`, depth: 2, hasSubdirs: false, children: [] },
        ],
      },
    ],
  };
  const rows = flattenSpatialMap(tree);
  const theme = resolveTheme('mdir');
  const buf = new ScreenBuffer(80, 16);
  const layout = buildNcdLayout(rows, 80, 3);
  const colX = layout.colX[1];
  const colW = layout.colW[1];

  // Test both non-cursor (cursor=0) and cursor (cursor=1) rendering
  for (const cursor of [0, 1]) {
    renderMcdView(buf, {
      stage: 'map',
      rows,
      cursor,
      scrollTop: 0,
      maxDepth: 3,
      rootPath: '/',
    }, theme);

    const expectedLines = wrapLabelLines(longName, colW, 3, 1);
    assert.ok(expectedLines.length >= 2, 'directory name should wrap into 2+ lines');
    // Row 1 (bodyTop = 1): first line starts directly at colX
    assert.equal(buf.getCell(colX, 1).char, expectedLines[0][0]);
    // Row 2+: shifted 1 cell right (colX is blank space, text starts at colX + 1)
    for (let li = 1; li < expectedLines.length; li++) {
      assert.equal(buf.getCell(colX, 1 + li).char, ' ');
      assert.equal(buf.getCell(colX + 1, 1 + li).char, expectedLines[li][0]);
    }
  }
});
