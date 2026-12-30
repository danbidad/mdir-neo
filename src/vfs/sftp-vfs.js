import * as fs from 'node:fs/promises';
import os from 'node:os';
import path, { posix } from 'node:path';
import { Client } from 'ssh2';
import { checkKnownHost, formatHostKeyFingerprint, recordKnownHost } from '../core/ssh-config.js';
import { normalizePosixPath } from './uri.js';
import { VfsError } from './types.js';

const DEFAULT_THROUGHPUT_BPS = 256 * 1024; // Conservative 256 KB/s before first measurement
const SFTP_ARCHIVE_EXTS = new Map([
  ['zip', 'zip'], ['tar', 'tar'], ['tar.gz', 'tar.gz'], ['tgz', 'tar.gz'],
  ['tar.bz2', 'tar.bz2'], ['tar.xz', 'tar.xz'], ['tar.zst', 'tar.zst'],
]);

function makeRootId(profile) {
  const user = profile.username ? `${profile.username}@` : '';
  return `${user}${profile.host.toLowerCase()}:${profile.port || 22}`;
}

function sftpModeKind(mode = 0) {
  const type = mode & 0o170000;
  if (type === 0o120000) return 'symlink';
  if (type === 0o040000) return 'directory';
  return 'file';
}

function defaultAgentPath(platform = process.platform, env = process.env) {
  if (env.SSH_AUTH_SOCK) return env.SSH_AUTH_SOCK;
  if (platform === 'win32') return 'pageant';
  return undefined;
}

async function loadPrivateKey(privateKeyPath) {
  if (privateKeyPath) {
    return fs.readFile(privateKeyPath);
  }
  const sshDir = path.join(os.homedir(), '.ssh');
  for (const name of ['id_ed25519', 'id_rsa', 'id_ecdsa']) {
    try {
      return await fs.readFile(path.join(sshDir, name));
    } catch {
      // try next default key
    }
  }
  return undefined;
}

/**
 * SSH / SFTP VfsProvider (Spec 10) with KeepAlive, RTT + throughput tracking
 * for dynamic 1-second download confirmation, and remote SSH command execution.
 */
export class SftpVfs {
  scheme = 'sftp';
  capabilities = Object.freeze({
    read: true,
    write: true,
    mkdir: true,
    rename: true,
    chmod: true,
    watch: false,
    shell: false,
    rangeRead: true,
    exclusiveCreate: false,
    attributeKeys: Object.freeze(['mode', 'readOnly']),
    safePublish: false,
  });

  #sessions = new Map(); // rootId -> { client, sftp, profile, rttMs, bytesPerSec, connected, onDisconnect }
  #clientFactory;

  constructor({ clientFactory = () => new Client() } = {}) {
    this.#clientFactory = clientFactory;
  }

  getSession(rootId) {
    return this.#sessions.get(rootId) ?? null;
  }

  isConnected(rootId) {
    return Boolean(this.#sessions.get(rootId)?.connected);
  }

  /**
   * Dynamic download time estimation (Spec 10 D5):
   * estimatedSeconds = RTT + (fileBytes / bytesPerSec)
   */
  estimateDownloadSeconds(rootId, fileBytes) {
    const session = this.#sessions.get(rootId);
    const rttSec = ((session?.rttMs ?? 80) / 1000);
    const bps = Math.max(1024, session?.bytesPerSec ?? DEFAULT_THROUGHPUT_BPS);
    return rttSec + (Math.max(0, Number(fileBytes) || 0) / bps);
  }

  recordTransferStats(rootId, bytes, elapsedMs) {
    const session = this.#sessions.get(rootId);
    if (!session || bytes <= 0 || elapsedMs <= 0) return;
    const sampleBps = (bytes / elapsedMs) * 1000;
    session.bytesPerSec = session.bytesPerSec
      ? Math.round(session.bytesPerSec * 0.6 + sampleBps * 0.4)
      : Math.round(sampleBps);
  }

  async connect(profile, {
    password,
    passphrase,
    onHostKeyVerify,
    onDisconnect,
    signal,
  } = {}) {
    signal?.throwIfAborted();
    const rootId = makeRootId(profile);
    if (this.#sessions.has(rootId)) {
      await this.disconnect(rootId);
    }

    const client = this.#clientFactory();
    const privateKey = await loadPrivateKey(profile.privateKey).catch(() => undefined);
    const connectOpts = {
      host: profile.host,
      port: profile.port || 22,
      username: profile.username || os.userInfo().username,
      keepaliveInterval: 15000,
      keepaliveCountMax: 3,
      readyTimeout: 15000,
      ...(privateKey ? { privateKey, ...(passphrase ? { passphrase } : {}) } : {}),
      ...(password ? { password } : {}),
      ...(!password && defaultAgentPath() ? { agent: defaultAgentPath() } : {}),
      hostVerifier: (keyBuf, verifyCb) => {
        checkKnownHost(profile.host, profile.port || 22, keyBuf)
          .then(async res => {
            if (res.status === 'trusted') return verifyCb(true);
            if (!onHostKeyVerify) return verifyCb(false);
            const approved = await onHostKeyVerify({
              host: profile.host,
              port: profile.port || 22,
              status: res.status,
              fingerprint: res.fingerprint || formatHostKeyFingerprint(keyBuf),
            });
            if (approved && res.status === 'unknown') {
              await recordKnownHost(profile.host, profile.port || 22, 'ssh-key', keyBuf).catch(() => {});
            }
            verifyCb(Boolean(approved));
          })
          .catch(() => verifyCb(false));
      },
    };

    const connectStart = Date.now();
    await new Promise((resolve, reject) => {
      const onAbort = () => {
        client.end();
        reject(signal.reason ?? new Error('SFTP 연결이 취소되었습니다.'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      client.once('ready', () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      });
      client.once('error', err => {
        signal?.removeEventListener('abort', onAbort);
        reject(new VfsError('ECONNREFUSED', `SFTP 연결 실패: ${err.message}`, { cause: err }));
      });
      client.connect(connectOpts);
    });

    const sftp = await new Promise((resolve, reject) => {
      client.sftp((err, handle) => (err ? reject(err) : resolve(handle)));
    });

    // Measure initial RTT with realpath('.')
    const rttStart = Date.now();
    let initialPath = profile.initialPath ? normalizePosixPath(profile.initialPath) : '/';
    try {
      const home = await new Promise((resolve, reject) => {
        sftp.realpath('.', (err, abs) => (err ? reject(err) : resolve(abs)));
      });
      if (!profile.initialPath && home) initialPath = normalizePosixPath(home);
    } catch {
      // keep fallback '/'
    }
    const rttMs = Math.max(5, Date.now() - rttStart || Date.now() - connectStart);

    const session = {
      rootId,
      client,
      sftp,
      profile: { ...profile },
      rttMs,
      bytesPerSec: DEFAULT_THROUGHPUT_BPS,
      connected: true,
      onDisconnect,
    };

    client.on('close', () => {
      if (session.connected) {
        session.connected = false;
        session.onDisconnect?.(rootId, session.profile);
      }
    });

    this.#sessions.set(rootId, session);
    return {
      rootId,
      location: { scheme: 'sftp', rootId, path: initialPath },
      rttMs,
    };
  }

  async disconnect(rootId) {
    const session = this.#sessions.get(rootId);
    if (!session) return;
    session.connected = false;
    this.#sessions.delete(rootId);
    try { session.sftp?.end?.(); } catch {}
    try { session.client?.end?.(); } catch {}
  }

  async disconnectAll() {
    for (const rootId of [...this.#sessions.keys()]) {
      await this.disconnect(rootId);
    }
  }

  #requireSession(location) {
    const session = this.#sessions.get(location.rootId);
    if (!session || !session.connected) {
      throw new VfsError('ENOTCONN', `SFTP 세션이 연결되어 있지 않습니다: ${location.rootId}`, { path: location.path });
    }
    return session;
  }

  async list(location, { signal } = {}) {
    signal?.throwIfAborted();
    const { sftp } = this.#requireSession(location);
    const dirPath = normalizePosixPath(location.path);
    try {
      const list = await new Promise((resolve, reject) => {
        sftp.readdir(dirPath, (err, items) => (err ? reject(err) : resolve(items)));
      });
      const entries = list.map(item => {
        const name = item.filename;
        const fullPath = posix.join(dirPath, name);
        const mode = item.attrs?.mode ?? 0;
        const kind = sftpModeKind(mode);
        const parsedNlink = Number(item.longname?.trim().split(/\s+/)[1]);
        const nlink = Number.isInteger(parsedNlink) && parsedNlink > 0 ? parsedNlink : 1;
        const format = kind === 'file'
          ? [...SFTP_ARCHIVE_EXTS].find(([ext]) => name.toLowerCase().endsWith(`.${ext}`))?.[1]
          : undefined;
        return {
          name,
          path: fullPath,
          kind,
          size: Number(item.attrs?.size ?? 0),
          mtimeMs: Number(item.attrs?.mtime ?? 0) * 1000,
          mode,
          nlink,
          isHidden: name.startsWith('.'),
          isExecutable: kind === 'file' && Boolean(mode & 0o111),
          isReadOnly: (mode & 0o222) === 0,
          ...(format ? { archiveFormat: format } : {}),
        };
      });
      return { entries, volumeLabel: location.rootId };
    } catch (err) {
      return { entries: [], error: new VfsError(err.code || 'EIO', err.message, { path: dirPath, cause: err }) };
    }
  }

  async stat(location, { signal } = {}) {
    signal?.throwIfAborted();
    const { sftp } = this.#requireSession(location);
    const target = normalizePosixPath(location.path);
    const attrs = await new Promise((resolve, reject) => {
      sftp.lstat(target, (err, st) => (err ? reject(err) : resolve(st)));
    });
    const name = posix.basename(target) || '/';
    const mode = attrs.mode ?? 0;
    const kind = sftpModeKind(mode);
    return {
      name,
      path: target,
      kind,
      size: Number(attrs.size ?? 0),
      mtimeMs: Number(attrs.mtime ?? 0) * 1000,
      mode,
      isHidden: name.startsWith('.'),
      isExecutable: kind === 'file' && Boolean(mode & 0o111),
      isReadOnly: (mode & 0o222) === 0,
    };
  }

  async openReadStream(location, { start, endExclusive } = {}) {
    const session = this.#requireSession(location);
    const target = normalizePosixPath(location.path);
    const opts = {};
    if (start !== undefined) opts.start = start;
    if (endExclusive !== undefined) opts.end = Math.max(start ?? 0, endExclusive - 1);
    const stream = session.sftp.createReadStream(target, opts);
    const startedAt = Date.now();
    let bytes = 0;
    stream.on('data', chunk => { bytes += chunk.length; });
    stream.on('end', () => {
      const elapsed = Date.now() - startedAt;
      if (bytes > 0 && elapsed > 0) this.recordTransferStats(location.rootId, bytes, elapsed);
    });
    return stream;
  }

  async openWriteStream(location, { mode } = {}) {
    const { sftp } = this.#requireSession(location);
    const target = normalizePosixPath(location.path);
    return sftp.createWriteStream(target, mode ? { mode } : undefined);
  }

  async mkdir(location) {
    const { sftp } = this.#requireSession(location);
    const target = normalizePosixPath(location.path);
    await new Promise((resolve, reject) => sftp.mkdir(target, err => (err ? reject(err) : resolve())));
  }

  async remove(location, { recursive = false } = {}) {
    const { sftp } = this.#requireSession(location);
    const target = normalizePosixPath(location.path);
    if (target === '/') throw new VfsError('EPERM', '원격 루트는 삭제할 수 없습니다.');
    const info = await this.stat(location);
    if (info.kind === 'directory') {
      if (recursive) {
        const listing = await this.list(location);
        for (const child of listing.entries) {
          await this.remove({ ...location, path: child.path }, { recursive: true });
        }
      }
      await new Promise((resolve, reject) => sftp.rmdir(target, err => (err ? reject(err) : resolve())));
    } else {
      await new Promise((resolve, reject) => sftp.unlink(target, err => (err ? reject(err) : resolve())));
    }
  }

  async rename(from, to) {
    const { sftp } = this.#requireSession(from);
    await new Promise((resolve, reject) => {
      sftp.rename(normalizePosixPath(from.path), normalizePosixPath(to.path), err => (err ? reject(err) : resolve()));
    });
  }

  async setAttributes(location, { mode, readOnly } = {}) {
    const { sftp } = this.#requireSession(location);
    const target = normalizePosixPath(location.path);
    let perms = mode;
    if (perms === undefined && readOnly !== undefined) {
      const current = await this.stat(location);
      perms = current.mode & 0o7777;
      if (readOnly) perms &= ~0o222;
      else perms |= 0o200;
    }
    if (perms === undefined) return;
    await new Promise((resolve, reject) => sftp.chmod(target, perms, err => (err ? reject(err) : resolve())));
  }

  parent(location) {
    const target = normalizePosixPath(location.path);
    if (target === '/') return null;
    return { ...location, path: posix.dirname(target) };
  }

  join(location, segment) {
    if (!segment || segment === '.' || segment === '..' || segment.includes('/')) {
      throw new VfsError('EINVAL', 'Invalid SFTP segment');
    }
    return { ...location, path: posix.join(normalizePosixPath(location.path), segment) };
  }

  /**
   * Execute a remote SSH command in the given remote directory (Spec 6 D7 / Spec 10).
   */
  async execCommand(rootId, remoteCwd, command, { onStdout, onStderr, signal } = {}) {
    const session = this.#sessions.get(rootId);
    if (!session || !session.connected) {
      throw new VfsError('ENOTCONN', 'SFTP/SSH 연결이 끊어져 있습니다.');
    }
    const escapedCwd = `'${String(remoteCwd || '/').replace(/'/g, `'\\''`)}'`;
    const fullCmd = `cd ${escapedCwd} && ${command}`;
    return new Promise((resolve, reject) => {
      session.client.exec(fullCmd, (err, channel) => {
        if (err) return reject(err);
        let output = '';
        const onAbort = () => { try { channel.close(); } catch {} };
        signal?.addEventListener('abort', onAbort, { once: true });
        channel.on('data', chunk => {
          const text = chunk.toString('utf8');
          output += text;
          onStdout?.(text);
        });
        channel.stderr.on('data', chunk => {
          const text = chunk.toString('utf8');
          output += text;
          onStderr?.(text);
        });
        channel.on('close', exitCode => {
          signal?.removeEventListener('abort', onAbort);
          resolve({ exitCode: exitCode ?? 0, output });
        });
      });
    });
  }
}
