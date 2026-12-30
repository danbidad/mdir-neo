import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { normalizeConfig } from './schema.js';
import { loadJson, saveJson } from './store.js';

export const MAX_DUAL_HISTORY = 50;
export const MAX_COMMAND_HISTORY = 100;

export function setQcdSlot(config, index, slot) {
  if (!Number.isInteger(index) || index < 0 || index >= 10) throw new RangeError('Invalid QCD slot');
  const qcd = normalizeConfig(config).qcd;
  qcd[index] = slot;
  return { ...config, qcd };
}

export const clearQcdSlot = (config, index) => setQcdSlot(config, index, null);

export function addBookmark(config, entry) {
  return { ...config, bookmarks: [...config.bookmarks, { id: randomUUID(), createdAt: Date.now(), ...entry }] };
}

export const renameBookmark = (config, id, name) => ({
  ...config,
  bookmarks: config.bookmarks.map(b => b.id === id ? { ...b, name } : b),
});

export const removeBookmark = (config, id) => ({
  ...config,
  bookmarks: config.bookmarks.filter(b => b.id !== id),
});

export function pushPathHistory(list, targetPath, limit = MAX_DUAL_HISTORY) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return list.slice(0, limit);
  const cleaned = targetPath.trim();
  return [cleaned, ...list.filter(item => item !== cleaned)].slice(0, limit);
}

export function removePathHistory(list, targetPath) {
  return list.filter(item => item !== targetPath);
}

export const pushHistoryEntry = (entries, entry) =>
  [entry, ...entries.filter(e => e.path !== entry.path)].slice(0, MAX_DUAL_HISTORY);

export const pushCommandHistory = (entries, command) =>
  typeof command !== 'string' || !command.trim()
    ? entries.slice(0, MAX_COMMAND_HISTORY)
    : [command, ...entries.filter(entry => entry !== command)].slice(0, MAX_COMMAND_HISTORY);

export async function createNavigationStore(paths, { platform = process.platform, debounceMs = 500 } = {}) {
  const files = {
    config: path.join(paths.config, 'config.json'),
    history: path.join(paths.state, 'history.json'),
    dualHistory: path.join(paths.state, 'dual-history.json'),
    frecency: path.join(paths.state, 'frecency.json'),
    commandHistory: path.join(paths.state, 'cmd-history.json'),
    drivePaths: path.join(paths.state, 'drive-paths.json'),
  };
  const [config, history, dualHistory, frecency, commandHistory, drivePaths] = await Promise.all([
    loadJson(files.config),
    loadJson(files.history),
    loadJson(files.dualHistory),
    loadJson(files.frecency),
    loadJson(files.commandHistory),
    loadJson(files.drivePaths),
  ]);

  const normalizeKey = key => platform === 'win32' ? key.toLowerCase() : key;
  const cleanFrecency = entries => Object.fromEntries(
    Object.entries(entries && typeof entries === 'object' && !Array.isArray(entries) ? entries : {})
      .map(([key, value]) => [normalizeKey(key), value])
      .sort((a, b) => (b[1]?.rank ?? 0) - (a[1]?.rank ?? 0))
      .slice(0, 500),
  );
  const cleanPaths = arr => Array.isArray(arr)
    ? [...new Set(arr.filter(item => typeof item === 'string' && item.trim()))].slice(0, MAX_DUAL_HISTORY)
    : [];

  const legacyVisited = Array.isArray(history.value.entries)
    ? history.value.entries.map(e => typeof e === 'string' ? e : e?.path).filter(Boolean)
    : [];

  const store = {
    warnings: Object.fromEntries(
      Object.entries({ config, history, dualHistory, frecency, commandHistory, drivePaths })
        .filter(([, result]) => result.warning)
        .map(([key, result]) => [key, result.warning]),
    ),
    config: normalizeConfig(config.value),
    history: { version: 1, entries: Array.isArray(history.value.entries) ? history.value.entries.slice(0, MAX_DUAL_HISTORY) : [] },
    dualHistory: {
      version: 1,
      visited: cleanPaths(dualHistory.value.visited?.length ? dualHistory.value.visited : legacyVisited),
      operation: cleanPaths(dualHistory.value.operation),
    },
    commandHistory: {
      version: 1,
      entries: Array.isArray(commandHistory.value.entries)
        ? commandHistory.value.entries.filter(item => typeof item === 'string' && item.trim()).slice(0, MAX_COMMAND_HISTORY)
        : [],
    },
    frecency: { version: 1, entries: cleanFrecency(frecency.value.entries) },
    drivePaths: {
      version: 1,
      entries: drivePaths.value.entries && typeof drivePaths.value.entries === 'object' && !Array.isArray(drivePaths.value.entries)
        ? { ...drivePaths.value.entries }
        : {},
    },
  };

  let timer;
  let pending = Promise.resolve();
  const dirty = new Set();

  const flush = async () => {
    clearTimeout(timer);
    timer = undefined;
    const keys = [...dirty];
    dirty.clear();
    if (!keys.length) return pending;
    const snapshots = keys.map(key => [key, structuredClone(store[key])]);
    pending = pending.catch(() => {}).then(async () => {
      try {
        await Promise.all(snapshots.map(([key, value]) => saveJson(files[key], value)));
      } catch (error) {
        keys.forEach(key => dirty.add(key));
        throw error;
      }
    });
    await pending;
  };

  const schedule = key => {
    dirty.add(key);
    clearTimeout(timer);
    timer = setTimeout(() => { flush().catch(() => {}); }, debounceMs);
  };

  return Object.assign(store, {
    setConfig(value) { store.config = normalizeConfig(value); schedule('config'); },
    setHistory(entries) { store.history = { version: 1, entries: entries.slice(0, MAX_DUAL_HISTORY) }; schedule('history'); },
    recordVisitedPath(targetPath) {
      store.dualHistory = {
        ...store.dualHistory,
        visited: pushPathHistory(store.dualHistory.visited, targetPath, MAX_DUAL_HISTORY),
      };
      schedule('dualHistory');
    },
    recordOperationPath(targetPath) {
      store.dualHistory = {
        ...store.dualHistory,
        operation: pushPathHistory(store.dualHistory.operation, targetPath, MAX_DUAL_HISTORY),
      };
      schedule('dualHistory');
    },
    removeVisitedPath(targetPath) {
      store.dualHistory = {
        ...store.dualHistory,
        visited: removePathHistory(store.dualHistory.visited, targetPath),
      };
      schedule('dualHistory');
    },
    removeOperationPath(targetPath) {
      store.dualHistory = {
        ...store.dualHistory,
        operation: removePathHistory(store.dualHistory.operation, targetPath),
      };
      schedule('dualHistory');
    },
    setCommandHistory(entries) {
      store.commandHistory = {
        version: 1,
        entries: entries.filter(item => typeof item === 'string' && item.trim()).slice(0, MAX_COMMAND_HISTORY),
      };
      schedule('commandHistory');
    },
    recordCommand(command) {
      store.setCommandHistory(pushCommandHistory(store.commandHistory.entries, command));
    },
    setFrecency(entries) { store.frecency = { version: 1, entries: cleanFrecency(entries) }; schedule('frecency'); },
    recordSelectionCount(targetPath) {
      if (typeof targetPath !== 'string' || !targetPath.trim()) return 0;
      const key = normalizeKey(targetPath.trim());
      const prev = store.frecency.entries[key];
      const nextCount = (Number.isInteger(prev?.count) ? prev.count : 0) + 1;
      const nextEntries = {
        ...store.frecency.entries,
        [key]: { count: nextCount, lastVisited: Date.now(), rank: nextCount },
      };
      store.frecency = { version: 1, entries: cleanFrecency(nextEntries) };
      schedule('frecency');
      return nextCount;
    },
    setDriveLastPath(letter, targetPath) {
      if (!letter || !targetPath) return;
      store.drivePaths = {
        version: 1,
        entries: { ...store.drivePaths.entries, [letter.toUpperCase()]: targetPath },
      };
      schedule('drivePaths');
    },
    getDriveLastPath(letter) {
      return letter ? store.drivePaths.entries[letter.toUpperCase()] ?? null : null;
    },
    flush,
  });
}
