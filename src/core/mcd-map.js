import * as fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DEFAULT_MCD_EXCLUDE } from '../config/schema.js';
import { loadJson, saveJson } from '../config/store.js';

const collator = new Intl.Collator('ko', { numeric: true, sensitivity: 'base' });

export const VIRTUAL_SYSTEM_DIRS = Object.freeze(new Set([
  'proc', 'sys', 'dev', 'run',
  '$recycle.bin', 'system volume information', 'recovery', 'perflogs',
  'winsxs', 'installer', 'assembly', 'package cache',
]));

export const HIDDEN_SYSTEM_DIRS = Object.freeze(new Set([
  ...VIRTUAL_SYSTEM_DIRS,
  'config.msi', 'msocache', 'documents and settings', 'lost+found',
]));

export function isHiddenOrSystemDir(name) {
  if (!name) return false;
  if (name.startsWith('.') || name.startsWith('$')) return true;
  return HIDDEN_SYSTEM_DIRS.has(name.toLowerCase());
}

/**
 * Filter flattened spatial-map rows according to `showHidden`, re-indexing `index` and `parentIndex`
 * so tree layout and keyboard navigation stay valid without rescanning disk.
 */
export function filterSpatialRows(rows, {
  showHidden = false,
  collapsedPaths = null,
  platform = process.platform,
} = {}) {
  if (!Array.isArray(rows) || rows.length === 0) return rows;
  const collapsedSet = new Set();
  if (collapsedPaths) {
    for (const p of collapsedPaths) {
      if (typeof p === 'string' && p.trim()) {
        collapsedSet.add(normKey(p, platform));
      }
    }
  }
  if (showHidden && collapsedSet.size === 0) return rows;
  const hiddenMask = new Uint8Array(rows.length);
  const collapsedMask = new Uint8Array(rows.length);
  const indexMap = new Int32Array(rows.length);
  indexMap.fill(-1);
  const out = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const parentHidden = row.parentIndex >= 0
      && (hiddenMask[row.parentIndex] === 1 || collapsedMask[row.parentIndex] === 1);
    const selfHidden = !showHidden
      && row.depth > 0
      && row.node.kind !== 'ellipsis'
      && isHiddenOrSystemDir(row.node.name);
    if (parentHidden || selfHidden) {
      hiddenMask[i] = 1;
      continue;
    }
    const isCollapsed = collapsedSet.size > 0
      && row.node.kind !== 'ellipsis'
      && collapsedSet.has(normKey(row.node.path, platform));
    if (isCollapsed) {
      collapsedMask[i] = 1;
    }
    const newIdx = out.length;
    indexMap[i] = newIdx;
    const hasSub = Boolean(row.hasHiddenDeeper || row.node?.hasSubdirs || (row.node?.children?.length > 0));
    out.push({
      ...row,
      index: newIdx,
      parentIndex: row.parentIndex >= 0 ? indexMap[row.parentIndex] : -1,
      ...(isCollapsed && hasSub ? { hasHiddenDeeper: true } : {}),
    });
  }
  return out;
}

function normKey(p, platform = process.platform) {
  return platform === 'win32' ? p.toLowerCase().replace(/\\+$/, '') || p.toLowerCase() : p.replace(/\/+$/, '') || '/';
}

async function hasAnySubdirectory(dirPath) {
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    return entries.some(e => e.isDirectory());
  } catch {
    return false;
  }
}

const MAX_CHAIN_DEPTH = 256;

function getSelectionCount(selectionCounts, targetPath, platform) {
  if (!selectionCounts || !targetPath) return 0;
  const key = platform === 'win32' ? targetPath.toLowerCase() : targetPath;
  const entry = selectionCounts[key] ?? selectionCounts[normKey(targetPath, platform)];
  if (typeof entry === 'number') return entry;
  return Number.isInteger(entry?.count) ? entry.count : 0;
}

function rankTopChildren(childDirs, parentPath, selectionCounts, platform) {
  if (!selectionCounts) return childDirs.slice(0, 3);
  return [...childDirs]
    .sort((a, b) => {
      const ca = getSelectionCount(selectionCounts, path.join(parentPath, a.name), platform);
      const cb = getSelectionCount(selectionCounts, path.join(parentPath, b.name), platform);
      if (cb !== ca) return cb - ca;
      return collator.compare(a.name, b.name);
    })
    .slice(0, 3);
}

/**
 * Scan a local root into a fixed Spatial Map:
 * - Depth 1 (direct children of root): keeps ALL folders including system/hidden folders.
 *   Does not recurse into VIRTUAL_SYSTEM_DIRS (marks hasSubdirs lazily).
 * - Depth 2..maxDepth: excludes `exclude` names and dot-folders.
 * - When `expandDeep` is true (default when maxDepth >= 3):
 *   - Depth maxDepth+1 (typically 4): shows all if <= 3 subfolders, else top 3 (by selection count, then alphabetical) + virtual '...' node.
 *   - Depth maxDepth+2+ (typically 5+): follows single-child chains continuously; >= 2 children collapse to '....'.
 */
export async function scanSpatialMap(rootPath, {
  maxDepth = 3,
  exclude = DEFAULT_MCD_EXCLUDE,
  platform = process.platform,
  expandDeep,
  selectionCounts = null,
  signal,
  onProgress,
} = {}) {
  const depthLimit = Math.max(2, Math.min(5, Math.floor(maxDepth)));
  const allowDeepExpand = expandDeep ?? depthLimit >= 3;
  const excludeSet = new Set(exclude.map(n => n.toLowerCase()));
  let scannedCount = 0;

  async function listFilteredChildDirs(dirPath, isRootLevel) {
    let dirents;
    try {
      dirents = await fs.readdir(dirPath, { withFileTypes: true });
    } catch {
      return [];
    }
    return dirents
      .filter(d => d.isDirectory())
      .filter(d => {
        if (isRootLevel) return true;
        if (d.name.startsWith('.')) return false;
        if (excludeSet.has(d.name.toLowerCase())) return false;
        return true;
      })
      .sort((a, b) => collator.compare(a.name, b.name));
  }

  async function scanNode(dirPath, name, depth) {
    signal?.throwIfAborted();
    scannedCount++;
    if (scannedCount % 40 === 0) onProgress?.(scannedCount, dirPath);

    const node = {
      name,
      path: dirPath,
      depth,
      hasSubdirs: false,
      children: [],
    };

    // Skip auto-scanning massive/virtual system directories at depth >= 1 (still browsable on demand).
    if (depth >= 1 && VIRTUAL_SYSTEM_DIRS.has(name.toLowerCase())) {
      node.hasSubdirs = true;
      return node;
    }

    if (!allowDeepExpand && depth >= depthLimit) {
      node.hasSubdirs = await hasAnySubdirectory(dirPath);
      return node;
    }

    if (depth >= MAX_CHAIN_DEPTH) {
      node.hasSubdirs = await hasAnySubdirectory(dirPath);
      return node;
    }

    const childDirs = await listFilteredChildDirs(dirPath, depth === 0);
    if (childDirs.length === 0) {
      node.hasSubdirs = false;
      return node;
    }

    node.hasSubdirs = true;
    const nextDepth = depth + 1;

    // Unlimited deep expansion rule (depth >= depthLimit): show up to 3 children at every depth,
    // and collapse 4+ to top 3 (frequency then alphabetical) + '...'.
    if (allowDeepExpand && depth >= depthLimit) {
      const shown = childDirs.length <= 3
        ? childDirs
        : rankTopChildren(childDirs, dirPath, selectionCounts, platform);
      const scanned = await Promise.all(
        shown.map(child => scanNode(path.join(dirPath, child.name), child.name, nextDepth)),
      );
      signal?.throwIfAborted();
      node.children = scanned;
      if (childDirs.length > 3) {
        node.children.push({
          name: '...',
          path: dirPath,
          depth: nextDepth,
          kind: 'ellipsis',
          hasSubdirs: true,
          totalChildren: childDirs.length,
          children: [],
        });
      }
      return node;
    }

    // Bounded concurrency for fast scanning (depths 0..maxDepth-1)
    const concurrency = 8;
    const results = new Array(childDirs.length);
    let idx = 0;
    async function worker() {
      while (idx < childDirs.length && !signal?.aborted) {
        const i = idx++;
        const child = childDirs[i];
        const childPath = path.join(dirPath, child.name);
        results[i] = await scanNode(childPath, child.name, nextDepth);
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, childDirs.length) }, worker));
    signal?.throwIfAborted();
    node.children = results.filter(Boolean);
    return node;
  }

  const rootName = rootPath;
  const tree = await scanNode(rootPath, rootName, 0);
  return {
    version: 3,
    rootPath,
    maxDepth: depthLimit,
    scannedAt: Date.now(),
    tree,
  };
}

/**
 * Lazily expand a collapsed directory node (e.g. skipped virtual/system dir or depth leaf with `hasHiddenDeeper`)
 * inline inside `mapData.tree`. Returns `{ expanded, errorCode, firstNewPath, addedCount }`.
 */
export async function expandDirectoryNode(mapData, dirPath, {
  exclude = DEFAULT_MCD_EXCLUDE,
  platform = process.platform,
} = {}) {
  if (!mapData?.tree || !dirPath) return { expanded: false, errorCode: null, firstNewPath: null, addedCount: 0 };
  const target = normKey(dirPath, platform);

  function findNode(node) {
    if (node.kind === 'ellipsis') return null;
    if (normKey(node.path, platform) === target) return node;
    for (const child of node.children ?? []) {
      const found = findNode(child);
      if (found) return found;
    }
    return null;
  }

  const node = findNode(mapData.tree);
  if (!node) return { expanded: false, errorCode: null, firstNewPath: null, addedCount: 0 };

  let dirents;
  try {
    dirents = await fs.readdir(node.path, { withFileTypes: true });
  } catch (error) {
    // Do not open an empty Miller Columns screen on protected system dirs like System Volume Information.
    node.hasSubdirs = false;
    return { expanded: false, errorCode: error?.code ?? 'ERR_READ', firstNewPath: null, addedCount: 0 };
  }

  const excludeSet = new Set(exclude.map(n => n.toLowerCase()));
  const childDirs = dirents
    .filter(d => d.isDirectory())
    .filter(d => {
      if (node.depth === 0) return true;
      return !d.name.startsWith('.') && !excludeSet.has(d.name.toLowerCase());
    })
    .sort((a, b) => collator.compare(a.name, b.name));

  if (childDirs.length === 0) {
    node.hasSubdirs = false;
    node.children = [];
    return { expanded: false, errorCode: null, firstNewPath: null, addedCount: 0 };
  }

  const addedNodes = await Promise.all(childDirs.map(async d => {
    const childPath = path.join(node.path, d.name);
    const hasSubdirs = await hasAnySubdirectory(childPath);
    return {
      name: d.name,
      path: childPath,
      depth: node.depth + 1,
      hasSubdirs,
      children: [],
    };
  }));

  node.children = addedNodes;
  node.hasSubdirs = true;
  return {
    expanded: true,
    errorCode: null,
    firstNewPath: addedNodes[0]?.path ?? node.path,
    addedCount: addedNodes.length,
  };
}

/**
 * Remove a deleted directory node from `mapData.tree` in-place so MCD updates
 * immediately without rescanning the entire drive.
 */
export function removeDirectoryNode(mapData, targetPath, { platform = process.platform } = {}) {
  if (!mapData?.tree || !targetPath) return { removed: false, parentPath: null };
  const targetKey = normKey(targetPath, platform);
  if (normKey(mapData.tree.path, platform) === targetKey) {
    return { removed: false, parentPath: null };
  }
  const stack = [mapData.tree];
  while (stack.length > 0) {
    const parent = stack.pop();
    if (!parent?.children?.length) continue;
    const idx = parent.children.findIndex(child => child.kind !== 'ellipsis' && normKey(child.path, platform) === targetKey);
    if (idx >= 0) {
      parent.children.splice(idx, 1);
      parent.hasSubdirs = parent.children.length > 0;
      return { removed: true, parentPath: parent.path };
    }
    for (const child of parent.children) {
      if (child.kind !== 'ellipsis') stack.push(child);
    }
  }
  return { removed: false, parentPath: null };
}

/**
 * Insert a newly created subdirectory node into `mapData.tree` in-place
 * (keeping alphabetical order before any trailing '...' ellipsis node) so MCD
 * updates immediately without rescanning the entire drive.
 */
export function insertDirectoryNode(mapData, parentPath, childName, { platform = process.platform } = {}) {
  if (!mapData?.tree || !parentPath || !childName) return { inserted: false, childPath: null };
  const joinForPlatform = platform === 'win32' ? path.win32.join : path.posix.join;
  const targetKey = normKey(parentPath, platform);
  const stack = [mapData.tree];
  while (stack.length > 0) {
    const parent = stack.pop();
    if (!parent) continue;
    if (normKey(parent.path, platform) === targetKey) {
      const childPath = joinForPlatform(parent.path, childName);
      const childKey = normKey(childPath, platform);
      if (!Array.isArray(parent.children)) parent.children = [];
      const existing = parent.children.find(c => c.kind !== 'ellipsis' && normKey(c.path, platform) === childKey);
      if (existing) {
        parent.hasSubdirs = true;
        return { inserted: true, childPath: existing.path };
      }
      const newNode = {
        name: childName,
        path: childPath,
        depth: (parent.depth ?? 0) + 1,
        hasSubdirs: false,
        children: [],
      };
      const ellipsisIdx = parent.children.findIndex(c => c.kind === 'ellipsis');
      const realKids = ellipsisIdx >= 0 ? parent.children.slice(0, ellipsisIdx) : [...parent.children];
      realKids.push(newNode);
      realKids.sort((a, b) => collator.compare(a.name, b.name));
      parent.children = ellipsisIdx >= 0 ? [...realKids, parent.children[ellipsisIdx]] : realKids;
      parent.hasSubdirs = true;
      return { inserted: true, childPath };
    }
    if (parent.children?.length) {
      for (const child of parent.children) {
        if (child.kind !== 'ellipsis') stack.push(child);
      }
    }
  }
  return { inserted: false, childPath: null };
}

/**
 * Rename a directory node inside `mapData.tree` in-place, updating descendant paths
 * and keeping sibling alphabetical order before any trailing '...' ellipsis node.
 */
export function renameDirectoryNode(mapData, oldPath, newName, { platform = process.platform } = {}) {
  if (!mapData?.tree || !oldPath || !newName) return { renamed: false, newPath: null };
  const joinForPlatform = platform === 'win32' ? path.win32.join : path.posix.join;
  const sepForPlatform = platform === 'win32' ? '\\' : '/';
  const targetKey = normKey(oldPath, platform);
  if (normKey(mapData.tree.path, platform) === targetKey) {
    return { renamed: false, newPath: null };
  }
  const rewriteSubtreePaths = (node, oldPrefix, newPrefix) => {
    const stack = [node];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (!cur) continue;
      if (cur.path === oldPrefix) {
        cur.path = newPrefix;
      } else if (cur.path?.startsWith(oldPrefix + sepForPlatform) || cur.path?.startsWith(oldPrefix + '/')) {
        cur.path = newPrefix + cur.path.slice(oldPrefix.length);
      }
      if (cur.children?.length) {
        for (const ch of cur.children) stack.push(ch);
      }
    }
  };
  const stack = [mapData.tree];
  while (stack.length > 0) {
    const parent = stack.pop();
    if (!parent?.children?.length) continue;
    const idx = parent.children.findIndex(c => c.kind !== 'ellipsis' && normKey(c.path, platform) === targetKey);
    if (idx >= 0) {
      const node = parent.children[idx];
      const prevPath = node.path;
      const newPath = joinForPlatform(parent.path, newName);
      node.name = newName;
      rewriteSubtreePaths(node, prevPath, newPath);
      const ellipsisIdx = parent.children.findIndex(c => c.kind === 'ellipsis');
      const realKids = ellipsisIdx >= 0 ? parent.children.slice(0, ellipsisIdx) : [...parent.children];
      realKids.sort((a, b) => collator.compare(a.name, b.name));
      parent.children = ellipsisIdx >= 0 ? [...realKids, parent.children[ellipsisIdx]] : realKids;
      return { renamed: true, newPath };
    }
    for (const child of parent.children) {
      if (child.kind !== 'ellipsis') stack.push(child);
    }
  }
  return { renamed: false, newPath: null };
}

/**
 * Compute directory size (direct files only when `recursive: false`,
 * or including all subdirectories when `recursive: true`, skipping symlinks).
 */
export async function computeDirectorySize(dirPath, { recursive = false, signal } = {}) {
  let bytes = 0;
  let files = 0;
  let dirs = 0;
  const stack = [dirPath];
  while (stack.length > 0) {
    if (signal?.aborted) break;
    const curDir = stack.pop();
    let entries;
    try {
      entries = await fs.readdir(curDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (signal?.aborted) break;
      if (ent.isSymbolicLink()) continue;
      const full = path.join(curDir, ent.name);
      if (ent.isDirectory()) {
        if (recursive) {
          dirs++;
          stack.push(full);
        }
      } else if (ent.isFile()) {
        try {
          const st = await fs.lstat(full);
          bytes += st.size;
          files++;
        } catch {
          // ignore unreadable files
        }
      }
    }
  }
  return { bytes, files, dirs };
}

/**
 * Expand a collapsed '...' or '....' ellipsis node inline inside `mapData.tree`
 * by reading its parent directory and attaching all remaining child folders.
 */
export async function expandEllipsisNode(mapData, parentPath, {
  exclude = DEFAULT_MCD_EXCLUDE,
  platform = process.platform,
} = {}) {
  if (!mapData?.tree || !parentPath) return { expanded: false, firstNewPath: null, addedCount: 0 };
  const target = normKey(parentPath, platform);

  function findEllipsisParent(node) {
    if (node.kind === 'ellipsis') return null;
    if (normKey(node.path, platform) === target && node.children?.some(c => c.kind === 'ellipsis')) {
      return node;
    }
    for (const child of node.children ?? []) {
      const found = findEllipsisParent(child);
      if (found) return found;
    }
    return null;
  }

  const parentNode = findEllipsisParent(mapData.tree);
  if (!parentNode) return { expanded: false, firstNewPath: null, addedCount: 0 };

  const excludeSet = new Set(exclude.map(n => n.toLowerCase()));
  let dirents;
  try {
    dirents = await fs.readdir(parentNode.path, { withFileTypes: true });
  } catch {
    return { expanded: false, firstNewPath: null, addedCount: 0 };
  }

  const childDirs = dirents
    .filter(d => d.isDirectory() && !d.name.startsWith('.') && !excludeSet.has(d.name.toLowerCase()))
    .sort((a, b) => collator.compare(a.name, b.name));

  const kept = (parentNode.children ?? []).filter(c => c.kind !== 'ellipsis');
  const existingKeys = new Set(kept.map(c => normKey(c.path, platform)));
  const missing = childDirs.filter(d => !existingKeys.has(normKey(path.join(parentNode.path, d.name), platform)));

  const addedNodes = await Promise.all(missing.map(async d => {
    const childPath = path.join(parentNode.path, d.name);
    const hasSubdirs = await hasAnySubdirectory(childPath);
    return {
      name: d.name,
      path: childPath,
      depth: parentNode.depth + 1,
      hasSubdirs,
      children: [],
    };
  }));

  // Keep already-shown (frequency-ranked) nodes in front and append newly expanded folders alphabetically.
  parentNode.children = [...kept, ...addedNodes];
  parentNode.hasSubdirs = parentNode.children.length > 0;
  return {
    expanded: true,
    firstNewPath: addedNodes[0]?.path ?? kept[0]?.path ?? parentNode.path,
    addedCount: addedNodes.length,
  };
}

/**
 * Refresh only one depth-`maxDepth` parent node so its top-3 depth-4 children immediately reflect updated selection counts.
 */
export async function refreshDepthFourChildren(mapData, parentPath, {
  exclude = DEFAULT_MCD_EXCLUDE,
  platform = process.platform,
  selectionCounts = null,
} = {}) {
  if (!mapData?.tree || !parentPath) return false;
  const target = normKey(parentPath, platform);
  const depthLimit = mapData.maxDepth ?? 3;

  function findNode(node) {
    if (node.kind === 'ellipsis') return null;
    if (node.depth === depthLimit && normKey(node.path, platform) === target) return node;
    for (const child of node.children ?? []) {
      const found = findNode(child);
      if (found) return found;
    }
    return null;
  }

  const parentNode = findNode(mapData.tree);
  if (!parentNode) return false;

  const excludeSet = new Set(exclude.map(n => n.toLowerCase()));
  let dirents;
  try {
    dirents = await fs.readdir(parentNode.path, { withFileTypes: true });
  } catch {
    return false;
  }
  const childDirs = dirents
    .filter(d => d.isDirectory() && !d.name.startsWith('.') && !excludeSet.has(d.name.toLowerCase()))
    .sort((a, b) => collator.compare(a.name, b.name));

  if (childDirs.length <= 3) return false;

  const shown = rankTopChildren(childDirs, parentNode.path, selectionCounts, platform);
  const prevByPath = new Map(
    (parentNode.children ?? [])
      .filter(c => c.kind !== 'ellipsis')
      .map(c => [normKey(c.path, platform), c]),
  );

  const nextChildren = [];
  for (const child of shown) {
    const childPath = path.join(parentNode.path, child.name);
    const existing = prevByPath.get(normKey(childPath, platform));
    if (existing) {
      nextChildren.push(existing);
    } else {
      const sub = await scanSpatialMap(childPath, {
        maxDepth: 2,
        exclude,
        platform,
        expandDeep: true,
      });
      const collapseDeep = (raw, depth, overrideName) => {
        const out = {
          name: overrideName ?? raw.name,
          path: raw.path,
          depth,
          hasSubdirs: raw.hasSubdirs,
          children: [],
        };
        const kids = (raw.children ?? []).filter(c => c.kind !== 'ellipsis');
        if (kids.length <= 3) {
          out.children = kids.map(k => collapseDeep(k, depth + 1));
          if (raw.children?.some(c => c.kind === 'ellipsis')) {
            const origEllipsis = raw.children.find(c => c.kind === 'ellipsis');
            out.children.push({
              name: '...',
              path: raw.path,
              depth: depth + 1,
              kind: 'ellipsis',
              hasSubdirs: true,
              totalChildren: origEllipsis.totalChildren,
              children: [],
            });
          }
        } else {
          out.children = [
            ...kids.slice(0, 3).map(k => collapseDeep(k, depth + 1)),
            {
              name: '...',
              path: raw.path,
              depth: depth + 1,
              kind: 'ellipsis',
              hasSubdirs: true,
              totalChildren: kids.length,
              children: [],
            },
          ];
        }
        return out;
      };
      nextChildren.push(collapseDeep(sub.tree, depthLimit + 1, child.name));
    }
  }
  nextChildren.push({
    name: '...',
    path: parentNode.path,
    depth: depthLimit + 1,
    kind: 'ellipsis',
    hasSubdirs: true,
    totalChildren: childDirs.length,
    children: [],
  });
  parentNode.children = nextChildren;
  return true;
}

const FLAG_HAS_SUBDIRS = 1;
const FLAG_ELLIPSIS = 2;
const FLAG_HIDDEN_DEEPER = 4;
const FLAG_HAS_CHILDREN = 8;

function cacheBasePath(cacheDir, rootPath) {
  const hash = createHash('sha256').update(rootPath.toLowerCase()).digest('hex').slice(0, 12);
  const safe = rootPath.replace(/[^a-zA-Z0-9]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '') || 'root';
  return path.join(cacheDir, 'mcd', `${safe}-${hash}`);
}

function cacheFilePath(cacheDir, rootPath) {
  return `${cacheBasePath(cacheDir, rootPath)}.json`;
}

function viewCacheFilePath(cacheDir, rootPath) {
  return `${cacheBasePath(cacheDir, rootPath)}.view.json`;
}

function metaCacheFilePath(cacheDir, rootPath) {
  return `${cacheBasePath(cacheDir, rootPath)}.meta.json`;
}

function measureNameWidth(name) {
  return !/[^\x20-\x7e]/.test(name) ? name.length : name.length * 2;
}

/**
 * Split a scanned tree into two precomputed artifacts:
 * - `view`: minimal flat render-only array [name, parentIndex, depth, flags] (no duplicated absolute paths) + precomputed p90 widths.
 * - `meta`: non-render metadata (scannedAt, node counts per depth, ellipsis total child counts).
 */
export function splitMcdCache(mapData) {
  const nodes = [];
  const ellipsisCounts = {};
  const depthCounts = {};
  const widthsByDepth = [];
  let maxDepthActual = 0;

  function walk(node, parentIndex) {
    const index = nodes.length;
    const isEllipsis = node.kind === 'ellipsis';
    const hasChildren = Boolean(node.children?.length);
    const hiddenDeeper = !isEllipsis && Boolean(node.hasSubdirs) && !hasChildren;
    let flags = 0;
    if (node.hasSubdirs) flags |= FLAG_HAS_SUBDIRS;
    if (isEllipsis) flags |= FLAG_ELLIPSIS;
    if (hiddenDeeper) flags |= FLAG_HIDDEN_DEEPER;
    if (hasChildren) flags |= FLAG_HAS_CHILDREN;

    nodes.push([node.name, parentIndex, node.depth, flags]);

    if (node.depth > maxDepthActual) maxDepthActual = node.depth;
    depthCounts[node.depth] = (depthCounts[node.depth] ?? 0) + 1;
    if (isEllipsis && Number.isInteger(node.totalChildren)) {
      ellipsisCounts[index] = node.totalChildren;
    }

    if (node.depth >= 1) {
      if (!widthsByDepth[node.depth]) widthsByDepth[node.depth] = [];
      const displayLabel = isEllipsis ? node.name : node.name + (hiddenDeeper ? '›' : '');
      widthsByDepth[node.depth].push(measureNameWidth(displayLabel));
    }

    if (hasChildren) {
      for (const child of node.children) {
        walk(child, index);
      }
    }
  }

  walk(mapData.tree, -1);

  const widthsP90 = [0];
  for (let d = 1; d <= maxDepthActual; d++) {
    const list = widthsByDepth[d];
    if (!list?.length) {
      widthsP90[d] = 6;
      continue;
    }
    list.sort((a, b) => a - b);
    const p90 = list.length >= 5
      ? list[Math.min(list.length - 1, Math.floor((list.length - 1) * 0.9))]
      : list[list.length - 1];
    widthsP90[d] = p90;
  }

  const view = {
    version: 3,
    rootPath: mapData.rootPath,
    maxDepth: mapData.maxDepth,
    depthCount: maxDepthActual,
    totalRows: nodes.length,
    widthsP90,
    nodes,
  };
  const meta = {
    version: 3,
    rootPath: mapData.rootPath,
    maxDepth: mapData.maxDepth,
    scannedAt: mapData.scannedAt ?? Date.now(),
    nodeCount: nodes.length,
    depthCounts,
    ellipsisCounts,
  };
  return { view, meta };
}

/**
 * Rebuild renderable `rows` (and optionally a full `tree`) from split view+meta cache.
 */
export function hydrateMcdFromSplit(view, meta = null, { ascii = false, buildTree = false } = {}) {
  const entries = view.nodes;
  const count = entries.length;
  const rows = new Array(count);
  const paths = new Array(count);
  const treeNodes = buildTree ? new Array(count) : null;
  const ellipsisCounts = meta?.ellipsisCounts ?? {};
  const sep = view.rootPath.includes('\\') ? '\\' : '/';
  const pathJoin = sep === '\\' ? path.win32.join : path.posix.join;

  for (let i = 0; i < count; i++) {
    const [name, parentIndex, depth, flags] = entries[i];
    const hasSubdirs = Boolean(flags & FLAG_HAS_SUBDIRS);
    const isEllipsis = Boolean(flags & FLAG_ELLIPSIS);
    const hasHiddenDeeper = Boolean(flags & FLAG_HIDDEN_DEEPER);
    const hasChildren = Boolean(flags & FLAG_HAS_CHILDREN);
    const nodePath = parentIndex < 0
      ? view.rootPath
      : (isEllipsis ? paths[parentIndex] : pathJoin(paths[parentIndex], name));
    paths[i] = nodePath;

    const node = {
      name,
      path: nodePath,
      depth,
      hasSubdirs,
      children: buildTree ? [] : (hasChildren ? [null] : []),
    };
    if (isEllipsis) {
      node.kind = 'ellipsis';
      if (ellipsisCounts[i] !== undefined) node.totalChildren = ellipsisCounts[i];
    }

    rows[i] = {
      node,
      index: i,
      parentIndex,
      depth,
      prefix: '',
      hasHiddenDeeper,
    };

    if (buildTree) {
      treeNodes[i] = node;
      if (parentIndex >= 0) treeNodes[parentIndex].children.push(node);
    }
  }

  // Attach precomputed render stats as non-enumerable metadata so row arrays stay clean.
  Object.defineProperty(rows, '_precomputed', {
    value: {
      widthsP90: view.widthsP90 ?? null,
      depthCount: view.depthCount ?? 1,
    },
    enumerable: false,
  });

  return {
    rows,
    tree: buildTree ? treeNodes[0] ?? null : null,
    precomputed: rows._precomputed,
    ascii,
  };
}

export async function loadMcdViewCache(cacheDir, rootPath, maxDepth = 3) {
  if (!cacheDir) return null;
  const { value, warning } = await loadJson(viewCacheFilePath(cacheDir, rootPath), null);
  if (warning || !value || value.version !== 3 || !Array.isArray(value.nodes) || value.maxDepth !== maxDepth) {
    return null;
  }
  return value;
}

export async function loadMcdMetaCache(cacheDir, rootPath, maxDepth = 3) {
  if (!cacheDir) return null;
  const { value, warning } = await loadJson(metaCacheFilePath(cacheDir, rootPath), null);
  if (warning || !value || value.version !== 3 || value.maxDepth !== maxDepth) {
    return null;
  }
  return value;
}

export async function loadMcdCache(cacheDir, rootPath, maxDepth = 3) {
  if (!cacheDir) return null;
  const [view, meta] = await Promise.all([
    loadMcdViewCache(cacheDir, rootPath, maxDepth),
    loadMcdMetaCache(cacheDir, rootPath, maxDepth),
  ]);
  if (view) {
    const hydrated = hydrateMcdFromSplit(view, meta, { buildTree: true });
    return {
      version: 3,
      rootPath: view.rootPath,
      maxDepth: view.maxDepth,
      scannedAt: meta?.scannedAt ?? Date.now(),
      tree: hydrated.tree,
      view,
      meta,
      rows: hydrated.rows,
    };
  }
  // Auto-migrate legacy v2 single-file cache without rescanning the disk.
  const file = cacheFilePath(cacheDir, rootPath);
  const { value, warning } = await loadJson(file, null);
  if (warning || !value || (value.version !== 2 && value.version !== 3) || !value.tree || value.maxDepth !== maxDepth) {
    return null;
  }
  const migrated = { ...value, version: 3 };
  const split = await saveMcdCache(cacheDir, migrated).catch(() => splitMcdCache(migrated));
  const hydrated = hydrateMcdFromSplit(split.view, split.meta, { buildTree: true });
  return { ...migrated, view: split.view, meta: split.meta, rows: hydrated.rows };
}

export async function saveMcdCache(cacheDir, mapData) {
  if (!cacheDir || !mapData?.rootPath || !mapData?.tree) return;
  const { view, meta } = splitMcdCache(mapData);
  await Promise.all([
    saveJson(viewCacheFilePath(cacheDir, mapData.rootPath), view, { pretty: false }),
    saveJson(metaCacheFilePath(cacheDir, mapData.rootPath), meta, { pretty: false }),
  ]);
  return { view, meta };
}

/**
 * Flatten spatial map tree into display rows with tree connector prefixes.
 */
export function flattenSpatialMap(tree, { ascii = false } = {}) {
  const rows = [];
  const tee = ascii ? '+-' : '├─';
  const elbow = ascii ? '\\-' : '└─';
  const pipe = ascii ? '| ' : '│ ';
  const space = '  ';

  function walk(node, parentIndex, guides, isLast) {
    const index = rows.length;
    let prefix = '';
    if (node.depth > 0) {
      prefix = guides.join('') + (isLast ? elbow : tee);
    }
    rows.push({
      node,
      index,
      parentIndex,
      depth: node.depth,
      prefix,
      hasHiddenDeeper: node.hasSubdirs && node.children.length === 0,
    });
    const nextGuides = node.depth === 0 ? [] : [...guides, isLast ? space : pipe];
    for (let i = 0; i < node.children.length; i++) {
      walk(node.children[i], index, nextGuides, i === node.children.length - 1);
    }
  }
  if (tree) walk(tree, -1, [], true);
  return rows;
}

/**
 * Up/Down in Fixed Spatial Map: traverse siblings AND cousins at the same depth.
 */
export function moveSameDepth(rows, currentIndex, delta) {
  if (!rows.length) return 0;
  const current = rows[currentIndex];
  if (!current) return 0;
  const targetDepth = current.depth;
  const step = delta < 0 ? -1 : 1;
  for (let i = currentIndex + step; i >= 0 && i < rows.length; i += step) {
    if (rows[i].depth === targetDepth) return i;
  }
  // If no sibling/cousin at exact same depth, fall back to linear step
  return Math.max(0, Math.min(rows.length - 1, currentIndex + step));
}

export function moveParent(rows, currentIndex) {
  const current = rows[currentIndex];
  if (!current || current.parentIndex < 0) return currentIndex;
  return current.parentIndex;
}

export function moveFirstChild(rows, currentIndex, maxDepth) {
  const current = rows[currentIndex];
  if (!current) return { index: currentIndex, enterMiller: false };
  if (current.node.kind === 'ellipsis') {
    return { index: currentIndex, enterMiller: true, node: current.node };
  }
  if (current.node.children.length > 0) {
    const childIdx = rows.findIndex(r => r.parentIndex === currentIndex);
    if (childIdx >= 0) return { index: childIdx, enterMiller: false };
  }
  if (current.hasHiddenDeeper || (current.depth >= maxDepth && current.node.hasSubdirs)) {
    return { index: currentIndex, enterMiller: true, node: current.node };
  }
  return { index: currentIndex, enterMiller: false };
}

/**
 * Whole-map instant jump search: prefix match first, then contains fallback.
 * Supports directional search and disabling wrap-around (search only from current position downward/upward).
 */
export function jumpSearchMap(rows, query, afterIndex = -1, {
  direction = 1,
  wrap = true,
  includeCurrent = false,
} = {}) {
  const q = String(query ?? '').trim().normalize('NFC').toLowerCase();
  if (!q || !rows.length) return -1;
  const n = rows.length;
  const step = direction < 0 ? -1 : 1;

  let start;
  if (step === 1) {
    start = afterIndex < 0 ? 0 : (includeCurrent ? afterIndex : afterIndex + 1);
  } else {
    start = afterIndex < 0 ? n - 1 : (includeCurrent ? afterIndex : afterIndex - 1);
  }

  const maxSteps = wrap
    ? n
    : (step === 1 ? Math.max(0, n - start) : Math.max(0, start + 1));
  if (maxSteps === 0) return -1;

  const findInPass = matcher => {
    for (let offset = 0; offset < maxSteps; offset++) {
      const i = wrap ? ((start + offset * step) % n + n) % n : start + offset * step;
      if (i < 0 || i >= n) break;
      const node = rows[i].node;
      if (node.kind === 'ellipsis') continue;
      if (matcher(node.name.normalize('NFC').toLowerCase())) return i;
    }
    return -1;
  };

  // Pass 1: prefix match
  const prefixHit = findInPass(name => name.startsWith(q));
  if (prefixHit >= 0) return prefixHit;
  // Pass 2: contains match
  return findInPass(name => name.includes(q));
}

/**
 * Find the exact node or deepest ancestor in the spatial map for `targetPath`.
 */
export function findBestNodeForPath(rows, targetPath, platform = process.platform) {
  if (!rows.length || !targetPath) return { index: 0, isDeeper: false };
  const target = normKey(targetPath, platform);
  let bestIdx = 0;
  let bestLen = -1;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].node.kind === 'ellipsis') continue;
    const candidate = normKey(rows[i].node.path, platform);
    if (candidate === target) return { index: i, isDeeper: false };
    const sep = platform === 'win32' ? '\\' : '/';
    const prefix = candidate.endsWith(sep) ? candidate : candidate + sep;
    if (target.startsWith(prefix) && candidate.length > bestLen) {
      bestLen = candidate.length;
      bestIdx = i;
    }
  }
  return { index: bestIdx, isDeeper: bestLen >= 0 };
}
