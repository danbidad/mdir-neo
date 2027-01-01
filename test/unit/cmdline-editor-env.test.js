import assert from 'node:assert/strict';
import test from 'node:test';
import { CommandLineController } from '../../src/core/cmdline-controller.js';
import { readClipboard, writeClipboard } from '../../src/core/clipboard.js';
import { detectEnvironment } from '../../src/core/env-detect.js';
import { formatDocument } from '../../src/core/formatter.js';
import { escapeShellArg, formatExecutablePrefill } from '../../src/core/shell-escape.js';
import { detectLanguage, tokenizeLine } from '../../src/core/syntax.js';
import { analyzeJobTemplate, detectJobTarget, expandCommandTemplate, listJobMenuEntries, normalizeJobFolder } from '../../src/core/templates.js';
import { TextEditorBuffer } from '../../src/core/text-editor-buffer.js';
import { parseKeys } from '../../src/input/key-parser.js';

const keyOf = raw => parseKeys(raw, { flushEscape: true }).events[0];

test('CommandLineController toggles focus on Tab preserving text, clears and exits on Esc, supports multiline and Enter confirm', () => {
  const cmd = new CommandLineController(['git status', 'ls -la']);
  cmd.focus();
  cmd.editor.insertText('echo ');
  cmd.insertFilenames(['hello world.txt'], 'posix');
  assert.equal(cmd.text, "echo 'hello world.txt' ");

  // Empty command line or non-space prefix gets one leading space on insertFilenames / insertPath
  const cmdLeading = new CommandLineController();
  cmdLeading.insertFilenames(['alpha.txt'], 'posix');
  assert.equal(cmdLeading.text, ' alpha.txt ');
  cmdLeading.insertFilenames(['beta.txt'], 'posix');
  assert.equal(cmdLeading.text, ' alpha.txt beta.txt ');
  cmdLeading.clear();
  cmdLeading.editor.insertText('cat');
  cmdLeading.insertFilenames(['alpha.txt'], 'posix');
  assert.equal(cmdLeading.text, 'cat alpha.txt ');
  cmdLeading.clear();
  cmdLeading.insertPath('/tmp/work', 'posix');
  assert.equal(cmdLeading.text, ' /tmp/work ');
  // Completion uses replaceRange and does not add a leading space
  cmdLeading.clear();
  cmdLeading.editor.insertText('al');
  cmdLeading.replaceRange(0, 2, 'alpha.txt');
  assert.equal(cmdLeading.text, 'alpha.txt');

  // Tab blurs back to file list while preserving typed text and visibility
  assert.equal(cmd.handleKey(keyOf('\t')).action, 'blur');
  assert.equal(cmd.focused, false);
  assert.equal(cmd.visible, true);
  assert.equal(cmd.text, "echo 'hello world.txt' ");

  // hide() hides bottom bar while still preserving text; focus() restores it
  cmd.hide();
  assert.equal(cmd.visible, false);
  assert.equal(cmd.text, "echo 'hello world.txt' ");
  cmd.focus();
  assert.equal(cmd.visible, true);
  assert.equal(cmd.text, "echo 'hello world.txt' ");

  // Esc clears typed text and exits command-line mode
  const escCmd = new CommandLineController();
  escCmd.focus();
  escCmd.editor.insertText('git status');
  assert.equal(escCmd.handleKey(keyOf('\x1b')).action, 'blur');
  assert.equal(escCmd.focused, false);
  assert.equal(escCmd.visible, false);
  assert.equal(escCmd.text, '');

  // Legacy Ctrl+Enter / Ctrl+J (0x0A) inserts newline cleanly without triggering execute
  cmd.focus();
  const nlRes = cmd.handleKey(keyOf('\n'));
  assert.equal(nlRes.action, 'none');
  cmd.editor.insertText('second line');
  assert.equal(cmd.lineCount, 2);

  // modifyOtherKeys Ctrl+Enter & Shift+Enter also insert newline
  assert.equal(cmd.handleKey(keyOf('\x1b[27;5;13~')).action, 'none');
  assert.equal(cmd.lineCount, 3);
  assert.equal(cmd.handleKey(keyOf('\x1b[27;2;13~')).action, 'none');
  assert.equal(cmd.lineCount, 4);

  // F1 (help), F3 (History), F4 (Job), F5 (select/completion), F9 (Disabled), F10 (Tree), F11 (Bookmarks), F12 (Quit), and Any+Up/Down (History popup)
  assert.equal(cmd.handleKey(keyOf('\x1bOP')).action, 'help');
  assert.equal(cmd.handleKey(keyOf('\x1bOR')).action, 'open-history');
  assert.equal(cmd.handleKey(keyOf('\x1bOS')).action, 'open-job');
  assert.equal(cmd.handleKey(keyOf('\x1b[15~')).action, 'complete');
  assert.equal(cmd.handleKey(keyOf('\x1b[20~')).action, 'none');
  assert.equal(cmd.handleKey(keyOf('\x1b[21~')).action, 'insert-mcd');
  assert.equal(cmd.handleKey(keyOf('\x1b[23~')).action, 'insert-bookmark');
  assert.equal(cmd.handleKey(keyOf('\x1b[24~')).action, 'quit');
  for (const raw of ['\x1b[1;2A', '\x1b[1;2B', '\x1b[1;3A', '\x1b[1;3B', '\x1b[1;5A', '\x1b[1;5B']) {
    assert.equal(cmd.handleKey(keyOf(raw)).action, 'open-history');
  }

  // Ctrl / Alt / Ctrl+Shift / Alt+Shift combos work for H/J/T/B/Q/S, while plain Shift types uppercase letters
  const comboCases = [
    ['h', 104, 'open-history'],
    ['j', 106, 'open-job'],
    ['t', 116, 'insert-mcd'],
    ['b', 98, 'insert-bookmark'],
    ['q', 113, 'quit'],
    ['s', 115, 'save-job'],
  ];
  for (const [ch, code, expected] of comboCases) {
    assert.equal(cmd.handleKey(keyOf(`\x1b${ch}`)).action, expected); // Alt+key
    assert.equal(cmd.handleKey(keyOf(`\x1b${ch.toUpperCase()}`)).action, expected); // Alt+Shift+key
    assert.equal(cmd.handleKey(keyOf(`\x1b[${code};5u`)).action, expected); // Ctrl+key
    assert.equal(cmd.handleKey(keyOf(`\x1b[${code};6u`)).action, expected); // Ctrl+Shift+key
    assert.equal(cmd.handleKey(keyOf(`\x1b[${code};7u`)).action, expected); // Ctrl+Alt+key
    assert.equal(cmd.handleKey(keyOf(`\x1b[${code};8u`)).action, expected); // Ctrl+Alt+Shift+key
  }
  const typingCmd = new CommandLineController();
  typingCmd.focus();
  for (const ch of ['H', 'J', 'T', 'B', 'Q', 'S']) {
    assert.equal(typingCmd.handleKey(keyOf(ch)).action, 'none');
  }
  assert.equal(typingCmd.text, 'HJTBQS');

  // Enter triggers confirm-execute rather than executing immediately
  const res = cmd.handleKey(keyOf('\r'));
  assert.equal(res.action, 'confirm-execute');
  assert.ok(res.command.includes('second line'));
});

test('Shell escaping & unified Job Menu template analysis/expansion', () => {
  assert.equal(escapeShellArg("a'b c", 'posix'), "'a'\\''b c'");
  assert.equal(escapeShellArg("a'b c", 'powershell'), "'a''b c'");
  assert.equal(formatExecutablePrefill('run.sh', { platform: 'linux', dialect: 'posix' }), './run.sh ');
  assert.equal(formatExecutablePrefill('app.exe', { platform: 'win32', dialect: 'powershell' }), '.\\app.exe ');

  const { target, items } = detectJobTarget([], { kind: 'file', name: 'a.log' });
  assert.equal(target, 'single-file');
  assert.equal(normalizeJobFolder('/Git\\Status/'), 'Git/Status');
  assert.equal(analyzeJobTemplate('grep "{{cursor}}" {{file}}', items).canRunNow, false);
  assert.equal(analyzeJobTemplate('wc -l {{files}}', items).canRunNow, true);
  assert.equal(analyzeJobTemplate('du -sh {{dir}}', items).canRunNow, false);
  assert.equal(analyzeJobTemplate('git status -sb', items).canRunNow, true);

  const listed = listJobMenuEntries([
    { id: '1', name: 'Grep', folder: '파일', template: 'grep "{{cursor}}" {{file}}' },
    { id: '2', name: 'Status', folder: '', template: 'git status -sb' },
  ], ['Git'], '', items);
  assert.equal(listed.folders.length, 2);
  assert.equal(listed.jobs.length, 1);

  const exp = expandCommandTemplate('grep "{{cursor}}" {{file}}', { file: 'my log.txt', dialect: 'posix' });
  assert.equal(exp.command, "grep \"\" 'my log.txt'");
  assert.equal(exp.cursorOffset, 6);
});

test('TextEditorBuffer supports word navigation, selection, undo/redo, and find/replace', () => {
  const ed = new TextEditorBuffer('hello world\nfoo bar', { multiline: true });
  ed.setCursor(0, 0);
  ed.moveRight({ word: true, select: true });
  assert.equal(ed.getSelectedText(), 'hello ');
  ed.insertText('hi ');
  assert.equal(ed.getText(), 'hi world\nfoo bar');
  assert.equal(ed.undo(), true);
  assert.equal(ed.getText(), 'hello world\nfoo bar');
  assert.equal(ed.redo(), true);
  assert.equal(ed.replaceAll('foo', 'baz'), 1);
  assert.equal(ed.getText(), 'hi world\nbaz bar');
});

test('Formatter pretty-prints JSON/XML/HTML and reports line/col on error without mutating', () => {
  const j = formatDocument('{"a":1,"b":[2,3]}', 'json');
  assert.equal(j.ok, true);
  assert.ok(j.formatted.includes('\n  "a": 1,'));

  const badJ = formatDocument('{"a": }', 'json');
  assert.equal(badJ.ok, false);
  assert.ok(badJ.line >= 1);

  const x = formatDocument('<root><item id="1">hi</item></root>', 'xml');
  assert.equal(x.ok, true);
  assert.ok(x.formatted.includes('  <item id="1">hi</item>'));

  const badX = formatDocument('<root><item></wrong></root>', 'xml');
  assert.equal(badX.ok, false);

  assert.equal(detectLanguage('config.json'), 'json');
  assert.ok(tokenizeLine('{"key": 42}', 'json').some(t => t.colorKey === 'syntaxKeyword'));
});

test('detectEnvironment excludes GUI and audio associations on headless Linux server', async () => {
  const envInfo = await detectEnvironment({
    platform: 'linux',
    env: { SSH_CONNECTION: '1 2 3 4', TERM: 'xterm-256color' },
    whichImpl: async () => null,
    checkAccess: async () => { throw new Error('ENOENT'); },
  });
  assert.equal(envInfo.hasGui, false);
  assert.equal(envInfo.hasSound, false);
  assert.equal(envInfo.graphicsProtocol, 'ansi-block');
  assert.equal(envInfo.defaultAssociations['.mp3'], undefined);
  assert.ok(envInfo.defaultAssociations['.png'].every(r => r.mode !== 'gui'));
  assert.ok(envInfo.recommendedTools.some(t => t.name === 'pdftotext' && !t.installed));
});

test('Windows clipboard read/write uses raw UTF-8 Console.Out.Write without appending trailing newline', () => {
  const calls = [];
  const fakeExec = (file, args, opts) => {
    calls.push({ file, args, opts });
    if (args.some(a => a.includes('Get-Clipboard'))) return '한글 text';
    return '';
  };

  assert.equal(writeClipboard('한글 text', { platform: 'win32', execFileSyncImpl: fakeExec }), true);
  assert.equal(readClipboard({ platform: 'win32', execFileSyncImpl: fakeExec }), '한글 text');
  assert.equal(calls.length, 2);
  assert.ok(calls[0].args[3].includes('UTF8Encoding($false)'));
  assert.ok(calls[0].args[3].includes('Set-Clipboard'));
  assert.ok(calls[1].args[3].includes('UTF8Encoding($false)'));
  assert.ok(calls[1].args[3].includes('[Console]::Out.Write($c)'));
});
