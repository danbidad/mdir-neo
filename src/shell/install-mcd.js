import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { renderShellInit } from './shell-init.js';

export const BLOCK_START = '# >>> mdir-neo shell >>>';
export const BLOCK_END = '# <<< mdir-neo shell <<<';
export const LEGACY_BLOCK_START = '# >>> mdir-neo mcd >>>';
export const LEGACY_BLOCK_END = '# <<< mdir-neo mcd <<<';
export const CMD_MARKER = ':: mdir-neo mcd';

export function renderShellBlock(shell) {
  const script = renderShellInit(shell).trimEnd();
  return `${BLOCK_START}\n${script}\n${BLOCK_END}\n`;
}

export function renderCmdMcdScript() {
  return [
    '@echo off',
    CMD_MARKER,
    'setlocal',
    'set "MDIR_CWD=%TEMP%\\mdir_cwd_%RANDOM%_%RANDOM%.tmp"',
    'call mm --mcd-only --print-cwd-file "%MDIR_CWD%" %*',
    'set "MDIR_EXIT=%ERRORLEVEL%"',
    'set "MDIR_TARGET="',
    'if "%MDIR_EXIT%"=="0" if exist "%MDIR_CWD%" (',
    '  set /p MDIR_TARGET=<"%MDIR_CWD%"',
    ')',
    'if exist "%MDIR_CWD%" del "%MDIR_CWD%" >nul 2>&1',
    'if defined MDIR_TARGET (',
    '  endlocal & cd /d "%MDIR_TARGET%"',
    '  exit /b 0',
    ')',
    'endlocal & exit /b %MDIR_EXIT%',
    '',
  ].join('\r\n');
}

export function resolveCmdWrapperPath({ env = process.env } = {}) {
  const npmBin = env.APPDATA ? join(env.APPDATA, 'npm') : join(homedir(), 'AppData', 'Roaming', 'npm');
  return join(npmBin, 'mcd.cmd');
}

export function detectShell({ platform = process.platform, env = process.env } = {}) {
  const shellEnv = (env.SHELL || '').toLowerCase();
  if (shellEnv.endsWith('zsh')) return 'zsh';
  if (shellEnv.endsWith('bash')) return 'bash';
  if (platform === 'win32') {
    return env.PSModulePath?.toLowerCase().includes('powershell\\7') ? 'pwsh' : 'powershell';
  }
  return 'bash';
}

export function resolveProfilePath(shell, { platform = process.platform, env = process.env, home = homedir() } = {}) {
  if (shell === 'pwsh') {
    return platform === 'win32'
      ? join(home, 'Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1')
      : join(home, '.config', 'powershell', 'Microsoft.PowerShell_profile.ps1');
  }
  if (shell === 'powershell') {
    return join(home, 'Documents', 'WindowsPowerShell', 'Microsoft.PowerShell_profile.ps1');
  }
  if (shell === 'zsh') {
    return join(env.ZDOTDIR || home, '.zshrc');
  }
  if (shell === 'bash') {
    if (platform === 'darwin') {
      const bashrc = join(home, '.bashrc');
      const bashProfile = join(home, '.bash_profile');
      if (!existsSync(bashrc) && existsSync(bashProfile)) return bashProfile;
    }
    return join(home, '.bashrc');
  }
  throw new Error(`Unsupported shell: ${shell}. Expected bash, zsh, pwsh, or powershell.`);
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const makeBlockRegex = (start, end) =>
  new RegExp(`\\r?\\n?${escapeRegex(start)}[\\s\\S]*?${escapeRegex(end)}\\r?\\n?`, 'g');

const CURRENT_BLOCK_REGEX = makeBlockRegex(BLOCK_START, BLOCK_END);
const LEGACY_BLOCK_REGEX = makeBlockRegex(LEGACY_BLOCK_START, LEGACY_BLOCK_END);

function stripAllBlocks(existing) {
  let removed = false;
  let content = existing;
  if (content.includes(BLOCK_START) && content.includes(BLOCK_END)) {
    content = content.replace(CURRENT_BLOCK_REGEX, '\n');
    removed = true;
  }
  if (content.includes(LEGACY_BLOCK_START) && content.includes(LEGACY_BLOCK_END)) {
    content = content.replace(LEGACY_BLOCK_REGEX, '\n');
    removed = true;
  }
  if (!removed) return { content: existing, removed: false };
  const cleaned = content.replace(/\n{3,}/g, '\n\n').trimEnd();
  return { content: cleaned.length > 0 ? `${cleaned}\n` : '', removed: true };
}

export function upsertMarkedBlock(existing, block) {
  const normalizedBlock = block.replace(/\r\n/g, '\n');
  const { content: stripped, removed } = stripAllBlocks(existing);
  const base = removed ? stripped : existing;
  if (base.trim().length === 0) return normalizedBlock;
  const sep = base.endsWith('\n') ? '\n' : '\n\n';
  return `${base}${sep}${normalizedBlock}`;
}

export function removeMarkedBlock(existing) {
  return stripAllBlocks(existing);
}

export async function installCmdMcd({ cmdWrapperPath = resolveCmdWrapperPath() } = {}) {
  await mkdir(dirname(cmdWrapperPath), { recursive: true });
  await writeFile(cmdWrapperPath, renderCmdMcdScript(), 'utf8');
  return { cmdWrapperPath };
}

export async function uninstallCmdMcd({ cmdWrapperPath = resolveCmdWrapperPath() } = {}) {
  let existing;
  try {
    existing = await readFile(cmdWrapperPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { cmdWrapperPath, removed: false };
    throw err;
  }
  if (!existing.includes(CMD_MARKER)) {
    return { cmdWrapperPath, removed: false };
  }
  await unlink(cmdWrapperPath);
  return { cmdWrapperPath, removed: true };
}

export async function installShell({
  shell = detectShell(),
  profilePath = null,
  platform = process.platform,
  cmdWrapperPath = null,
} = {}) {
  const targetPath = profilePath ?? resolveProfilePath(shell, { platform });
  let existing = '';
  try {
    existing = await readFile(targetPath, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const next = upsertMarkedBlock(existing, renderShellBlock(shell));
  await mkdir(dirname(targetPath), { recursive: true });
  await writeFile(targetPath, next, 'utf8');

  let installedCmdPath = null;
  if (platform === 'win32' && (!profilePath || cmdWrapperPath)) {
    const res = await installCmdMcd({ cmdWrapperPath: cmdWrapperPath ?? resolveCmdWrapperPath() });
    installedCmdPath = res.cmdWrapperPath;
  }
  return { shell, profilePath: targetPath, cmdWrapperPath: installedCmdPath };
}

export async function uninstallShell({
  shell = detectShell(),
  profilePath = null,
  platform = process.platform,
  cmdWrapperPath = null,
} = {}) {
  const targetPath = profilePath ?? resolveProfilePath(shell, { platform });
  let removed = false;
  try {
    const existing = await readFile(targetPath, 'utf8');
    const res = removeMarkedBlock(existing);
    if (res.removed) {
      await writeFile(targetPath, res.content, 'utf8');
      removed = true;
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  let removedCmdPath = null;
  if (platform === 'win32' && (!profilePath || cmdWrapperPath)) {
    const res = await uninstallCmdMcd({ cmdWrapperPath: cmdWrapperPath ?? resolveCmdWrapperPath() });
    if (res.removed) removedCmdPath = res.cmdWrapperPath;
  }
  return { shell, profilePath: targetPath, removed, cmdWrapperPath: removedCmdPath };
}
