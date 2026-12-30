import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MdirApp } from '../../src/app.js';
import {
  BOOKMARK_SLOTS,
  WORKSPACE_SLOTS,
  WorkspaceManager,
  buildBookmarkMenuItems,
} from '../../src/core/workspaces.js';
import { localLocation } from '../../src/vfs/uri.js';

test('bookmark slots are capped at 1..7 while workspaces keep ~, 9, 0', () => {
  // Contract: user request reduces configurable bookmark workspaces to 1..7.
  // Evidence: src/core/workspaces.js:4-6 defines BOOKMARK_SLOTS and WORKSPACE_SLOTS.
  assert.deepEqual([...BOOKMARK_SLOTS], ['1', '2', '3', '4', '5', '6', '7']);
  assert.deepEqual([...WORKSPACE_SLOTS], ['~', '1', '2', '3', '4', '5', '6', '7', '9', '0']);
  assert.equal(WORKSPACE_SLOTS.includes('8'), false);
});

test('buildBookmarkMenuItems shows fixed home ~ first as read-only with its current path', () => {
  // Contract: F11 bookmark manager must show the fixed home workspace even
  // though it cannot be configured; it stays movable/selectable via hotkey.
  // Evidence: src/core/workspaces.js:8-15 builds the leading ~ item.
  const workspaces = new WorkspaceManager({
    launchLocation: localLocation('/work/project', 'linux'),
    homeDir: '/home/user',
    qcd: [],
    platform: 'linux',
  });

  const items = buildBookmarkMenuItems({ workspaces, qcd: [] });

  assert.equal(items.length, 8);
  assert.deepEqual(items[0], {
    hotkey: '~',
    label: '홈 (고정 · 설정 불가)',
    detail: '/work/project',
    slotIndex: '~',
    path: '/work/project',
    readOnlySlot: true,
  });
});

test('buildBookmarkMenuItems lists only bookmark slots 1..7 and excludes slot 8', () => {
  // Contract: only configurable bookmark slots 1..7 appear after ~;
  // a stale qcd[8] value must never surface in the F11 manager.
  // Evidence: src/core/workspaces.js:16-27 iterates BOOKMARK_SLOTS only.
  const workspaces = new WorkspaceManager({
    launchLocation: localLocation('/work/project', 'linux'),
    homeDir: '/home/user',
    qcd: [],
    platform: 'linux',
  });
  const qcd = Array.from({ length: 10 }, () => null);
  qcd[1] = { name: 'docs', path: '/work/docs' };
  qcd[7] = { name: 'last', path: '/work/last' };
  qcd[8] = { name: 'stale-eight', path: '/work/stale-eight' };

  const items = buildBookmarkMenuItems({ workspaces, qcd });

  assert.deepEqual(items.map(item => item.hotkey), ['~', '1', '2', '3', '4', '5', '6', '7']);
  assert.deepEqual(items.slice(1).map(item => item.slotIndex), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(items[1], {
    hotkey: '1',
    label: '1번: docs',
    detail: '/work/docs',
    slotIndex: 1,
    path: '/work/docs',
    readOnlySlot: false,
  });
  assert.deepEqual(items[7], {
    hotkey: '7',
    label: '7번: last',
    detail: '/work/last',
    slotIndex: 7,
    path: '/work/last',
    readOnlySlot: false,
  });
  assert.equal(items.some(item => item.slotIndex === 8 || item.path === '/work/stale-eight'), false);
});

test('openBookmarksMenu moves to ~ from main and returns ~ path to DirPicker', async () => {
  // Contract: selecting ~ in F11 manager is a real navigation, not a dead
  // read-only row. Main caller activates slot '~'; DirPicker caller receives
  // the ~ item path through onSelect. Re-selecting ~ while already on ~
  // follows the existing slot contract and goes to $HOME.
  // Evidence: src/app.js:2195-2214 branches on onSelect vs handleWorkspaceSlot;
  // src/core/workspaces.js:223-231 defines ~ re-press as go-home.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mdir-bookmarks-'));
  const cfgDir = path.join(dir, '_cfg');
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
    startPath: dir,
    noAnimation: true,
    stdin,
    stdout,
    env: {},
    configPaths: { config: cfgDir, cache: path.join(cfgDir, 'cache'), state: path.join(cfgDir, 'state') },
  });

  try {
    await app.init();
    await app.loadLocation(app.ws.location, { recordHistory: true });
    await fs.mkdir(path.join(dir, 'sub'));
    await app.loadLocation(localLocation(path.join(dir, 'sub'), app.platform), { recordHistory: true });
    assert.equal(app.workspaces.activeSlot, '~');

    app.openBookmarksMenu({ caller: 'main' });
    assert.equal(app.modal.type, 'menu');
    assert.deepEqual(app.modal.items.map(item => item.hotkey), ['~', '1', '2', '3', '4', '5', '6', '7']);
    assert.equal(app.modal.items[0].readOnlySlot, true);
    assert.equal(app.modal.items[0].path, app.ws.location.path);

    const tildePath = app.modal.items[0].path;
    await app.modal.onSelect(app.modal.items[0]);
    assert.equal(app.workspaces.activeSlot, '~');
    assert.equal(app.ws.location.path, os.homedir());

    let chosen = null;
    app.openBookmarksMenu({ caller: 'dir-picker', onSelect: path => { chosen = path; } });
    const pickerTildePath = app.modal.items[0].path;
    await app.modal.onSelect(app.modal.items[0]);
    assert.equal(chosen, pickerTildePath);
  } finally {
    await app.cleanupResources();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
