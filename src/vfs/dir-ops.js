import {runTransfer} from './transfer.js';
import {VfsError} from './types.js';


export async function measureDirectorySize(vfs, location, {signal, onProgress} = {}) {
  const result = {bytes: 0, files: 0, directories: 0, errors: 0};
  signal?.throwIfAborted();
  let root;
  try {
    root = await vfs.stat(location);
  } catch (error) {
    signal?.throwIfAborted();
    root = {error};
  }

  const pending = [{location, entry: root}];
  while (pending.length) {
    signal?.throwIfAborted();
    const {location: current, entry} = pending.pop();
    if (entry.error) {
      result.errors++;
    } else if (entry.kind === 'directory') {
      result.directories++;
      let listing;
      try {
        listing = await vfs.list(current, {signal, includeDosHidden: false});
      } catch (error) {
        listing = {error};
      }
      signal?.throwIfAborted();
      if (listing.error) {
        result.errors++;
      } else {
        for (const child of listing.entries) {
          pending.push({location: vfs.join(current, child.name), entry: child});
        }
      }
    } else if (entry.kind === 'file') {
      result.files++;
      if (entry.size >= 0) result.bytes += entry.size;
    }
    onProgress?.({...result});
  }
  signal?.throwIfAborted();
  return result;
}

async function transferDirectory(vfs, operation, source, target, {signal, onProgress, onConfirm} = {}) {
  const legacy = {onProgress, counts: {files: 0, directories: 0}, created: []};
  const result = await runTransfer({get: () => vfs}, {
    operation, items: [{source, target}], signal, onConfirm,
  }, legacy);
  const failure = result.failed[0]?.error ??
    (result.status === 'cancelled' ? signal?.reason : undefined) ??
    (result.skipped.length ? new VfsError('EPERM', 'Directory transfer was declined', {path: source.path}) : undefined);
  if (result.cleanupErrors.length) {
    throw new AggregateError([...(failure ? [failure] : []), ...result.cleanupErrors], 'Directory transfer cleanup failed');
  }
  if (failure) throw failure;
  return legacy.counts;
}

export async function copyDirectory(vfs, from, to, options) {
  return transferDirectory(vfs, 'copy', from, to, options);
}

export async function moveDirectory(vfs, from, to, options) {
  await transferDirectory(vfs, 'move', from, to, options);
}
