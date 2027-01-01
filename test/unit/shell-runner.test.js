import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import test from 'node:test';
import {expandMacros} from '../../src/core/macros.js';
import {TerminalInput} from '../../src/input/terminal-input.js';
import {
  buildDefaultOpenCommand,
  detectShell,
  isExecutableEntry,
  isInteractiveCommand,
  resolveEntryExecution,
} from '../../src/shell/platform.js';
import {
  openWithDefaultApp,
  runInteractiveSubshell,
  runShellCommand,
} from '../../src/shell/runner.js';

const shell = detectShell({platform: 'linux', env: {}});
const silent = {write() {}};

test('detects POSIX, PowerShell, and cmd shell descriptors', () => {
  assert.equal(shell.executable, '/bin/sh');
  assert.equal(detectShell({platform: 'linux', env: {SHELL: '/bin/bash'}}).executable, '/bin/bash');
  assert.deepEqual(shell.commandArgs('echo ok'), ['-c', 'echo ok']);
  assert.deepEqual(shell.interactiveArgs, []);

  const powershell = detectShell({platform: 'win32', env: {MDIR_SHELL: 'C:\\Program Files\\PowerShell\\pwsh.exe'}});
  assert.equal(powershell.dialect, 'powershell');
  assert.equal(powershell.executable, 'C:\\Program Files\\PowerShell\\pwsh.exe');
  assert.deepEqual(powershell.commandArgs('echo ok'), ['-NoLogo', '-NoProfile', '-Command', 'echo ok']);

  const cmd = detectShell({platform: 'win32', env: {ComSpec: 'C:\\Windows\\System32\\CMD.EXE'}});
  assert.equal(cmd.dialect, 'cmd');
  assert.deepEqual(cmd.commandArgs('echo ok'), ['/d', '/v:off', '/s', '/c', 'echo ok']);
  assert.equal(detectShell({platform: 'win32', env: {}}).executable, 'powershell.exe');
});

test('recognizes interactive commands from the first executable token', () => {
  const commands = ['vim', 'less'];
  assert.equal(isInteractiveCommand(' "C:\\Program Files\\Vim\\VIM.EXE" file.txt', commands), true);
  assert.equal(isInteractiveCommand("'/usr/bin/less' file.txt", commands), true);
  assert.equal(isInteractiveCommand('echo vim', commands), false);
  assert.equal(isInteractiveCommand('   ', commands), false);
});

test('resolves associations before executables and default applications', () => {
  const windows = {platform: 'win32', env: {PathExt: '.EXE;.CUSTOM;'}};
  const entry = {name: 'run.CUSTOM', path: 'C:\\run.CUSTOM', isExecutable: false};
  assert.equal(isExecutableEntry(entry, windows), true);
  assert.equal(isExecutableEntry({name: 'run.PS1'}, windows), true);
  assert.equal(isExecutableEntry({name: 'run'}, windows), false);
  assert.equal(isExecutableEntry({...entry, isExecutable: true}, {platform: 'linux'}), true);
  assert.deepEqual(resolveEntryExecution(entry, {
    ...windows,
    associations: {'.custom': 'editor %F'},
  }), {kind: 'association', template: 'editor %F'});
  assert.deepEqual(resolveEntryExecution(entry, windows), {kind: 'executable', path: entry.path});
  assert.deepEqual(resolveEntryExecution(entry, {platform: 'linux'}), {kind: 'default-app', path: entry.path});
});

test('builds platform-specific default opener commands', () => {
  const file = '공백 파일.txt';
  assert.deepEqual(buildDefaultOpenCommand(file, {platform: 'win32'}), {
    command: 'cmd.exe', args: ['/d', '/c', 'start', '""', file],
  });
  assert.deepEqual(buildDefaultOpenCommand(file, {platform: 'darwin'}), {command: 'open', args: [file]});
  assert.deepEqual(buildDefaultOpenCommand(file, {platform: 'linux'}), {command: 'xdg-open', args: [file]});
});

test('runs a real child command and mirrors and captures both streams', async () => {
  const command = `node -e "process.stdout.write('stdout'); process.stderr.write('stderr')"`;
  let out = '';
  let err = '';
  const result = await runShellCommand({
    command,
    cwd: process.cwd(),
    stdout: {write: chunk => { out += chunk; }},
    stderr: {write: chunk => { err += chunk; }},
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.signal, null);
  assert.equal(result.mode, 'capture');
  assert.equal(result.truncated, false);
  assert.match(result.output, /^(stdoutstderr|stderrstdout)$/);
  assert.equal(out, `$ ${command}\nstdout`);
  assert.equal(err, 'stderr');
  assert.ok(result.finishedAt >= result.startedAt);
});

test('preserves quoted arguments and the exit code under cmd.exe', {
  skip: process.platform !== 'win32',
}, async () => {
  const result = await runShellCommand({
    command: `node -e "process.stdout.write('two words'); process.exit(7)"`,
    shell: detectShell({platform: 'win32', env: {MDIR_SHELL: 'cmd.exe'}}),
    stdout: silent,
    stderr: silent,
  });
  assert.equal(result.output, 'two words');
  assert.equal(result.exitCode, 7);
});

test('preserves expanded arguments and disables delayed expansion under cmd.exe', {
  skip: process.platform !== 'win32',
}, async () => {
  const env = {...process.env, MDIR_P4_ARG: 'expanded'};
  const shell = detectShell({platform: 'win32', env: {MDIR_SHELL: 'cmd.exe'}});
  const template = 'node -e "process.stdout.write(JSON.stringify(process.argv.slice(1)))" "%F" !\\ %S %MDIR_P4_ARG% !MDIR_P4_ARG!';
  const cwd = 'C:\\한글 폴더';
  const entry = {name: '한글 파일.txt'};
  const selectedEntries = [{name: '두 번째.txt'}, {name: 'plain.txt'}];
  const {command} = expandMacros(template, {cwd, shell: shell.dialect, entry, selectedEntries});
  const result = await runShellCommand({command, shell, env, stdout: silent, stderr: silent});
  assert.equal(result.exitCode, 0, result.output);
  assert.deepEqual(JSON.parse(result.output), [
    entry.name, cwd + '\\', ...selectedEntries.map(({name}) => name), 'expanded', '!MDIR_P4_ARG!',
  ]);
});

test('rejects unsafe macro input before spawning cmd.exe', () => {
  const shell = detectShell({platform: 'win32', env: {MDIR_SHELL: 'cmd.exe'}});
  let spawned = false;
  assert.throws(() => runShellCommand({
    command: expandMacros('echo "%F"', {cwd: 'C:\\work', shell: shell.dialect, entry: {name: 'a%b'}}).command,
    shell,
    spawnImpl() { spawned = true; },
  }), /cmd 명령 인수/);
  assert.equal(spawned, false);
});

test('retains the last 128 KiB across streams and mirrors before child close', async () => {
  const child = Object.assign(new EventEmitter(), {stdout: new PassThrough(), stderr: new PassThrough()});
  const limit = 128 * 1024;
  let mirrored = 0;
  const run = runShellCommand({
    command: 'test', shell, stdout: silent,
    stderr: {write: chunk => { mirrored += chunk.length; }},
    spawnImpl(executable, args, options) {
      assert.equal(executable, '/bin/sh');
      assert.deepEqual(args, ['-c', 'test']);
      assert.deepEqual(options.stdio, ['inherit', 'pipe', 'pipe']);
      return child;
    },
  });
  child.stdout.write(Buffer.alloc(limit + 7, 'a'));
  child.stderr.write(Buffer.from('end'));
  assert.equal(mirrored, 3);
  child.emit('close', 12, null);
  const result = await run;
  assert.equal(result.exitCode, 12);
  assert.equal(result.truncated, true);
  assert.equal(result.output, 'a'.repeat(limit - 3) + 'end');
});

test('inherits the terminal, restores the SIGINT handler, and waits for a key', async () => {
  const listeners = process.listeners('SIGINT');
  const stdin = new PassThrough();
  const child = new EventEmitter();
  let promptShown;
  const prompt = new Promise(resolve => { promptShown = resolve; });
  const run = runShellCommand({
    command: 'editor', shell, capture: false, pauseAfter: true, stdin,
    stdout: {write: chunk => { if (chunk.endsWith('...')) promptShown(); }},
    spawnImpl(_executable, _args, options) {
      assert.equal(options.stdio, 'inherit');
      assert.equal(process.listenerCount('SIGINT'), listeners.length + 1);
      return child;
    },
  });
  child.emit('close', null, 'SIGINT');
  await prompt;
  assert.deepEqual(process.listeners('SIGINT'), listeners);
  stdin.write(' ');
  const result = await run;
  assert.equal(result.signal, 'SIGINT');
  assert.equal(result.mode, 'inherit');
  assert.equal(result.output, '');
  assert.equal(stdin.listenerCount('data'), 0);
});

test('stops the native TTY read before restoring raw mode and handing input back', async t => {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.isRaw = false;
  let nativeReading = false;
  const modeChanges = [];
  stdin.setRawMode = enabled => {
    modeChanges.push([enabled, nativeReading]);
    stdin.isRaw = enabled;
  };
  stdin.on('resume', () => { nativeReading = true; });
  stdin.on('pause', () => {
    // Node's process.stdin stops its native read on the next tick.
    process.nextTick(() => {
      if (!stdin.readableFlowing) nativeReading = false;
    });
  });
  stdin.pause();

  const child = new EventEmitter();
  const run = runShellCommand({
    command: 'editor', shell, capture: false, pauseAfter: true, stdin,
    stdout: silent, spawnImpl: () => child,
  });
  const resumed = new Promise(resolve => stdin.once('resume', resolve));
  child.emit('close', 0, null);
  await resumed;
  assert.equal(nativeReading, true);
  stdin.write(' ');
  assert.equal((await run).exitCode, 0);
  assert.deepEqual(modeChanges, [[true, false], [false, false]]);
  assert.equal(stdin.listenerCount('data'), 0);

  const input = new TerminalInput({stdin, stdout: silent});
  t.after(() => input.dispose());
  const keys = [];
  input.on('key', ({key}) => keys.push(key));
  stdin.write('\x1b[B');
  assert.deepEqual(keys, ['down']);
});

test('TerminalInput.suspend stops native TTY read before cooked mode and resumes cleanly when pauseAfter is false', async t => {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.isRaw = false;
  let nativeReading = false;
  const modeChanges = [];
  stdin.setRawMode = enabled => {
    modeChanges.push([enabled, nativeReading]);
    stdin.isRaw = enabled;
  };
  stdin.on('resume', () => { nativeReading = true; });
  stdin.on('pause', () => {
    process.nextTick(() => {
      if (!stdin.readableFlowing) nativeReading = false;
    });
  });

  const input = new TerminalInput({stdin, stdout: silent});
  t.after(() => input.dispose());
  const keys = [];
  input.on('key', ({key}) => keys.push(key));

  await input.suspend();
  // Raw mode must be turned off only after native TTY reading has stopped.
  assert.deepEqual(modeChanges, [[true, false], [false, false]]);

  const child = new EventEmitter();
  const run = runShellCommand({
    command: 'dir', shell, capture: false, pauseAfter: false, stdin,
    stdout: silent, spawnImpl: () => child,
  });
  child.emit('close', 0, null);
  assert.equal((await run).exitCode, 0);

  input.resume();
  stdin.write('\x1b[B');
  assert.deepEqual(keys, ['down']);
});

test('returns shell spawn errors and restores the SIGINT handler', async () => {
  const error = new Error('spawn failed');
  const listeners = process.listeners('SIGINT');
  const result = await runShellCommand({
    command: 'test', shell, stdout: silent,
    spawnImpl() { throw error; },
  });
  assert.equal(result.error, error);
  assert.equal(result.exitCode, null);
  assert.deepEqual(process.listeners('SIGINT'), listeners);
});

test('starts an interactive subshell with its own environment', async () => {
  const env = {MDIR_SUBSHELL: '0', CUSTOM: 'value'};
  const child = new EventEmitter();
  const run = runInteractiveSubshell({
    cwd: '/work', shell, env,
    spawnImpl(executable, args, options) {
      assert.equal(executable, '/bin/sh');
      assert.deepEqual(args, []);
      assert.deepEqual(options, {
        cwd: '/work', env: {MDIR_SUBSHELL: '1', CUSTOM: 'value'}, stdio: 'inherit',
      });
      return child;
    },
  });
  child.emit('exit', 7);
  assert.equal(await run, 7);
  assert.equal(env.MDIR_SUBSHELL, '0');
});

test('detaches the default opener and reports spawn errors', async () => {
  const child = new EventEmitter();
  let unrefCount = 0;
  child.unref = () => { unrefCount += 1; };
  const open = openWithDefaultApp('/tmp/file.txt', {
    platform: 'linux',
    spawnImpl(command, args, options) {
      assert.equal(command, 'xdg-open');
      assert.deepEqual(args, ['/tmp/file.txt']);
      assert.deepEqual(options, {detached: true, stdio: 'ignore'});
      return child;
    },
  });
  child.emit('spawn');
  assert.deepEqual(await open, {ok: true});
  assert.equal(unrefCount, 1);

  const failedChild = new EventEmitter();
  const error = new Error('opener not found');
  const failed = openWithDefaultApp('/tmp/file.txt', {
    platform: 'linux', spawnImpl: () => failedChild,
  });
  failedChild.emit('error', error);
  assert.deepEqual(await failed, {ok: false, error});
});

test('passes Windows default opener paths as one literal value', async () => {
  const child = new EventEmitter();
  child.unref = () => {};
  const filePath = 'C:\\Work\\공백 & %TEMP%! 파일.txt';
  const open = openWithDefaultApp(filePath, {
    platform: 'win32',
    spawnImpl(command, args, options) {
      assert.equal(command, 'cmd.exe');
      assert.deepEqual(args, ['/d', '/v:off', '/c', 'start', '""', '"%MDIR_OPEN_FILE%"']);
      assert.equal(options.env.MDIR_OPEN_FILE, filePath);
      assert.equal(options.windowsVerbatimArguments, true);
      assert.equal(options.detached, true);
      assert.equal(options.stdio, 'ignore');
      return child;
    },
  });
  child.emit('spawn');
  assert.deepEqual(await open, {ok: true});
});

test('pauseAfter drains stale buffered stdin and ignores terminal focus/report sequences until a real key', async () => {
  const stdin = new PassThrough();
  stdin.pause();
  // Stale buffered input left in stdin before waitForKey starts.
  stdin.write('stale');

  const child = new EventEmitter();
  let finished = false;
  let promptShown;
  const prompt = new Promise(resolve => { promptShown = resolve; });
  const run = runShellCommand({
    command: 'dir',
    shell,
    capture: false,
    pauseAfter: true,
    stdin,
    stdout: {write: chunk => { if (chunk.includes('...')) promptShown(); }},
    spawnImpl: () => child,
  }).then(res => {
    finished = true;
    return res;
  });

  child.emit('close', 0, null);
  await prompt;
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(finished, false, 'stale buffered data must not skip pauseAfter');

  // Non-key terminal sequences (focus-in/out, CPR, DA, win32 key-up, Kitty key-release, split ESC) must not skip pauseAfter.
  stdin.write('\x1b[I');
  stdin.write('\x1b[O');
  stdin.write('\x1b[12;1R');
  stdin.write('\x1b[?61;1c');
  stdin.write('\x1b[13;28;13;0;0;1_');
  stdin.write('\x1b[13;1:3u');
  stdin.write('\x1b');
  stdin.write('[O');
  await new Promise(resolve => setTimeout(resolve, 45));
  assert.equal(finished, false, 'terminal focus/report/key-release/split sequences must not skip pauseAfter');

  // Actual key press completes waitForKey.
  stdin.write('\r');
  const res = await run;
  assert.equal(finished, true);
  assert.equal(res.exitCode, 0);
});

test('pauseAfter on TTY drains async OS console input burst before arming for a fresh key', async () => {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.isRaw = false;
  stdin.setRawMode = enabled => { stdin.isRaw = enabled; };

  const child = new EventEmitter();
  const shell = {executable: 'powershell.exe', dialect: 'powershell', commandArgs: c => ['-Command', c]};
  let promptShown;
  const prompt = new Promise(resolve => { promptShown = resolve; });
  let finished = false;

  const run = runShellCommand({
    command: 'dir',
    shell,
    capture: false,
    pauseAfter: true,
    pauseDrainMs: 60,
    stdin,
    stdout: {write: chunk => { if (chunk.includes('...')) promptShown(); }},
    spawnImpl: () => child,
  }).then(res => {
    finished = true;
    return res;
  });

  child.emit('close', 0, null);
  await prompt;
  // Simulate Windows ConPTY flushing a stale keystroke asynchronously right after stdin.resume()
  stdin.write('\r');
  await new Promise(resolve => setTimeout(resolve, 90));
  assert.equal(finished, false, 'async stale OS buffer burst during drain window must not skip pauseAfter');

  // Fresh key after drain window completes waitForKey.
  stdin.write(' ');
  const res = await run;
  assert.equal(finished, true);
  assert.equal(res.exitCode, 0);
});
