import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  expandEllipsisNode,
  filterSpatialRows,
  findBestNodeForPath,
  flattenSpatialMap,
  jumpSearchMap,
  loadMcdCache,
  moveFirstChild,
  moveParent,
  moveSameDepth,
  refreshDepthFourChildren,
  saveMcdCache,
  scanSpatialMap,
} from '../../src/core/mcd-map.js';
import { MillerColumnsState } from '../../src/core/miller-columns.js';
import { DirPickerController } from '../../src/ui/modals/DirPickerModal.js';
import { computeMcdScrollPlan } from '../../src/ui/views/McdSpatialView.js';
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
