import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  appendShellHistory,
  decodeZshMetafy,
  parseShellHistory,
  readShellHistory,
  resolveShellHistoryInfo,
} from '../../src/shell/shell-history.js';
import { CommandLineController } from '../../src/core/cmdline-controller.js';
import { parseKeys } from '../../src/input/key-parser.js';

const keyOf = raw => parseKeys(raw, { flushEscape: true }).events[0];

test('resolveShellHistoryInfo resolves PowerShell, Bash, Zsh, Fish paths and returns null for cmd.exe', () => {
  const ps = resolveShellHistoryInfo({
    shell: { dialect: 'powershell', executable: 'powershell.exe' },
    env: { APPDATA: 'C:\\Users\\test\\AppData\\Roaming' },
    platform: 'win32',
    homeDir: 'C:\\Users\\test',
  });
  assert.equal(ps.kind, 'powershell');
  assert.equal(ps.filePath, 'C:\\Users\\test\\AppData\\Roaming\\Microsoft\\Windows\\PowerShell\\PSReadLine\\ConsoleHost_history.txt');

  const cmd = resolveShellHistoryInfo({
    shell: { dialect: 'cmd', executable: 'C:\\Windows\\System32\\cmd.exe' },
    platform: 'win32',
  });
  assert.equal(cmd.kind, 'cmd');
  assert.equal(cmd.filePath, null);

  const zsh = resolveShellHistoryInfo({
    shell: { dialect: 'posix', executable: '/bin/zsh' },
    env: {},
    platform: 'darwin',
    homeDir: '/Users/alice',
  });
  assert.equal(zsh.kind, 'zsh');
  assert.equal(zsh.filePath, path.join('/Users/alice', '.zsh_history'));

  const bash = resolveShellHistoryInfo({
    shell: { dialect: 'posix', executable: '/bin/bash' },
    env: { HISTFILE: '/tmp/custom_bash_hist' },
    platform: 'linux',
    homeDir: '/home/alice',
  });
  assert.equal(bash.kind, 'bash');
  assert.equal(bash.filePath, '/tmp/custom_bash_hist');
});

test('parseShellHistory parses PowerShell, Bash, Zsh (including metafy), and Fish most-recent-first deduplicated', () => {
  const psRaw = 'git status\r\necho hello `\r\nworld\r\ngit status\r\nls -la\r\n';
  assert.deepEqual(parseShellHistory(psRaw, 'powershell'), [
    'ls -la',
    'git status',
    'echo hello \nworld',
  ]);

  const bashRaw = '#1700000001\nnpm test\n#1700000002\ngit diff\nnpm test\n';
  assert.deepEqual(parseShellHistory(bashRaw, 'bash'), ['npm test', 'git diff']);

  // Zsh metafied bytes: '한' UTF-8 is 0xed 0x95 0x9c; 0x95 metafied as 0x83 (0x95^0x20=0xb5)
  const zshBuf = Buffer.concat([
    Buffer.from(': 1700000010:0;echo '),
    Buffer.from([0xed, 0x83, 0xb5, 0x9c]),
    Buffer.from('\n: 1700000020:0;pwd\n'),
  ]);
  assert.equal(decodeZshMetafy(Buffer.from([0xed, 0x83, 0xb5, 0x9c])), '한');
  assert.deepEqual(parseShellHistory(zshBuf, 'zsh'), ['pwd', 'echo 한']);

  const fishRaw = '- cmd: git log\n  when: 1700000001\n- cmd: echo a\\nb\n  when: 1700000002\n';
  assert.deepEqual(parseShellHistory(fishRaw, 'fish'), ['echo a\nb', 'git log']);
});

test('readShellHistory and appendShellHistory round-trip and skip leading-space secret commands', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mdir-shhist-'));
  try {
    const histFile = path.join(tmp, '.bash_history');
    const opts = {
      shell: { dialect: 'posix', executable: '/bin/bash' },
      env: { HISTFILE: histFile },
      platform: 'linux',
      homeDir: tmp,
    };

    assert.equal(await appendShellHistory('git status', opts), true);
    assert.equal(await appendShellHistory(' export SECRET=123', opts), false);
    assert.equal(await appendShellHistory('npm run build', opts), true);

    const list = await readShellHistory(opts);
    assert.deepEqual(list, ['npm run build', 'git status']);

    // cmd.exe returns null / false so app falls back to internal store
    const cmdOpts = { shell: { dialect: 'cmd', executable: 'cmd.exe' }, platform: 'win32' };
    assert.equal(await readShellHistory(cmdOpts), null);
    assert.equal(await appendShellHistory('dir', cmdOpts), false);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('CommandLineController opens history on Alt+H while Shift+H types literal H', () => {
  const cmd = new CommandLineController(['npm test', 'git status']);
  cmd.focus();
  assert.equal(cmd.handleKey(keyOf('\x1bh')).action, 'open-history');
  assert.equal(cmd.handleKey(keyOf('H')).action, 'none');
  assert.equal(cmd.text, 'H');
});

test('openCommandHistoryModal places newest command at the bottom with cursor at bottom', async () => {
  const { MdirApp } = await import('../../src/app.js');
  const app = new MdirApp({
    startPath: os.tmpdir(),
    configPaths: {
      config: path.join(os.tmpdir(), 'mdir-hist-modal-cfg'),
      state: path.join(os.tmpdir(), 'mdir-hist-modal-state'),
      cache: path.join(os.tmpdir(), 'mdir-hist-modal-cache'),
    },
    stdout: { isTTY: false, columns: 80, rows: 24, write() {} },
    stdin: { isTTY: false },
  });
  app.refreshCommandHistory = async () => ['newest-cmd', 'middle-cmd', 'oldest-cmd'];

  await app.openCommandHistoryModal();
  assert.equal(app.modal?.type, 'menu');
  assert.equal(app.modal?.title, 'History');
  assert.deepEqual(app.modal.items.map(i => i.command), ['oldest-cmd', 'middle-cmd', 'newest-cmd']);
  assert.equal(app.modal.cursor, 2);
  assert.equal(app.modal.items[app.modal.cursor].command, 'newest-cmd');
  assert.equal(app.modal.items[2].hotkey, '1');
  assert.equal(app.modal.items[0].hotkey, '3');
});
