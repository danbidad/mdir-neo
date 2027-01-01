import {posix} from 'node:path';
import {compileFileSpec, filterEntries, findNextMatch} from './filtering.js';
import {normalizeSortMode, sortEntries} from './sorting.js';
import {fileGrid, moveInGrid, pageStart} from '../ui/layout.js';
import {formatVfsUri} from '../vfs/uri.js';

const sortActions = {
  'sort-name': 'name',
  'sort-extension': 'ext',
  'sort-size': 'size',
  'sort-time': 'time',
  'sort-none': 'order',
};
const gridKeys = {
  up: 'upArrow', down: 'downArrow', left: 'leftArrow', right: 'rightArrow',
  'page-up': 'pageUp', 'page-down': 'pageDown', home: 'home', end: 'end',
};
const modalTypes = new Set([
  'none', 'help', 'menu', 'input', 'tree', 'qcd', 'drives', 'fuzzy', 'confirm', 'output', 'cmd-history',
  'conflict', 'progress', 'attributes', 'search-input', 'rename-preview',
]);
const screens = new Set(['files', 'tree', 'search', 'viewer']);
const jobSlots = new Set(['searchSession', 'viewerSession', 'operation']);
const graphemes = new Intl.Segmenter(undefined, {granularity: 'grapheme'});
const columnMode = value => Number.isInteger(value) && value >= 1 && value <= 6 ? value : 'auto';
const selectable = entry => entry && !['drive', 'exit', 'parent', 'bookmark'].includes(entry.kind);

export function entryKey(entry) {
  if (entry.kind === 'bookmark') return 'bookmark:' + (entry.bookmarkId ?? entry.path);
  if (entry.kind === 'parent') return 'parent:' + entry.path;
  return entry.path;
}

function sameLocation(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.scheme === b.scheme && a.rootId === b.rootId && a.path === b.path
    && sameLocation(a.parentLocation, b.parentLocation);
}

function position(state, cursor) {
  const clamped = Math.max(0, Math.min(cursor, state.visibleEntries.length - 1));
  let {archiveSession} = state;
  if (archiveSession && !archiveSession.flat) {
    const entry = state.visibleEntries[clamped];
    archiveSession = {...archiveSession, cursorPath: selectable(entry) ? entry.path : null};
  }
  return {...state, archiveSession, cursor: clamped, pageStart: pageStart(clamped, state.grid.capacity)};
}

function reflow(state) {
  const grid = fileGrid(state.visibleEntries.length, state.width, state.height, state.columnMode, state);
  return position({...state, grid}, state.cursor);
}

function refresh(state) {
  const current = state.visibleEntries[state.cursor];
  const currentKey = current && entryKey(current);
  const visibleEntries = sortEntries(filterEntries(state.entries, state.filter), state.sort);
  if (state.location?.scheme === 'local' && !state.archiveSession) {
    for (const bookmark of state.bookmarks) {
      visibleEntries.push({kind: 'bookmark', name: bookmark.name || bookmark.path, path: bookmark.path,
        bookmarkId: bookmark.id, bookmark, size: 0, mtimeMs: 0});
    }
  }
  const retained = visibleEntries.findIndex(entry => entryKey(entry) === currentKey);
  return reflow({...state, visibleEntries, cursor: retained < 0 ? state.cursor : retained});
}

export function createInitialState({
  location = null, entries = [], bookmarks = [], width = 80, height = 20, columns = 'auto',
  showHidden = false, caseSensitive, searchMode = 'prefix',
} = {}) {
  return refresh({
    location, entries: [...entries], bookmarks: [...bookmarks], visibleEntries: [], cursor: 0,
    width, height, columnMode: columnMode(columns),
    sort: {mode: 'order', descending: false},
    filter: {spec: '', showHidden, executablesOnly: false, caseSensitive},
    horizontalDivider: true, verticalDivider: true,
    selection: new Set(), workLocation: null, history: {back: [], forward: []},
    lastLocation: null, lastLocalLocation: location?.scheme === 'local' ? location : null,
    archiveSession: null,
    screen: 'files', searchSession: null, viewerSession: null, operation: null, jobId: 0,
    modal: 'none', search: {buffer: '', mode: searchMode}, statusMessage: '',
  });
}

function changeLocation(state, location, history, entries = [], selectPath) {
  const inArchive = location?.scheme === 'archive';
  let {archiveSession} = state;
  if (!inArchive || archiveSession?.rootId !== location.rootId) archiveSession = null;
  if (archiveSession && !archiveSession.flat) archiveSession = {...archiveSession, treeLocation: location};
  const next = refresh({
    ...state,
    location, history, archiveSession, entries: [...entries], visibleEntries: [], cursor: 0,
    lastLocation: inArchive || state.location?.scheme === 'archive' || sameLocation(state.location, location)
      ? state.lastLocation : state.location,
    lastLocalLocation: location?.scheme === 'local' ? location : state.lastLocalLocation,
    selection: new Set(), search: {...state.search, buffer: ''}, modal: 'none', statusMessage: '',
  });
  const selected = next.visibleEntries.findIndex(entry =>
    entry.kind !== 'parent' && entry.kind !== 'bookmark' && entry.path === selectPath);
  return selected < 0 ? next : position(next, selected);
}

function pushHistory(state, location) {
  if (location?.scheme === 'archive' || state.location?.scheme === 'archive') return state.history;
  const back = state.location ? [...state.history.back, state.location] : state.history.back;
  return {back, forward: []};
}

function stepHistory(state, direction) {
  const opposite = direction === 'back' ? 'forward' : 'back';
  const stack = state.history[direction];
  const other = state.history[opposite];
  return {
    [direction]: stack.slice(0, -1),
    [opposite]: state.location && state.location.scheme !== 'archive' ? [...other, state.location] : other,
  };
}

function navigate(state, location) {
  if (sameLocation(state.location, location)) return state;
  return changeLocation(state, location, pushHistory(state, location));
}

function walkHistory(state, direction) {
  const target = state.history[direction].at(-1);
  return target ? changeLocation(state, target, stepHistory(state, direction)) : state;
}

function applyNavigation(state, {location, entries, mode, selectPath}) {
  const same = sameLocation(state.location, location);
  let {history, workLocation} = state;

  if (mode === 'toggle-previous' && !state.lastLocation) mode = 'back';
  switch (mode) {
    case 'push':
      if (!same) history = pushHistory(state, location);
      break;
    case 'back':
    case 'forward':
      if (!sameLocation(history[mode].at(-1), location)) return state;
      history = stepHistory(state, mode);
      break;
    case 'toggle-previous':
      if (!sameLocation(state.lastLocation, location)) return state;
      break;
    case 'swap-work':
      if (!workLocation || !sameLocation(workLocation, location)) return state;
      if (!same) history = pushHistory(state, location);
      workLocation = state.location;
      break;
    case 'replace':
      break;
    default:
      return state;
  }

  return {...changeLocation(state, location, history, entries, selectPath), workLocation};
}

function selectionInEntries(selection, entries) {
  const paths = new Set(entries.filter(selectable).map(entry => entry.path));
  return selection.intersection(paths);
}

function enterArchive(state, {location, entries, format, generation, writable, hostFilePath, selectPath}) {
  if (location?.scheme !== 'archive' || !state.location || state.location.scheme === 'archive') return state;
  const hostCursorPath = state.visibleEntries[state.cursor]?.path;
  const archiveSession = {
    rootId: location.rootId, format, generation, writable,
    hostLocation: state.location, hostFilePath: hostFilePath ?? hostCursorPath,
    hostSelection: new Set(state.selection), hostCursorPath,
    treeLocation: location, flat: false, cursorPath: null,
  };
  return changeLocation({...state, archiveSession}, location, state.history, entries, selectPath);
}

function leaveArchive(state, {entries, message}) {
  const session = state.archiveSession;
  const next = changeLocation(state, session.hostLocation, state.history, entries, session.hostCursorPath);
  return {...next, lastLocalLocation: state.lastLocalLocation,
    selection: selectionInEntries(session.hostSelection, next.entries),
    statusMessage: message ?? next.statusMessage};
}

function setArchiveFlat(state, {flat = !state.archiveSession.flat, entries}) {
  const session = state.archiveSession;
  if (session.flat === flat) return state;
  let location = {...session.treeLocation, path: '/'};
  let selectPath = session.cursorPath;
  if (!flat) {
    location = session.treeLocation;
    const current = state.visibleEntries[state.cursor];
    if (current?.kind === 'file') {
      location = {...location, path: posix.dirname(current.path)};
      selectPath = current.path;
    }
  }
  const next = changeLocation({...state, archiveSession: {...session, flat}},
    location, state.history, entries, selectPath);
  return {...next, selection: state.selection};
}

function refreshArchive(state, {entries, generation, writable}) {
  const session = state.archiveSession;
  const next = setEntries(state, entries);
  return {...next, archiveSession: {...next.archiveSession,
    generation: generation ?? session.generation, writable: writable ?? session.writable}};
}

function setEntries(state, entries) {
  let selection = selectionInEntries(state.selection, entries);
  const session = state.archiveSession;
  if (session?.flat) {
    const listedPaths = new Set(state.entries.filter(selectable).map(entry => entry.path));
    selection = selection.union(new Set([...state.selection].filter(path => !listedPaths.has(path))));
  } else if (session) {
    // A tree listing can only confirm deletion of its own direct children.
    selection = selection.union(new Set([...state.selection]
      .filter(path => posix.dirname(path) !== state.location.path)));
  }
  return refresh({...state, entries: [...entries], selection});
}

function toggleSelection(state) {
  const entry = state.visibleEntries[state.cursor];
  if (!entry) return state;
  const selection = new Set(state.selection);
  if (selectable(entry)) {
    if (!selection.delete(entry.path)) selection.add(entry.path);
  }
  return position({...state, selection}, state.cursor + 1);
}

function selectEntries(state, type, pattern, {includeDirs = true} = {}) {
  const selection = new Set(state.selection);
  const matches = type === 'invert-selection'
    ? () => true
    : compileFileSpec(pattern, {caseSensitive: state.filter.caseSensitive, dos: false});
  for (const entry of state.visibleEntries) {
    if (!selectable(entry)) continue;
    const isDir = entry.kind === 'directory' || (entry.kind === 'symlink' && entry.linkTargetKind === 'directory');
    if (!includeDirs && isDir) continue;
    if (!matches(entry.name)) continue;
    if (type === 'deselect-pattern') selection.delete(entry.path);
    else if (type === 'select-pattern' || !selection.delete(entry.path)) selection.add(entry.path);
  }
  return {...state, selection, modal: 'none'};
}

function search(state, buffer, afterIndex) {
  const next = {...state, search: {...state.search, buffer}};
  const match = findNextMatch(state.visibleEntries, buffer, afterIndex, next.search);
  return match < 0 ? next : position(next, match);
}

function startJob(state, {slot, snapshot}) {
  const jobId = state.jobId + 1;
  const session = slot === 'searchSession'
    ? {...snapshot, hits: [], cursor: 0, selection: new Set(), running: true, jobId}
    : {...snapshot, jobId};
  return {...state, jobId, [slot]: session};
}

function isCurrentJob(state, slot, jobId) {
  return jobSlots.has(slot) && Number.isInteger(jobId) && state[slot]?.jobId === jobId;
}

function setSearchHits(state, hits) {
  const session = state.searchSession;
  const current = session.hits[session.cursor];
  const retained = current ? hits.findIndex(hit => hit.id === current.id) : -1;
  const uris = new Set(hits.map(hit => formatVfsUri(hit.location)));
  const cursor = retained < 0 ? Math.max(0, Math.min(session.cursor, hits.length - 1)) : retained;
  return {...state, searchSession: {
    ...session, hits: [...hits], cursor, selection: session.selection.intersection(uris),
  }};
}

function positionSearch(state, cursor) {
  const session = state.searchSession;
  if (!session || !Number.isInteger(cursor)) return state;
  const clamped = Math.max(0, Math.min(cursor, session.hits.length - 1));
  return {...state, searchSession: {...session, cursor: clamped}};
}

function searchSelection(state, {type, pattern}) {
  const session = state.searchSession;
  if (!session) return state;
  const selection = new Set(session.selection);
  const {hits, cursor} = session;
  if (type === 'toggle-selection') {
    const hit = hits[cursor];
    if (!hit) return state;
    const uri = formatVfsUri(hit.location);
    if (!selection.delete(uri)) selection.add(uri);
  } else if (type === 'clear-selection' || (type === 'toggle-all' && selection.size === hits.length)) {
    selection.clear();
  } else {
    const matches = pattern === undefined
      ? () => true
      : compileFileSpec(pattern, {caseSensitive: state.filter.caseSensitive, dos: false});
    for (const hit of hits) {
      if (!matches(hit.entry.name)) continue;
      const uri = formatVfsUri(hit.location);
      if (type === 'deselect-pattern') selection.delete(uri);
      else if (type !== 'invert-selection' || !session.selection.has(uri)) selection.add(uri);
      else selection.delete(uri);
    }
  }
  return {...state, searchSession: {...session, selection}};
}

function deselectCompleted(state, {completed, scope = 'files', location, jobId}) {
  if (jobId !== undefined && !isCurrentJob(state, 'operation', jobId)) return state;
  if (scope === 'search') {
    const session = state.searchSession;
    if (!session) return state;
    const uris = new Set(completed.map(item => formatVfsUri(item.source)));
    return {...state, searchSession: {...session, selection: session.selection.difference(uris)}};
  }
  if (location && !sameLocation(state.location, location)) return state;
  const paths = new Set(completed
    .filter(({source}) => !state.location || sameLocation({...source, path: state.location.path}, state.location))
    .map(({entry, source}) => entry?.path ?? source.path));
  return {...state, selection: state.selection.difference(paths)};
}

/**
 * Keymap actions use their resolved names. VFS and UI events supply data through
 * action fields, so neither I/O nor terminal dependencies enter the reducer.
 * A set-entries action may carry its request location to reject results from a
 * different panel location.
 * Job actions use a slot and the ID assigned by start-job. reset-job clears
 * the active snapshot without reusing its ID. set-search-hits takes the full
 * ordered SearchHit list while a job is running. Use reorder-search-hits for
 * presentation changes after completion. Both preserve cursor and selection.
 * enter-archive takes the archive location, entries and mount metadata.
 * set-archive-flat takes entries listed for the target mode and directory.
 * The return directory is the flat cursor file's POSIX parent, or treeLocation.
 * refresh-archive takes a current listing and optional updated mount metadata.
 * leave-archive and invalidate-archive take the updated host directory entries.
 * Non-entry archive actions may include rootId and generation to reject stale
 * results. Refresh may also include the requested location and flat mode.
 */
export function reducer(state, action) {
  const {type} = action;
  if (Object.hasOwn(sortActions, type)) {
    if (state.screen === 'search') return state;
    return refresh({...state, sort: {...state.sort, mode: sortActions[type]}});
  }
  if (Object.hasOwn(gridKeys, type)) {
    if (state.screen === 'search') {
      const session = state.searchSession;
      if (!session) return state;
      const page = action.pageSize ?? Math.max(1, state.height);
      const cursors = {
        up: session.cursor - 1, down: session.cursor + 1,
        'page-up': session.cursor - page, 'page-down': session.cursor + page,
        home: 0, end: session.hits.length - 1,
      };
      return positionSearch(state, cursors[type]);
    }
    const cursor = moveInGrid({[gridKeys[type]]: true}, state.cursor, state.visibleEntries.length, state.grid);
    return position(state, cursor);
  }
  if (/^columns-(?:auto|[1-6])$/.test(type)) {
    return reflow({...state, columnMode: columnMode(Number(type.slice(8)))});
  }

  switch (type) {
    case 'set-screen':
      return screens.has(action.screen) ? {...state, screen: action.screen} : state;
    case 'start-job':
      return jobSlots.has(action.slot) ? startJob(state, action) : state;
    case 'update-job':
      return isCurrentJob(state, action.slot, action.jobId) && action.slot !== 'searchSession'
        ? {...state, [action.slot]: {...state[action.slot], ...action.snapshot, jobId: action.jobId}}
        : state;
    case 'reset-job':
      return isCurrentJob(state, action.slot, action.jobId) ? {...state, [action.slot]: null} : state;
    case 'finish-search':
      return isCurrentJob(state, 'searchSession', action.jobId) && state.searchSession.running
        ? {...state, searchSession: {...state.searchSession, running: false}}
        : state;
    case 'set-search-hits':
      return isCurrentJob(state, 'searchSession', action.jobId) && state.searchSession.running
        ? setSearchHits(state, action.hits) : state;
    case 'reorder-search-hits':
      return isCurrentJob(state, 'searchSession', action.jobId) ? setSearchHits(state, action.hits) : state;
    case 'set-search-cursor':
      return positionSearch(state, action.cursor);
    case 'deselect-completed':
      return deselectCompleted(state, action);
    case 'enter-archive':
      return enterArchive(state, action);
    case 'leave-archive':
    case 'set-archive-flat':
    case 'refresh-archive':
    case 'invalidate-archive': {
      const session = state.archiveSession;
      if (!session || (action.rootId !== undefined && action.rootId !== session.rootId)
        || action.generation < session.generation) return state;
      if (type === 'set-archive-flat') return setArchiveFlat(state, action);
      if (type === 'refresh-archive') {
        if ((action.location && !sameLocation(action.location, state.location))
          || (action.flat !== undefined && action.flat !== session.flat)) return state;
        return refreshArchive(state, action);
      }
      return leaveArchive(state, action);
    }
    case 'apply-navigation':
      return applyNavigation(state, action);
    case 'navigate':
      return navigate(state, action.location);
    case 'history-back':
    case 'previous-directory':
      return walkHistory(state, 'back');
    case 'history-forward':
      return walkHistory(state, 'forward');
    case 'set-entries': {
      if ('location' in action && !sameLocation(state.location, action.location)) return state;
      return setEntries(state, action.entries);
    }
    case 'set-bookmarks':
      return refresh({...state, bookmarks: [...action.bookmarks]});
    case 'set-cursor':
      return Number.isInteger(action.cursor) ? position(state, action.cursor) : state;
    case 'resize':
      return reflow({...state, width: action.width, height: action.height});
    case 'set-sort':
      return refresh({
        ...state, sort: {mode: normalizeSortMode(action.mode), descending: action.descending ?? state.sort.descending},
      });
    case 'sort-order':
      if (state.screen === 'search') return state;
      return refresh({...state, sort: {...state.sort, descending: !state.sort.descending}});
    case 'filter':
      return {...state, modal: 'input'};
    case 'set-filter':
      return refresh({...state, modal: 'none', filter: {...state.filter, spec: action.spec}});
    case 'toggle-hidden':
      return refresh({...state, filter: {...state.filter, showHidden: !state.filter.showHidden}});
    case 'toggle-executables':
      return refresh({...state, filter: {...state.filter, executablesOnly: !state.filter.executablesOnly}});
    case 'toggle-dividers':
    case 'toggle-horizontal-divider':
      return {...state, horizontalDivider: !state.horizontalDivider};
    case 'toggle-vertical-divider':
      return reflow({...state, verticalDivider: !state.verticalDivider});
    case 'toggle-selection':
      return state.screen === 'search' ? searchSelection(state, action) : toggleSelection(state);
    case 'toggle-all':
    case 'clear-selection':
      if (state.screen === 'search') return searchSelection(state, action);
      return {...state, selection: new Set()};
    case 'invert-selection':
      return state.screen === 'search'
        ? searchSelection(state, action)
        : selectEntries(state, type, undefined, {includeDirs: action.includeDirs ?? true});
    case 'select-pattern':
    case 'deselect-pattern':
      if (action.pattern === undefined) return {...state, modal: 'input'};
      if (!action.pattern.trim()) return {...state, modal: 'none'};
      return state.screen === 'search'
        ? {...searchSelection(state, action), modal: 'none'}
        : selectEntries(state, type, action.pattern, {includeDirs: action.includeDirs ?? true});
    case 'set-working-directory':
      return {...state, workLocation: action.location};
    case 'working-directory':
      if (!state.workLocation) return {...state, workLocation: state.location};
      return {...navigate(state, state.workLocation), workLocation: state.location};
    case 'release-working-directory':
      return {...state, workLocation: null};
    case 'help':
    case 'menu':
    case 'tree':
    case 'qcd':
    case 'drives':
    case 'fuzzy':
    case 'confirm':
      return {...state, modal: type};
    case 'set-modal':
      return modalTypes.has(action.modal) ? {...state, modal: action.modal} : state;
    case 'close':
      return {...state, modal: 'none'};
    case 'speed-search':
      return search(state, state.search.buffer + action.text, -1);
    case 'search-backspace':
    case 'parent': {
      if (!state.search.buffer) return state;
      const last = graphemes.segment(state.search.buffer).containing(state.search.buffer.length - 1);
      return search(state, state.search.buffer.slice(0, last.index), -1);
    }
    case 'next-match':
      return search(state, state.search.buffer, state.cursor);
    case 'cancel-search':
      return {...state, search: {...state.search, buffer: ''}};
    case 'set-status':
      return {...state, statusMessage: action.message};
    default:
      return state;
  }
}
