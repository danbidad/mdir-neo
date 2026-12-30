import {statSync} from 'node:fs';
import {posix, win32} from 'node:path';

const defaultPathExt = '.COM;.EXE;.BAT;.CMD';

function getWindowsEnv(env, name) {
  const key = Object.keys(env).find(key => key.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : env[key];
}

function findWindowsShell(env) {
  const directories = (getWindowsEnv(env, 'PATH') ?? '').split(';')
    .map(directory => directory.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);
  const systemRoot = getWindowsEnv(env, 'SystemRoot');
  if (systemRoot) {
    directories.push(win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0'));
  }

  for (const name of ['powershell.exe', 'pwsh.exe', 'cmd.exe']) {
    const directory = directories.find(directory =>
      statSync(win32.join(directory, name), {throwIfNoEntry: false})?.isFile()
    );
    if (directory) return win32.join(directory, name);
  }
  return getWindowsEnv(env, 'ComSpec') || 'powershell.exe';
}

export function detectShell({platform = process.platform, env = process.env} = {}) {
  if (platform !== 'win32') {
    return {
      executable: env.SHELL || '/bin/sh',
      dialect: 'posix',
      commandArgs: command => ['-c', command],
      interactiveArgs: [],
    };
  }

  const executable = getWindowsEnv(env, 'MDIR_SHELL') || findWindowsShell(env);
  if (/^cmd(?:\.exe)?$/i.test(win32.basename(executable))) {
    return {
      executable,
      dialect: 'cmd',
      commandArgs: command => ['/d', '/v:off', '/s', '/c', command],
      interactiveArgs: ['/d'],
    };
  }
  return {
    executable,
    dialect: 'powershell',
    commandArgs: command => ['-NoLogo', '-NoProfile', '-Command', command],
    interactiveArgs: ['-NoLogo'],
  };
}

export function isInteractiveCommand(command, interactiveCommands = []) {
  const match = /^\s*(?:"([^"]+)"|'([^']+)'|([^\s"']+))/.exec(command);
  if (!match) return false;
  const executable = win32.parse(match[1] ?? match[2] ?? match[3]).name.toLowerCase();
  return interactiveCommands.includes(executable);
}

export function isExecutableEntry(entry, {platform = process.platform, env = process.env} = {}) {
  if (platform !== 'win32') return Boolean(entry.isExecutable);
  const extension = win32.extname(entry.name).toLowerCase();
  const executableExtensions = (getWindowsEnv(env, 'PATHEXT') || defaultPathExt)
    .toLowerCase().split(';').map(value => value.trim()).filter(Boolean);
  return extension === '.ps1' || executableExtensions.includes(extension);
}

export function resolveEntryExecution(entry, {
  associations = {},
  platform = process.platform,
  env = process.env,
} = {}) {
  const {extname} = platform === 'win32' ? win32 : posix;
  const extension = extname(entry.name).toLowerCase();
  if (Object.hasOwn(associations, extension)) {
    return {kind: 'association', template: associations[extension]};
  }
  const kind = isExecutableEntry(entry, {platform, env}) ? 'executable' : 'default-app';
  return {kind, path: entry.path};
}

export function buildDefaultOpenCommand(filePath, {platform = process.platform} = {}) {
  if (platform === 'win32') {
    return {command: 'cmd.exe', args: ['/d', '/c', 'start', '""', filePath]};
  }
  return {command: platform === 'darwin' ? 'open' : 'xdg-open', args: [filePath]};
}
