import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BLOCK_START,
  BLOCK_END,
  LEGACY_BLOCK_START,
  LEGACY_BLOCK_END,
  CMD_MARKER,
  detectShell,
  installShell,
  uninstallShell,
  installCmdMcd,
  uninstallCmdMcd,
  renderShellBlock,
  upsertMarkedBlock,
  removeMarkedBlock,
} from '../../src/shell/install-mcd.js';
import { parseCliArgs } from '../../src/cli.js';

test('parseCliArgs supports --mcd, --mcd-only, --install-shell, and --uninstall-shell', () => {
  assert.equal(parseCliArgs(['--mcd', '/tmp']).tree, true);
  assert.equal(parseCliArgs(['--mcd', '/tmp']).mcdOnly, false);
  assert.equal(parseCliArgs(['--mcd-only', '/tmp']).tree, true);
  assert.equal(parseCliArgs(['--mcd-only', '/tmp']).mcdOnly, true);
  assert.equal(parseCliArgs(['--install-shell']).values['install-shell'], true);
  assert.equal(parseCliArgs(['--uninstall-shell']).values['uninstall-shell'], true);
});

test('detectShell detects zsh, bash, pwsh, and powershell', () => {
  assert.equal(detectShell({ platform: 'linux', env: { SHELL: '/bin/zsh' } }), 'zsh');
  assert.equal(detectShell({ platform: 'linux', env: { SHELL: '/bin/bash' } }), 'bash');
  assert.equal(detectShell({ platform: 'win32', env: { PSModulePath: 'C:\\Program Files\\PowerShell\\7\\Modules' } }), 'pwsh');
  assert.equal(detectShell({ platform: 'win32', env: { PSModulePath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules' } }), 'powershell');
});

test('upsertMarkedBlock and removeMarkedBlock are idempotent and clean legacy mcd blocks', () => {
  const block = renderShellBlock('bash');
  const initial = `export FOO=bar\n\n${LEGACY_BLOCK_START}\nmcd() { :; }\n${LEGACY_BLOCK_END}\n`;
  const once = upsertMarkedBlock(initial, block);
  const twice = upsertMarkedBlock(once, block);
  assert.equal(twice, once);
  assert.equal(once.split(BLOCK_START).length - 1, 1);
  assert.equal(once.split(BLOCK_END).length - 1, 1);
  assert.ok(!once.includes(LEGACY_BLOCK_START));
  assert.ok(once.includes('m() {'));
  assert.ok(once.includes('mcd() {'));
  assert.ok(once.startsWith('export FOO=bar\n'));

  const removed = removeMarkedBlock(twice);
  assert.equal(removed.removed, true);
  assert.equal(removed.content, 'export FOO=bar\n');

  const removedAgain = removeMarkedBlock(removed.content);
  assert.equal(removedAgain.removed, false);
});

test('installShell and uninstallShell manage a temp profile file safely', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mdir-neo-shell-'));
  const profilePath = join(dir, 'profile.ps1');
  try {
    await writeFile(profilePath, '# existing\n', 'utf8');
    await installShell({ shell: 'pwsh', profilePath });
    const installed = await readFile(profilePath, 'utf8');
    assert.ok(installed.includes('function global:m'));
    assert.ok(installed.includes('function global:mcd'));
    assert.ok(installed.includes('# existing'));

    const res = await uninstallShell({ shell: 'pwsh', profilePath });
    assert.equal(res.removed, true);
    const cleaned = await readFile(profilePath, 'utf8');
    assert.equal(cleaned, '# existing\n');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('installCmdMcd and uninstallCmdMcd only remove mdir-neo generated mcd.cmd', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mdir-neo-cmd-'));
  const cmdPath = join(dir, 'mcd.cmd');
  try {
    await writeFile(cmdPath, '@echo off\necho user script\n', 'utf8');
    const skip = await uninstallCmdMcd({ cmdWrapperPath: cmdPath });
    assert.equal(skip.removed, false);

    await installCmdMcd({ cmdWrapperPath: cmdPath });
    const script = await readFile(cmdPath, 'utf8');
    assert.ok(script.includes(CMD_MARKER));
    assert.ok(script.includes('call mm --mcd-only --print-cwd-file'));

    const removed = await uninstallCmdMcd({ cmdWrapperPath: cmdPath });
    assert.equal(removed.removed, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
