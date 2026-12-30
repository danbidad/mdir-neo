import {readdir} from 'node:fs/promises';
import {dirname} from 'node:path';
import {LocalVfs} from './vfs/local-vfs.js';
import {localLocation} from './vfs/uri.js';

const collator = new Intl.Collator('ko', {numeric: true, sensitivity: 'base'});

export function visibleText(value) {
  return value.replace(/[\p{Cc}\p{Bidi_Control}]/gu, '�');
}

export async function readDirectory(path) {
  const entries = await readdir(path, {withFileTypes: true});
  return entries.sort((a, b) =>
    Number(b.isDirectory()) - Number(a.isDirectory()) ||
    collator.compare(a.name, b.name) ||
    Number(a.name > b.name) - Number(a.name < b.name));
}

export function describeError(path, error) {
  const labels = {
    EACCES: '접근 권한이 없습니다',
    EPERM: '접근 권한이 없습니다',
    ENOENT: '경로를 찾을 수 없습니다',
    ENOTDIR: '디렉터리가 아닙니다',
  };
  return `${labels[error.code] ?? '디렉터리를 읽을 수 없습니다'} · ${visibleText(path)}`;
}

const localVfs = new LocalVfs();

export async function readBranches(path, signal, vfs = localVfs) {
  const listing = await vfs.list(localLocation(path), {signal, includeDosHidden: false});
  if (listing.error) throw listing.error;
  return listing.entries.filter(entry => entry.kind === 'directory')
    .map(({path, name}) => ({path, name}));
}

export async function openTree(path, read = readBranches, signal) {
  const children = new Map();
  let root = path;
  let parent = dirname(root);

  while (parent !== root && !signal?.aborted) {
    try {
      const nodes = await read(parent, signal);
      const match = nodes.find(node => node.path === root)
        ?? (process.platform === 'win32'
          ? nodes.find(node => node.path.toLowerCase() === root.toLowerCase())
          : undefined);
      // A supplied path can pass through a link or through an unlistable ancestor.
      if (!match) break;
      if (match.path !== root) {
        children.set(parent, nodes.map(node => node === match ? {...node, path: root} : node));
      } else {
        children.set(parent, nodes);
      }
      root = parent;
      parent = dirname(root);
    } catch {
      break;
    }
  }

  return {root, children};
}

export function treeRows(path, children) {
  const rows = [];
  const stack = [{path, name: path, depth: 0, isLast: true, ancestorsLast: []}];

  while (stack.length > 0) {
    const node = stack.pop();
    const branches = children.get(node.path);
    rows.push({...node, expanded: branches !== undefined, hasChildren: branches ? branches.length > 0 : true});
    if (branches) {
      const ancestorsLast = node.depth ? [...node.ancestorsLast, node.isLast] : [];
      for (let index = branches.length - 1; index >= 0; index--) {
        stack.push({...branches[index], depth: node.depth + 1, isLast: index === branches.length - 1, ancestorsLast});
      }
    }
  }
  return rows;
}

