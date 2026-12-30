import path from 'node:path';
import {getCommandTemplate, readCommandHistoryEntry, replaceCommandLineText} from './cmdline.js';
import {quoteForShell} from './macros.js';

const graphemes = new Intl.Segmenter(undefined, {granularity: 'grapheme'});
const defaultShell = platform => platform === 'win32' ? 'powershell' : 'posix';

function readToken(value, start, cursor, shell) {
  let quote = null;
  let prefix = '';
  let end = start;
  while (end < value.length) {
    const char = value[end];
    const next = value[end + 1];
    if (!quote && /\s/u.test(char)) break;

    const escaped = next !== undefined && (
      (shell === 'posix' && char === '\\' && (
        !quote || (quote === '"' && /["\\$`]/u.test(next))
      )) ||
      (shell === 'powershell' && (
        (char === '`' && quote !== "'") || (quote === "'" && char === "'" && next === "'")
      ))
    );
    if (escaped) {
      if (end + 1 < cursor) prefix += next;
      end += 2;
      continue;
    }

    if (char === quote) quote = null;
    else if (!quote && (char === '"' || (char === "'" && shell !== 'cmd'))) quote = char;
    else if (end < cursor) prefix += char;
    end++;
  }
  return {start, end, prefix};
}

// Offsets replace the whole token, while prefix contains decoded text up to the cursor.
export function extractTokenAtCursor(value, cursor, shell = defaultShell(process.platform)) {
  let first = true;
  for (let start = 0; start < value.length && start <= cursor;) {
    if (/\s/u.test(value[start])) {
      start++;
      continue;
    }
    const token = readToken(value, start, cursor, shell);
    if (cursor <= token.end) return {...token, first};
    first = false;
    start = token.end + 1;
  }
  return {start: cursor, end: cursor, prefix: '', first};
}

function commonPrefix(candidates, fold) {
  let prefix = '';
  for (const {segment} of graphemes.segment(candidates[0])) {
    const extended = prefix + segment;
    if (!candidates.every(candidate => fold(candidate).startsWith(fold(extended)))) break;
    prefix = extended;
  }
  return prefix;
}

async function pathCandidates(prefix, {cwd, entries, listDir, platform, fold}) {
  const windows = platform === 'win32';
  const paths = windows ? path.win32 : path.posix;
  const separatorIndex = Math.max(prefix.lastIndexOf('/'), windows ? prefix.lastIndexOf('\\') : -1);
  const drivePrefix = windows ? /^[a-z]:/i.exec(prefix)?.[0] ?? '' : '';
  const directory = prefix.slice(0, separatorIndex + 1) || drivePrefix;
  const namePrefix = prefix.slice(directory.length);
  const separator = prefix[separatorIndex] ?? paths.sep;
  const target = paths.resolve(cwd, directory);
  const listing = fold(target) === fold(paths.resolve(cwd)) && entries
    ? entries
    : await listDir?.(target);
  const items = Array.isArray(listing) ? listing : listing?.entries ?? [];
  return items
    .filter(({name, kind}) => !['exit', 'parent', 'bookmark'].includes(kind)
      && name !== '.' && name !== '..' && fold(name).startsWith(fold(namePrefix)))
    .map(({name, kind}) => directory + name + (kind === 'directory' ? separator : ''));
}

function historyCandidates(history, prefix, shell, fold) {
  return history.flatMap(command => {
    const input = readCommandHistoryEntry(command).value.trimStart();
    const {prefix: name} = readToken(input, 0, input.length, shell);
    return name && fold(name).startsWith(fold(prefix)) ? [name] : [];
  });
}

// Pass the returned completion back on the next Tab. Any edit invalidates it.
// listDir accepts an absolute path and returns an entry array or a VfsListing.
export async function completeCommandLine({
  value, cursor, cwd, entries, listDir, history = [], platform = process.platform,
  shell = defaultShell(platform), reverse = false, completion = null, literalRanges,
}) {
  const token = extractTokenAtCursor(value, cursor, shell);
  const current = {...getCommandTemplate({value, literalRanges}), cursor};
  const replace = text => {
    const rendered = quoteForShell(text, shell);
    const next = replaceCommandLineText(current, token.start, token.end, rendered, {literal: true});
    return {...getCommandTemplate(next), cursor: next.cursor};
  };
  const resultWithCandidates = (result, candidates, index) =>
    ({...result, completion: {value: result.value, cursor: result.cursor, candidates, index}});

  if (completion?.value === value && completion.cursor === cursor) {
    const {candidates, index} = completion;
    const next = index < 0 ? (reverse ? candidates.length - 1 : 0)
      : (index + (reverse ? -1 : 1) + candidates.length) % candidates.length;
    return resultWithCandidates(replace(candidates[next]), candidates, next);
  }

  const fold = platform === 'win32' ? text => text.toLowerCase() : text => text;
  const pathToken = !token.first || (platform === 'win32' ? /[/\\]|^[a-z]:/i : /\//u).test(token.prefix);
  const matches = pathToken
    ? await pathCandidates(token.prefix, {cwd, entries, listDir, platform, fold})
    : historyCandidates(history, token.prefix, shell, fold);
  const candidates = [...new Set(matches)];

  if (!candidates.length) return {...current, completion: null};
  if (candidates.length === 1) return {...replace(candidates[0]), completion: null};

  const prefix = commonPrefix(candidates, fold);
  const result = prefix.length > token.prefix.length ? replace(prefix) : current;
  return resultWithCandidates(result, candidates, -1);
}
