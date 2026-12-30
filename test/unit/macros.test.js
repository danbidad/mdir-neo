import test from 'node:test';
import assert from 'node:assert/strict';
import { expandMacros, detectMacroDirectives, quoteForShell } from '../../src/core/macros.js';

test('expands tokens in one pass and respects priority', () => {
  const context = { cwd: '/tmp/example.dir', entry: { name: 'hello.txt' }, quote: false, platform: 'linux', qcd: [{ path: '/one' }, ...Array(8).fill(null), { path: '/ten' }] };
  const result = expandMacros('!\\!.!|!.!|!,|,!|!\\|!:|%A|%1|%0|%D|%P|%%', context);
  assert.equal(result.command, '/tmp/example.dir/hello.txt|hello.txt|hello|txt|/tmp/example.dir/|/|example|/one|/ten|||');
  assert.equal(result.needsDirectoryPicker, true);
  assert.equal(result.promptBeforeRun, true);
  assert.equal(result.pauseAfterRun, true);
});

test('dotfiles, selected entries and missing work directory', () => {
  const result = expandMacros('!,|,!|%s|%w', { cwd: '/', entry: { name: '.env' }, selectedEntries: [{ name: 'a b' }, { name: '한글' }], platform: 'linux' });
  assert.equal(result.command, ".env||'a b' '한글'|");
  assert.equal(result.warnings.length, 1);
});

test('directive detection and picked directory', () => {
  assert.deepEqual(detectMacroDirectives('%% %d %p'), { needsDirectoryPicker: true, promptBeforeRun: true, pauseAfterRun: true });
  assert.equal(expandMacros('%D', { cwd: '/', pickedDir: '/a b', platform: 'linux' }).command, "'/a b'");
});

test('shell quoting', () => {
  assert.equal(quoteForShell("a'b", 'posix'), "'a'\\''b'");
  assert.equal(quoteForShell("a'b", 'powershell'), "'a''b'");
  assert.equal(quoteForShell('a & b', 'cmd'), '"a & b"');
  assert.throws(() => quoteForShell('%PATH%', 'cmd'));
});

const windows = {cwd: 'C:\\한글 폴더', entry: {name: '한글 파일.txt'}, platform: 'win32', shell: 'cmd'};

test('scans complete cmd variables before checking Mdir macros at the same position', () => {
  const variables = 'echo %PATH% "%D%" %ProgramFiles(x86)% "%FOLDER NAME%" %FANCY_NAME:~0,2%';
  const options = {shell: 'cmd'};
  assert.deepEqual(detectMacroDirectives(variables, options), {
    needsDirectoryPicker: false, promptBeforeRun: false, pauseAfterRun: false,
  });
  const template = variables + ' %F %P %D %%';
  const expanded = expandMacros(template, windows);
  assert.equal(expanded.command, variables + ' "한글 파일.txt"   ');
  const {command, warnings, ...directives} = expanded;
  assert.deepEqual(detectMacroDirectives(template, options), directives);
  assert.deepEqual(directives, {needsDirectoryPicker: true, promptBeforeRun: true, pauseAfterRun: true});
});

test('renders a single literal argument in both bare and prequoted forms', () => {
  for (const shell of ['posix', 'powershell', 'cmd']) {
    const expected = shell === 'cmd' ? 'echo "한글 파일.txt"' : "echo '한글 파일.txt'";
    assert.equal(expandMacros('echo %F', {...windows, shell}).command, expected);
    assert.equal(expandMacros('echo "%F"', {...windows, shell}).command, expected);
  }
  const trailing = '"C:\\한글 폴더\\\\"';
  assert.equal(expandMacros('echo "!\\"', windows).command, 'echo ' + trailing);
  assert.equal(expandMacros('echo !\\', windows).command, 'echo ' + trailing);
  assert.equal(expandMacros("echo '%F'", {...windows, shell: 'posix', entry: null}).command, "echo ''");
});

test('rejects composite, nested and quoted multi-selection macros with Korean reasons', () => {
  for (const template of [
    'echo --file=%F', 'echo "prefix %F"', 'echo "%F"suffix', 'echo "%F',
    'echo "$(echo %F)"', 'echo $(echo ok)%F', 'echo "$(echo ok) %F"',
    'echo %F$(echo ok)', 'echo `echo %F`', 'echo "%S"', 'echo "%%"',
  ]) {
    assert.throws(() => expandMacros(template, {...windows, shell: 'posix'}), /매크로/, template);
  }
  assert.throws(() => expandMacros('echo "%S"', windows), /따옴표/);
  assert.equal(expandMacros('echo \\%F', {...windows, shell: 'posix'}).command, 'echo \\%F');
});

test('keeps cmd rejection for unsafe literal values, even in existing quotes or a list', () => {
  for (const name of ['a%b', 'a!b', 'a"b', 'a\rb', 'a\nb', 'a\0b']) {
    assert.throws(() => quoteForShell(name, 'cmd'), /명령 인수/);
    assert.throws(() => expandMacros('echo "%F"', {...windows, entry: {name}}), /명령 인수/);
    assert.throws(() => expandMacros('echo %S', {...windows, selectedEntries: [windows.entry, {name}]}), /명령 인수/);
  }
  assert.equal(expandMacros('echo %S', {
    ...windows, selectedEntries: [windows.entry, {name: 'two words'}, {name: 'plain.txt'}],
  }).command, 'echo "한글 파일.txt" "two words" plain.txt');
});
