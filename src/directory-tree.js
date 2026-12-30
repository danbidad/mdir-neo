import {dirname, isAbsolute, relative, resolve, sep} from 'node:path';
import {useEffect, useMemo, useRef, useState} from 'react';
import {findNextMatch} from './core/filtering.js';
import {describeError, openTree, readBranches, treeRows} from './files.js';
import {measureDirectorySize} from './vfs/dir-ops.js';
import {LocalVfs} from './vfs/local-vfs.js';
import {VfsRegistry} from './vfs/registry.js';
import {runTransfer} from './vfs/transfer.js';
import {VfsError} from './vfs/types.js';
import {localLocation} from './vfs/uri.js';

const emptyTree = {rows: [], selectedIndex: 0, search: '', sizeMap: new Map()};
const localVfs = new LocalVfs();
const graphemes = new Intl.Segmenter(undefined, {granularity: 'grapheme'});

function contains(parent, path) {
  const remainder = relative(parent, path);
  return remainder === '' || (remainder !== '..' && !remainder.startsWith('..' + sep) && !isAbsolute(remainder));
}

/** Accepts a local VFS provider or the legacy (path, signal) branch reader. */
export function useDirectoryTree(currentPath, provider = localVfs) {
  const vfs = typeof provider === 'function' ? localVfs : provider;
  const registry = useMemo(() => new VfsRegistry().register(vfs), [vfs]);
  const read = useMemo(() => typeof provider === 'function' ? provider
    : (path, signal) => readBranches(path, signal, provider), [provider]);
  const [view, setView] = useState(emptyTree);
  const model = useRef(emptyTree);
  const lifetime = useRef();
  const pending = useRef(false);
  const measurement = useRef();

  function publish(next) {
    model.current = next;
    setView(next);
  }

  function update(tree, selectedPath, search = model.current.search, sizeMap = model.current.sizeMap) {
    const rows = treeRows(tree.root, tree.children);
    let selectedIndex = rows.findIndex(row => row.path === selectedPath);
    while (selectedIndex < 0 && selectedPath !== dirname(selectedPath)) {
      selectedPath = dirname(selectedPath);
      selectedIndex = rows.findIndex(row => row.path === selectedPath);
    }
    publish({tree, rows, selectedIndex: Math.max(0, selectedIndex), search, sizeMap});
  }

  function cancelMeasureSize() {
    measurement.current?.abort();
  }

  useEffect(() => {
    publish(emptyTree);
    pending.current = false;
    if (!currentPath) return;
    const request = new AbortController();
    lifetime.current = request;
    void openTree(currentPath, read, request.signal).then(tree => {
      if (!request.signal.aborted) update(tree, currentPath);
    });
    return () => {
      request.abort();
      cancelMeasureSize();
    };
  }, [currentPath, read]);

  function clearSearch() {
    if (!model.current.search) return false;
    publish({...model.current, search: ''});
    return true;
  }

  async function run(path, operation) {
    const {tree} = model.current;
    const signal = lifetime.current?.signal;
    if (!tree || !signal || signal.aborted || pending.current) {
      throw new VfsError('EBUSY', 'Directory tree is unavailable', {path});
    }
    pending.current = true;
    try {
      return await operation(tree, signal);
    } finally {
      if (!signal.aborted) pending.current = false;
    }
  }

  function selectedPath() {
    const {rows, selectedIndex} = model.current;
    return rows[selectedIndex]?.path;
  }

  function rescan(path = selectedPath()) {
    return run(path, async (tree, signal) => {
      cancelMeasureSize();
      const branches = await read(path, signal);
      signal.throwIfAborted();
      const children = new Map(tree.children).set(path, branches);
      for (const old of tree.children.get(path) ?? []) {
        if (branches.some(branch => branch.path === old.path)) continue;
        for (const cached of children.keys()) {
          if (contains(old.path, cached)) children.delete(cached);
        }
      }
      const sizeMap = new Map(model.current.sizeMap);
      for (const measured of sizeMap.keys()) {
        if (contains(path, measured) || contains(measured, path)) sizeMap.delete(measured);
      }
      update({...tree, children}, path, undefined, sizeMap);
    });
  }

  async function measureSize(path = selectedPath(), {signal, onProgress} = {}) {
    const lifetimeSignal = lifetime.current?.signal;
    if (!path || !lifetimeSignal || lifetimeSignal.aborted || pending.current) {
      throw new VfsError('EBUSY', 'Directory tree is unavailable', {path});
    }
    cancelMeasureSize();
    const request = new AbortController();
    measurement.current = request;
    const combined = AbortSignal.any([lifetimeSignal, request.signal, ...(signal ? [signal] : [])]);
    try {
      const result = await measureDirectorySize(vfs, localLocation(path), {signal: combined, onProgress});
      combined.throwIfAborted();
      const current = model.current;
      publish({...current, sizeMap: new Map(current.sizeMap).set(path, result)});
      return result;
    } finally {
      if (measurement.current === request) measurement.current = undefined;
    }
  }

  function mutate(kind, value, path, options = {}) {
    return run(path, async (tree, signal) => {
      cancelMeasureSize();
      const from = localLocation(path);
      const parent = vfs.parent(from);
      if (!parent && kind !== 'mkdir' && kind !== 'copy') {
        throw new VfsError('EPERM', 'Cannot modify a filesystem root', {path});
      }
      let to;
      if (kind === 'mkdir') to = vfs.join(from, value);
      if (kind === 'rename') to = vfs.join(parent, value);
      if (kind === 'move' || kind === 'copy') {
        if (!value || !value.trim()) throw new VfsError('EINVAL', 'Expected a destination path', {path});
        to = localLocation(resolve(parent?.path ?? from.path, value));
      }
      const transferSignal = options.signal ? AbortSignal.any([signal, options.signal]) : signal;
      const merged = new Set();
      const result = await runTransfer(registry, {
        operation: kind === 'remove' ? 'delete' : kind,
        items: [{source: from, target: to}],
        signal: transferSignal,
        onProgress: options.onProgress,
        onConflict: options.onConflict,
        onConfirm: async request => {
          // The legacy tree caller already displays the initial delete confirmation.
          const allowed = options.onConfirm ? await options.onConfirm(request) : request.kind === 'delete';
          if (allowed && request.kind === 'merge') merged.add(request.items[0].target.path);
          return allowed;
        },
      });
      signal.throwIfAborted();

      const completed = result.completed[0];
      const actual = completed?.target;
      const changesSource = kind === 'remove' || kind === 'rename' || kind === 'move';
      const removed = completed && changesSource;
      const destination = actual ?? to;
      const affected = [changesSource && from.path, destination?.path, ...merged].filter(Boolean);
      const children = new Map(tree.children);
      const sizeMap = new Map(model.current.sizeMap);
      for (const key of sizeMap.keys()) {
        if (affected.some(path => contains(path, key) || contains(key, path))) sizeMap.delete(key);
      }
      for (const key of children.keys()) {
        if (affected.some(path => contains(path, key))) children.delete(key);
      }
      const targetParent = destination && vfs.parent(destination);
      const refresh = new Set([changesSource && parent?.path, targetParent?.path].filter(Boolean));
      let listingError;
      for (const path of refresh) {
        if (!children.has(path) && !model.current.rows.some(row => row.path === path)) continue;
        try {
          children.set(path, await read(path, signal));
        } catch (error) {
          children.delete(path);
          listingError ??= error;
        }
        signal.throwIfAborted();
      }
      const selected = completed ? actual?.path ?? parent.path : selectedPath();
      const displaced = removed && contains(from.path, tree.root);
      const nextRoot = displaced && (actual
        ? resolve(actual.path, relative(from.path, tree.root))
        : parent.path);
      const nextTree = nextRoot ? await openTree(nextRoot, read, signal) : {...tree, children};
      signal.throwIfAborted();
      update(nextTree, contains(nextTree.root, selected) ? selected : removed ? parent.path : path,
        completed ? '' : undefined, sizeMap);

      let failure = result.failed[0]?.error;
      if (result.status === 'cancelled') {
        failure ??= transferSignal.reason ?? new DOMException('Directory operation was cancelled', 'AbortError');
      } else if (!completed) {
        failure ??= new VfsError('EPERM', 'Directory operation was declined or incomplete', {path});
      }
      if (result.cleanupErrors.length) {
        throw new AggregateError([...(failure ? [failure] : []), ...result.cleanupErrors],
          'Directory operation cleanup failed');
      }
      if (failure) throw failure;
      if (listingError) throw listingError;
      return actual?.path;
    });
  }

  function handle(action, event = {}, {height = 1, onChoose, onError, onClose} = {}) {
    if (action === 'close') {
      if (event.key === 'escape' && clearSearch()) return true;
      cancelMeasureSize();
      onClose?.();
      return false;
    }
    const {tree, rows, selectedIndex, search} = model.current;
    const node = rows[selectedIndex];
    if (!node || pending.current) return;
    const {path, expanded} = node;
    const report = operation => {
      onError?.('');
      return operation.catch(error => {
        if (error.name !== 'AbortError') onError?.(describeError(error.path ?? path, error));
      });
    };
    const moves = {up: -1, down: 1, 'page-up': -height, 'page-down': height};
    if (Object.hasOwn(moves, action) || action === 'home' || action === 'end') {
      const index = action === 'home' ? 0 : action === 'end' ? rows.length - 1
        : Math.max(0, Math.min(selectedIndex + moves[action], rows.length - 1));
      update(tree, rows[index].path, '');
    } else if (action === 'open') {
      onChoose?.(path);
    } else if (action === 'left') {
      if (expanded) {
        const children = new Map(tree.children);
        children.delete(path);
        update({...tree, children}, path, '');
      } else if (path !== tree.root) update(tree, dirname(path), '');
    } else if (action === 'right' && expanded) {
      const first = tree.children.get(path)[0];
      if (first) update(tree, first.path, '');
    } else if (action === 'right') {
      return report(run(path, async (tree, signal) => {
        const branches = await read(path, signal);
        signal.throwIfAborted();
        update({...tree, children: new Map(tree.children).set(path, branches)}, path, '');
      }));
    } else if (action === 'rescan') {
      return report(rescan(path));
    } else if (action === 'tree-size') {
      return report(measureSize(path));
    } else if (action === 'speed-search' || action === 'next-match' || action === 'search-backspace') {
      const last = search && graphemes.segment(search).containing(search.length - 1);
      const query = action === 'speed-search' ? search + event.text
        : action === 'search-backspace' && last ? search.slice(0, last.index) : search;
      const index = findNextMatch(rows, query, action === 'next-match' ? selectedIndex : -1);
      update(tree, index < 0 ? path : rows[index].path, query);
    }
  }

  return {
    ...view, handle, clearSearch, rescan, measureSize, cancelMeasureSize,
    mkdir: (name, path = selectedPath(), options) => mutate('mkdir', name, path, options),
    rename: (name, path = selectedPath(), options) => mutate('rename', name, path, options),
    remove: (path = selectedPath(), options) => mutate('remove', undefined, path, options),
    move: (destination, path = selectedPath(), options) => mutate('move', destination, path, options),
    copy: (destination, path = selectedPath(), options) => mutate('copy', destination, path, options),
  };
}
