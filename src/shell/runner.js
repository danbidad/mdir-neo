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

const TERMINAL_NOISE_RE = /\x1b\[[IO]|\x1b\[\d+;\d+R|\x1b\[[?>=]?[\d;]*c|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[\d+;\d+;\d+;0;\d+;\d+_|\x1b\[\d+(?::\d+)*;\d+:3u|\x1b\[\?[\d;]*u|\x1b\[\?[\d;]*\$y|\x1b\[[\d;]*[nt]|\x00/g;
const PARTIAL_ESCAPE_RE = /\x1b(?:\][^\x07\x1b]*|\[[?>=]?[\d;:]*)?$/;

function stripTerminalNoise(text) {
  return text.replace(TERMINAL_NOISE_RE, '');
}

async function waitForKey(stdin, { drainMs = (stdin === process.stdin && stdin.isTTY) ? 100 : 0 } = {}) {
  if (stdin.destroyed || stdin.readableEnded) return;
  const wasFlowing = stdin.readableFlowing;
  const canSetRaw = stdin.isTTY && typeof stdin.setRawMode === 'function';
  const restoreRawMode = canSetRaw && !stdin.isRaw;

  if (canSetRaw) {
    stdin.setRawMode(true);
  }
  // Drain any stale JS-buffered bytes left in stdin before waiting for a fresh key.
  if (!wasFlowing && typeof stdin.read === 'function') {
    while (stdin.read() !== null) {}
  }
  try {
    await new Promise((resolve, reject) => {
      let pending = '';
      let escTimer = null;
      let drainTimer = null;
      let armed = drainMs <= 0;

      const finish = (reason, error) => {
        clearTimeout(escTimer);
        clearTimeout(drainTimer);
        stdin.removeListener('data', onData);
        stdin.removeListener('end', onEnd);
        stdin.removeListener('close', onClose);
        stdin.removeListener('error', onError);
        if (!wasFlowing) stdin.pause();
        if (error) reject(error);
        else resolve();
      };

      const onEnd = () => finish('end');
      const onClose = () => finish('close');
      const onError = err => finish('error', err);

      const onData = chunk => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk ?? ''), 'utf8');
        const text = buf.toString('utf8');
        if (!armed) return;
        clearTimeout(escTimer);
        if (!text) return;
        const cleaned = stripTerminalNoise(pending + text);
        pending = '';
        if (!cleaned) return;
        const partial = PARTIAL_ESCAPE_RE.exec(cleaned);
        if (partial && partial.index === 0) {
          pending = cleaned;
          escTimer = setTimeout(() => {
            if (pending) finish('esc-timeout');
          }, 30);
          return;
        }
        finish('key');
      };

      stdin.on('data', onData);
      stdin.once('end', onEnd);
      stdin.once('close', onClose);
      stdin.once('error', onError);
      stdin.resume();

      if (!armed) {
        // On a real TTY (especially Windows ConPTY after a child shell exits),
        // resume() flushes any stale OS console input buffer events asynchronously.
        // Discard that initial burst before arming for a fresh keypress.
        drainTimer = setTimeout(() => {
          armed = true;
        }, drainMs);
      }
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
  pauseDrainMs,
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
    stdout.write('\n계속하려면 아무 키나 누르세요...');
    await waitForKey(stdin, pauseDrainMs === undefined ? undefined : { drainMs: pauseDrainMs });
    stdout.write('\n');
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
