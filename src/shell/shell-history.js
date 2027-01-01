import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_MAX_ENTRIES = 500;

function getEnvCaseInsensitive(env, name) {
  if (!env) return undefined;
  const key = Object.keys(env).find(k => k.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : env[key];
}

/**
 * Decode Zsh metafied bytes (0x83 followed by byte XOR 0x20) into a clean UTF-8 string.
 */
export function decodeZshMetafy(buffer) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const out = [];
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x83 && i + 1 < bytes.length) {
      out.push(bytes[i + 1] ^ 0x20);
      i++;
    } else {
      out.push(bytes[i]);
    }
  }
  return Buffer.from(out).toString('utf8');
}

/**
 * Resolve the shell history backend and file path for the detected shell.
 * Returns `{ kind: 'cmd', filePath: null }` for Windows cmd.exe (no persistent file history).
 */
export function resolveShellHistoryInfo({
  shell,
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
} = {}) {
  const dialect = shell?.dialect ?? (platform === 'win32' ? 'powershell' : 'posix');
  if (dialect === 'cmd') {
    return { kind: 'cmd', filePath: null };
  }

  if (dialect === 'powershell') {
    if (platform === 'win32') {
      const appData = getEnvCaseInsensitive(env, 'APPDATA') || path.win32.join(homeDir, 'AppData', 'Roaming');
      return {
        kind: 'powershell',
        filePath: path.win32.join(appData, 'Microsoft', 'Windows', 'PowerShell', 'PSReadLine', 'ConsoleHost_history.txt'),
      };
    }
    const xdgData = env?.XDG_DATA_HOME || path.posix.join(homeDir, '.local', 'share');
    return {
      kind: 'powershell',
      filePath: path.posix.join(xdgData, 'powershell', 'PSReadLine', 'ConsoleHost_history.txt'),
    };
  }

  const exeName = path.basename(shell?.executable || env?.SHELL || 'bash').toLowerCase();
  const histFile = env?.HISTFILE;

  if (exeName.includes('zsh')) {
    return {
      kind: 'zsh',
      filePath: histFile || path.join(homeDir, '.zsh_history'),
    };
  }
  if (exeName.includes('fish')) {
    const xdgData = env?.XDG_DATA_HOME || path.join(homeDir, '.local', 'share');
    return {
      kind: 'fish',
      filePath: path.join(xdgData, 'fish', 'fish_history'),
    };
  }
  return {
    kind: 'bash',
    filePath: histFile || path.join(homeDir, '.bash_history'),
  };
}

/**
 * Parse raw shell history file content into a most-recent-first, deduplicated list of commands.
 */
export function parseShellHistory(raw, kind, { maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
  if (!raw || (typeof raw === 'string' && !raw.length) || (Buffer.isBuffer(raw) && !raw.length)) {
    return [];
  }

  const text = kind === 'zsh'
    ? decodeZshMetafy(raw)
    : (Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw));
  const lines = text.split(/\r?\n/);
  const commands = [];

  if (kind === 'powershell') {
    let acc = '';
    for (const line of lines) {
      if (line.endsWith('`')) {
        acc += `${line.slice(0, -1)}\n`;
      } else {
        const full = acc ? `${acc}${line}` : line;
        acc = '';
        const trimmed = full.trim();
        if (trimmed) commands.push(trimmed);
      }
    }
    if (acc.trim()) commands.push(acc.trim());
  } else if (kind === 'zsh') {
    let acc = '';
    for (const line of lines) {
      if (acc) {
        if (line.endsWith('\\')) {
          acc += `${line.slice(0, -1)}\n`;
        } else {
          const full = `${acc}${line}`.trim();
          acc = '';
          if (full) commands.push(full);
        }
        continue;
      }
      const extMatch = /^:\s*\d+:\d+;(.*)$/.exec(line);
      const body = extMatch ? extMatch[1] : line;
      if (body.endsWith('\\')) {
        acc = `${body.slice(0, -1)}\n`;
      } else {
        const trimmed = body.trim();
        if (trimmed) commands.push(trimmed);
      }
    }
    if (acc.trim()) commands.push(acc.trim());
  } else if (kind === 'fish') {
    for (const line of lines) {
      if (line.startsWith('- cmd: ')) {
        const cmd = line.slice(7).replace(/\\n/g, '\n').replace(/\\\\/g, '\\').trim();
        if (cmd) commands.push(cmd);
      }
    }
  } else {
    // bash / sh
    for (const line of lines) {
      if (/^#\d+$/.test(line.trim())) continue;
      const trimmed = line.trim();
      if (trimmed) commands.push(trimmed);
    }
  }

  // Deduplicate keeping the most recent occurrence first
  const seen = new Set();
  const recent = [];
  for (let i = commands.length - 1; i >= 0 && recent.length < maxEntries; i--) {
    const cmd = commands[i];
    if (seen.has(cmd)) continue;
    seen.add(cmd);
    recent.push(cmd);
  }
  return recent;
}

/**
 * Read shell history from the native shell history file.
 * Returns `null` when the shell has no persistent history file (e.g. Windows cmd.exe).
 */
export async function readShellHistory({
  shell,
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
  maxEntries = DEFAULT_MAX_ENTRIES,
} = {}) {
  const info = resolveShellHistoryInfo({ shell, env, platform, homeDir });
  if (!info.filePath) return null;
  try {
    const raw = await fs.readFile(info.filePath);
    return parseShellHistory(raw, info.kind, { maxEntries });
  } catch {
    return [];
  }
}

/**
 * Append a command to the native shell history file without overwriting existing content.
 * Returns `false` when skipped (cmd.exe, empty, or leading-space secret command).
 */
export async function appendShellHistory(command, {
  shell,
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
} = {}) {
  if (typeof command !== 'string' || !command.trim()) return false;
  if (/^\s/.test(command)) return false; // Honor ignorespace convention for sensitive commands

  const info = resolveShellHistoryInfo({ shell, env, platform, homeDir });
  if (!info.filePath) return false;

  const clean = command.trimEnd();
  let payload;
  if (info.kind === 'powershell') {
    const eol = platform === 'win32' ? '\r\n' : '\n';
    payload = `${clean.replace(/\r?\n/g, `\`${eol}`)}${eol}`;
  } else if (info.kind === 'zsh') {
    const ts = Math.floor(Date.now() / 1000);
    payload = `: ${ts}:0;${clean.replace(/\r?\n/g, '\\\n')}\n`;
  } else if (info.kind === 'fish') {
    const ts = Math.floor(Date.now() / 1000);
    const escaped = clean.replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n');
    payload = `- cmd: ${escaped}\n  when: ${ts}\n`;
  } else {
    payload = `${clean.replace(/\r?\n/g, ' ')}\n`;
  }

  try {
    await fs.mkdir(path.dirname(info.filePath), { recursive: true });
    await fs.appendFile(info.filePath, payload, 'utf8');
    return true;
  } catch {
    return false;
  }
}
