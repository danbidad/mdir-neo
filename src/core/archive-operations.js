import {basename, dirname, extname, isAbsolute, posix, relative, sep} from 'node:path';
import {detectArchiveFormat, validateArchivePath} from '../vfs/archive-policy.js';
import {VfsError} from '../vfs/types.js';
import {localLocation} from '../vfs/uri.js';
import {destinationLocation, snapshotFileSelection} from './file-operations.js';

function itemKey({source: {scheme, rootId, path}}) {
  return JSON.stringify([scheme, rootId, path]);
}

function parentPath(source) {
  return (source.scheme === 'local' ? dirname : posix.dirname)(source.path);
}

/** Remove repeated items and descendants already covered by a selected directory. */
function topLevelItems(items) {
  const directories = new Set(items.filter(item => item.entry?.kind === 'directory').map(itemKey));
  const seen = new Set();
  return items.filter(item => {
    const key = itemKey(item);
    if (seen.has(key)) return false;
    seen.add(key);
    const {source} = item;
    let path = source.path;
    for (;;) {
      const parent = parentPath({scheme: source.scheme, path});
      if (parent === path) return true;
      if (directories.has(itemKey({source: {...source, path: parent}}))) return false;
      path = parent;
    }
  });
}

/** Capture panel or search targets before prompting for a path or confirmation. */
export function snapshotArchiveSelection(state, scope) {
  const selection = snapshotFileSelection(state, scope);
  const session = state.archiveSession;
  const {location} = selection;
  if (selection.scope === 'files' && location?.scheme === 'archive') {
    const listed = new Set(state.entries?.map(entry => entry.path));
    // The reducer retains selections when their directories are off screen.
    for (const path of state.selection ?? []) {
      if (path === '/' || listed.has(path)) continue;
      selection.items.push({source: {...location, path}});
      selection.hiddenCount++;
    }
  }
  return {
    ...selection,
    items: topLevelItems(selection.items),
    hostLocation: session?.hostLocation && {...session.hostLocation},
    format: session?.format,
    writable: session?.writable,
    flat: session?.flat ?? false,
  };
}

function localDestination(base, input) {
  if (typeof input === 'string' && isAbsolute(input)) return localLocation(input);
  const location = destinationLocation(base, input);
  if (location.scheme !== 'local' || typeof location.path !== 'string' || !isAbsolute(location.path)) {
    throw new VfsError('EINVAL', 'Expected a local destination');
  }
  return localLocation(location.path);
}

export function archiveLocalBase({workLocation, hostLocation, location}) {
  if (workLocation?.scheme === 'local') return workLocation;
  if (hostLocation?.scheme === 'local') return hostLocation;
  return location?.scheme === 'local' ? location : undefined;
}

function checkInternalPath(path) {
  if (path === '/') return path;
  if (!path.startsWith('/') || '/' + validateArchivePath(path.slice(1), {kind: 'directory'}) !== path) {
    throw new VfsError('EINVAL', 'Expected an absolute archive member path', {path});
  }
  return path;
}

async function resolveItems(registry, items, signal) {
  const resolved = [];
  for (const {source, entry} of items) {
    signal?.throwIfAborted();
    if (entry?.kind === 'exit') continue;
    const snapshot = entry ?? await registry.get(source.scheme).stat(source, {signal, includeDosHidden: false});
    if (snapshot.error) throw snapshot.error;
    if (snapshot.kind === 'exit') continue;
    if (snapshot.kind !== 'file' && snapshot.kind !== 'directory') {
      throw new VfsError('ENOTSUP', 'Expected a regular archive source', {path: source.path});
    }
    resolved.push({source: {...source}, entry: {...snapshot}});
  }
  signal?.throwIfAborted();
  return topLevelItems(resolved);
}

/**
 * Resolve a panel selection and dialog inputs into an ArchiveRequest. Explicit
 * items can supply local inputs when adding to a mounted archive.
 * For mounted operations archive is the virtual root. For local writes it is
 * the output file, whether new or existing.
 */
export async function planArchiveOperation(registry, {
  operation, selection = {}, items = selection.items ?? [], archive, destination, internalPath, sourcePath,
  all = false, preservePaths = true, signal,
}) {
  signal?.throwIfAborted();
  const {location, workLocation, hostLocation, flat, format, writable, hiddenCount = 0} = selection;
  const extract = operation === 'archive-extract';
  const remove = operation === 'archive-delete';
  if (!extract && !remove && operation !== 'archive-add' && operation !== 'archive-move') {
    throw new VfsError('EINVAL', 'Unknown archive operation');
  }
  const mounted = archive?.scheme === 'archive' ? archive
    : location?.scheme === 'archive' ? location
      : items.find(item => item.source.scheme === 'archive')?.source;
  if (mounted && !extract && writable === false) throw new VfsError('EROFS', 'Archive is read-only');
  const host = hostLocation ?? mounted?.parentLocation;
  const mountSource = mounted && !host && registry.get('archive').getMount?.(mounted)?.source;
  const localHost = host?.scheme === 'local' ? host
    : mountSource?.scheme === 'local' ? localLocation(dirname(mountSource.path))
      : location?.scheme === 'local' ? location : undefined;
  const base = archiveLocalBase({workLocation, hostLocation: localHost, location});
  const root = mounted && {...mounted, path: '/'};
  const whole = extract && (all || !mounted);
  let chosen = items;
  if (root && !extract && !remove && sourcePath !== undefined) {
    chosen = [{source: localDestination(base, sourcePath)}];
  }
  if (whole && root) {
    const listing = await registry.get('archive').list(root, {signal});
    if (listing.error) throw listing.error;
    chosen = listing.entries.map(entry => ({source: {...root, path: entry.path}, entry}));
  }
  chosen = await resolveItems(registry, chosen, signal);
  if (!chosen.length && !(whole && root)) throw new VfsError('EINVAL', 'No archive operation target');
  const memberOperation = root && (extract || remove);
  for (const {source, entry} of chosen) {
    if (memberOperation) {
      if (source.scheme !== 'archive' || source.rootId !== root.rootId || source.path === '/') {
        throw new VfsError('EINVAL', 'Expected a member of the current archive', {path: source.path});
      }
      checkInternalPath(source.path);
    } else if (source.scheme !== 'local' || (extract && entry.kind !== 'file')) {
      throw new VfsError('EINVAL', 'Expected a local archive source', {path: source.path});
    }
  }
  if (remove && !root) throw new VfsError('EINVAL', 'Expected a mounted archive');

  const request = {operation, items: chosen, signal};
  if (root) {
    const inRoot = location?.scheme === 'archive' && location.rootId === root.rootId;
    const currentPath = internalPath ?? (inRoot ? location.path : '/');
    // A marked member can remain selected when it is outside the current listing.
    const outside = extract && currentPath !== '/' && chosen.some(({source}) => !source.path.startsWith(currentPath + '/'));
    request.archive = root;
    request.internalPath = checkInternalPath(whole || (extract && (flat || outside)) ? '/' : currentPath);
    if (inRoot && format) request.format = format;
  }
  if (extract) {
    request.destination = localDestination(base, destination ?? base);
    request.all = whole;
    request.preservePaths = preservePaths;
  } else if (!root) {
    let target = localDestination(base, archive ?? destination);
    if (!extname(basename(target.path))) target = localLocation(target.path + '.zip');
    const detected = detectArchiveFormat(target.path);
    if (!detected.supported) throw new VfsError('ENOTSUP', detected.message ?? 'Unsupported output archive format');
    for (const {source, entry} of chosen) {
      const child = relative(source.path, target.path);
      if (!child || (entry.kind === 'directory' && !isAbsolute(child) && child !== '..' && !child.startsWith('..' + sep))) {
        throw new VfsError('EINVAL', 'Archive output overlaps a source', {path: target.path});
      }
    }
    request.archive = target;
    request.internalPath = '/';
    request.format = detected.format;
  }
  return {request, hiddenCount: whole && root ? 0 : hiddenCount};
}

/** Dispatch using the same (registry, request) executor contract as file operations. */
export async function runArchiveOperation(registry, request, {extract, rewrite} = {}) {
  const execute = request.operation === 'archive-extract' ? extract : rewrite;
  if (typeof execute !== 'function') throw new VfsError('ENOTSUP', 'Archive executor is unavailable');
  return execute(registry, request);
}

/**
 * G4 calls after verifying the staged archive and publishing it. The executor
 * must also revalidate every original against its initial scan before deletion.
 */
export async function confirmArchiveMoveSourceDeletion(request, result) {
  const {items, signal, onConfirm} = request;
  const {completed, status, published, skipped, failed, remaining} = result;
  if (request.operation !== 'archive-move' || signal?.aborted || published !== true ||
      status !== 'completed' || !items.length || skipped.length || failed.length || remaining.length) return false;
  const completedKeys = new Set(completed.map(itemKey));
  if (!items.every(item => completedKeys.has(itemKey(item)))) return false;
  const confirmed = await onConfirm?.({
    kind: 'archiveMoveSourceDelete', items,
    files: items.filter(item => item.entry?.kind === 'file').length,
    directories: items.filter(item => item.entry?.kind === 'directory').length,
  });
  return confirmed === true && !signal?.aborted;
}
