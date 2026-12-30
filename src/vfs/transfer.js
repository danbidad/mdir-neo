import {randomUUID} from 'node:crypto';
import {posix, win32} from 'node:path';
import {Transform} from 'node:stream';
import {finished, pipeline} from 'node:stream/promises';
import {normalizeLocalPath, normalizePosixPath} from './uri.js';
import {toVfsError, VfsError} from './types.js';

const operations = new Set(['copy', 'move', 'delete', 'rename', 'mkdir', 'attributes']);
const destructive = new Set(['move', 'delete', 'rename']);
const attributeFields = {mode: 'mode', readOnly: 'isReadOnly', hidden: 'isHidden',
  archive: 'isArchive', system: 'isSystem'};
const segmenter = new Intl.Segmenter('ko', {granularity: 'grapheme'});
const cancelled = Symbol('cancelled');
const skipped = Symbol('skipped');

function error(code, message, location) {
  return new VfsError(code, message, {path: location?.path});
}

function errorAt(cause, path) {
  const failure = toVfsError(cause, path);
  return failure.path === undefined ? new VfsError(failure.code, failure.message, {path, cause: failure}) : failure;
}

function cleanupFailure(cause, location) {
  const failure = toVfsError(cause, location.path);
  return new VfsError(failure.code, failure.message, {path: location.path, cause: failure});
}

function pathsFor(location) {
  if (location.scheme === 'local' &&
      (process.platform === 'win32' || /^(?:[a-z]:|\\\\)/i.test(location.path))) return win32;
  return posix;
}

function normalize(location) {
  if (location.scheme !== 'local') return {...location, path: normalizePosixPath(location.path)};
  const paths = pathsFor(location);
  const value = paths === win32 && /^[a-z]:$/i.test(location.path) ? location.path + '\\' : location.path;
  const path = normalizeLocalPath(value, paths === win32 ? 'win32' : 'linux');
  return {...location, path, rootId: paths.parse(path).root};
}

function relation(from, to) {
  if (from.scheme !== to.scheme || (from.scheme !== 'local' && from.rootId !== to.rootId)) return null;
  const paths = pathsFor(from);
  const relative = paths.relative(from.path, to.path);
  if (paths.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + paths.sep)) return null;
  return relative;
}

function overlaps(a, b) {
  return relation(a, b) !== null || relation(b, a) !== null;
}

function isRoot(provider, location) {
  const paths = pathsFor(location);
  return paths.parse(location.path).root === location.path || !provider.parent(location);
}

function validateName(name, location) {
  if (typeof name !== 'string' || !name || /[<>:"/\\|?*\x00-\x1f]|[ .]$/u.test(name) ||
      /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[0-9¹²³])(?: *\.|$)/iu.test(name)) {
    throw error('EINVAL', 'Invalid or reserved file name', location);
  }
  return name;
}

function splitName(name) {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? [name.slice(0, dot), name.slice(dot + 1)] : [name, ''];
}

/** Apply a rename mask to the base name and extension, consuming grapheme clusters. */
export function applyRenamePattern(name, pattern) {
  if (typeof pattern !== 'string' || /[ .]$/u.test(pattern)) {
    throw error('EINVAL', 'Invalid rename mask');
  }
  const [base, extension] = splitName(name);
  const [baseMask, extensionMask] = splitName(pattern);
  function apply(value, mask) {
    const characters = Array.from(segmenter.segment(value), part => part.segment);
    let offset = 0;
    let result = '';
    for (const token of mask) {
      if (token === '*') {
        result += characters.slice(offset).join('');
        offset = characters.length;
      } else if (token === '?') {
        result += characters[offset++] ?? '';
      } else {
        result += token;
      }
    }
    return result;
  }
  const suffix = apply(extension, extensionMask);
  return validateName(apply(base, baseMask) + (suffix ? '.' + suffix : ''));
}

// Only a provider callback with no engine-owned resource can be abandoned on abort.
async function interruptible(signal, invoke) {
  signal?.throwIfAborted();
  if (!signal) return invoke();
  let abort;
  try {
    return await Promise.race([
      new Promise((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, {once: true});
      }),
      Promise.resolve().then(() => {
        signal.throwIfAborted();
        return invoke();
      }),
    ]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

async function stat(provider, location, signal, {missing = false, metadata = true} = {}) {
  let entry;
  try {
    entry = await interruptible(signal, () => provider.stat(location, {signal, includeDosHidden: metadata}));
  } catch (cause) {
    signal?.throwIfAborted();
    if (missing && cause?.code === 'ENOENT') return null;
    throw cause;
  }
  if (entry.error) throw entry.error;
  if (!['file', 'directory', 'symlink'].includes(entry.kind)) {
    throw error('EINVAL', 'Unsupported entry kind', location);
  }
  return entry;
}

async function canonical(provider, location, signal) {
  const parent = isRoot(provider, location) ? null : provider.parent(location);
  if (!parent || !provider.realPath) return location;
  const real = await interruptible(signal, () => provider.realPath(parent));
  return normalize(provider.join(real, pathsFor(location).basename(location.path)));
}

async function checkParent(provider, location, signal) {
  if (relation(location, await canonical(provider, location, signal)) !== '') {
    throw error('ESTALE', 'Parent path changed', location);
  }
}

async function verifyTargetParent(guard, provider, location, signal, {ensure = false} = {}) {
  if (guard) {
    return ensure ? guard.ensureParent(location, {signal}) : guard.verifyParent(location, {signal});
  }
  return checkParent(provider, location, signal);
}

function sameEntry(a, b, {identityOnly = false} = {}) {
  if (!a || !b || a.kind !== b.kind || a.identity !== b.identity) return false;
  if (identityOnly) return a.identity !== undefined || a.mode === b.mode;
  return a.size === b.size && Object.is(a.mtimeMs, b.mtimeMs) &&
    Object.is(a.ctimeMs, b.ctimeMs) && a.mode === b.mode && a.linkTarget === b.linkTarget;
}

async function recheck(provider, location, expected, signal, options) {
  await verifyTargetParent(options?.guard, provider, location, signal);
  const current = await stat(provider, location, signal, {missing: true, metadata: false});
  if (!(expected === null ? current === null : sameEntry(expected, current, options))) {
    throw error('ESTALE', 'Entry changed during the operation', location);
  }
  if (options?.guard && current) {
    await options.guard.verifyTarget(location, current, {signal});
  }
  return current;
}

function needsProtection(entry) {
  return entry.isReadOnly || entry.isHidden || entry.isSystem;
}

function knownSize(entry) {
  return Number.isSafeInteger(entry.size) && entry.size >= 0;
}

async function scanTree(provider, source, entry, signal, scan, ancestors = new Set()) {
  signal?.throwIfAborted();
  const node = {source, entry, children: []};
  scan?.(source.path);
  if (entry.kind !== 'directory') return node;
  const key = entry.identity;
  if (key !== undefined && ancestors.has(key)) throw error('ELOOP', 'Directory cycle detected', source);
  if (key !== undefined) ancestors.add(key);
  try {
    await recheck(provider, source, entry, signal);
    const listing = await interruptible(signal, () => provider.list(source, {signal}));
    if (listing.error) throw listing.error;
    const seen = new Set();
    for (const child of listing.entries) {
      if (child.error) throw child.error;
      if (!['file', 'directory', 'symlink'].includes(child.kind)) {
        throw error('EINVAL', 'Unsupported entry kind', source);
      }
      if (typeof child.name !== 'string' || /[/\x00]/.test(child.name) ||
          (pathsFor(source) === win32 && /[\\:]/.test(child.name)) ||
          !child.name || child.name === '.' || child.name === '..') {
        throw error('EINVAL', 'Invalid listing entry name', source);
      }
      const location = provider.join(source, child.name);
      const name = pathsFor(source) === win32 ? child.name.toLowerCase() : child.name;
      if (seen.has(name)) throw error('EINVAL', 'Duplicate listing entry', location);
      seen.add(name);
      node.children.push(await scanTree(provider, location, child, signal, scan, ancestors));
    }
    return node;
  } finally {
    ancestors.delete(key);
  }
}

function flatten(node) {
  const nodes = [];
  const pending = [node];
  while (pending.length) {
    const next = pending.pop();
    nodes.push(next);
    for (let i = next.children.length - 1; i >= 0; i--) pending.push(next.children[i]);
  }
  return nodes;
}

function totals(nodes) {
  const result = {files: 0, directories: 0, bytes: 0, totalKnown: true};
  for (const {entry} of nodes) {
    if (entry.kind === 'directory') result.directories++;
    if (entry.kind === 'file') {
      result.files++;
      if (knownSize(entry)) result.bytes += entry.size;
      else result.totalKnown = false;
    }
  }
  return result;
}

function requireCopy(sourceProvider, targetProvider, node, target) {
  const entries = flatten(node);
  const files = entries.some(({entry}) => entry.kind === 'file');
  if (files && (!sourceProvider.capabilities.read || !targetProvider.capabilities.write ||
      !targetProvider.capabilities.exclusiveCreate || !targetProvider.capabilities.safePublish ||
      typeof targetProvider.publishFile !== 'function')) {
    throw error('ENOTSUP', 'Provider does not support safe file transfer', target);
  }
  if (node.entry.kind === 'directory' && !targetProvider.capabilities.mkdir) {
    throw error('ENOTSUP', 'Provider cannot create directories', target);
  }
  if (entries.some(({entry}) => entry.kind === 'symlink')) {
    throw error('ENOTSUP', 'Provider cannot safely copy a symbolic link', node.source);
  }
}

async function prepare(registry, request, scan, directoryOnly) {
  const {operation, signal} = request;
  if (!operations.has(operation)) throw error('EINVAL', 'Unsupported operation');
  const rows = request.items.map(item => ({item}));
  for (const row of rows) {
    signal?.throwIfAborted();
    const {item} = row;
    try {
      const source = normalize(item.source);
      row.source = source;
      row.publicSource = source;
      const sourceProvider = registry.get(source.scheme);
      row.sourceProvider = sourceProvider;
      if (destructive.has(operation) && isRoot(sourceProvider, source)) {
        throw error('EPERM', 'Cannot change a filesystem root', source);
      }
      if (item.entry?.error) throw item.entry.error;
      if (item.entry && ['drive', 'exit'].includes(item.entry.kind)) {
        throw error('EINVAL', 'Invalid source entry', source);
      }
      row.source = await canonical(sourceProvider, source, signal);
      const entry = await stat(sourceProvider, row.source, signal);
      if ((directoryOnly || operation === 'mkdir') && entry.kind !== 'directory') {
        throw error('ENOTDIR', 'Expected a directory', source);
      }

      const rename = operation === 'rename';
      if (['copy', 'move', 'rename', 'mkdir'].includes(operation)) {
        let target = item.target && normalize(item.target);
        if (rename && !target && request.renamePattern !== undefined) {
          target = sourceProvider.join(sourceProvider.parent(row.source),
            applyRenamePattern(entry.name, request.renamePattern));
        }
        if (!target) throw error('EINVAL', 'Missing destination', source);
        const targetProvider = registry.get(target.scheme);
        if (isRoot(targetProvider, target)) throw error('EPERM', 'Cannot replace a filesystem root', target);
        if (rename || operation === 'mkdir') {
          const rawTarget = item.target ?? target;
          validateName(pathsFor(rawTarget).basename(rawTarget.path), rawTarget);
        }
        const guard = request.destinationGuard;
        row.target = guard
          ? await guard.prepareTarget(target, {signal})
          : await canonical(targetProvider, target, signal);
        row.targetProvider = targetProvider;
        row.publicTarget = target;
        if (rename || operation === 'mkdir') {
          const parent = rename ? sourceProvider.parent(row.source) : row.source;
          if (sourceProvider !== targetProvider || relation(parent, targetProvider.parent(row.target)) !== '') {
            throw error('EINVAL', 'Expected a destination in the same directory', target);
          }
        }
        if (entry.kind === 'directory' && ['copy', 'move'].includes(operation) &&
            (relation(source, target) !== null || relation(row.source, row.target) !== null)) {
          throw error('EINVAL', 'Destination is inside or equal to the source', target);
        }
        row.destination = await stat(targetProvider, row.target, signal, {missing: true, metadata: false});
        if (guard && row.destination) {
          await guard.verifyTarget(row.target, row.destination, {signal});
        }
      }

      const deep = ['copy', 'move', 'delete'].includes(operation);
      row.node = deep ? await scanTree(sourceProvider, row.source, entry, signal, scan) :
        {source: row.source, entry, children: []};
      if (operation === 'copy' || (operation === 'move' && !canRename(row))) {
        requireCopy(sourceProvider, row.targetProvider, row.node, row.target);
      }
      if (rename && !sourceProvider.capabilities.rename) throw error('ENOTSUP', 'Rename is unsupported', source);
      if (operation === 'mkdir' && !sourceProvider.capabilities.mkdir) {
        throw error('ENOTSUP', 'Directory creation is unsupported', source);
      }
      if (operation === 'attributes') attributePatch(sourceProvider, row.node, request.attributes);
    } catch (cause) {
      signal?.throwIfAborted();
      row.error = errorAt(cause, item.source.path);
    }
  }

  for (let i = 0; i < rows.length; i++) {
    const a = rows[i];
    if (!a.node || a.error) continue;
    for (let j = 0; j < i; j++) {
      const b = rows[j];
      if (!b.node) continue;
      const sourceOverlap = overlaps(a.source, b.source);
      const targetOverlap = a.target && b.target && overlaps(a.target, b.target);
      const crossOverlap = ['copy', 'move'].includes(operation) &&
        ((a.target && overlaps(a.target, b.source)) || (b.target && overlaps(b.target, a.source)));
      if ((sourceOverlap && operation !== 'mkdir') || targetOverlap || crossOverlap) {
        const conflict = error('EINVAL', 'Overlapping selections or destinations', a.target ?? a.source);
        a.error ??= conflict;
        b.error ??= conflict;
      }
    }
  }
  return rows;
}

function canRename(row) {
  return row.sourceProvider === row.targetProvider && row.sourceProvider.capabilities.rename &&
    (row.source.scheme === 'local' || row.source.rootId === row.target.rootId);
}

function plannedItem(row) {
  return {...row.item, source: row.publicSource, entry: row.node.entry,
    ...(row.publicTarget && {target: row.publicTarget})};
}

/** @param {import('./registry.js').VfsRegistry} registry
 * @param {import('./types.js').TransferRequest & {renamePattern?: string}} request
 */
export async function planTransfer(registry, request) {
  const rows = await prepare(registry, request);
  const ready = rows.filter(row => !row.error);
  const counts = totals(ready.flatMap(row => flatten(row.node)));
  return {
    operation: request.operation, items: ready.map(plannedItem),
    failed: rows.filter(row => row.error).map(({item, error}) => ({item, error})),
    destinations: ready.map(row => row.destination),
    filesTotal: counts.files, directoriesTotal: counts.directories,
    bytesTotal: counts.bytes, totalKnown: counts.totalKnown,
  };
}

function attributePatch(provider, node, attributes = {}) {
  const patch = {};
  for (const [key, field] of Object.entries(attributeFields)) {
    const value = attributes[key];
    if (value === undefined) continue;
    const current = key === 'mode' && node.entry.mode !== undefined ? node.entry.mode & 0o7777 : node.entry[field];
    if (value === current) continue;
    if (key === 'mode' ? !Number.isInteger(value) || value < 0 || value > 0o7777 : typeof value !== 'boolean') {
      throw error('EINVAL', 'Invalid attribute value', node.source);
    }
    if (node.entry.kind === 'symlink' || !provider.setAttributes ||
        !provider.capabilities.attributeKeys?.includes(key)) {
      throw error('ENOTSUP', 'Attribute is unsupported: ' + key, node.source);
    }
    patch[key] = value;
  }
  return patch;
}

function progressEmitter(request, result) {
  const started = performance.now();
  let phase;
  let lastTime = -Infinity;
  let counts = {files: 0, bytes: 0, totalKnown: false};
  let filesDone = 0;
  return {
    setTotals(value) { counts = value; },
    addFiles(count) { filesDone += count; },
    emit(nextPhase, currentFile = '', currentBytes = 0, currentSize, force = false) {
      if (!request.onProgress) return;
      const now = performance.now();
      if (!force && nextPhase === phase && now - lastTime < 100) return;
      phase = nextPhase;
      lastTime = now;
      const bytesDone = result.bytesWritten + currentBytes;
      const elapsedMs = now - started;
      request.onProgress({
        operation: request.operation, phase, currentFile, filesDone, filesTotal: counts.files,
        bytesDone, bytesTotal: counts.bytes, bytesPerSec: elapsedMs ? bytesDone * 1000 / elapsedMs : 0,
        skipped: result.skipped.length, failed: result.failed.length, currentBytes, currentSize,
        totalKnown: counts.totalKnown, elapsedMs,
      });
    },
  };
}

async function confirm(ctx, kind, items, counts) {
  if (!ctx.request.onConfirm) return false;
  return Boolean(await interruptible(ctx.signal, () => ctx.request.onConfirm({kind, items, ...counts})));
}

async function allowProtected(ctx, row, nodes) {
  const items = nodes.filter(({entry}) => needsProtection(entry))
    .map(({source, entry}) => ({source, entry, target: row.publicTarget}));
  return !items.length || confirm(ctx, 'protected', items);
}

function isSameFile(row, node, target, existing) {
  if (row.sourceProvider !== row.targetProvider || !existing) return false;
  return relation(node.source, target) === '' ||
    (node.entry.identity !== undefined && node.entry.identity === existing.identity);
}

function newerSkipReason(source, target) {
  if (![source.mtimeMs, target.mtimeMs].every(value => Number.isFinite(value) && value > 0)) {
    return 'unknownModificationTime';
  }
  if (source.mtimeMs === target.mtimeMs) return 'equalModificationTime';
  if (source.mtimeMs < target.mtimeMs) return 'olderSource';
}

const restricted = Object.freeze(['skip', 'skip_all', 'rename', 'cancel']);
const ordinary = Object.freeze(['overwrite', 'overwrite_all', 'skip', 'skip_all', 'rename', 'newer', 'cancel']);

function checkNewDestination(ctx, row, target) {
  for (const other of ctx.rows) {
    if (other === row || !other.source) continue;
    if (ctx.request.operation === 'rename') {
      if (other.target && relation(target, other.target) === '') {
        throw error('EINVAL', 'Duplicate rename destination', target);
      }
    } else if (overlaps(target, other.source) || (other.target && overlaps(target, other.target))) {
      throw error('EINVAL', 'Destination overlaps another transfer item', target);
    }
  }
}

async function destination(ctx, row, node, proposed, forRename = false) {
  const provider = row.targetProvider;
  const guard = ctx.request.destinationGuard;
  for (let target = proposed; ; ) {
    await verifyTargetParent(guard, provider, target, ctx.signal, {ensure: !forRename});
    const existing = await stat(provider, target, ctx.signal, {missing: true});
    if (guard && existing) await guard.verifyTarget(target, existing, {signal: ctx.signal});
    if (!existing) return {target, existing};
    if (ctx.legacy) throw error('EEXIST', 'Destination already exists', target);
    if (forRename && ctx.activeRenames.some(other => relation(other.source, target) === '' &&
        sameEntry(other.node.entry, existing))) return {target, existing};
    const same = isSameFile(row, node, target, existing);
    const directories = node.entry.kind === 'directory' && existing.kind === 'directory';
    if (!same && directories && !forRename && ctx.conflictPolicy !== 'skip_all') {
      if (await confirm(ctx, 'merge', [{source: node.source, target, entry: node.entry}])) {
        if (needsProtection(existing) &&
            !await confirm(ctx, 'protected', [{source: target, entry: existing}])) return skipped;
        return {target, existing};
      }
    }
    const regular = !forRename && !same && node.entry.kind === 'file' && existing.kind === 'file';
    const resolutions = regular ? ordinary : restricted;
    let answer;
    if (ctx.conflictPolicy === 'skip_all' || (regular && ctx.conflictPolicy)) {
      answer = {resolution: ctx.conflictPolicy};
    } else if (ctx.request.onConflict) {
      answer = await interruptible(ctx.signal, () => ctx.request.onConflict({
        source: node.entry, target: existing, item: {source: node.source, target, entry: node.entry},
        resolutions,
      }));
    }
    const choice = answer?.resolution ?? 'skip';
    if (!resolutions.includes(choice)) return skipped;
    if (choice === 'cancel') return cancelled;
    if (choice === 'rename') {
      target = provider.join(provider.parent(target), validateName(answer.name, target));
      checkNewDestination(ctx, row, target);
      continue;
    }
    if (['overwrite_all', 'skip_all', 'newer'].includes(choice)) ctx.conflictPolicy = choice;
    if (choice === 'skip' || choice === 'skip_all') return skipped;
    if (choice === 'newer') {
      const reason = newerSkipReason(node.entry, existing);
      if (reason) {
        (ctx.result.skipReasons ??= []).push({item: {source: node.source, target, entry: node.entry}, reason});
        return skipped;
      }
    }
    if (needsProtection(existing) &&
        !await confirm(ctx, 'protected', [{source: target, entry: existing}])) return skipped;
    return {target, existing};
  }
}

async function removeNode(ctx, provider, node, identityOnly = false) {
  await recheck(provider, node.source, node.entry, ctx.signal, {identityOnly});
  ctx.signal?.throwIfAborted();
  await provider.remove(node.source, {recursive: false});
}

async function deleteTree(ctx, provider, node) {
  await recheck(provider, node.source, node.entry, ctx.signal);
  for (const child of node.children) await deleteTree(ctx, provider, child);
  ctx.progress.emit('transfer', node.source.path);
  await removeNode(ctx, provider, node, node.children.length > 0);
  if (node.entry.kind === 'file') ctx.progress.addFiles(1);
}

async function cleanTemporary(ctx, provider, location) {
  try {
    await verifyTargetParent(ctx.request.destinationGuard, provider, location);
    await provider.remove(location, {recursive: false});
  } catch (cause) {
    if (cause?.code !== 'ENOENT') ctx.result.cleanupErrors.push(cleanupFailure(cause, location));
  }
}

async function copyFile(ctx, row, node, target, existing) {
  const {sourceProvider, targetProvider} = row;
  const guard = ctx.request.destinationGuard;
  await recheck(sourceProvider, node.source, node.entry, ctx.signal);
  await recheck(targetProvider, target, existing, ctx.signal, {guard});
  const temp = targetProvider.join(targetProvider.parent(target), '.mdir-' + randomUUID() + '.tmp');
  let output;
  let written = 0;
  try {
    output = await targetProvider.openWriteStream(temp, {
      exclusive: true, mode: guard?.fileMode ?? node.entry.mode, signal: ctx.signal,
    });
    const sinkFinished = finished(output, {cleanup: true}).catch(() => {});
    try {
      const meter = new Transform({
        transform(chunk, encoding, callback) {
          written += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk, encoding);
          try {
            ctx.progress.emit('transfer', node.source.path, written, node.entry.size);
            callback(null, chunk);
          } catch (cause) {
            callback(cause);
          }
        },
      });
      await pipeline(async function* ({signal}) {
        const input = await sourceProvider.openReadStream(node.source, {signal});
        try {
          signal.throwIfAborted();
          yield* input;
        } finally {
          input.destroy();
        }
      }, meter, output, {signal: ctx.signal});
    } finally {
      output.destroy();
      await sinkFinished;
    }

    const staged = await stat(targetProvider, temp, ctx.signal, {metadata: false});
    if (staged.kind !== 'file' || (knownSize(staged) && staged.size !== written) ||
        (knownSize(node.entry) && node.entry.size !== written)) {
      throw error('EIO', 'Transferred byte count does not match the file size', temp);
    }
    await recheck(sourceProvider, node.source, node.entry, ctx.signal);
    await recheck(targetProvider, target, existing, ctx.signal, {guard});
    await recheck(targetProvider, temp, staged, ctx.signal, {guard});
    if (guard) await guard.verifyBeforePublish(temp, target, existing, {signal: ctx.signal});
    ctx.signal?.throwIfAborted();
    const published = await targetProvider.publishFile(temp, target, {
      replace: existing !== null, expectedTarget: existing, signal: ctx.signal,
    });
    output = undefined;
    ctx.result.bytesWritten += written;
    ctx.progress.addFiles(1);
    if (published?.cleanupError) ctx.result.cleanupErrors.push(cleanupFailure(published.cleanupError, temp));
  } finally {
    if (output) await cleanTemporary(ctx, targetProvider, temp);
  }
}

async function recordLegacy(ctx, row, location, kind) {
  if (!ctx.legacy) return;
  const snapshot = await stat(row.targetProvider, location, undefined, {metadata: false});
  ctx.legacy.created.push({source: location, entry: snapshot});
  ctx.legacy.counts[kind]++;
  ctx.legacy.onProgress?.({...ctx.legacy.counts});
  ctx.signal?.throwIfAborted();
}

async function copyTree(ctx, row, node, target, existing, moving) {
  const {sourceProvider, targetProvider} = row;
  const guard = ctx.request.destinationGuard;
  ctx.progress.emit('transfer', node.source.path);
  if (node.entry.kind === 'file') {
    await copyFile(ctx, row, node, target, existing);
    await recordLegacy(ctx, row, target, 'files');
    if (moving) await removeNode(ctx, sourceProvider, node);
    return true;
  }

  await recheck(sourceProvider, node.source, node.entry, ctx.signal);
  await recheck(targetProvider, target, existing, ctx.signal, {guard});
  if (!existing) {
    ctx.signal?.throwIfAborted();
    if (guard) await guard.createDirectory(target, {signal: ctx.signal});
    else await targetProvider.mkdir(target);
    await recordLegacy(ctx, row, target, 'directories');
  }
  const targetDirectory = await stat(targetProvider, target, ctx.signal, {metadata: false});
  if (targetDirectory.kind !== 'directory') throw error('ENOTDIR', 'Expected a destination directory', target);
  if (guard) await guard.verifyTarget(target, targetDirectory, {signal: ctx.signal});
  if (existing && !sameEntry(existing, targetDirectory)) {
    throw error('ESTALE', 'Destination directory changed before merge', target);
  }
  let complete = true;
  for (const child of node.children) {
    // Check that the directory is still the one this transfer created or merged.
    await recheck(sourceProvider, node.source, node.entry, ctx.signal, {identityOnly: moving});
    await recheck(targetProvider, target, targetDirectory, ctx.signal, {identityOnly: true, guard});
    const resolved = await destination(ctx, row, child, targetProvider.join(target, child.entry.name));
    if (resolved === cancelled) throw cancelled;
    if (resolved === skipped) {
      complete = false;
      continue;
    }
    const copied = await copyTree(ctx, row, child, resolved.target, resolved.existing, moving);
    complete = copied && complete;
  }
  if (moving && complete) await removeNode(ctx, sourceProvider, node, node.children.length > 0);
  return complete;
}

async function transferTree(ctx, row) {
  const {node, sourceProvider, targetProvider} = row;
  const moving = ctx.request.operation === 'move';
  if (moving && !await allowProtected(ctx, row, flatten(node))) return skipped;
  const resolved = await destination(ctx, row, node, row.target);
  if (resolved === skipped || resolved === cancelled) return resolved;
  const {target, existing} = resolved;

  if (moving && !existing && canRename(row)) {
    const entries = flatten(node);
    for (const child of entries) await recheck(sourceProvider, child.source, child.entry, ctx.signal);
    await recheck(targetProvider, target, null, ctx.signal);
    ctx.signal?.throwIfAborted();
    try {
      // VFS rename has no conditional destination argument. The last stat
      // detects changes up to this point, before control passes to the provider.
      await sourceProvider.rename(node.source, target);
      ctx.progress.addFiles(totals(entries).files);
      return target;
    } catch (cause) {
      if (cause?.code !== 'EXDEV') throw cause;
      ctx.signal?.throwIfAborted();
    }
  }

  requireCopy(sourceProvider, targetProvider, node, target);
  const complete = await copyTree(ctx, row, node, target, existing, moving && !ctx.legacy);
  if (moving && ctx.legacy) {
    // The directory API historically finishes copying before removing any source.
    ctx.signal?.throwIfAborted();
    ctx.legacy.created.length = 0;
    await deleteTree(ctx, sourceProvider, node);
  }
  return complete ? target : skipped;
}

async function executeRow(ctx, row) {
  const {node, sourceProvider} = row;
  const {operation, attributes} = ctx.request;
  switch (operation) {
    case 'copy':
    case 'move':
      return transferTree(ctx, row);
    case 'delete': {
      const entries = flatten(node);
      if (node.children.length && !await confirm(ctx, 'recursiveDelete', [plannedItem(row)], totals(entries.slice(1)))) {
        return skipped;
      }
      if (!await allowProtected(ctx, row, entries)) return skipped;
      for (const entry of entries) await recheck(sourceProvider, entry.source, entry.entry, ctx.signal);
      await deleteTree(ctx, sourceProvider, node);
      return;
    }
    case 'mkdir':
      await recheck(sourceProvider, row.source, node.entry, ctx.signal);
      ctx.signal?.throwIfAborted();
      await sourceProvider.mkdir(row.target);
      return row.target;
    case 'attributes': {
      const patch = attributePatch(sourceProvider, node, attributes);
      if (Object.keys(patch).length) {
        await recheck(sourceProvider, row.source, node.entry, ctx.signal);
        ctx.signal?.throwIfAborted();
        await sourceProvider.setAttributes(row.source, patch);
      }
    }
  }
}

async function renameBatch(ctx, rows, finish) {
  const active = rows.filter(row => !row.error);
  ctx.activeRenames = active;
  let current;
  const journal = [];
  try {
    // A skipped source remains occupied. Resolve dependent destinations again.
    let changed;
    do {
      changed = false;
      for (const row of [...active]) {
        current = row;
        const allowed = row.protectionApproved ??= await allowProtected(ctx, row, [row.node]);
        const resolved = allowed ? await destination(ctx, row, row.node, row.target, true) : skipped;
        if (resolved === cancelled) throw cancelled;
        if (resolved === skipped) {
          active.splice(active.indexOf(row), 1);
          finish(row, skipped);
          changed = true;
        } else {
          if (row.target.path !== resolved.target.path) row.publicTarget = resolved.target;
          row.target = resolved.target;
        }
      }
    } while (changed);

    const staged = [];
    for (const row of active) {
      current = row;
      const {sourceProvider: provider, source, target, node} = row;
      if (source.path === target.path) continue;
      const temp = provider.join(provider.parent(source), '.mdir-' + randomUUID() + '.rename');
      ctx.progress.emit('transfer', source.path);
      await recheck(provider, source, node.entry, ctx.signal);
      await recheck(provider, temp, null, ctx.signal);
      ctx.signal?.throwIfAborted();
      await provider.rename(source, temp);
      journal.push({provider, from: source, to: temp, entry: node.entry});
      const entry = await stat(provider, temp, ctx.signal, {metadata: false});
      staged.push({row, temp, entry});
    }
    for (const {row, temp, entry} of staged) {
      current = row;
      const {target, targetProvider: provider} = row;
      await recheck(provider, temp, entry, ctx.signal);
      await recheck(provider, target, null, ctx.signal);
      ctx.signal?.throwIfAborted();
      await provider.rename(temp, target);
      journal.push({provider, from: temp, to: target, entry});
    }
    for (const row of active) finish(row, row.target);
    return false;
  } catch (cause) {
    for (const {provider, from, to, entry} of journal.reverse()) {
      try {
        await recheck(provider, to, entry, undefined, {identityOnly: true});
        await recheck(provider, from, null);
        await provider.rename(to, from);
      } catch (cleanupError) {
        ctx.result.cleanupErrors.push(cleanupFailure(cleanupError, to));
      }
    }
    if (cause === cancelled || ctx.signal?.aborted) return true;
    finish(current, undefined, cause);
    return false;
  }
}

async function rollbackLegacy(ctx, row) {
  if (!ctx.legacy) return;
  for (const node of ctx.legacy.created.splice(0).reverse()) {
    try {
      await removeNode({...ctx, signal: undefined}, row.targetProvider, node, node.entry.kind === 'directory');
    } catch (cause) {
      ctx.result.cleanupErrors.push(cleanupFailure(cause, node.source));
    }
  }
}

/**
 * @param {import('./registry.js').VfsRegistry} registry
 * @param {import('./types.js').TransferRequest & {renamePattern?: string}} request
 * @returns {Promise<import('./types.js').TransferResult & {
 *   skipReasons?: Array<{item: import('./types.js').TransferItem,
 *     reason: 'unknownModificationTime' | 'equalModificationTime' | 'olderSource'}>
 * }>}
 */
export async function runTransfer(registry, request, legacy) {
  const result = {status: 'completed', completed: [], skipped: [], failed: [], remaining: [],
    bytesWritten: 0, cleanupErrors: []};
  const progress = progressEmitter(request, result);
  const ctx = {request, progress, result, signal: request.signal, legacy};
  const finishedRows = new Set();
  function finish(row, outcome, cause) {
    if (arguments.length === 3) {
      result.failed.push({item: row.item, error: errorAt(cause, row.item.source.path)});
    } else if (outcome === skipped) {
      result.skipped.push(row.item);
    } else {
      const item = plannedItem(row);
      const actual = outcome && ![row.target, row.publicTarget].includes(outcome) ? outcome : row.publicTarget;
      if (actual) item.target = actual;
      result.completed.push(item);
    }
    finishedRows.add(row);
  }

  let rows;
  let wasCancelled = false;
  try {
    progress.emit('scan');
    rows = await prepare(registry, request, path => progress.emit('scan', path), Boolean(legacy));
    ctx.rows = rows;
    const ready = rows.filter(row => !row.error);
    progress.setTotals(totals(ready.flatMap(row => flatten(row.node))));
    for (const row of rows) if (row.error) finish(row, undefined, row.error);
    progress.emit('transfer', ready[0]?.source.path);
    ctx.signal?.throwIfAborted();
    if (request.operation === 'rename') {
      if (ready.length && !result.failed.length) wasCancelled = await renameBatch(ctx, rows, finish);
    } else {
      let allowDelete = true;
      if (request.operation === 'delete' && ready.length) {
        try {
          allowDelete = await confirm(ctx, 'delete', ready.map(plannedItem));
        } catch (cause) {
          ctx.signal?.throwIfAborted();
          for (const row of ready.splice(0)) finish(row, undefined, cause);
        }
      }
      for (const row of ready) {
        ctx.signal?.throwIfAborted();
        try {
          progress.emit('transfer', row.source.path);
          const outcome = allowDelete ? await executeRow(ctx, row) : skipped;
          if (outcome === cancelled) throw cancelled;
          finish(row, outcome);
        } catch (cause) {
          await rollbackLegacy(ctx, row);
          if (cause === cancelled || ctx.signal?.aborted) throw cause;
          finish(row, undefined, cause);
        }
      }
    }
  } catch (cause) {
    if (cause !== cancelled && !ctx.signal?.aborted) throw cause;
    wasCancelled = true;
  }
  result.remaining = rows ? rows.filter(row => !finishedRows.has(row)).map(row => row.item) : [...request.items];
  if (wasCancelled || (ctx.signal?.aborted && result.remaining.length)) result.status = 'cancelled';
  else if (result.failed.length) result.status = result.completed.length ? 'partial' : 'failed';
  else if (result.skipped.length || result.cleanupErrors.length) result.status = 'partial';
  progress.emit('cleanup', '', 0, undefined, true);
  return result;
}
