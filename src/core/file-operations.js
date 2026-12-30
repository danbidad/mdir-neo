import {posix, resolve} from 'node:path';
import {applyRenamePattern, planTransfer, runTransfer} from '../vfs/transfer.js';
import {VfsError} from '../vfs/types.js';
import {localLocation, parseVfsUri} from '../vfs/uri.js';

const eligible = entry => entry && !entry.error && !['drive', 'exit', 'parent', 'bookmark', 'error'].includes(entry.kind);

/** Capture the targets before opening an input or confirmation dialog. */
export function snapshotFileSelection(state, scope = state.screen === 'search' ? 'search' : 'files') {
  const {location, workLocation} = state;
  const session = state.searchSession;
  const inSearch = scope === 'search';
  const selection = inSearch ? session?.selection : state.selection;
  const entries = inSearch ? session?.hits : state.entries;
  const visible = inSearch ? entries : state.visibleEntries;
  const cursor = inSearch ? session?.cursor : state.cursor;
  const key = item => inSearch ? item.id : item.path;
  const visibleKeys = new Set(visible?.filter(item => inSearch || eligible(item)).map(key));
  const chosen = selection?.size
    ? entries?.filter(item => selection.has(key(item))) ?? []
    : [visible?.[cursor]].filter(Boolean);
  const items = [];
  let hiddenCount = 0;
  for (const item of chosen) {
    const entry = inSearch ? item.entry : item;
    const source = inSearch ? item.location : location && {...location, path: entry.path};
    if (!eligible(entry) || item.error || !source) continue;
    if (!visibleKeys.has(key(item))) hiddenCount++;
    items.push({source: {...source}, entry: {...entry}});
  }
  return {scope, location: location && {...location}, workLocation: workLocation && {...workLocation}, items, hiddenCount};
}

export function destinationLocation(base, input) {
  if (input && typeof input === 'object') return {...input};
  if (typeof input !== 'string' || !input.trim()) throw new VfsError('EINVAL', 'Expected a destination');
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(input)) return parseVfsUri(input);
  if (base?.scheme === 'local') return localLocation(resolve(base.path, input));
  if (base) return {...base, path: posix.resolve(base.path, input)};
  throw new VfsError('EINVAL', 'Expected a base location for the destination');
}

/** Resolve panel input and run read-only validation. Pass the returned request to start(). */
export async function planFileOperation(registry, {
  operation, selection, destination, name, renamePattern, attributes, signal,
}) {
  const {items: chosen, location, workLocation, hiddenCount} = selection;
  signal?.throwIfAborted();
  if (operation === 'mkdir' ? !location : !chosen.length) {
    throw new VfsError('EINVAL', 'No file operation target');
  }
  let items = chosen;
  if (operation === 'copy' || operation === 'move') {
    const target = destinationLocation(location, destination ?? workLocation);
    const provider = registry.get(target.scheme);
    let entry;
    try {
      entry = await provider.stat(target, {signal, includeDosHidden: false});
      if (entry.error) throw entry.error;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    signal?.throwIfAborted();
    const directory = entry?.kind === 'directory';
    if (!directory && (chosen.length > 1 || destination == null)) {
      throw new VfsError('ENOTDIR', 'Expected a destination directory', {path: target.path});
    }
    items = chosen.map(item => ({...item, target: directory ? provider.join(target, item.entry.name) : target}));
  } else if (operation === 'mkdir') {
    const provider = registry.get(location.scheme);
    items = [{source: location, target: provider.join(location, name)}];
  } else if (operation === 'rename') {
    if (chosen.length > 1 && renamePattern === undefined) {
      throw new VfsError('EINVAL', 'Expected a batch rename pattern');
    }
    items = chosen.map(item => {
      const provider = registry.get(item.source.scheme);
      const parent = provider.parent(item.source);
      if (!parent) throw new VfsError('EPERM', 'Cannot rename a filesystem root', {path: item.source.path});
      const next = renamePattern === undefined ? name : applyRenamePattern(item.entry.name, renamePattern);
      return {...item, target: provider.join(parent, next)};
    });
  }
  const request = {operation, items, attributes};
  const plan = await planTransfer(registry, {...request, signal});
  return {...plan, request, hiddenCount: operation === 'mkdir' ? 0 : hiddenCount};
}

/**
 * Keep one transfer and its dialog outside the reducer. onSnapshot receives the
 * active snapshot (or null when idle), including pending {requestId, kind, request}.
 * A caller sharing the reducer's job counter can supply its next jobId to start().
 */
export function createFileOperations(registry, {onSnapshot} = {}) {
  let active;
  let lastJobId = 0;
  let closed = false;

  function publish(job, patch) {
    job.snapshot = {...job.snapshot, ...patch};
    onSnapshot?.(job.snapshot);
  }

  function ask(job, kind, request) {
    job.signal.throwIfAborted();
    if (active !== job) throw new VfsError('EINVAL', 'The file operation is no longer active');
    const requestId = ++job.requestId;
    return new Promise((resolve, reject) => {
      job.pending = {kind, requestId, resolve, reject};
      publish(job, {pending: {kind, requestId, request}});
    });
  }

  function answer(jobId, requestId, value) {
    const job = active;
    const pending = job?.pending;
    if (!pending || job.snapshot.jobId !== jobId || pending.requestId !== requestId) return false;
    job.pending = undefined;
    pending.resolve(value);
    publish(job, {pending: null});
    return true;
  }

  function start(request, {jobId = lastJobId + 1, execute = runTransfer} = {}) {
    if (closed || active) throw new VfsError('EBUSY', 'A file operation is active or shutting down');
    if (!Number.isSafeInteger(jobId) || jobId <= lastJobId) throw new VfsError('EINVAL', 'Invalid file operation job ID');
    const controller = new AbortController();
    const signal = request.signal ? AbortSignal.any([controller.signal, request.signal]) : controller.signal;
    const job = {controller, signal, requestId: 0, snapshot: {
      jobId, operation: request.operation, phase: 'scan', progress: null, pending: null, cancelling: false,
    }};
    lastJobId = jobId;
    active = job;

    function onAbort() {
      const pending = job.pending;
      job.pending = undefined;
      pending?.reject(signal.reason);
      publish(job, {phase: 'cleanup', pending: null, cancelling: true});
    }

    job.completion = Promise.resolve().then(async () => {
      try {
        const result = await execute(registry, {
          ...request, signal,
          onConfirm: confirmation => ask(job, 'confirm', confirmation),
          onConflict: conflict => ask(job, 'conflict', conflict),
          onProgress: progress => {
            if (active !== job) return;
            publish(job, {phase: signal.aborted ? 'cleanup' : progress.phase, progress});
            request.onProgress?.(progress);
          },
        });
        // Selection keys use the panel path, which can differ from the stat
        // path when the engine resolves a parent link or junction.
        const completed = result.completed.map(item => ({
          ...item, entry: {...item.entry, path: item.source.path},
        }));
        return {...result, completed, jobId};
      } finally {
        signal.removeEventListener('abort', onAbort);
        active = undefined;
        onSnapshot?.(null);
      }
    });
    signal.addEventListener('abort', onAbort, {once: true});
    if (signal.aborted) onAbort();
    else onSnapshot?.(job.snapshot);
    return {jobId, completion: job.completion};
  }

  function cancel(jobId = active?.snapshot.jobId) {
    if (!active || active.snapshot.jobId !== jobId || active.signal.aborted) return false;
    active.controller.abort();
    return true;
  }

  function shutdown() {
    closed = true;
    const completion = active?.completion;
    cancel();
    return completion ?? Promise.resolve();
  }

  return {start, answer, cancel, shutdown, get snapshot() { return active?.snapshot ?? null; }};
}
