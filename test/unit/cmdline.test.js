import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createCommandLine, editCommandLine, getCommandTemplate, historyDown, historyUp, insertTokenAtCursor,
  readCommandHistoryEntry, serializeCommandHistoryEntry,
} from '../../src/core/cmdline.js';
import {completeCommandLine, extractTokenAtCursor} from '../../src/core/completion.js';
import {expandMacros} from '../../src/core/macros.js';

test('edits decomposed Hangul and emoji at grapheme boundaries', () => {
  const value = '한글👩‍💻';
  const original = Object.freeze(createCommandLine(value));
  const beforeEmoji = editCommandLine(original, 'left');
  assert.equal(beforeEmoji.cursor, '한글'.length);
  assert.equal(editCommandLine(beforeEmoji, 'right').cursor, value.length);
  assert.equal(editCommandLine(beforeEmoji, 'erase-forward').value, '한글');
  assert.equal(editCommandLine(original, 'erase-backward').value, '한글');
  const start = editCommandLine(original, 'home');
  assert.equal(editCommandLine(start, 'erase-forward').value, '글👩‍💻');
  assert.equal(editCommandLine(start, 'end').cursor, value.length);
  const inserted = editCommandLine(createCommandLine('ᄒ'), 'insert-text', 'ᅡᆫ');
  assert.equal(editCommandLine(inserted, 'erase-backward').value, '');
  assert.deepEqual(editCommandLine(original, 'clear'), createCommandLine());
});

test('moves by words and inserts shell tokens with optional space padding', () => {
  const original = createCommandLine('git  한글');
  const beforeWord = editCommandLine(original, 'word-left');
  assert.equal(beforeWord.cursor, 5);
  assert.equal(editCommandLine(beforeWord, 'word-left').cursor, 0);
  assert.equal(editCommandLine({...original, cursor: 0}, 'word-right').cursor, 5);
  assert.equal(editCommandLine(original, 'erase-word').value, 'git  ');
  const state = {...createCommandLine('cat 다음'), cursor: 3};
  const inserted = insertTokenAtCursor(state, "한 글's.txt", {quote: true, shell: 'posix'});
  assert.equal(inserted.value, "cat '한 글'\\''s.txt' 다음");
  assert.equal(inserted.value.slice(inserted.cursor), ' 다음');
  assert.equal(insertTokenAtCursor(original, '%F').value, 'git  한글 %F ');
  assert.equal(insertTokenAtCursor(state, '%F', {padSpace: false}).value, 'cat%F 다음');
});

test('filters newest-first history and restores the draft after Down', () => {
  const history = ['git status', 'ls -l', 'git show', 'git add .'];
  const draft = createCommandLine('git s');
  const newest = historyUp(draft, history);
  const older = historyUp(newest, history);
  assert.equal(newest.value, 'git status');
  assert.equal(older.value, 'git show');
  assert.deepEqual(historyUp(older, history), older);
  assert.deepEqual(historyDown(older, history), newest);
  assert.deepEqual(historyDown(newest, history), draft);
  assert.deepEqual(historyUp(createCommandLine('missing'), history), createCommandLine('missing'));
  assert.equal(historyUp(historyUp(createCommandLine(), history), history).value, 'ls -l');
  const edited = editCommandLine(older, 'insert-text', ' HEAD');
  assert.equal(edited.historyIndex, -1);
  assert.equal(edited.historyPrefix, null);
});

test('extracts the decoded prefix and the full replacement bounds', () => {
  const value = 'cat "한 글/오래된 이름" --verbose';
  const cursor = value.indexOf('래');
  assert.deepEqual(extractTokenAtCursor(value, cursor, 'posix'), {
    start: 4, end: value.indexOf(' --'), prefix: '한 글/오', first: false,
  });
  assert.equal(extractTokenAtCursor('cat one\\ two', 12, 'posix').prefix, 'one two');
  const powershell = "cd 'C:\\A''s folder'";
  assert.equal(extractTokenAtCursor(powershell, powershell.length, 'powershell').prefix, "C:\\A's folder");
  assert.deepEqual(extractTokenAtCursor('cat ', 4, 'posix'), {start: 4, end: 4, prefix: '', first: false});
});

const complete = (value, options = {}) => completeCommandLine({
  value, cursor: value.length, cwd: '/work/app', platform: 'linux', ...options,
});

test('completes quoted relative paths and preserves text after the token', async () => {
  const value = 'cd "../한 글/프xx" --';
  const seen = [];
  const result = await complete(value, {
    cursor: value.indexOf('xx'),
    listDir: async target => {
      seen.push(target);
      return {entries: [{name: '프로젝트 팀', kind: 'directory'}]};
    },
  });
  assert.deepEqual(seen, ['/work/한 글']);
  assert.deepEqual(result, {
    value: "cd '../한 글/프로젝트 팀/' --",
    cursor: "cd '../한 글/프로젝트 팀/'".length,
    literalRanges: [[3, "cd '../한 글/프로젝트 팀/'".length]],
    completion: null,
  });
});

test('uses POSIX case sensitivity and Windows case-insensitive absolute paths', async () => {
  const entries = [{name: "O'Brien.txt", kind: 'file'}];
  assert.equal((await complete('cat o', {entries})).value, 'cat o');
  assert.equal((await complete('cat O', {entries})).value, "cat 'O'\\''Brien.txt'");
  const result = await complete('cd "D:\\Program F', {
    platform: 'win32', cwd: 'C:\\work',
    listDir: target => {
      assert.equal(target, 'D:\\');
      return [{name: 'program files', kind: 'directory'}];
    },
  });
  assert.equal(result.value, "cd 'D:\\program files\\'");
  assert.equal((await complete('/u', {
    listDir: target => {
      assert.equal(target, '/');
      return [{name: 'usr', kind: 'directory'}];
    },
  })).value, '/usr/');
});

test('extends the common prefix, then cycles candidates in both directions', async () => {
  const entries = [{name: '한글 one', kind: 'file'}, {name: '한글 two', kind: 'directory'}];
  const first = await complete('cat 한', {entries});
  assert.equal(first.value, "cat '한글 '");
  assert.deepEqual(first.completion.candidates, ['한글 one', '한글 two/']);
  const tab = (result, reverse = false) => complete(result.value, {...result, reverse});
  const last = await tab(first, true);
  assert.equal(last.value, "cat '한글 two/'");
  const next = await tab(last);
  assert.equal(next.value, "cat '한글 one'");
  assert.deepEqual(await tab(next, true), last);
  assert.equal(editCommandLine(last, 'left').completion, null);
});

test('completes a first command token from unique names in history', async () => {
  const history = ['git status', 'git show', 'grep word'];
  assert.equal((await complete('gi', {history})).value, 'git');
  const result = await complete('g', {history});
  assert.equal(result.value, 'g');
  assert.deepEqual(result.completion.candidates, ['git', 'grep']);
});

const expandLine = state => expandMacros(getCommandTemplate(state), {
  cwd: '/work/app', platform: 'linux', entry: {name: 'selected.txt'},
});

test('preserves inserted filenames and directory paths across edits', () => {
  let line = createCommandLine('echo');
  for (const token of ['report%F.txt', '/work/%D 폴더', '/quick/!.!']) {
    line = insertTokenAtCursor(line, token, {quote: true, shell: 'posix'});
  }
  const literal = line.value;
  line = editCommandLine(line, 'home');
  line = editCommandLine(line, 'insert-text', '  ');
  line = editCommandLine(line, 'erase-backward');
  line = editCommandLine(line, 'end');
  line = insertTokenAtCursor(line, '%F', {padSpace: false});
  assert.equal(expandLine(line).command, ' ' + literal + 'selected.txt');
  assert.equal(expandLine(line).needsDirectoryPicker, false);

  const cursor = line.value.indexOf('report') + 'report'.length;
  line = editCommandLine({...line, cursor}, 'erase-backward');
  assert.equal(expandLine(line).command, ' ' + literal.replace('report', 'repor') + 'selected.txt');
  assert.equal(expandLine(editCommandLine(line, 'clear')).command, '');
});

test('restores literals through persisted history, history navigation and drafts', () => {
  const saved = insertTokenAtCursor(createCommandLine('echo'), 'report%F.txt', {quote: true, shell: 'posix'});
  const entry = JSON.parse(JSON.stringify(serializeCommandHistoryEntry(saved)));
  const restored = readCommandHistoryEntry(entry);
  assert.equal(expandLine(createCommandLine(restored.value, restored)).command, saved.value);

  const draft = insertTokenAtCursor(createCommandLine('echo '), 'report%F', {quote: true, padSpace: false});
  const newestEntry = serializeCommandHistoryEntry(editCommandLine(saved, 'insert-text', '%F'));
  const history = [newestEntry, entry, 'echo %F'];
  const newest = historyUp(draft, history);
  const older = historyUp(newest, history);
  assert.equal(expandLine(older).command, saved.value);
  assert.equal(expandLine(historyDown(older, history)).command, saved.value + 'selected.txt');
  assert.equal(expandLine(historyDown(newest, history)).command, draft.value);
  assert.equal(expandLine(historyUp(createCommandLine(), [history.at(-1)])).command, 'echo selected.txt');
  assert.equal(serializeCommandHistoryEntry(createCommandLine('echo %F')), 'echo %F');
});

test('completion preserves macro-like literals when cycling and editing', async () => {
  const entries = [{name: 'report%F.txt', kind: 'file'}, {name: 'report%P.txt', kind: 'file'}];
  const line = await complete('echo rep', {entries});
  assert.equal(expandLine(line).command, 'echo report%');
  const first = await complete(line.value, {...line, entries});
  const second = await complete(first.value, {...first, entries});
  const edited = editCommandLine(second, 'insert-text', ' %F');
  assert.equal(expandLine(first).command, 'echo report%F.txt');
  assert.equal(expandLine(edited).command, 'echo report%P.txt selected.txt');
  assert.equal(expandLine(edited).promptBeforeRun, false);
  assert.equal((await complete('ec', {history: [serializeCommandHistoryEntry(first)]})).value, 'echo');
});
