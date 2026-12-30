import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

function expandTilde(filePath, home = os.homedir()) {
  if (!filePath) return '';
  if (filePath === '~') return home;
  if (filePath.startsWith('~/') || filePath.startsWith('~\\')) {
    return path.join(home, filePath.slice(2));
  }
  return filePath;
}

/**
 * Parse ~/.ssh/config text into SFTP host entries (skipping wildcard-only Host blocks).
 */
export function parseSshConfigText(content, { home = os.homedir() } = {}) {
  const hosts = [];
  let current = null;

  const flush = () => {
    if (!current) return;
    for (const alias of current.aliases) {
      if (!alias || /[*?!]/.test(alias)) continue;
      hosts.push({
        source: 'ssh_config',
        name: alias,
        host: current.hostName || alias,
        port: current.port || 22,
        username: current.user || '',
        privateKey: current.identityFile ? expandTilde(current.identityFile, home) : '',
      });
    }
  };

  for (const rawLine of String(content ?? '').split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const match = /^([A-Za-z]+)(?:\s*=\s*|\s+)(.+)$/.exec(line);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const val = match[2].trim().replace(/^"(.*)"$/, '$1');

    if (key === 'host') {
      flush();
      current = { aliases: val.split(/\s+/), hostName: '', user: '', port: 22, identityFile: '' };
    } else if (current) {
      if (key === 'hostname') current.hostName = val;
      else if (key === 'user') current.user = val;
      else if (key === 'port') {
        const p = Number(val);
        if (Number.isInteger(p) && p > 0 && p <= 65535) current.port = p;
      } else if (key === 'identityfile' && !current.identityFile) {
        current.identityFile = val;
      }
    }
  }
  flush();
  return hosts;
}

export async function loadSshConfigHosts({ home = os.homedir() } = {}) {
  const configPath = path.join(home, '.ssh', 'config');
  try {
    const content = await fs.readFile(configPath, 'utf8');
    return parseSshConfigText(content, { home });
  } catch {
    return [];
  }
}

/**
 * Parse direct SFTP input string: `[sftp://][user@]host[:port][/initial/path]`
 */
export function parseDirectSftpTarget(input) {
  const raw = String(input ?? '').trim().replace(/^sftp:\/\//i, '');
  if (!raw) return null;
  let user = '';
  let rest = raw;
  const atIdx = rest.indexOf('@');
  if (atIdx >= 0) {
    user = rest.slice(0, atIdx);
    rest = rest.slice(atIdx + 1);
  }
  let initialPath = '';
  const slashIdx = rest.indexOf('/');
  if (slashIdx >= 0) {
    initialPath = rest.slice(slashIdx);
    rest = rest.slice(0, slashIdx);
  }
  let host = rest;
  let port = 22;
  const colonIdx = rest.lastIndexOf(':');
  if (colonIdx > 0 && /^\d+$/.test(rest.slice(colonIdx + 1))) {
    const parsedPort = Number(rest.slice(colonIdx + 1));
    if (parsedPort > 0 && parsedPort <= 65535) {
      port = parsedPort;
      host = rest.slice(0, colonIdx);
    }
  }
  if (!host) return null;
  return {
    source: 'direct',
    name: user ? `${user}@${host}` : host,
    host,
    port,
    username: user,
    privateKey: '',
    initialPath,
  };
}

/**
 * Compute SHA256 SSH host key fingerprint for known_hosts verification.
 */
export function formatHostKeyFingerprint(keyBuffer) {
  const digest = createHash('sha256').update(keyBuffer).digest('base64').replace(/=+$/, '');
  return `SHA256:${digest}`;
}

export async function checkKnownHost(host, port, keyBuffer, { home = os.homedir() } = {}) {
  const knownPath = path.join(home, '.ssh', 'known_hosts');
  const hostToken = port === 22 ? host : `[${host}]:${port}`;
  const keyBase64 = Buffer.from(keyBuffer).toString('base64');
  try {
    const content = await fs.readFile(knownPath, 'utf8');
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const parts = trimmed.split(/\s+/);
      if (parts.length < 3) continue;
      const hosts = parts[0].split(',');
      if (hosts.includes(hostToken) || hosts.includes(host)) {
        if (parts[2] === keyBase64) return { status: 'trusted' };
        return { status: 'mismatch', fingerprint: formatHostKeyFingerprint(keyBuffer) };
      }
    }
  } catch {
    // known_hosts missing
  }
  return { status: 'unknown', fingerprint: formatHostKeyFingerprint(keyBuffer) };
}

export async function recordKnownHost(host, port, keyType, keyBuffer, { home = os.homedir() } = {}) {
  const sshDir = path.join(home, '.ssh');
  const knownPath = path.join(sshDir, 'known_hosts');
  const hostToken = port === 22 ? host : `[${host}]:${port}`;
  const line = `${hostToken} ${keyType} ${Buffer.from(keyBuffer).toString('base64')}\n`;
  await fs.mkdir(sshDir, { recursive: true, mode: 0o700 });
  await fs.appendFile(knownPath, line, { encoding: 'utf8', mode: 0o600 });
}
