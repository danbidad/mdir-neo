import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { escapeShellArg } from '../core/shell-escape.js';

const DEFAULT_WIN_PATHEXT = '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC;.PS1';

const SHELL_BUILTINS = {
  powershell: [
    'cd', 'dir', 'ls', 'cat', 'cp', 'mv', 'rm', 'mkdir', 'rmdir', 'pwd', 'echo', 'cls', 'clear',
    'exit', 'history', 'ps', 'kill', 'where', 'which', 'set', 'alias', 'type', 'pushd', 'popd',
    'Get-ChildItem', 'Set-Location', 'Get-Content', 'Set-Content', 'Select-String',
    'Get-Process', 'Stop-Process', 'Get-Item', 'New-Item', 'Remove-Item', 'Copy-Item', 'Move-Item',
    'Test-Path', 'Get-Command', 'Get-Help', 'Write-Output', 'Measure-Object', 'Sort-Object',
  ],
  cmd: [
    'assoc', 'break', 'call', 'cd', 'chdir', 'cls', 'color', 'copy', 'date', 'del', 'dir', 'echo',
    'endlocal', 'erase', 'exit', 'for', 'ftype', 'goto', 'if', 'md', 'mkdir', 'mklink', 'move',
    'path', 'pause', 'popd', 'prompt', 'pushd', 'rd', 'rem', 'ren', 'rename', 'rmdir', 'set',
    'setlocal', 'shift', 'start', 'time', 'title', 'type', 'ver', 'verify', 'vol',
  ],
  posix: [
    'alias', 'bg', 'break', 'cd', 'command', 'continue', 'echo', 'eval', 'exec', 'exit', 'export',
    'fg', 'hash', 'history', 'jobs', 'kill', 'local', 'printf', 'pwd', 'read', 'return', 'set',
    'shift', 'source', 'test', 'time', 'trap', 'type', 'ulimit', 'umask', 'unalias', 'unset',
    'wait', 'which',
  ],
};

const EXEC_CACHE_TTL_MS = 15_000;
let execCache = { key: '', expiresAt: 0, items: [] };

export function clearExecutableCache() {
  execCache = { key: '', expiresAt: 0, items: [] };
}

/**
 * Parse the token immediately preceding `cursorOffset` in a command line
 * and determine whether completion is in `command` position or `path` position.
 */
export function parseCompletionContext(text, cursorOffset = text.length, {
  platform = process.platform,
  dialect = 'posix',
} = {}) {
  const src = String(text ?? '');
  const end = Math.max(0, Math.min(cursorOffset, src.length));
  const before = src.slice(0, end);

  // Tokenize `before` into command segments separated by ; | && || & \n (
  let segmentTokens = [];
  let i = 0;
  let curStart = -1;
  let curQuote = null;
  let curValue = '';

  const flushToken = () => {
    if (curStart >= 0) {
      segmentTokens.push({ start: curStart, value: curValue, quote: curQuote });
      curStart = -1;
      curQuote = null;
      curValue = '';
    }
  };

  while (i < before.length) {
    const ch = before[i];
    if (curQuote) {
      if (ch === curQuote) {
        curQuote = null;
      } else if (ch === '\\' && curQuote === '"' && dialect === 'posix' && i + 1 < before.length) {
        curValue += before[i + 1];
        i += 2;
        continue;
      } else {
        curValue += ch;
      }
      i++;
      continue;
    }

    if (ch === '\n' || ch === ';' || ch === '|' || ch === '(') {
      flushToken();
      segmentTokens = [];
      i++;
      continue;
    }
    if (ch === '&') {
      if (before[i + 1] === '&') {
        flushToken();
        segmentTokens = [];
        i += 2;
        continue;
      }
      // PowerShell call operator `& cmd` starts a command segment if at start of segment
      flushToken();
      segmentTokens = [];
      i++;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      flushToken();
      i++;
      continue;
    }

    if (curStart < 0) curStart = i;
    if (ch === '"' || ch === "'") {
      curQuote = ch;
      i++;
      continue;
    }
    if (ch === '\\' && dialect === 'posix' && i + 1 < before.length) {
      curValue += before[i + 1];
      i += 2;
      continue;
    }
    curValue += ch;
    i++;
  }

  const tokenStart = curStart >= 0 ? curStart : end;
  const rawToken = before.slice(tokenStart, end);
  const value = curStart >= 0 ? curValue : '';
  const hasPathSep = value.includes('/') || value.includes('\\') || (platform === 'win32' && /^[A-Za-z]:/.test(value));
  const isCommandPosition = segmentTokens.length === 0 && !hasPathSep;

  if (isCommandPosition) {
    return {
      mode: 'command',
      tokenStart,
      tokenEnd: end,
      rawToken,
      quote: curQuote,
      value,
      dirPart: '',
      prefix: value,
    };
  }

  const lastSlash = Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\'));
  let dirPart = '';
  let prefix = value;
  if (lastSlash >= 0) {
    dirPart = value.slice(0, lastSlash + 1);
    prefix = value.slice(lastSlash + 1);
  } else if (platform === 'win32' && /^[A-Za-z]:/.test(value)) {
    dirPart = value.slice(0, 2);
    prefix = value.slice(2);
  }

  return {
    mode: 'path',
    tokenStart,
    tokenEnd: end,
    rawToken,
    quote: curQuote,
    value,
    dirPart,
    prefix,
  };
}

/**
 * Full-search executable commands across PATH (plus shell built-ins), similar to Linux `compgen -c`.
 */
export async function listPathExecutables({
  env = process.env,
  platform = process.platform,
  dialect = 'posix',
  bypassCache = false,
} = {}) {
  const pathStr = env.PATH ?? env.Path ?? '';
  const pathExtStr = platform === 'win32' ? (env.PATHEXT ?? env.PathExt ?? DEFAULT_WIN_PATHEXT) : '';
  const cacheKey = `${platform}|${dialect}|${pathStr}|${pathExtStr}`;

  if (!bypassCache && execCache.key === cacheKey && Date.now() < execCache.expiresAt) {
    return execCache.items;
  }

  const sep = platform === 'win32' ? ';' : ':';
  const dirs = [...new Set(pathStr.split(sep).map(d => d.trim()).filter(Boolean))];
  const seen = new Map(); // lowerKey (win32) or exactKey (posix) -> item

  const addItem = (name, detail) => {
    if (!name) return;
    const key = platform === 'win32' ? name.toLowerCase() : name;
    if (!seen.has(key)) {
      seen.set(key, { value: name, label: name, kind: 'command', detail });
    }
  };

  if (platform === 'win32') {
    const extList = pathExtStr
      .split(';')
      .map(e => e.trim().toLowerCase())
      .filter(Boolean);
    const extSet = new Set(extList);
    if (dialect === 'powershell') extSet.add('.ps1');

    const dirResults = await Promise.all(dirs.map(async dir => {
      try {
        const entries = await fs.readdir(dir, { withFileTypes: true });
        const found = [];
        for (const entry of entries) {
          if (entry.isDirectory()) continue;
          const ext = path.extname(entry.name).toLowerCase();
          if (!ext || !extSet.has(ext)) continue;
          const stem = entry.name.slice(0, -ext.length);
          if (stem) found.push({ stem, ext });
        }
        return found;
      } catch {
        return [];
      }
    }));

    for (const list of dirResults) {
      for (const { stem, ext } of list) {
        addItem(stem, ext);
      }
    }
  } else {
    const dirResults = await Promise.all(dirs.map(async dir => {
      try {
        const entries = await fs.readdir(dir, { withFileTypes: true });
        const checks = await Promise.all(entries.map(async entry => {
          if (entry.isDirectory()) return null;
          const full = path.join(dir, entry.name);
          try {
            const st = await fs.stat(full);
            if (!st.isDirectory() && (st.mode & 0o111)) return entry.name;
          } catch {
            return null;
          }
          return null;
        }));
        return checks.filter(Boolean);
      } catch {
        return [];
      }
    }));

    for (const list of dirResults) {
      for (const name of list) {
        addItem(name, 'cmd');
      }
    }
  }

  const builtins = SHELL_BUILTINS[dialect] ?? SHELL_BUILTINS.posix;
  for (const b of builtins) {
    addItem(b, 'builtin');
  }

  const items = [...seen.values()].sort((a, b) =>
    a.value.localeCompare(b.value, undefined, { sensitivity: 'base' }));

  execCache = { key: cacheKey, expiresAt: Date.now() + EXEC_CACHE_TTL_MS, items };
  return items;
}

/**
 * List file/directory completion candidates for a given `dirPart` relative to `cwd`.
 */
export async function listPathCandidates(dirPart = '', {
  cwd = process.cwd(),
  platform = process.platform,
  dialect = 'posix',
  homeDir = os.homedir(),
  remoteListFn = null,
} = {}) {
  const isWinLocal = platform === 'win32' && dialect !== 'posix' && !remoteListFn;
  const displaySep = dirPart.includes('/') ? '/' : (dirPart.includes('\\') ? '\\' : (isWinLocal ? '\\' : '/'));

  let targetDir = cwd;
  if (dirPart) {
    let expanded = dirPart;
    if (expanded.startsWith('~/') || expanded.startsWith('~\\')) {
      expanded = path.join(homeDir, expanded.slice(2));
    }
    if (remoteListFn) {
      targetDir = expanded.startsWith('/') ? path.posix.resolve(expanded) : path.posix.resolve(cwd || '/', expanded);
    } else {
      targetDir = path.resolve(cwd, expanded);
    }
  }

  let rawEntries = [];
  if (remoteListFn) {
    try {
      rawEntries = (await remoteListFn(targetDir)) ?? [];
    } catch {
      return [];
    }
  } else {
    try {
      const dirents = await fs.readdir(targetDir, { withFileTypes: true });
      rawEntries = dirents.map(d => ({
        name: d.name,
        isDir: d.isDirectory(),
      }));
    } catch {
      return [];
    }
  }

  return rawEntries
    .filter(e => e?.name && e.name !== '.' && e.name !== '..')
    .map(e => ({
      value: e.name,
      label: e.isDir ? `${e.name}${displaySep}` : e.name,
      isDir: Boolean(e.isDir),
      kind: e.isDir ? 'dir' : 'file',
      detail: e.isDir ? '<DIR>' : '',
    }))
    .sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.value.localeCompare(b.value, undefined, { sensitivity: 'base' });
    });
}

/**
 * Filter completion candidates by query: prefix matches first, then substring matches.
 */
export function filterCompletionCandidates(items, query = '', { caseInsensitive = true } = {}) {
  const q = String(query ?? '');
  if (!q) return [...items];
  const needle = caseInsensitive ? q.toLowerCase() : q;
  const prefixMatches = [];
  const containsMatches = [];
  for (const item of items) {
    const hay = caseInsensitive ? item.value.toLowerCase() : item.value;
    if (hay.startsWith(needle)) {
      prefixMatches.push(item);
    } else if (hay.includes(needle)) {
      containsMatches.push(item);
    }
  }
  return [...prefixMatches, ...containsMatches];
}

/**
 * Compute longest common prefix across candidate strings.
 */
export function longestCommonPrefix(values, { caseInsensitive = false } = {}) {
  if (!values?.length) return '';
  let prefix = String(values[0]);
  for (let i = 1; i < values.length; i++) {
    const next = String(values[i]);
    let j = 0;
    const max = Math.min(prefix.length, next.length);
    while (j < max) {
      const a = caseInsensitive ? prefix[j].toLowerCase() : prefix[j];
      const b = caseInsensitive ? next[j].toLowerCase() : next[j];
      if (a !== b) break;
      j++;
    }
    prefix = prefix.slice(0, j);
    if (!prefix) break;
  }
  return prefix;
}

/**
 * Format a selected completion candidate into the shell-safe replacement text for the command line.
 */
export function formatCompletedToken(item, context, {
  dialect = 'posix',
  platform = process.platform,
} = {}) {
  if (!item) return '';
  if (context.mode === 'command') {
    const escaped = escapeShellArg(item.value, dialect);
    return `${escaped} `;
  }
  const isWinLocal = platform === 'win32' && dialect !== 'posix';
  const sep = context.dirPart.includes('/') ? '/' : (context.dirPart.includes('\\') ? '\\' : (isWinLocal ? '\\' : '/'));
  const combined = `${context.dirPart}${item.value}${item.isDir ? sep : ''}`;
  const escaped = escapeShellArg(combined, dialect);
  return item.isDir ? escaped : `${escaped} `;
}
