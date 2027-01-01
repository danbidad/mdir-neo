import assert from 'node:assert/strict';
import test from 'node:test';
import { MdirApp } from '../../src/app.js';
import { parseKeys } from '../../src/input/key-parser.js';
import { CTRL_EXCLUDED, resolveFileListKey, resolveWorkspaceSlot } from '../../src/input/keymap.js';
import { WorkspaceManager } from '../../src/core/workspaces.js';
import { localLocation } from '../../src/vfs/uri.js';

const keyOf = raw => parseKeys(raw, { flushEscape: true }).events[0];

test('Shift+A..Z unified with Alt/Ctrl while excluding 6 colliding terminal Ctrl keys', () => {
  // Shift+C / X / V -> 21st-century file clipboard
  assert.equal(resolveFileListKey(keyOf('C')).type, 'clipboard-copy');
  assert.equal(resolveFileListKey(keyOf('X')).type, 'clipboard-cut');
  assert.equal(resolveFileListKey(keyOf('V')).type, 'clipboard-paste');
  assert.equal(resolveFileListKey(keyOf('P')).type, 'view');
  assert.equal(resolveFileListKey(keyOf('I')).type, 'attributes');
  assert.equal(resolveFileListKey(keyOf('A')).type, 'archive-menu');
  assert.equal(resolveFileListKey(keyOf('J')).type, 'job-menu');
  assert.equal(resolveFileListKey(keyOf('Y')).type, 'copy');
  assert.equal(resolveFileListKey(keyOf('O')).type, 'setup');
  assert.equal(resolveFileListKey(keyOf('Q')).type, 'quit');

  // Alt+K and Ctrl+K both map to mkdir just like Shift+K
  assert.equal(resolveFileListKey(keyOf('K')).type, 'mkdir');
  assert.equal(resolveFileListKey(keyOf('\x1bk')).type, 'mkdir');
  assert.equal(resolveFileListKey(keyOf('\x0b')).type, 'mkdir');

  // Shift+D / Alt+D / Ctrl+D map to drive-menu (not delete); F8/Delete remain delete
  assert.equal(resolveFileListKey(keyOf('D')).type, 'drive-menu');
  assert.equal(resolveFileListKey(keyOf('\x1bd')).type, 'drive-menu');
  assert.equal(resolveFileListKey(keyOf('\x04')).type, 'drive-menu');
  assert.equal(resolveFileListKey(keyOf('\x1b[19~')).type, 'delete'); // F8

  // Ctrl+Q / Ctrl+S / Ctrl+Z are allowed in unified letter mapping
  assert.equal(resolveFileListKey(keyOf('\x11')).type, 'quit'); // Ctrl+Q
  assert.equal(resolveFileListKey(keyOf('\x13')).type, 'sort-menu'); // Ctrl+S
  assert.equal(resolveFileListKey(keyOf('\x1a')).type, 'toggle-hidden'); // Ctrl+Z

  // Colliding Ctrl keys must be excluded from unified letter mapping
  for (const ch of ['c', 'h', 'i', 'j', 'm', '[']) {
    assert.ok(CTRL_EXCLUDED.has(ch));
  }
  for (const ch of ['q', 's', 'z']) {
    assert.equal(CTRL_EXCLUDED.has(ch), false);
  }
  assert.equal(resolveFileListKey(keyOf('\x03')), null); // Ctrl+C
});

test('Any+L opens the link menu and clears active jump search', () => {
  for (const raw of ['L', '\x1bl', '\x0c', '\x1b[108;4u', '\x1b[108;6u', '\x1b[108;7u', '\x1b[108;8u']) {
    assert.deepEqual(resolveFileListKey(keyOf(raw)), { type: 'link-menu' });
    assert.deepEqual(resolveFileListKey(keyOf(raw), { searchActive: true }), { type: 'link-menu', clearSearch: true });
  }
  assert.deepEqual(resolveFileListKey(keyOf('l')), { type: 'jump-search', text: 'l' });
});

test('F1..F12 modifier-agnostic aliases, selection shortcuts, and workspace keys', () => {
  assert.equal(resolveFileListKey(keyOf('\x1b[24~')).type, 'quit'); // F12
  assert.equal(resolveFileListKey(keyOf('\x1b[24;2~')).type, 'quit'); // Shift+F12
  assert.equal(resolveFileListKey(keyOf('\x1b[24;5~')).type, 'quit'); // Ctrl+F12
  assert.equal(resolveFileListKey(keyOf('=')).type, 'invert-selection');
  assert.equal(resolveFileListKey(keyOf(',')).type, 'insert-filename');
  assert.deepEqual(resolveFileListKey(keyOf('*')), { type: 'invert-selection' });
  assert.deepEqual(resolveFileListKey(keyOf('U')), { type: 'pulldown-menu' });
  assert.deepEqual(resolveFileListKey(keyOf('\x1b[2~')), { type: 'toggle-selection' }); // Insert
  assert.deepEqual(resolveFileListKey(keyOf('\x1b[2;5~')), { type: 'clipboard-copy' }); // Ctrl+Insert
  assert.deepEqual(resolveFileListKey(keyOf('\x1b[2;2~')), { type: 'clipboard-paste' }); // Shift+Insert
  for (const mod of [2, 3, 4, 5, 6, 7, 8]) {
    assert.deepEqual(resolveFileListKey(keyOf(`\x1b[3;${mod}~`)), { type: 'clipboard-cut' }); // Any+Delete
  }
  assert.deepEqual(resolveFileListKey(keyOf('\x1b[3~')), { type: 'delete' }); // Plain Delete
  assert.deepEqual(resolveFileListKey(keyOf('\x1b[A')), { type: 'up' }); // Plain Up
  assert.deepEqual(resolveFileListKey(keyOf('\x1b[B')), { type: 'down' }); // Plain Down
  assert.deepEqual(resolveFileListKey(keyOf('\x1b[D')), { type: 'left' }); // Plain Left
  assert.deepEqual(resolveFileListKey(keyOf('\x1b[C')), { type: 'right' }); // Plain Right
  // Pure Shift+Arrow / PageUp / PageDown / Home / End select ranges in the file list
  assert.deepEqual(resolveFileListKey(keyOf('\x1b[1;2A')), { type: 'select-up' }); // Shift+Up
  assert.deepEqual(resolveFileListKey(keyOf('\x1b[1;2B')), { type: 'select-down' }); // Shift+Down
  assert.deepEqual(resolveFileListKey(keyOf('\x1b[1;2D')), { type: 'select-left' }); // Shift+Left
  assert.deepEqual(resolveFileListKey(keyOf('\x1b[1;2C')), { type: 'select-right' }); // Shift+Right
  assert.deepEqual(resolveFileListKey(keyOf('\x1b[5;2~')), { type: 'select-page-up' }); // Shift+PageUp
  assert.deepEqual(resolveFileListKey(keyOf('\x1b[6;2~')), { type: 'select-page-down' }); // Shift+PageDown
  assert.deepEqual(resolveFileListKey(keyOf('\x1b[1;2H')), { type: 'select-home' }); // Shift+Home
  assert.deepEqual(resolveFileListKey(keyOf('\x1b[1;2F')), { type: 'select-end' }); // Shift+End
  for (const mod of [3, 4, 5, 6, 7, 8]) {
    assert.deepEqual(resolveFileListKey(keyOf(`\x1b[1;${mod}A`)), { type: 'screen-page-up' }); // Alt/Ctrl+Up
    assert.deepEqual(resolveFileListKey(keyOf(`\x1b[1;${mod}B`)), { type: 'screen-page-down' }); // Alt/Ctrl+Down
    assert.deepEqual(resolveFileListKey(keyOf(`\x1b[1;${mod}D`)), { type: 'history-back' }); // Alt/Ctrl+Left
    assert.deepEqual(resolveFileListKey(keyOf(`\x1b[1;${mod}C`)), { type: 'history-forward' }); // Alt/Ctrl+Right
    assert.deepEqual(resolveFileListKey(keyOf(`\x1b[5;${mod}~`)), { type: 'screen-page-up' }); // Alt/Ctrl+PageUp
    assert.deepEqual(resolveFileListKey(keyOf(`\x1b[6;${mod}~`)), { type: 'screen-page-down' }); // Alt/Ctrl+PageDown
    assert.deepEqual(resolveFileListKey(keyOf(`\x1b[1;${mod}H`)), { type: 'screen-home' }); // Alt/Ctrl+Home
    assert.deepEqual(resolveFileListKey(keyOf(`\x1b[1;${mod}F`)), { type: 'screen-end' }); // Alt/Ctrl+End
  }
  assert.deepEqual(resolveFileListKey(keyOf('\x1b[5~')), { type: 'page-up' }); // Plain PageUp
  assert.deepEqual(resolveFileListKey(keyOf('\x1b[6~')), { type: 'page-down' }); // Plain PageDown
  assert.deepEqual(resolveFileListKey(keyOf('\x1b[H')), { type: 'home' }); // Plain Home
  assert.deepEqual(resolveFileListKey(keyOf('\x1b[F')), { type: 'end' }); // Plain End
  assert.deepEqual(resolveFileListKey(keyOf('<')), { type: 'history-back' });
  assert.deepEqual(resolveFileListKey(keyOf('>')), { type: 'history-forward' });
  assert.deepEqual(resolveFileListKey(keyOf('\x08')), { type: 'history-back' }); // Ctrl+Backspace (BS)
  for (const mod of [2, 3, 4, 5, 6, 7, 8]) {
    assert.deepEqual(resolveFileListKey(keyOf(`\x1b[127;${mod}u`)), { type: 'history-back' }); // Any+Backspace (CSI-u)
  }
  assert.deepEqual(resolveFileListKey(keyOf('\x1b\x7f')), { type: 'history-back' }); // Alt+Backspace (ESC DEL)
  assert.deepEqual(resolveFileListKey(keyOf('\x1b\x7f'), { searchActive: true }), { type: 'history-back', clearSearch: true });
  assert.deepEqual(resolveFileListKey(keyOf('\x7f')), { type: 'parent' }); // Plain Backspace (DEL)
  assert.deepEqual(resolveFileListKey(keyOf('\x7f'), { searchActive: true }), { type: 'search-backspace' });
  assert.equal(resolveWorkspaceSlot(keyOf('~')), '~');
  assert.equal(resolveWorkspaceSlot(keyOf('&')), '7');
  assert.equal(resolveWorkspaceSlot(keyOf('(')), '9');
  assert.equal(resolveWorkspaceSlot(keyOf(')')), '0');
  assert.equal(resolveWorkspaceSlot(keyOf('\x1b8')), null); // Alt+8
  assert.equal(resolveWorkspaceSlot(keyOf('\x1b[56;5u')), null); // Ctrl+8
  // Plain digits 0-9 start jump search, not workspace switch
  assert.equal(resolveWorkspaceSlot(keyOf('5')), null);
  assert.equal(resolveFileListKey(keyOf('5')).type, 'jump-search');
});

test('Jump search keeps -, ., _ as search chars and exits cleanly on command keys', () => {
  assert.equal(resolveFileListKey(keyOf('a'), { searchActive: false }).type, 'jump-search');
  assert.equal(resolveFileListKey(keyOf('-'), { searchActive: true }).type, 'jump-search');
  assert.equal(resolveFileListKey(keyOf('-'), { searchActive: false }).type, 'deselect-pattern');
  assert.deepEqual(resolveFileListKey(keyOf('['), { searchActive: true }), { type: 'prev-match' });
  assert.deepEqual(resolveFileListKey(keyOf(']'), { searchActive: true }), { type: 'next-match' });
  assert.deepEqual(resolveFileListKey(keyOf('{'), { searchActive: true }), { type: 'prev-match' });
  assert.deepEqual(resolveFileListKey(keyOf('}'), { searchActive: true }), { type: 'next-match' });
  assert.deepEqual(resolveFileListKey(keyOf('['), { searchActive: false }), { type: 'drive-start' });
  assert.deepEqual(resolveFileListKey(keyOf(']'), { searchActive: false }), { type: 'drive-end' });
  assert.deepEqual(resolveFileListKey(keyOf('{'), { searchActive: false }), { type: 'drive-start' });
  assert.deepEqual(resolveFileListKey(keyOf('}'), { searchActive: false }), { type: 'drive-end' });
  assert.deepEqual(resolveFileListKey(keyOf('/'), { searchActive: false }), { type: 'find' });
  const cmdDuringSearch = resolveFileListKey(keyOf('K'), { searchActive: true });
  assert.equal(cmdDuringSearch.type, 'mkdir');
  assert.equal(cmdDuringSearch.clearSearch, true);
});

test('CJK characters (Hangul, Hiragana, Katakana, Han) enter and continue jump search', () => {
  for (const ch of ['문', 'ㅊ', 'ㅃ', 'あ', 'カ', '文', '𠀀']) {
    const start = resolveFileListKey(keyOf(ch), { searchActive: false });
    assert.deepEqual(start, { type: 'jump-search', text: ch });
    const cont = resolveFileListKey(keyOf(ch), { searchActive: true });
    assert.deepEqual(cont, { type: 'jump-search', text: ch });
  }
  const shiftedHangul = resolveFileListKey({ ...keyOf('ㅃ'), shift: true }, { searchActive: false });
  assert.deepEqual(shiftedHangul, { type: 'jump-search', text: 'ㅃ' });
  assert.equal(resolveFileListKey(keyOf('\x1b문'), { searchActive: false }), null);
  assert.equal(resolveFileListKey({ ...keyOf('문'), ctrl: true }, { searchActive: false }), null);
});

test('WorkspaceManager manages 10 slots (~, 1..7, 9=ARC, 0=SFTP) with home re-press & archive isolation', () => {
  const launch = localLocation('/work/project', 'linux');
  const mgr = new WorkspaceManager({
    launchLocation: launch,
    homeDir: '/home/user',
    qcd: [null, { name: 'docs', path: '/work/docs' }],
    platform: 'linux',
  });

  const slots = mgr.listSlots();
  assert.equal(slots.length, 10);
  assert.equal(slots.some(({ slot }) => slot === '8'), false);
  assert.equal(mgr.activeSlot, '~');
  assert.equal(mgr.badgeFor(), '[~]');

  // Activate slot 1 -> opens bookmark home
  const s1 = mgr.activateSlot('1');
  assert.equal(s1.action, 'switch');
  assert.equal(s1.location.path, '/work/docs');

  // Move inside slot 1, switch back to ~, switch back to 1 -> path preserved!
  mgr.current.location = localLocation('/work/docs/sub', 'linux');
  const backTilde = mgr.activateSlot('~');
  assert.equal(backTilde.location.path, '/work/project');
  // Re-press ~ while active -> goes to $HOME
  const homeTilde = mgr.activateSlot('~');
  assert.equal(homeTilde.action, 'go-home');
  assert.equal(homeTilde.location.path, '/home/user');

  // Return to slot 1 -> restores /work/docs/sub, re-press 1 -> returns to /work/docs
  assert.equal(mgr.activateSlot('1').location.path, '/work/docs/sub');
  assert.equal(mgr.activateSlot('1').location.path, '/work/docs');

  // Empty slot 2 requests registration; empty slot 0 requests SFTP connect
  assert.equal(mgr.activateSlot('2').action, 'needs-register');
  assert.equal(mgr.activateSlot('0').action, 'needs-sftp-connect');

  // Opening archive mounts in dedicated slot 9 preserving caller slot 1 untouched
  const arcLoc = { scheme: 'archive', rootId: 'test.zip', path: '/' };
  mgr.openArchiveInSlot9(arcLoc, { format: 'zip' });
  assert.equal(mgr.activeSlot, '9');
  assert.equal(mgr.badgeFor(), '[9:ARC]');
  assert.equal(mgr.getSlot('1').location.path, '/work/docs');

  // Leaving archive returns to caller slot 1
  const returned = mgr.leaveArchiveToCaller();
  assert.equal(returned.slot, '1');
});

test('SetupView honors Shift/Alt/Ctrl trinity for Save (S) and Cancel (Q)', async () => {
  const { SetupController } = await import('../../src/ui/views/SetupView.js');
  const { DEFAULT_CONFIG } = await import('../../src/config/schema.js');
  for (const raw of ['S', '\x1bs', '\x13']) { // Shift+S, Alt+S, Ctrl+S
    const ctrl = new SetupController({ config: DEFAULT_CONFIG, envInfo: null });
    assert.equal(ctrl.handleKey(keyOf(raw)).action, 'save');
  }
  for (const raw of ['Q', '\x1bq', '\x11']) { // Shift+Q, Alt+Q, Ctrl+Q
    const ctrl = new SetupController({ config: DEFAULT_CONFIG, envInfo: null });
    assert.equal(ctrl.handleKey(keyOf(raw)).action, 'cancel');
  }
});

test('Combined modifier chords (Ctrl+Shift, Ctrl+Alt, Shift+Alt, Ctrl+Shift+Alt) work uniformly', async () => {
  // File list: all multi-modifier combinations on C (including Ctrl+Shift+C) map to clipboard-copy
  for (const raw of ['\x1b[99;6u', '\x1b\x03', '\x1bC', '\x1b[99;8u', '\x1b[27;6;67~']) {
    assert.equal(resolveFileListKey(keyOf(raw)).type, 'clipboard-copy');
  }
  // Workspace slots with combined modifiers
  assert.equal(resolveWorkspaceSlot(keyOf('\x1b[49;6u')), '1'); // Ctrl+Shift+1
  assert.equal(resolveWorkspaceSlot(keyOf('\x1b!')), '1'); // Alt+Shift+1

  // Symbol keys accept plain, Alt, Ctrl, and combined Ctrl/Alt/Shift chords uniformly
  const symbolCases = [
    ['*', 'invert-selection'],
    ['+', 'select-pattern'],
    ['-', 'deselect-pattern'],
    ['/', 'find'],
    ['[', 'drive-start'],
    ['{', 'drive-start'],
    [']', 'drive-end'],
    ['}', 'drive-end'],
    ['<', 'history-back'],
    ['>', 'history-forward'],
    ['=', 'invert-selection'],
    [',', 'insert-filename'],
    ['.', 'start-dir'],
    ['\\', 'root'],
    ['?', 'help'],
  ];
  for (const [sym, expected] of symbolCases) {
    const cp = sym.codePointAt(0);
    assert.equal(resolveFileListKey(keyOf(sym)).type, expected, `plain ${sym}`);
    assert.equal(resolveFileListKey(keyOf(`\x1b[${cp};3u`)).type, expected, `Alt+${sym}`);
    assert.equal(resolveFileListKey(keyOf(`\x1b[${cp};5u`)).type, expected, `Ctrl+${sym}`);
    assert.equal(resolveFileListKey(keyOf(`\x1b[${cp};7u`)).type, expected, `Ctrl+Alt+${sym}`);
  }
  // Kitty shifted symbol chords (primary:shifted;modifier u) with Shift / Ctrl+Shift / Alt+Shift
  assert.equal(resolveFileListKey(keyOf('\x1b[47:63;2u')).type, 'help'); // Shift+/ (?)
  assert.equal(resolveFileListKey(keyOf('\x1b[47:63;6u')).type, 'help'); // Ctrl+Shift+/ (?)
  assert.equal(resolveFileListKey(keyOf('\x1b[61:43;6u')).type, 'select-pattern'); // Ctrl+Shift+= (+)
  assert.equal(resolveFileListKey(keyOf('\x1b[44:60;4u')).type, 'history-back'); // Alt+Shift+, (<)
  assert.equal(resolveFileListKey(keyOf('\x1b[46:62;6u')).type, 'history-forward'); // Ctrl+Shift+. (>)
  assert.equal(resolveFileListKey(keyOf('\x1b[56:42;6u')).type, 'invert-selection'); // Ctrl+Shift+8 (*)
  assert.equal(resolveFileListKey(keyOf('\x1b[91:123;6u'), { searchActive: true }).type, 'prev-match'); // Ctrl+Shift+[ ({)
  assert.equal(resolveFileListKey(keyOf('\x1b[93:125;8u'), { searchActive: true }).type, 'next-match'); // Ctrl+Alt+Shift+] (})

  // Shifted symbol pairs without explicit `:shifted` (CSI u & modifyOtherKeys):
  // Ctrl/Alt/Ctrl+Alt without Shift -> unshifted action; Shift/Alt+Shift/Ctrl+Shift/Ctrl+Alt+Shift -> shifted action
  const shiftedPairCases = [
    ['/', 'find', '?', 'help'],
    [',', 'insert-filename', '<', 'history-back'],
    ['.', 'start-dir', '>', 'history-forward'],
    ['=', 'invert-selection', '+', 'select-pattern'],
  ];
  for (const [unshifted, unshiftedAct, shifted, shiftedAct] of shiftedPairCases) {
    const ucp = unshifted.codePointAt(0);
    const scp = shifted.codePointAt(0);
    for (const mod of [3, 5, 7]) { // Alt, Ctrl, Ctrl+Alt (no Shift)
      assert.equal(resolveFileListKey(keyOf(`\x1b[${ucp};${mod}u`)).type, unshiftedAct, `CSI u ${unshifted} mod=${mod}`);
      assert.equal(resolveFileListKey(keyOf(`\x1b[27;${mod};${ucp}~`)).type, unshiftedAct, `modifyOtherKeys ${unshifted} mod=${mod}`);
      assert.equal(resolveFileListKey(keyOf(`\x1b[${scp};${mod}u`)).type, shiftedAct, `CSI u ${shifted} mod=${mod}`);
    }
    for (const mod of [2, 4, 6, 8]) { // Shift, Alt+Shift, Ctrl+Shift, Ctrl+Alt+Shift
      assert.equal(resolveFileListKey(keyOf(`\x1b[${ucp};${mod}u`)).type, shiftedAct, `CSI u Shift+${unshifted} mod=${mod}`);
      assert.equal(resolveFileListKey(keyOf(`\x1b[27;${mod};${ucp}~`)).type, shiftedAct, `modifyOtherKeys Shift+${unshifted} mod=${mod}`);
      assert.equal(resolveFileListKey(keyOf(`\x1b[${scp};${mod}u`)).type, shiftedAct, `CSI u Shift+${shifted} mod=${mod}`);
    }
  }
  // Ctrl+Shift+8 / Alt+Shift+8 without `:shifted` -> '*' (invert-selection)
  assert.equal(resolveFileListKey(keyOf('\x1b[56;4u')).type, 'invert-selection');
  assert.equal(resolveFileListKey(keyOf('\x1b[56;6u')).type, 'invert-selection');
  assert.equal(resolveFileListKey(keyOf('\x1b[27;6;56~')).type, 'invert-selection');
  assert.deepEqual(resolveFileListKey(keyOf('\t'), { searchActive: true }), { type: 'toggle-cmdline', clearSearch: true }); // Tab exits search and enters command line
  assert.deepEqual(resolveFileListKey(keyOf('\x1b[Z'), { searchActive: true }), { type: 'toggle-cmdline', clearSearch: true }); // Shift+Tab exits search and enters command line
  assert.equal(resolveFileListKey(keyOf('\t'), { searchActive: false }).type, 'toggle-cmdline'); // Tab enters command line
  assert.equal(resolveFileListKey(keyOf('\x1b[Z'), { searchActive: false }).type, 'toggle-cmdline'); // Shift+Tab enters command line
  assert.equal(resolveFileListKey(keyOf(':'), { searchActive: false }), null); // : no longer enters command line
  assert.equal(resolveFileListKey(keyOf(';'), { searchActive: false }), null); // ; no longer enters command line
  assert.equal(resolveFileListKey(keyOf('"'), { searchActive: false }).type, 'cmdline-filename'); // " starts fresh command with filename
  assert.equal(resolveFileListKey(keyOf("'"), { searchActive: false }).type, 'cmdline-filename'); // ' also starts fresh command with filename
  assert.equal(resolveFileListKey(keyOf('\x1b[39:34;2u'), { searchActive: false }).type, 'cmdline-filename'); // Kitty Shift+' (")
  assert.equal(resolveFileListKey(keyOf('\x1b[32;2u')).type, 'toggle-selection'); // Shift+Space

  // SetupView with combined modifiers
  const { SetupController } = await import('../../src/ui/views/SetupView.js');
  const { DEFAULT_CONFIG } = await import('../../src/config/schema.js');
  for (const raw of ['\x1b[115;6u', '\x1bS', '\x1b\x13', '\x1b[115;8u']) {
    const ctrl = new SetupController({ config: DEFAULT_CONFIG, envInfo: null });
    assert.equal(ctrl.handleKey(keyOf(raw)).action, 'save');
  }

  // CommandLineController: Ctrl+Enter, Ctrl+Shift+Enter, Ctrl+Alt+J insert newline
  const { CommandLineController } = await import('../../src/core/cmdline-controller.js');
  for (const raw of ['\x1b[13;5u', '\x1b[13;6u', '\x1b\n']) {
    const cmd = new CommandLineController();
    cmd.focus();
    cmd.handleKey(keyOf('a'));
    const res = cmd.handleKey(keyOf(raw));
    assert.equal(res.action, 'none');
    assert.equal(cmd.lineCount, 2);
  }

  // EditorController: Ctrl+P / Ctrl+Shift+P / Ctrl+Alt+P format JSON
  const { EditorController } = await import('../../src/ui/views/EditorView.js');
  for (const raw of ['\x10', '\x1b[112;6u', '\x1b\x10']) {
    const ed = new EditorController({ filePath: 'a.json', name: 'a.json', content: '{"a":1}' });
    await ed.handleKey(keyOf(raw));
    assert.ok(ed.buffer.getText().includes('\n'));
  }

  // TextEditorBuffer: Ctrl+Shift+C is recognized as copy even without selection
  const { TextEditorBuffer } = await import('../../src/core/text-editor-buffer.js');
  const buf = new TextEditorBuffer('hello');
  assert.equal(buf.handleKey(keyOf('\x1b[99;6u'), { useSystemClipboard: false }), true);
});


test('dot returns from another location to the launch directory', async () => {
  const app = new MdirApp({ startPath: '/launch', platform: 'linux' });
  app.workspaces = new WorkspaceManager({ launchLocation: localLocation('/launch', 'linux'), homeDir: '/home', platform: 'linux' });
  app.workspaces.current.location = localLocation('/other', 'linux');
  let loaded;
  app.loadLocation = async (location, options) => { loaded = { location, options }; app.workspaces.current.location = location; };
  await app.executeFileListAction(resolveFileListKey(keyOf('.')));
  assert.equal(app.ws.location.path, '/launch');
  assert.equal(loaded.options.recordHistory, true);
});

test('file list jump-search finds the nearest next match after the cursor and keeps origin across refine/backspace', async () => {
  const app = new MdirApp({ startPath: '/work', platform: 'linux' });
  app.workspaces = new WorkspaceManager({ launchLocation: localLocation('/work', 'linux'), homeDir: '/home', platform: 'linux' });
  app.visibleEntries = [
    { kind: 'file', name: 'alpha.txt', path: '/work/alpha.txt' },
    { kind: 'file', name: 'app.txt', path: '/work/app.txt' },
    { kind: 'file', name: 'archive.txt', path: '/work/archive.txt' },
    { kind: 'file', name: 'beta.txt', path: '/work/beta.txt' },
  ];
  app.ws.cursor = 1; // app.txt

  // Typing 'a' from app.txt jumps to nearest next match archive.txt (2), not alpha.txt (0)
  await app.executeFileListAction({ type: 'jump-search', text: 'a' });
  assert.equal(app.ws.cursor, 2);

  // Refining 'a' -> 'ar' keeps archive.txt (2)
  await app.executeFileListAction({ type: 'jump-search', text: 'r' });
  assert.equal(app.ws.cursor, 2);

  // Backspace back to 'a' still resolves from origin (1) -> archive.txt (2)
  await app.executeFileListAction({ type: 'search-backspace' });
  assert.equal(app.ws.cursor, 2);

  // Starting a fresh search from beta.txt (3) wraps around to alpha.txt (0)
  await app.executeFileListAction({ type: 'cancel-search' });
  app.ws.cursor = 3;
  await app.executeFileListAction({ type: 'jump-search', text: 'a' });
  assert.equal(app.ws.cursor, 0);
});
