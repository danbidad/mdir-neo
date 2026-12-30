import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getConfigPaths } from '../../src/config/paths.js';
import { normalizeConfig } from '../../src/config/schema.js';
import { loadJson, saveJson } from '../../src/config/store.js';
import { resolveTheme, loadTheme } from '../../src/config/themes/index.js';

test('platform paths and invalid XDG paths', () => {
  assert.equal(getConfigPaths({ platform: 'linux', home: '/home/a', env: { XDG_CONFIG_HOME: 'relative' } }).config, '/home/a/.config/mdir');
  assert.equal(getConfigPaths({ platform: 'win32', home: 'C:/Users/a', env: { APPDATA: 'D:/Roaming', LOCALAPPDATA: 'D:/Local' } }).config, path.win32.join('D:/Roaming', 'mdir'));
});

test('configuration normalization (mdir/nc ANSI 16-color themes, mcdDepth, sftpProfiles)', () => {
  const c = normalizeConfig({ theme: 'bad', mcdDepth: 9, qcd: Array(12).fill('/a'), sftpProfiles: [{ host: 'host', port: -1, password: 'secret' }, {}] });
  assert.equal(c.theme, 'mdir');
  assert.equal(c.mcdDepth, 3);
  assert.equal(c.qcd.length, 10);
  assert.equal(c.sftpProfiles[0].port, 22);
  assert.equal(c.sftpProfiles[0].password, undefined);
  assert.equal(c.sftpProfiles.length, 1);
  assert.equal(normalizeConfig({ theme: 'nc' }).theme, 'nc');
  assert.equal(normalizeConfig({ theme: 'blue' }).theme, 'nc');
  assert.equal(normalizeConfig({ theme: 'black' }).theme, 'mdir');
});

test('atomic JSON and strict ANSI 16-color theme overrides', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mdir-'));
  try {
    const file = path.join(dir, 'nested', 'config.json');
    assert.equal((await loadJson(file, { a: 1 })).warning.code, 'missing');
    await saveJson(file, { a: 2 });
    assert.deepEqual((await loadJson(file)).value, { a: 2 });
    await writeFile(file, '{');
    assert.equal((await loadJson(file, {})).warning.code, 'invalid_json');
    // Truecolor hex must be rejected; standard ANSI 16-color name accepted
    await writeFile(file, JSON.stringify({ directory: 'yellowBright', text: '#123456', unknown: 'red' }));
    const theme = await loadTheme('mdir', file);
    assert.equal(theme.background, 'black');
    assert.equal(theme.directory, 'yellowBright');
    assert.equal(theme.text, resolveTheme('mdir').text);
    assert.equal(theme.unknown, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('navigation migration, dual history CRUD and persistence', async () => {
  const { createNavigationStore, setQcdSlot, clearQcdSlot, addBookmark, renameBookmark, removeBookmark, pushHistoryEntry } = await import('../../src/config/navigation-store.js');
  const migrated = normalizeConfig({ qcd: ['/a/b', null], bookmarks: ['/a/b'] });
  assert.deepEqual(migrated.qcd[0], { name: 'b', path: '/a/b' });
  assert.equal(migrated.qcd.length, 10);
  assert.equal(migrated.qcd[1], null);
  let c = setQcdSlot(migrated, 2, { name: 'x', path: '/x' });
  c = clearQcdSlot(c, 2);
  assert.equal(c.qcd[2], null);
  c = addBookmark(c, { name: 'x', path: '/x' });
  const id = c.bookmarks[1].id;
  c = renameBookmark(c, id, 'y');
  assert.equal(c.bookmarks[1].name, 'y');
  c = removeBookmark(c, id);
  assert.equal(c.bookmarks.length, 1);
  assert.deepEqual(pushHistoryEntry([{ path: '/a', visitedAt: 1 }, { path: '/b', visitedAt: 2 }], { path: '/a', visitedAt: 3 }).map(e => e.path), ['/a', '/b']);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mdir-nav-'));
  try {
    const paths = { config: path.join(dir, 'config'), state: path.join(dir, 'state') };
    const store = await createNavigationStore(paths, { platform: 'win32', debounceMs: 30 });
    store.setConfig(c);
    store.recordVisitedPath('C:\\Work');
    store.recordOperationPath('D:\\Backup');
    store.setDriveLastPath('D', 'D:\\Projects');
    await store.flush();
    const reload = await createNavigationStore(paths, { platform: 'win32', debounceMs: 30 });
    assert.deepEqual(reload.dualHistory.visited, ['C:\\Work']);
    assert.deepEqual(reload.dualHistory.operation, ['D:\\Backup']);
    assert.equal(reload.getDriveLastPath('d'), 'D:\\Projects');
    reload.removeVisitedPath('C:\\Work');
    await reload.flush();
    assert.deepEqual(reload.dualHistory.visited, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('command configuration and 100-item persisted command history', async () => {
  const { createNavigationStore, pushCommandHistory } = await import('../../src/config/navigation-store.js');
  const c = normalizeConfig({ alwaysShowCommandLine: true, pauseAfterCommand: true, associations: { TXT: 'edit %F', '.JPG': 'view', empty: '  ' }, interactiveCommands: ['vim', '', 3] });
  assert.equal(c.alwaysShowCommandLine, true);
  assert.equal(c.pauseAfterCommand, true);
  assert.deepEqual(c.associations, {
    '.txt': [{ name: 'edit %F', command: 'edit %F', mode: 'terminal' }],
    '.jpg': [{ name: 'view', command: 'view', mode: 'terminal' }],
  });
  assert.deepEqual(c.interactiveCommands, ['vim']);
  assert.deepEqual(pushCommandHistory(['a', 'b'], 'b'), ['b', 'a']);
  assert.deepEqual(pushCommandHistory(['a'], '  '), ['a']);
  assert.equal(pushCommandHistory(Array.from({ length: 120 }, (_, i) => String(i)), 'new').length, 100);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mdir-cmd-'));
  try {
    const paths = { config: path.join(dir, 'config'), state: path.join(dir, 'state') };
    const store = await createNavigationStore(paths, { debounceMs: 20 });
    assert.equal(store.warnings.commandHistory.code, 'missing');
    store.setCommandHistory(['first', 'second']);
    await store.flush();
    const reload = await createNavigationStore(paths, { debounceMs: 20 });
    assert.deepEqual(reload.commandHistory.entries, ['first', 'second']);
    await reload.flush();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
