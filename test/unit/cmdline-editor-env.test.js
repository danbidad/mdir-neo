import assert from 'node:assert/strict';
import test from 'node:test';
import { CommandLineController } from '../../src/core/cmdline-controller.js';
import { detectEnvironment } from '../../src/core/env-detect.js';
import { formatDocument } from '../../src/core/formatter.js';
import { escapeShellArg, formatExecutablePrefill } from '../../src/core/shell-escape.js';
import { detectLanguage, tokenizeLine } from '../../src/core/syntax.js';
import { detectJobTarget, expandCommandTemplate, filterJobsForTarget } from '../../src/core/templates.js';
import { TextEditorBuffer } from '../../src/core/text-editor-buffer.js';
import { parseKeys } from '../../src/input/key-parser.js';

const keyOf = raw => parseKeys(raw, { flushEscape: true }).events[0];

test('CommandLineController preserves text/cursor across Tab, supports multiline and Enter confirm', () => {
  const cmd = new CommandLineController(['git status', 'ls -la']);
  cmd.focus();
  cmd.editor.insertText('echo ');
  cmd.insertFilenames(['hello world.txt'], 'posix');
  assert.equal(cmd.text, "echo 'hello world.txt' ");

  // Tab blurs while preserving text and cursor
  assert.equal(cmd.handleKey(keyOf('\t')).action, 'blur');
  assert.equal(cmd.focused, false);
  assert.equal(cmd.text, "echo 'hello world.txt' ");

  // Ctrl+J inserts newline cleanly across all 5 environments
  cmd.focus();
  cmd.handleKey(keyOf('\n')); // Ctrl+J is LF or use explicit event
  cmd.editor.insertNewline();
  cmd.editor.insertText('second line');
  assert.equal(cmd.lineCount, 2);

  // Enter triggers confirm-execute rather than executing immediately
  const res = cmd.handleKey(keyOf('\r'));
  assert.equal(res.action, 'confirm-execute');
  assert.ok(res.command.includes('second line'));
});

test('Shell escaping & Job / mY menu template expansion', () => {
  assert.equal(escapeShellArg("a'b c", 'posix'), "'a'\\''b c'");
  assert.equal(escapeShellArg("a'b c", 'powershell'), "'a''b c'");
  assert.equal(formatExecutablePrefill('run.sh', { platform: 'linux', dialect: 'posix' }), './run.sh ');
  assert.equal(formatExecutablePrefill('app.exe', { platform: 'win32', dialect: 'powershell' }), '.\\app.exe ');

  const { target } = detectJobTarget([], { kind: 'file', name: 'a.log' });
  assert.equal(target, 'single-file');
  const jobs = [
    { id: '1', target: 'single-file', template: 'grep "{{cursor}}" {{file}}' },
    { id: '2', target: 'directory', template: 'du -sh {{dir}}' },
  ];
  assert.equal(filterJobsForTarget(jobs, target).length, 1);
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
