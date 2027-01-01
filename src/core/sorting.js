import {extname} from 'node:path';

const collator = new Intl.Collator('ko', {numeric: true, sensitivity: 'base'});
const modes = {
  n: 'name', name: 'name',
  e: 'ext', ext: 'ext',
  s: 'size', size: 'size',
  t: 'time', time: 'time',
  o: 'order', order: 'order',
};

export function normalizeSortMode(mode) {
  const key = String(mode).toLowerCase();
  return Object.hasOwn(modes, key) ? modes[key] : 'order';
}

const group = {exit: 0, parent: 0, drive: 1, directory: 2, file: 3, symlink: 3, bookmark: 4};
function entryGroup(entry) {
  if (entry.kind === 'symlink' && entry.linkTargetKind === 'directory') return group.directory;
  return group[entry.kind];
}
const compare = {
  name: (a, b) => collator.compare(a.name, b.name),
  ext: (a, b) => collator.compare(extname(a.name), extname(b.name)),
  size: (a, b) => a.size - b.size,
  time: (a, b) => a.mtimeMs - b.mtimeMs,
};

/** @param {readonly import('../vfs/types.js').VfsEntry[]} entries */
export function sortEntries(entries, {mode = 'order', descending = false} = {}) {
  const key = normalizeSortMode(mode);
  const direction = descending ? -1 : 1;
  return entries.toSorted((a, b) => {
    const byGroup = entryGroup(a) - entryGroup(b);
    if (byGroup || key === 'order' || !['directory', 'file', 'symlink'].includes(a.kind)) return byGroup;
    return direction * (compare[key](a, b) || compare.name(a, b));
  });
}
