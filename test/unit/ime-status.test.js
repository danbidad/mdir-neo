import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import test from 'node:test';
import { MdirApp } from '../../src/app.js';
import {
  canMonitorIme,
  createImeMonitor,
  createImePolicyController,
  ensureHelperBinary,
} from '../../src/core/ime-status.js';

test('IME is enabled only on supported local TTYs', () => {
  const local = { stdout: { isTTY: true }, env: {} };
  for (const platform of ['win32', 'darwin', 'linux']) {
    assert.equal(canMonitorIme({ ...local, platform }), true);
    for (const env of [{ TERM: 'dumb' }, { SSH_CONNECTION: 'remote' }, { SSH_TTY: '/dev/pts/0' }]) {
      assert.equal(canMonitorIme({ ...local, platform, env }), false);
    }
    assert.equal(canMonitorIme({ ...local, platform, stdout: {} }), false);
  }
  assert.equal(canMonitorIme({ ...local, platform: 'freebsd' }), false);

  const monitor = createImeMonitor({ ...local, platform: 'freebsd' });
  assert.equal(monitor.mode, null);
  assert.equal(monitor.policy, 'en');
  monitor.setPolicy('free');
  assert.equal(monitor.policy, 'free');
  assert.doesNotThrow(() => monitor.dispose());
});

test('IME policy switches to English once on entry, pauses on focus-out, and never fights user toggles', async t => {
  const english = 'xkb:us::eng';
  let current = 'hangul';
  let lastRead;
  const writes = [];
  const changes = [];
  const monitor = createImePolicyController({
    adapter: {
      ascii: english,
      isNonAscii: state => state !== english,
      async read() { return (lastRead = current); },
      async write(state) {
        writes.push(state);
        current = state;
      },
    },
    onChange: mode => changes.push(mode),
    pollInterval: 5,
  });
  t.after(() => monitor.dispose());
  async function until(predicate) {
    const deadline = Date.now() + 1500;
    while (!predicate()) {
      assert.ok(Date.now() < deadline, 'IME transition timed out');
      await delay(5);
    }
  }

  // Initial entry into 'en' switches to English once.
  await until(() => monitor.mode === 'en');
  assert.deepEqual(writes, [english]);

  // User manually toggling IME while staying in 'en' is NOT overwritten by the poll loop.
  current = 'hangul';
  await until(() => monitor.mode === 'ko');
  await delay(25);
  assert.equal(current, 'hangul');
  assert.deepEqual(writes, [english]);

  // Focus-out ('paused') restores saved IME if forced and stops polling/writing.
  current = english;
  await until(() => monitor.mode === 'en');
  monitor.setPolicy('paused');
  await until(() => current === 'hangul');
  const writesAfterPause = writes.length;
  await delay(25);
  assert.equal(writes.length, writesAfterPause);

  // Focus-in back to 'en' switches to English once again.
  monitor.setPolicy('en');
  await until(() => current === english && monitor.mode === 'en');

  // Entering text input ('free') restores saved Hangul and tracks user's switch to Japanese.
  monitor.setPolicy('free');
  await until(() => current === 'hangul' && monitor.mode === 'ko');
  current = 'mozc-jp';
  await until(() => lastRead === 'mozc-jp');

  // Leaving text input switches back to English once; dispose restores latest user IME ('mozc-jp').
  monitor.setPolicy('en');
  await until(() => current === english && monitor.mode === 'en');
  await monitor.dispose();
  await monitor.dispose();
  assert.equal(current, 'mozc-jp');
});

test('app selects IME policy from active screen, modal, and terminal focus', async () => {
  const app = Object.create(MdirApp.prototype);
  let policy;
  app.imeMonitor = { setPolicy(next) { policy = next; } };
  app.terminalFocused = true;
  function check(screen, focused, modal, expected) {
    app.screen = screen;
    app.cmdline = { focused };
    app.modal = modal && { type: modal };
    app.renderNow();
    assert.equal(policy, expected);
  }

  check('files', true, null, 'free');
  app.searchBuffer = 'abc';
  check('files', false, null, 'en');
  check('editor', false, null, 'free');
  for (const screen of ['mcd', 'viewer', 'setup']) check(screen, false, null, 'en');
  for (const modal of ['input', 'sftp-connect', 'dir-picker']) check('files', false, modal, 'free');
  for (const modal of ['confirm', 'cmd-confirm', 'menu', 'progress', 'output']) {
    check('editor', false, modal, 'en');
  }

  // Focus-out pauses IME immediately (e.g. clicking out of VS Code terminal into editor/chat).
  await app.handleKey({ key: 'focus-out' });
  assert.equal(app.terminalFocused, false);
  assert.equal(policy, 'paused');

  // Focus-in restores the appropriate policy for the current screen.
  app.modal = null;
  app.screen = 'files';
  app.cmdline = { focused: false };
  await app.handleKey({ key: 'focus-in' });
  assert.equal(app.terminalFocused, true);
  assert.equal(policy, 'en');
});

test('Windows v3 IME helper compiles and exits when stdin closes', {
  skip: process.platform !== 'win32',
}, async t => {
  const cache = await mkdtemp(path.join(tmpdir(), 'mdir-ime-test-'));
  t.after(() => rm(cache, { recursive: true, force: true }));
  const binary = await ensureHelperBinary(cache);
  assert.equal(binary, path.join(cache, 'bin', 'mdir-ime-monitor-v3.exe'));
  assert.equal(await ensureHelperBinary(cache), binary);
  const run = promisify(execFile)(binary, ['free'], { windowsHide: true, timeout: 2000 });
  run.child.stdin.end();
  await run;
});
