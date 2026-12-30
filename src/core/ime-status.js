import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { getConfigPaths } from '../config/paths.js';

const runFile = promisify(execFile);
const POLL_INTERVAL = 150;
const HELPER_NAME = 'mdir-ime-monitor-v3';
const CSC_CANDIDATES = ['Framework64', 'Framework'].map(dir =>
  path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', dir, 'v4.0.30319', 'csc.exe'));

const HELPER_SOURCE = `using System;
using System.Collections.Concurrent;
using System.Runtime.InteropServices;
using System.Threading;

internal static class ImeMonitor {
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] private static extern IntPtr SendMessageTimeout(
        IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam,
        uint flags, uint timeout, out IntPtr result);
    [DllImport("imm32.dll")] private static extern IntPtr ImmGetDefaultIMEWnd(IntPtr hwnd);

    private const uint WM_IME_CONTROL = 0x0283;
    private const uint IMC_GETCONVERSIONMODE = 0x0001;
    private const uint IMC_SETCONVERSIONMODE = 0x0002;
    private const uint SMTO_ABORTIFHUNG = 0x0002;
    private const long IME_CMODE_NON_ASCII_MASK = 0x000B;

    private static bool IsNonAscii(long conv) {
        return (conv & IME_CMODE_NON_ASCII_MASK) != 0;
    }

    private static long ToAsciiConv(long conv) {
        return conv & ~IME_CMODE_NON_ASCII_MASK;
    }

    private static long ReadConversion(IntPtr ime) {
        IntPtr result;
        IntPtr ok = SendMessageTimeout(ime, WM_IME_CONTROL, (IntPtr)IMC_GETCONVERSIONMODE,
            IntPtr.Zero, SMTO_ABORTIFHUNG, 100, out result);
        return ok == IntPtr.Zero ? -1 : result.ToInt64();
    }

    private static bool SetConversion(IntPtr ime, long conv) {
        IntPtr result;
        IntPtr ok = SendMessageTimeout(ime, WM_IME_CONTROL, (IntPtr)IMC_SETCONVERSIONMODE,
            (IntPtr)conv, SMTO_ABORTIFHUNG, 100, out result);
        return ok != IntPtr.Zero && result == IntPtr.Zero;
    }

    private static void Main(string[] args) {
        IntPtr targetHwnd = GetForegroundWindow();
        uint targetPid;
        uint targetThread = GetWindowThreadProcessId(targetHwnd, out targetPid);
        string policy = args.Length > 0 && (args[0] == "free" || args[0] == "paused") ? args[0] : "en";
        string appliedPolicy = "";
        long savedUserConv = -1;
        bool forcedAscii = false;
        string last = null;

        var commands = new BlockingCollection<string>();
        var watcher = new Thread(() => {
            try {
                string line;
                while ((line = Console.In.ReadLine()) != null) {
                    commands.Add(line);
                    if (line == "restore-quit") return;
                }
            } catch { }
            commands.Add("restore-quit");
        });
        watcher.IsBackground = true;
        watcher.Start();

        string command = null;
        do {
            IntPtr foreground = GetForegroundWindow();
            if (command != null && targetHwnd == IntPtr.Zero && foreground != IntPtr.Zero) {
                targetHwnd = foreground;
                targetThread = GetWindowThreadProcessId(targetHwnd, out targetPid);
            }

            bool quitting = command == "restore-quit";
            if (command == "policy en") policy = "en";
            if (command == "policy free") policy = "free";
            if (command == "policy paused") policy = "paused";

            uint currentPid;
            bool targetAlive = targetThread != 0 &&
                GetWindowThreadProcessId(targetHwnd, out currentPid) == targetThread &&
                currentPid == targetPid;

            if (quitting) {
                if (targetAlive && appliedPolicy == "en" && forcedAscii && savedUserConv >= 0) {
                    IntPtr ime = ImmGetDefaultIMEWnd(targetHwnd);
                    long conv = ime == IntPtr.Zero ? -1 : ReadConversion(ime);
                    if (conv >= 0 && conv != savedUserConv) SetConversion(ime, savedUserConv);
                }
                break;
            }

            if (targetAlive && foreground == targetHwnd) {
                if (policy == "paused") {
                    if (appliedPolicy != "paused") {
                        if (appliedPolicy == "en" && forcedAscii && savedUserConv >= 0) {
                            IntPtr ime = ImmGetDefaultIMEWnd(targetHwnd);
                            long conv = ime == IntPtr.Zero ? -1 : ReadConversion(ime);
                            if (conv >= 0 && conv != savedUserConv) SetConversion(ime, savedUserConv);
                        }
                        forcedAscii = false;
                        appliedPolicy = "paused";
                    }
                } else {
                    IntPtr ime = ImmGetDefaultIMEWnd(targetHwnd);
                    long conv = ime == IntPtr.Zero ? -1 : ReadConversion(ime);
                    string mode = "";
                    if (conv >= 0) {
                        if (policy == "en") {
                            if (appliedPolicy != "en") {
                                if (savedUserConv < 0 || appliedPolicy == "free" || appliedPolicy == "paused") {
                                    savedUserConv = conv;
                                }
                                if (IsNonAscii(conv) && GetForegroundWindow() == targetHwnd) {
                                    savedUserConv = conv;
                                    long ascii = ToAsciiConv(conv);
                                    if (SetConversion(ime, ascii)) {
                                        conv = ascii;
                                        forcedAscii = true;
                                    }
                                } else {
                                    forcedAscii = false;
                                }
                                appliedPolicy = "en";
                            }
                            // While staying in "en", never re-force in the poll loop (read-only status).
                        } else if (policy == "free") {
                            if (appliedPolicy != "free") {
                                if (appliedPolicy == "en" && forcedAscii && savedUserConv >= 0 &&
                                    IsNonAscii(savedUserConv) && conv != savedUserConv &&
                                    GetForegroundWindow() == targetHwnd) {
                                    if (SetConversion(ime, savedUserConv)) conv = savedUserConv;
                                }
                                forcedAscii = false;
                                savedUserConv = conv;
                                appliedPolicy = "free";
                            } else {
                                savedUserConv = conv;
                            }
                        }
                        mode = IsNonAscii(conv) ? "ko" : "en";
                    }
                    if (mode != last) {
                        try { Console.Out.WriteLine(mode); Console.Out.Flush(); } catch { }
                        last = mode;
                    }
                }
            }
            commands.TryTake(out command, 150);
        } while (true);
    }
}
`;

export function parseImeModeLine(line) {
  const s = String(line ?? '').trim().toLowerCase();
  if (s === 'ko') return 'ko';
  if (s === 'en') return 'en';
  return null;
}

export function canMonitorIme({
  platform = process.platform,
  env = process.env,
  stdout = process.stdout,
} = {}) {
  return Boolean(stdout?.isTTY && env?.TERM !== 'dumb' && !env?.SSH_CONNECTION && !env?.SSH_TTY
    && ['win32', 'darwin', 'linux'].includes(platform));
}

export async function ensureHelperBinary(cacheDir) {
  const binDir = path.join(cacheDir, 'bin');
  const exePath = path.join(binDir, `${HELPER_NAME}.exe`);
  if (existsSync(exePath)) return exePath;

  const csc = CSC_CANDIDATES.find(candidate => existsSync(candidate));
  if (!csc) return null;

  await fs.mkdir(binDir, { recursive: true });
  const buildDir = await fs.mkdtemp(path.join(binDir, 'ime-build-'));
  try {
    const srcPath = path.join(buildDir, `${HELPER_NAME}.cs`);
    const output = path.join(buildDir, `${HELPER_NAME}.exe`);
    await fs.writeFile(srcPath, HELPER_SOURCE, 'utf8');
    await runFile(csc, ['/nologo', '/optimize+', '/target:exe', `/out:${output}`, srcPath], {
      timeout: 15000,
      windowsHide: true,
    });
    try {
      await fs.rename(output, exePath);
    } catch (error) {
      if (!existsSync(exePath)) throw error;
    }
    return exePath;
  } finally {
    await fs.rm(buildDir, { recursive: true, force: true });
  }
}

function isPolicy(policy) {
  return policy === 'en' || policy === 'free' || policy === 'paused';
}

// The adapter uses raw states so restoration preserves the user's exact input source.
// Policy transitions apply English once on entry and never fight the user in the poll loop.
export function createImePolicyController({ adapter, onChange = () => {}, initialPolicy = 'en',
  pollInterval = POLL_INTERVAL }) {
  let policy = isPolicy(initialPolicy) ? initialPolicy : 'en';
  let appliedPolicy = null;
  let mode = null;
  let saved = null;
  let forcedAscii = false;
  let disposed = false;
  let timer;
  let inFlight;
  let cleanup;

  async function refresh() {
    if (disposed) return;
    if (policy === 'paused') {
      if (appliedPolicy !== 'paused') {
        if (appliedPolicy === 'en' && forcedAscii && saved !== null && adapter.isNonAscii(saved)) {
          await adapter.write(saved);
        }
        forcedAscii = false;
        appliedPolicy = 'paused';
      }
      return;
    }

    let current = await adapter.read();
    if (disposed) return;
    if (current !== null) {
      if (policy === 'en') {
        if (appliedPolicy !== 'en') {
          if (saved === null || appliedPolicy === 'free' || appliedPolicy === 'paused') {
            saved = current;
          }
          if (adapter.isNonAscii(current)) {
            saved = current;
            await adapter.write(adapter.ascii);
            current = adapter.ascii;
            forcedAscii = true;
          } else {
            forcedAscii = false;
          }
          appliedPolicy = 'en';
        }
        // Stay read-only while remaining in 'en' so background polling never fights user toggles.
      } else {
        if (appliedPolicy !== 'free') {
          if (appliedPolicy === 'en' && forcedAscii && saved !== null && adapter.isNonAscii(saved) && current !== saved) {
            await adapter.write(saved);
            current = saved;
          }
          forcedAscii = false;
          saved = current;
          appliedPolicy = 'free';
        } else {
          saved = current;
        }
      }
    }
    emit(current === null ? null : adapter.isNonAscii(current) ? 'ko' : 'en');
  }

  function emit(next) {
    if (disposed || next === mode) return;
    mode = next;
    onChange(next);
  }

  function poll() {
    if (disposed || inFlight) return;
    clearTimeout(timer);
    const requestedPolicy = policy;
    inFlight = refresh().catch(() => emit(null)).finally(() => {
      inFlight = null;
      if (disposed) return;
      if (policy !== requestedPolicy) {
        poll();
      } else if (policy !== 'paused') {
        timer = setTimeout(poll, pollInterval);
        timer.unref();
      }
    });
  }

  poll();
  return {
    get mode() { return mode; },
    get policy() { return policy; },
    setPolicy(next) {
      if (disposed || !isPolicy(next) || next === policy) return;
      policy = next;
      poll();
    },
    dispose() {
      if (disposed) return cleanup;
      disposed = true;
      clearTimeout(timer);
      cleanup = Promise.resolve(inFlight).then(async () => {
        if (appliedPolicy === 'en' && forcedAscii && saved !== null && adapter.isNonAscii(saved)) {
          await adapter.write(saved);
        }
      }).catch(() => {});
      return cleanup;
    },
  };
}

async function findCommandAdapter(platform, env) {
  function adapter(command, readArgs, ascii, isNonAscii, isValid, writeArgs = value => [value]) {
    const run = async args => (await runFile(command, args, { env, timeout: 500 })).stdout.trim();
    return {
      ascii,
      isNonAscii,
      async read() {
        const value = await run(readArgs);
        return isValid(value) ? value : null;
      },
      async write(value) { await run(writeArgs(value)); },
    };
  }

  const xkbEnglish = /^xkb:[^:]+:[^:]*:eng$/;
  const appleEnglish = /^com\.apple\.keylayout\.(?:ABC(?:-Extended)?|US(?:International-PC)?|British(?:-PC)?|Australian|CanadianEnglish|Irish|Dvorak(?:-QwertyCmd)?|Colemak)$/;
  const candidates = platform === 'linux' ? [
    adapter('fcitx5-remote', [], '1', value => value === '2', value => /^[12]$/.test(value),
      value => [value === '2' ? '-o' : '-c']),
    adapter('ibus', ['engine'], 'xkb:us::eng', value => !xkbEnglish.test(value), value => Boolean(value)),
  ] : ['macism', 'im-select'].map(command =>
    adapter(command, [], 'com.apple.keylayout.ABC',
      value => !appleEnglish.test(value), value => /^\S+\.\S+$/.test(value)));

  for (const candidate of candidates) {
    try {
      if (await candidate.read() !== null) return candidate;
    } catch {}
  }
  return null;
}

function startWindowsMonitor(exePath, policy, emit) {
  const child = spawn(exePath, [policy], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  child.unref();
  child.stdin.on('error', () => {});
  child.stdout.on('error', () => {});
  child.on('error', () => emit(null));
  let exited = false;
  const closed = new Promise(resolve => child.once('close', () => {
    exited = true;
    resolve();
    emit(null);
  }));
  let buffer = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      emit(parseImeModeLine(buffer.slice(0, index)));
      buffer = buffer.slice(index + 1);
    }
  });

  return {
    setPolicy(next) {
      if (!exited && child.stdin.writable) child.stdin.write(`policy ${next}\n`);
    },
    dispose() {
      if (exited) return closed;
      if (child.stdin.writable) child.stdin.end('restore-quit\n');
      // Allow an in-flight poll and both restoration messages to time out before killing.
      const timer = setTimeout(() => {
        if (!exited) {
          try { child.kill(); } catch {}
        }
      }, 500);
      timer.unref();
      return closed.finally(() => clearTimeout(timer));
    },
  };
}

export function createImeMonitor({
  platform = process.platform,
  env = process.env,
  stdout = process.stdout,
  cacheDir = null,
  onChange = () => {},
  initialPolicy = 'en',
} = {}) {
  let policy = isPolicy(initialPolicy) ? initialPolicy : 'en';
  let disposed = false;
  let backend = null;
  let mode = null;
  let cleanup;

  const emit = next => {
    if (disposed || next === mode) return;
    mode = next;
    onChange(next);
  };

  if (canMonitorIme({ platform, env, stdout })) {
    if (platform === 'win32') {
      const resolvedCache = cacheDir ?? getConfigPaths({ platform, env }).cache;
      ensureHelperBinary(resolvedCache).then(exePath => {
        if (!disposed && exePath) backend = startWindowsMonitor(exePath, policy, emit);
      }).catch(() => {});
    } else {
      findCommandAdapter(platform, env).then(adapter => {
        if (!disposed && adapter) {
          backend = createImePolicyController({ adapter, initialPolicy: policy, onChange: emit });
        }
      }).catch(() => {});
    }
  }

  return {
    get mode() { return mode; },
    get policy() { return policy; },
    setPolicy(next) {
      if (disposed || !isPolicy(next) || next === policy) return;
      policy = next;
      backend?.setPolicy(next);
    },
    dispose() {
      if (disposed) return cleanup;
      disposed = true;
      cleanup = backend?.dispose();
      return cleanup;
    },
  };
}
