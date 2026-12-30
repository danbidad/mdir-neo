import {quoteForShell} from './macros.js';

const graphemes = new Intl.Segmenter(undefined, {granularity: 'grapheme'});
const historyPrefixTag = '\0mdir-literals:';

// Cursor positions are UTF-16 offsets at grapheme boundaries.
export function createCommandLine(value = '', {literalRanges} = {}) {
  return {
    ...getCommandTemplate({value, literalRanges}),
    cursor: value.length, historyIndex: -1, draft: '', historyPrefix: null, completion: null,
  };
}

// Literal ranges are half-open UTF-16 intervals in the displayed command.
export function getCommandTemplate({value, literalRanges}) {
  return literalRanges?.length ? {value, literalRanges} : {value};
}

export function replaceCommandLineText(state, start, end, text = '', {literal = false} = {}) {
  if (start === end && !text) return {...state, cursor: start, completion: null};
  const value = state.value.slice(0, start) + text + state.value.slice(end);
  const cursor = start + text.length;
  const delta = cursor - end;
  const ranges = state.literalRanges ?? [];
  const literalRanges = ranges.filter(([left]) => left < start)
    .map(([left, right]) => [left, Math.min(right, start)]);
  if (literal && text) literalRanges.push([start, cursor]);
  for (const [left, right] of ranges) {
    if (right > end) literalRanges.push([Math.max(left, end) + delta, right + delta]);
  }
  // Inserting or deleting text can join the graphemes on either side.
  const part = graphemes.segment(value).containing(cursor);
  return {
    ...createCommandLine(value, {literalRanges}),
    cursor: part && part.index < cursor ? part.index + part.segment.length : cursor,
  };
}

export function editCommandLine(state, action, text = '') {
  const {value, cursor} = state;
  const parts = graphemes.segment(value);
  const left = parts.containing(cursor - 1)?.index ?? 0;
  const current = parts.containing(cursor);
  const right = current ? current.index + current.segment.length : value.length;
  const at = next => ({...state, cursor: next, completion: null});

  switch (action) {
    case 'left': return at(left);
    case 'right': return at(right);
    case 'home': return at(0);
    case 'end': return at(value.length);
    case 'word-left':
    case 'word-right':
    case 'erase-word': {
      const backward = action !== 'word-right';
      let next = cursor;
      const adjacent = () => parts.containing(backward ? next - 1 : next);
      const skip = whitespace => {
        for (let part = adjacent(); part && /^\s/u.test(part.segment) === whitespace; part = adjacent()) {
          next = backward ? part.index : part.index + part.segment.length;
        }
      };
      skip(backward);
      skip(!backward);
      return action === 'erase-word' ? replaceCommandLineText(state, next, cursor) : at(next);
    }
    case 'erase-backward': return replaceCommandLineText(state, left, cursor);
    case 'erase-forward': return replaceCommandLineText(state, cursor, right);
    case 'clear': return createCommandLine();
    case 'insert-text': return replaceCommandLineText(state, cursor, cursor, text);
    default: return state;
  }
}

export function insertTokenAtCursor(state, token, {quote = false, shell, padSpace = true} = {}) {
  if (!token) return state;
  const {value, cursor} = state;
  const before = padSpace && cursor > 0 && !/\s/u.test(value[cursor - 1]) ? ' ' : '';
  const after = padSpace && !/\s/u.test(value[cursor] ?? '') ? ' ' : '';
  const text = quote ? quoteForShell(token, shell) : token;
  return replaceCommandLineText(state, cursor, cursor, before + text + after, {literal: quote});
}

// The navigation store persists strings. Plain history entries keep their old representation.
export function serializeCommandHistoryEntry(state) {
  const {value, literalRanges} = getCommandTemplate(state);
  return literalRanges ? historyPrefixTag + JSON.stringify({value, literalRanges}) : value;
}

export function readCommandHistoryEntry(entry) {
  if (!entry.startsWith(historyPrefixTag)) return {value: entry};
  try {
    const {value, literalRanges} = JSON.parse(entry.slice(historyPrefixTag.length));
    if (typeof value === 'string' && Array.isArray(literalRanges) &&
        literalRanges.every(range => Array.isArray(range) && range.length === 2 &&
          range.every(Number.isInteger) && range[0] >= 0 && range[0] < range[1] && range[1] <= value.length)) {
      return {value, literalRanges};
    }
  } catch {
    // A malformed entry is still readable as a legacy command.
  }
  return {value: entry};
}

// History is ordered newest first, as stored by the navigation store.
export function historyUp(state, history) {
  const draft = state.historyIndex < 0 ? state.value : state.draft;
  const draftLiteralRanges = state.historyIndex < 0 ? state.literalRanges : state.draftLiteralRanges;
  const historyPrefix = state.historyIndex < 0 ? (draft || null) : state.historyPrefix;
  for (let index = state.historyIndex + 1; index < history.length; index++) {
    const command = readCommandHistoryEntry(history[index]);
    if (command.value.startsWith(historyPrefix ?? '')) {
      return historyState(command, index, draft, historyPrefix, draftLiteralRanges);
    }
  }
  return {...state, completion: null};
}

export function historyDown(state, history) {
  if (state.historyIndex < 0) return {...state, completion: null};
  for (let index = state.historyIndex - 1; index >= 0; index--) {
    if (history[index] === undefined) continue;
    const command = readCommandHistoryEntry(history[index]);
    if (command.value.startsWith(state.historyPrefix ?? '')) {
      return historyState(command, index, state.draft, state.historyPrefix, state.draftLiteralRanges);
    }
  }
  return createCommandLine(state.draft, {literalRanges: state.draftLiteralRanges});
}

function historyState(command, historyIndex, draft, historyPrefix, draftLiteralRanges) {
  return {
    ...createCommandLine(command.value, command), historyIndex, draft, historyPrefix,
    ...(draftLiteralRanges?.length ? {draftLiteralRanges} : {}),
  };
}
