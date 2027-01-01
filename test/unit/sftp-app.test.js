import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { MdirApp } from '../../src/app.js';
import { parseCliArgs } from '../../src/cli.js';
import { formatCompactDriveSize, formatDriveCellLabel, formatDriveFooterDetail, formatDriveListLabel, resolveDriveListTier } from '../../src/core/drives.js';
import { parseDirectSftpTarget, parseSshConfigText } from '../../src/core/ssh-config.js';
import { SftpConnectController } from '../../src/ui/modals/SftpConnectModal.js';
import { SftpVfs } from '../../src/vfs/sftp-vfs.js';
import { parseKeys } from '../../src/input/key-parser.js';

const keyOf = raw => parseKeys(raw, { flushEscape: true }).events[0];

test('SSH config parser, direct SFTP URI parser, and dynamic 1s download estimation', () => {
  const hosts = parseSshConfigText(`
Host prod-web
  HostName 10.0.0.5
  User deploy
  Port 2222
  IdentityFile ~/.ssh/id_prod

Host *
  ServerAliveInterval 60
`, { home: '/home/dev' });
  assert.equal(hosts.length, 1);
  assert.equal(hosts[0].name, 'prod-web');
  assert.equal(hosts[0].host, '10.0.0.5');
  assert.equal(hosts[0].port, 2222);
  assert.equal(hosts[0].username, 'deploy');

  const direct = parseDirectSftpTarget('admin@example.com:2200/var/log');
  assert.equal(direct.username, 'admin');
  assert.equal(direct.host, 'example.com');
  assert.equal(direct.port, 2200);
  assert.equal(direct.initialPath, '/var/log');

  // Dynamic 1-second threshold estimation
  const sftp = new SftpVfs();
  assert.ok(sftp.estimateDownloadSeconds('x', 50 * 1024) <= 1.0);
  assert.ok(sftp.estimateDownloadSeconds('x', 5 * 1024 * 1024) > 1.0);

  // SFTP Connect Modal slot selector (default 0, supports 1..7)
  const ctrl = new SftpConnectController({ sshHosts: hosts });
  assert.equal(ctrl.targetSlot, '0');
  ctrl.handleKey(keyOf('7'));
  assert.equal(ctrl.targetSlot, '7');
  assert.deepEqual(ctrl.handleKey(keyOf('8')), { action: 'none' });
  assert.equal(ctrl.targetSlot, '7');
  const res = ctrl.handleKey(keyOf('\r'));
  assert.equal(res.action, 'connect');
  assert.equal(res.slot, '7');
  assert.equal(res.profile.host, '10.0.0.5');
});

test('Windows inline drive formatting and CLI argument parsing', () => {
  // Compact drive size: no space before unit, adaptive decimals by integer digit count
  assert.equal(formatCompactDriveSize(1.11 * 1024 ** 4), '1.11TB');
  assert.equal(formatCompactDriveSize(2 * 1024 ** 4), '2TB');
  assert.equal(formatCompactDriveSize(12.34 * 1024 ** 3), '12.3GB');
  assert.equal(formatCompactDriveSize(732.4 * 1024 ** 3), '732GB');
  assert.equal(formatCompactDriveSize(512), '512B');

  const drv = { kind: 'drive', letter: 'D', label: 'DATA', totalBytes: 2 * 1024 ** 4, freeBytes: 1.11 * 1024 ** 4, ready: true };
  assert.equal(formatDriveCellLabel(drv), '[-D-] 2T');
  assert.equal(formatDriveFooterDetail(drv), '[-D-] DATA  여유 1.11TB / 전체 2TB');
  assert.ok(!formatDriveFooterDetail(drv).includes('D:\\'));
  assert.ok(!formatDriveFooterDetail(drv).includes('[DATA]'));

  // Progressive width reduction with right-aligned capacity and truncated drive label fallback
  const tier0 = formatDriveListLabel(drv, 40);
  assert.equal(tier0, '[-D-] DATA        여유 1.11TB / 전체 2TB');
  assert.equal(tier0.length, 36); // 4 Hangul chars = 8 display cells -> total 40 cells
  assert.equal(formatDriveListLabel(drv, 25), '[-D-] DATA     1.11TB/2TB');
  assert.equal(formatDriveListLabel(drv, 18), '[-D-] DATA     2TB');
  assert.equal(formatDriveListLabel(drv, 12), '[-D-] DATA');
  assert.equal(formatDriveListLabel(drv, 9), '[-D-] DA…');
  assert.equal(formatDriveListLabel(drv, 8), '[-D-] D…');
  assert.equal(formatDriveListLabel(drv, 7), '[-D-] D');
  assert.equal(formatDriveListLabel(drv, 6), '[-D-]');

  // Uniform tier across all drive rows: if one drive cannot fit, all rows step down together
  const shortDrv = { kind: 'drive', letter: 'C', label: 'OS', totalBytes: 500 * 1024 ** 3, freeBytes: 120 * 1024 ** 3, ready: true };
  const longDrv = { kind: 'drive', letter: 'D', label: 'VERY_LONG_VOLUME', totalBytes: 2 * 1024 ** 4, freeBytes: 1.11 * 1024 ** 4, ready: true };
  const sharedTier2 = resolveDriveListTier([shortDrv, longDrv], 30);
  assert.equal(sharedTier2, 2);
  assert.equal(formatDriveListLabel(shortDrv, 30, { tier: sharedTier2 }), '[-C-] OS                 500GB');
  assert.equal(formatDriveListLabel(longDrv, 30, { tier: sharedTier2 }), '[-D-] VERY_LONG_VOLUME     2TB');
  const sharedTier3 = resolveDriveListTier([shortDrv, longDrv], 20);
  assert.equal(sharedTier3, 3);
  assert.equal(formatDriveListLabel(shortDrv, 20, { tier: sharedTier3 }), '[-C-] OS');
  assert.equal(formatDriveListLabel(longDrv, 20, { tier: sharedTier3 }), '[-D-] VERY_LONG_VOL…');

  const unready = { kind: 'drive', letter: 'E', ready: false };
  assert.equal(formatDriveCellLabel(unready), '[-E-] —');
  assert.equal(formatDriveListLabel(unready, 20), '[-E-]     준비 안 됨');
  assert.equal(formatDriveListLabel(unready, 10), '[-E-]    —');
  assert.equal(formatDriveListLabel(unready, 5), '[-E-]');

  // Drive media type tag after [-X-] (SSD / HDD / USB / EXT / SD / ODD / NET) aligns volume labels
  const ssd = { kind: 'drive', letter: 'C', label: 'Win11', mediaType: 'SSD', totalBytes: 500 * 1024 ** 3, freeBytes: 120 * 1024 ** 3, ready: true };
  const hdd = { kind: 'drive', letter: 'F', label: '3T', mediaType: 'HDD', totalBytes: 3 * 1024 ** 4, freeBytes: 750 * 1024 ** 3, ready: true };
  const usb = { kind: 'drive', letter: 'G', label: 'BOOT', mediaType: 'USB', totalBytes: 32 * 1024 ** 3, freeBytes: 20 * 1024 ** 3, ready: true };
  const ext = { kind: 'drive', letter: 'H', label: 'BACKUP', mediaType: 'EXT', totalBytes: 4 * 1024 ** 4, freeBytes: 1.5 * 1024 ** 4, ready: true };
  const sd = { kind: 'drive', letter: 'I', label: 'CAM', mediaType: 'SD', totalBytes: 64 * 1024 ** 3, freeBytes: 40 * 1024 ** 3, ready: true };
  assert.equal(formatDriveCellLabel(ssd), '[-C-] SSD 500G');
  assert.equal(formatDriveFooterDetail(ssd), '[-C-] SSD Win11  여유 120GB / 전체 500GB');
  assert.equal(formatDriveListLabel(hdd, 26), '[-F-] HDD 3T     750GB/3TB');
  assert.equal(formatDriveListLabel(usb, 22), '[-G-] USB BOOT    32GB');
  assert.equal(formatDriveListLabel(ext, 16), '[-H-] EXT BACKUP');
  assert.equal(formatDriveListLabel(sd, 16), '[-I-] SD  CAM');
  // Ultra-narrow column keeps drive letter intact when media tag does not fit
  assert.equal(formatDriveListLabel(ssd, 6), '[-C-]');

  const parsed = parseCliArgs(['--theme', 'nc', '--no-animation', '--mcd', '/tmp']);
  assert.equal(parsed.values.theme, 'nc');
  assert.equal(parsed.values['no-animation'], true);
  assert.equal(parsed.tree, true);
  assert.equal(parsed.mcdOnly, false);
  assert.equal(parsed.path, '/tmp');

  const mcdOnlyParsed = parseCliArgs(['--mcd-only', '/tmp']);
  assert.equal(mcdOnlyParsed.tree, true);
  assert.equal(mcdOnlyParsed.mcdOnly, true);
  assert.equal(mcdOnlyParsed.path, '/tmp');
});

test('Headless MdirApp end-to-end smoke test (render, jump search, cmdline, setup, quit)', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mdir-e2e-'));
  const cfgDir = path.join(dir, '_cfg');
  try {
    await fs.writeFile(path.join(dir, 'alpha.txt'), 'hello world\n');
    await fs.writeFile(path.join(dir, 'beta.json'), '{"ok":true}');
    await fs.mkdir(path.join(dir, 'sub'));

    const stdin = new PassThrough();
    const writes = [];
    const stdout = {
      isTTY: false,
      columns: 80,
      rows: 24,
      write: chunk => writes.push(chunk),
      on: () => {},
      off: () => {},
    };

    const app = new MdirApp({
      startPath: dir,
      noAnimation: true,
      stdin,
      stdout,
      env: {},
      configPaths: { config: cfgDir, cache: path.join(cfgDir, 'cache'), state: path.join(cfgDir, 'state') },
    });

    await app.init();
    await app.loadLocation(app.ws.location, { recordHistory: true });
    app.renderNow({ forceFull: true });

    const screen1 = app.renderer.buffer.toPlainLines().join('\n');
    assert.ok(screen1.includes('[~]'));
    assert.ok(screen1.includes('alpha.txt'));
    assert.ok(screen1.includes('beta.json'));

    // Lowercase jump search moves cursor to beta.json
    await app.handleKey(keyOf('b'));
    assert.equal(app.visibleEntries[app.ws.cursor].name, 'beta.json');

    // Esc clears jump search
    await app.handleKey(keyOf('\x1b'));
    assert.equal(app.searchBuffer, '');

    // Open MSET Setup via Shift+O
    await app.handleKey(keyOf('O'));
    assert.equal(app.screen, 'setup');
    app.renderNow();
    assert.ok(app.renderer.buffer.toPlainLines().join('\n').includes('MSET'));

    // Esc closes Setup
    await app.handleKey(keyOf('\x1b'));
    assert.equal(app.screen, 'files');

    // Tab focuses command line and ',' from files inserts filename
    await app.handleKey(keyOf(','));
    assert.ok(app.cmdline.text.includes('beta.json'));

    await app.cleanupResources();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('openArchiveInSlot9 and connectSftpProfile show blocking progress modal and cancel on Esc', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mdir-busy-modal-'));
  const cfgDir = path.join(dir, 'cfg');
  const workDir = path.join(dir, 'work');
  await fs.mkdir(workDir, { recursive: true });
  await fs.writeFile(path.join(workDir, 'a.txt'), 'a');
  await fs.writeFile(path.join(workDir, 'b.txt'), 'b');

  try {
    const stdin = new PassThrough();
    const stdout = {
      isTTY: false,
      columns: 100,
      rows: 30,
      write: () => {},
      on: () => {},
      off: () => {},
    };
    const app = new MdirApp({
      startPath: workDir,
      noAnimation: true,
      stdin,
      stdout,
      env: {},
      configPaths: { config: cfgDir, cache: path.join(cfgDir, 'cache'), state: path.join(cfgDir, 'state') },
    });

    await app.init();
    await app.loadLocation(app.ws.location, { recordHistory: true });
    const startCursor = app.ws.cursor;

    // 1. Archive mount shows blocking progress modal; cursor keys are blocked; Esc cancels cleanly
    let archiveSignal = null;
    app.archiveVfs.mount = (_src, opts) => new Promise((_resolve, reject) => {
      archiveSignal = opts.signal;
      opts.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });

    const arcPromise = app.openArchiveInSlot9({ name: 'big.zip', path: path.join(workDir, 'big.zip') });
    assert.equal(app.modal?.type, 'progress');
    assert.equal(app.modal?.title, 'Archive');
    app.renderNow({ forceFull: true });
    assert.ok(app.renderer.buffer.toPlainLines().join('\n').includes('big.zip'));

    await app.handleKey(keyOf('\x1b[B')); // Down arrow must be blocked
    assert.equal(app.ws.cursor, startCursor);
    assert.equal(app.modal?.type, 'progress');

    await app.handleKey(keyOf('\x1b')); // Esc aborts mount
    await arcPromise;
    assert.equal(archiveSignal?.aborted, true);
    assert.equal(app.modal, null);
    assert.equal(app.statusMessage, '압축 열기 취소됨');

    // 2. SFTP connect shows blocking progress modal; cursor keys are blocked; Esc cancels cleanly
    let sftpSignal = null;
    app.sftpVfs.connect = (_profile, opts) => new Promise((_resolve, reject) => {
      sftpSignal = opts.signal;
      opts.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });

    const sftpPromise = app.connectSftpProfile({ host: 'example.com', port: 22, username: 'alice' }, '0');
    assert.equal(app.modal?.type, 'progress');
    assert.equal(app.modal?.title, 'SFTP Connect');
    app.renderNow({ forceFull: true });
    assert.ok(app.renderer.buffer.toPlainLines().join('\n').includes('alice@example.com:22'));

    await app.handleKey(keyOf('\x1b[B')); // Down arrow must be blocked
    assert.equal(app.ws.cursor, startCursor);

    await app.handleKey(keyOf('\x1b')); // Esc aborts SFTP connect
    await sftpPromise;
    assert.equal(sftpSignal?.aborted, true);
    assert.equal(app.modal, null);
    assert.equal(app.statusMessage, 'SFTP 연결 취소됨');

    await app.cleanupResources();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
