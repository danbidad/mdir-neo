import {spawn} from 'node:child_process';
import {detectShell, buildDefaultOpenCommand} from './platform.js';

const captureLimit = 128 * 1024;

function createOutputCapture() {
  const buffer = Buffer.allocUnsafe(captureLimit);
  let offset = 0;
  let size = 0;
  let truncated = false;

  return {
    append(chunk) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      truncated ||= size + bytes.length > captureLimit;
      const tail = bytes.subarray(Math.max(0, bytes.length - captureLimit));
      const firstLength = Math.min(tail.length, captureLimit - offset);
      tail.copy(buffer, offset, 0, firstLength);
      tail.copy(buffer, 0, firstLength);
      offset = (offset + tail.length) % captureLimit;
      size = Math.min(size + tail.length, captureLimit);
    },
    result() {
      const bytes = size < captureLimit
        ? buffer.subarray(0, size)
        : Buffer.concat([buffer.subarray(offset), buffer.subarray(0, offset)]);
      return {output: bytes.toString('utf8'), truncated};
    },
  };
}

async function protectFromSigint(run) {
  const ignoreSigint = () => {};
  process.on('SIGINT', ignoreSigint);
  try {
    return await run();
  } finally {
    process.removeListener('SIGINT', ignoreSigint);
  }
}

async function waitForKey(stdin) {
  if (stdin.destroyed || stdin.readableEnded) return;
  const wasFlowing = stdin.readableFlowing;
  const restoreRawMode = stdin.isTTY && !stdin.isRaw && typeof stdin.setRawMode === 'function';

  if (restoreRawMode) stdin.setRawMode(true);
  try {
    await new Promise((resolve, reject) => {
      const finish = error => {
        stdin.removeListener('data', onData);
        stdin.removeListener('end', finish);
        stdin.removeListener('close', finish);
        stdin.removeListener('error', finish);
        if (!wasFlowing) stdin.pause();
        if (error) reject(error);
        else resolve();
      };
      const onData = () => finish();

      stdin.once('data', onData);
      stdin.once('end', finish);
      stdin.once('close', finish);
      stdin.once('error', finish);
      stdin.resume();
    });
  } finally {
    if (restoreRawMode) {
      // Node stops the native stdin read on the next tick after pause(). On
      // Windows, switching to cooked mode sooner can start a line read.
      if (!wasFlowing) await new Promise(resolve => process.nextTick(resolve));
      stdin.setRawMode(false);
    }
  }
}

export async function runShellCommand({
  command,
  cwd,
  env = process.env,
  shell = detectShell({env}),
  capture = true,
  pauseAfter = false,
  stdout = process.stdout,
  stderr = process.stderr,
  stdin = process.stdin,
  spawnImpl = spawn,
}) {
  const startedAt = Date.now();
  const captured = capture ? createOutputCapture() : undefined;
  let outcome;
  stdout.write(`$ ${command}\n`);
  try {
    outcome = await protectFromSigint(() => new Promise((resolve, reject) => {
      const options = {cwd, env, stdio: capture ? ['inherit', 'pipe', 'pipe'] : 'inherit'};
      const args = shell.commandArgs(command);
      if (shell.dialect === 'cmd' && process.platform === 'win32') {
        options.windowsVerbatimArguments = true;
        // cmd /s removes the surrounding quotes before parsing the command.
        args[args.length - 1] = `"${args.at(-1)}"`;
      }

      const child = spawnImpl(shell.executable, args, options);
      child.once('error', reject);
      child.once('close', (exitCode, signal) => resolve({exitCode, signal}));
      if (captured) {
        child.stdout?.on('data', chunk => {
          captured.append(chunk);
          stdout.write(chunk);
        });
        child.stderr?.on('data', chunk => {
          captured.append(chunk);
          stderr.write(chunk);
        });
      }
    }));
  } catch (error) {
    outcome = {exitCode: null, signal: null, error};
  }
  const finishedAt = Date.now();

  if (pauseAfter) {
    stdout.write('계속하려면 아무 키나 누르세요...');
    await waitForKey(stdin);
  }

  return {
    command,
    cwd,
    ...outcome,
    ...(captured?.result() ?? {output: '', truncated: false}),
    mode: capture ? 'capture' : 'inherit',
    startedAt,
    finishedAt,
  };
}

export function runInteractiveSubshell({
  cwd,
  env = process.env,
  shell = detectShell({env}),
  spawnImpl = spawn,
} = {}) {
  return protectFromSigint(() => new Promise((resolve, reject) => {
    const child = spawnImpl(shell.executable, shell.interactiveArgs, {
      cwd,
      env: {...env, MDIR_SUBSHELL: '1'},
      stdio: 'inherit',
    });
    child.once('error', reject);
    child.once('exit', resolve);
  }));
}

export async function openWithDefaultApp(filePath, {
  platform = process.platform,
  spawnImpl = spawn,
} = {}) {
  try {
    const {command, args} = buildDefaultOpenCommand(filePath, {platform});
    const options = {detached: true, stdio: 'ignore'};
    if (platform === 'win32') {
      if (/["\r\n]/.test(filePath)) throw new Error('Invalid Windows file path');
      // Expand the path once inside quotes so percent signs remain literal.
      args.splice(1, 0, '/v:off');
      args[args.length - 1] = '"%MDIR_OPEN_FILE%"';
      options.windowsVerbatimArguments = true;
      options.env = Object.fromEntries(Object.entries(process.env)
        .filter(([key]) => key.toUpperCase() !== 'MDIR_OPEN_FILE'));
      options.env.MDIR_OPEN_FILE = filePath;
    }

    await new Promise((resolve, reject) => {
      const child = spawnImpl(command, args, options);
      child.once('error', reject);
      child.once('spawn', () => {
        child.unref();
        resolve();
      });
    });
    return {ok: true};
  } catch (error) {
    return {ok: false, error};
  }
}
