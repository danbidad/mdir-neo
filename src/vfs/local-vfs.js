import {execFile} from 'node:child_process';
import * as fs from 'node:fs/promises';
import {homedir, userInfo} from 'node:os';
import path from 'node:path';
import {addAbortSignal, Readable} from 'node:stream';
import {promisify} from 'node:util';
import {localLocation} from './uri.js';
import {toVfsError, VfsError} from './types.js';

const windows = process.platform === 'win32';
const collator = new Intl.Collator('ko', {numeric: true, sensitivity: 'base'});
const execFileAsync = promisify(execFile);
const metadataConcurrency = 16;
const replacements = new Map();
/** @type {readonly (keyof import('./types.js').AttributePatch)[]} */
const attributeKeys = Object.freeze(windows ? ['readOnly'] : ['mode', 'readOnly']);
const pseudoFilesystems = new Set([
  'proc', 'sysfs', 'devtmpfs', 'tmpfs', 'overlay', 'squashfs', 'autofs', 'devpts',
  'mqueue', 'hugetlbfs', 'pstore', 'securityfs', 'debugfs', 'tracefs', 'fusectl', 'configfs', 'bpf',
]);
const archiveFormats = new Map([
  ['zip', 'zip'], ['tar', 'tar'], ['tar.gz', 'tar.gz'], ['tgz', 'tar.gz'],
  ['tar.bz2', 'tar.bz2'], ['tar.xz', 'tar.xz'],
]);

async function mapMetadata(items, fn, signal) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length && !signal?.aborted) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  }
  await Promise.all(Array.from({length: Math.min(items.length, metadataConcurrency)}, worker));
  signal?.throwIfAborted();
  return results;
}

async function windowsHiddenPaths(directory, signal) {
  if (!windows) return new Set();
  // Node's stat mode exposes read-only, but does not include the DOS Hidden flag.
  try {
    const cmd = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
    const {stdout, stderr} = await execFileAsync(cmd, ['/d', '/u', '/c', 'dir', '/a:h', '/b'], {
      cwd: directory,
      env: {...process.env, DIRCMD: ''},
      encoding: 'utf16le',
      windowsHide: true,
      timeout: 1000,
      signal,
    });
    if (stderr) return new Set();
    return new Set(stdout.split(/\r?\n/).filter(Boolean).map(name => path.join(directory, name).toLowerCase()));
  } catch {
    signal?.throwIfAborted();
    return new Set();
  }
}

function entryFromStat(target, info, hiddenPaths) {
  const name = path.basename(target) || target;
  const kind = info.isSymbolicLink() ? 'symlink' : info.isDirectory() ? 'directory' : 'file';
  const executableExtensions = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').toLowerCase().split(';');
  const format = kind === 'file'
    ? [...archiveFormats].find(([extension]) => name.toLowerCase().endsWith(`.${extension}`))?.[1]
    : undefined;
  const mode = Number(info.mode);
  const nlink = Number(info.nlink ?? 1);
  const identity = info.ino ? `${info.dev}:${info.ino}` : undefined;
  return {
    name, path: target, kind,
    size: Number(info.size),
    mtimeMs: 'mtimeNs' in info ? Number(info.mtimeMs) + Number(info.mtimeNs % 1000000n) / 1e6 : info.mtimeMs,
    ctimeMs: 'ctimeNs' in info ? Number(info.ctimeMs) + Number(info.ctimeNs % 1000000n) / 1e6 : info.ctimeMs,
    mode,
    nlink,
    ...(identity && {identity}),
    isHidden: name.startsWith('.') || hiddenPaths.has(target.toLowerCase()),
    isExecutable: kind === 'file' && (windows
      ? executableExtensions.includes(path.extname(name).toLowerCase())
      : Boolean(mode & 0o111)),
    isReadOnly: (mode & 0o222) === 0,
    ...(format && {archiveFormat: format}),
  };
}

async function readEntry(target, hiddenPaths, signal) {
  const info = await fs.lstat(target, {bigint: true});
  signal?.throwIfAborted();
  const entry = entryFromStat(target, info, hiddenPaths);
  if (entry.kind === 'symlink') {
    try {
      entry.linkTarget = await fs.readlink(target);
      signal?.throwIfAborted();
      const targetInfo = await fs.stat(target);
      if (targetInfo.isDirectory()) {
        entry.linkTargetKind = 'directory';
      }
    } catch (error) {
      signal?.throwIfAborted();
      entry.error = toVfsError(error, target);
    }
  }
  return entry;
}

function localPath(location) {
  if (location.scheme !== 'local') throw new VfsError('EINVAL', 'Expected a local VFS location');
  return localLocation(location.path).path;
}

async function runLocal(location, operation, signal) {
  signal?.throwIfAborted();
  const target = localPath(location);
  try {
    return await operation(target);
  } catch (error) {
    if (signal?.aborted && error === signal.reason) throw error;
    throw toVfsError(error, target);
  }
}

async function withOpenFile(target, flags, mode, useHandle) {
  const handle = await fs.open(target, flags, mode);
  try {
    return await useHandle(handle);
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function withReplacementLock(target, operation) {
  const parent = await fs.realpath(path.dirname(target));
  const resolved = path.join(parent, path.basename(target));
  const key = windows ? resolved.toLowerCase() : resolved;
  const previous = replacements.get(key);
  let release;
  const current = new Promise(resolve => { release = resolve; });
  replacements.set(key, current);
  try {
    await previous;
    return await operation();
  } finally {
    release();
    if (replacements.get(key) === current) replacements.delete(key);
  }
}

async function replaceFile(temp, target, tempInfo, expected, signal) {
  await withReplacementLock(target, async () => {
    signal?.throwIfAborted();
    const info = await fs.lstat(target, {bigint: true}).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    signal?.throwIfAborted();
    if (!info?.isFile() || expected.kind !== 'file') {
      throw new VfsError('ESTALE', 'Destination changed before publication', {path: target});
    }
    const current = entryFromStat(target, info, new Set());
    if (!expected.identity || !current.identity) {
      throw new VfsError('ENOTSUP', 'Cannot verify the destination file identity', {path: target});
    }
    if (current.identity !== expected.identity || current.size !== expected.size ||
        current.mtimeMs !== expected.mtimeMs || current.ctimeMs !== expected.ctimeMs ||
        current.mode !== expected.mode) {
      throw new VfsError('ESTALE', 'Destination changed before publication', {path: target});
    }
    if (tempInfo.dev === info.dev && tempInfo.ino === info.ino) {
      throw new VfsError('EINVAL', 'Temporary file and destination are the same file', {path: target});
    }
    // Node exposes separate stat and rename calls. Serialize local publishers
    // through both calls, and check the destination immediately before rename.
    await fs.rename(temp, target);
  });
}

async function mountCandidates(signal) {
  const linux = process.platform === 'linux';
  const bases = ['/mnt', '/media'];
  if (linux) {
    try {
      bases.push(path.join('/run/media', userInfo().username));
    } catch {
      if (process.env.USER) bases.push(path.join('/run/media', process.env.USER));
    }
  }
  const children = await Promise.all(bases.map(async base => {
    try {
      return (await fs.readdir(base, {withFileTypes: true}))
        .filter(entry => entry.isDirectory())
        .map(entry => path.join(base, entry.name));
    } catch {
      return [];
    }
  }));
  const mounts = new Map();
  if (linux) {
    signal?.throwIfAborted();
    const info = await fs.readFile('/proc/self/mountinfo', {encoding: 'utf8', signal}).catch(() => '');
    signal?.throwIfAborted();
    for (const line of info.split('\n')) {
      const separator = line.indexOf(' - ');
      if (separator === -1) continue;
      const type = line.slice(separator + 3).split(' ')[0];
      const mount = line.split(' ')[4]?.replace(/\\([0-7]{3})/g, (_, code) =>
        String.fromCharCode(Number.parseInt(code, 8)));
      if (mount) mounts.set(mount, !pseudoFilesystems.has(type) && !type.startsWith('cgroup'));
    }
  }
  const places = (linux ? children.flat() : [...bases, ...children.flat()])
    .filter(target => mounts.get(target) !== false);
  const filesystems = [...mounts].filter(([, supported]) => supported).map(([target]) => target);
  return ['/', homedir(), ...places, ...filesystems];
}

/** @implements {import('./types.js').VfsProvider} */
export class LocalVfs {
  /** @type {'local'} */
  scheme = 'local';
  /** @type {import('./types.js').VfsCapabilities} */
  capabilities = Object.freeze({
    read: true, write: true, mkdir: true, rename: true, chmod: true, watch: false, shell: true,
    rangeRead: true, exclusiveCreate: true, attributeKeys, safePublish: true,
  });

  /**
   * @param {import('./types.js').VfsLocation} location
   * @param {import('./types.js').VfsListOptions} [options]
   * @returns {Promise<import('./types.js').VfsListing>}
   */
  async list(location, {signal, includeDosHidden = true} = {}) {
    signal?.throwIfAborted();
    const target = localPath(location);
    let names;
    try {
      names = await fs.readdir(target);
    } catch (error) {
      signal?.throwIfAborted();
      return {entries: [], error: toVfsError(error, target)};
    }
    signal?.throwIfAborted();
    const hiddenPaths = includeDosHidden ? await windowsHiddenPaths(target, signal) : new Set();
    const entries = await mapMetadata(names, async name => {
      const entryPath = path.join(target, name);
      try {
        return await readEntry(entryPath, hiddenPaths, signal);
      } catch (error) {
        return {
          name, path: entryPath, kind: 'file', size: -1, mtimeMs: 0,
          isHidden: name.startsWith('.') || hiddenPaths.has(entryPath.toLowerCase()),
          isExecutable: false, isReadOnly: false, error: toVfsError(error, entryPath),
        };
      }
    }, signal);
    entries.sort((a, b) =>
      Number(b.kind === 'directory') - Number(a.kind === 'directory') ||
      collator.compare(a.name, b.name) ||
      Number(a.name > b.name) - Number(a.name < b.name));
    const diskSpace = await this.diskSpace(location);
    signal?.throwIfAborted();
    return {entries, volumeLabel: location.rootId, ...(diskSpace && {diskSpace})};
  }

  async diskSpace(location) {
    const target = localPath(location);
    try {
      const {bsize, blocks, bavail} = await fs.statfs(target);
      return {total: bsize * blocks, free: bsize * bavail};
    } catch {
      return undefined;
    }
  }

  /** @returns {Promise<(import('./types.js').VfsEntry & {diskSpace?: import('./types.js').VfsDiskSpace, label?: string})[]>} */
  async listRoots({signal, includeDiskSpace = true} = {}) {
    signal?.throwIfAborted();
    const candidates = windows
      ? Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ', letter => `${letter}:\\`)
      : await mountCandidates(signal);
    const entries = await mapMetadata([...new Set(candidates)], async target => {
      try {
        const info = await fs.stat(target);
        if (!info.isDirectory()) return null;
        signal?.throwIfAborted();
        const diskSpace = includeDiskSpace ? await this.diskSpace(localLocation(target)) : undefined;
        const label = windows ? undefined : path.basename(target) || undefined;
        return {...entryFromStat(target, info, new Set()), name: target, kind: 'drive',
          ...(diskSpace && {diskSpace}), ...(label && {label})};
      } catch {
        return null;
      }
    }, signal);
    return entries.filter(Boolean);
  }

  /**
   * @param {import('./types.js').VfsLocation} location
   * @param {import('./types.js').VfsStatOptions} [options]
   */
  stat(location, {signal, includeDosHidden = true} = {}) {
    return runLocal(location, async target => {
      const hiddenPaths = includeDosHidden ? await windowsHiddenPaths(path.dirname(target), signal) : new Set();
      signal?.throwIfAborted();
      const entry = await readEntry(target, hiddenPaths, signal);
      signal?.throwIfAborted();
      return entry;
    }, signal);
  }

  realPath(location) {
    return runLocal(location, async target => localLocation(await fs.realpath(target)));
  }

  /**
   * @param {import('./types.js').VfsLocation} location
   * @param {import('./types.js').VfsReadOptions} [options]
   */
  openReadStream(location, {start, endExclusive, signal} = {}) {
    return runLocal(location, async target => {
      const first = start === undefined ? 0 : start;
      if (!Number.isSafeInteger(first) || first < 0 ||
          (endExclusive !== undefined && (!Number.isSafeInteger(endExclusive) || endExclusive < first))) {
        throw new VfsError('EINVAL', 'Invalid byte range', {path: target});
      }
      return withOpenFile(target, 'r', undefined, async handle => {
        signal?.throwIfAborted();
        if (endExclusive === first) {
          await handle.close();
          signal?.throwIfAborted();
          const stream = Readable.from([], {objectMode: false});
          return signal ? addAbortSignal(signal, stream) : stream;
        }
        const end = endExclusive === undefined ? undefined : endExclusive - 1;
        return handle.createReadStream({start: end === undefined ? start : first, end, signal});
      });
    }, signal);
  }

  /**
   * @param {import('./types.js').VfsLocation} location
   * @param {import('./types.js').VfsWriteOptions} [options]
   */
  openWriteStream(location, {mode, exclusive = false, signal} = {}) {
    // Once open succeeds, hand ownership of the file to the caller even if the
    // signal aborted during open. The stream then reports the cancellation.
    return runLocal(location, target => withOpenFile(target, exclusive ? 'wx' : 'w', mode,
      handle => handle.createWriteStream({signal})), signal);
  }

  /**
   * @param {import('./types.js').VfsLocation} temp
   * @param {import('./types.js').VfsLocation} destination
   * @param {import('./types.js').VfsPublishOptions} [options]
   * @returns {Promise<void | import('./types.js').VfsPublishResult>}
   */
  publishFile(temp, destination, {replace = false, expectedTarget, signal} = {}) {
    return runLocal(destination, async target => {
      const source = localPath(temp);
      if (source === target) {
        throw new VfsError('EINVAL', 'Temporary file and destination path must differ', {path: target});
      }
      const info = await fs.lstat(source, {bigint: true});
      signal?.throwIfAborted();
      if (!info.isFile()) {
        throw new VfsError('EINVAL', 'Temporary path must be a regular file', {path: source});
      }
      if (replace && expectedTarget) {
        return replaceFile(source, target, info, expectedTarget, signal);
      }
      try {
        // Creating the link reserves the final name atomically with complete data.
        await fs.link(source, target);
      } catch (error) {
        if (['ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) {
          throw new VfsError('ENOTSUP', 'Filesystem does not support exclusive publication', {path: target, cause: error});
        }
        throw error;
      }
      try {
        await fs.unlink(source);
      } catch (error) {
        if (error.code !== 'ENOENT') return {cleanupError: toVfsError(error, source)};
      }
    }, signal);
  }

  mkdir(location) {
    return runLocal(location, target => fs.mkdir(target));
  }

  remove(location, {recursive = false} = {}) {
    return runLocal(location, async target => {
      if (path.dirname(target) === target) {
        throw new VfsError('EPERM', 'Cannot remove a filesystem root', {path: target});
      }
      if (recursive) return fs.rm(target, {recursive: true});
      const info = await fs.lstat(target);
      return info.isDirectory() ? fs.rmdir(target) : fs.unlink(target);
    });
  }

  rename(from, to) {
    return runLocal(from, target => fs.rename(target, localPath(to)));
  }

  /**
   * @param {import('./types.js').VfsLocation} location
   * @param {import('./types.js').AttributePatch} attributes
   */
  setAttributes(location, {mode, readOnly, hidden, archive, system}) {
    return runLocal(location, async target => {
      if (hidden !== undefined || archive !== undefined || system !== undefined) {
        throw new VfsError('ENOTSUP', 'DOS attribute changes are unsupported', {path: target});
      }
      if (mode === undefined && readOnly === undefined) return;
      let permissions = (mode ?? (await fs.stat(target)).mode) & 0o7777;
      if (readOnly === true) permissions &= ~0o222;
      if (readOnly === false) permissions |= 0o200;
      await fs.chmod(target, permissions);
    });
  }

  parent(location) {
    const target = localPath(location);
    const parent = path.dirname(target);
    return target === parent ? null : localLocation(parent);
  }

  join(location, segment) {
    const target = localPath(location);
    if (!segment || segment === '.' || segment === '..' || /\0/.test(segment) ||
        path.basename(segment) !== segment || (windows && segment.includes(':'))) {
      throw new VfsError('EINVAL', 'Expected a single local path segment', {path: target});
    }
    return localLocation(path.join(target, segment));
  }
}
