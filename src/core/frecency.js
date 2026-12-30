import {win32, posix} from 'node:path';

function key(path, platform = process.platform) {
  const windows = platform === 'win32' || /^[a-z]:[\\/]/i.test(path) || path.startsWith('\\\\');
  const normalized = (windows ? win32 : posix).resolve(path).normalize('NFC');
  return windows ? normalized.toLowerCase() : normalized;
}

export function recordVisit(data, rawPath, nowMs = Date.now(), {platform = process.platform} = {}) {
  const entries = data.entries ??= {};
  const k = key(rawPath, platform);
  const entry = entries[k] ??= {path: rawPath, rank: 0, visits: 0, lastVisitedMs: nowMs};
  entry.rank += 1;
  entry.visits += 1;
  entry.lastVisitedMs = nowMs;
  if (Object.values(entries).reduce((sum, item) => sum + item.rank, 0) > 10000) {
    for (const [name, item] of Object.entries(entries)) {
      item.rank *= 0.9;
      if (item.rank < 1) delete entries[name];
    }
  }
  const sorted = Object.entries(entries).sort((a, b) => b[1].rank - a[1].rank);
  for (const [name] of sorted.slice(500)) delete entries[name];
  return data;
}

export function computeFrecency(entry, nowMs = Date.now()) {
  const age = nowMs - entry.lastVisitedMs;
  return entry.rank * (age < 3600000 ? 4 : age < 86400000 ? 2 : age < 604800000 ? 0.5 : 0.25);
}

export function fuzzyMatch(query, candidatePath, label = '') {
  const norm = value => value.normalize('NFC').toLowerCase();
  const path = norm(candidatePath), name = norm(label);
  const tokens = norm(query).trim().split(/\s+/u).filter(Boolean);
  let score = 0;
  for (const token of tokens) {
    function match(text, isPath) {
      let last = -1, points = 0, first = -1;
      for (const char of token) {
        const index = text.indexOf(char, last + 1);
        if (index < 0) return null;
        if (first < 0) first = index;
        if (last >= 0 && index === last + 1) points += 8;
        if (isPath && (index === 0 || /[/\\_.-]/u.test(text[index - 1]))) points += 15;
        last = index;
      }
      if (text.startsWith(token)) points += 40;
      if (isPath && first > Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\'))) points += 20;
      if (!isPath) points += 15;
      return points;
    }
    const p = match(path, true), l = name ? match(name, false) : null;
    if (p === null && l === null) return {score: 0, matched: false};
    score += Math.max(p ?? -Infinity, l ?? -Infinity);
  }
  return {score: score - path.length / 1000, matched: true};
}

export function rankJumpCandidates({query = '', frecency = {}, qcd = [], bookmarks = [], history = [], workPath, currentPath, nowMs = Date.now(), limit = 50}) {
  const candidates = new Map();
  function add(value, source, extra = {}) {
    const path = typeof value === 'string' ? value : value?.path;
    if (!path || typeof path !== 'string') return;
    const k = key(path);
    if (currentPath && k === key(currentPath)) return;
    const item = candidates.get(k) ?? {path, sources: [], score: 0};
    if (!item.sources.includes(source)) item.sources.push(source);
    Object.assign(item, extra);
    candidates.set(k, item);
  }
  qcd.forEach((entry, i) => add(entry, 'qcd', {qcdSlot: i}));
  bookmarks.forEach(entry => add(entry, 'bookmark', {bookmarkName: entry?.name}));
  add(workPath, 'work');
  (Array.isArray(history) ? history : history.entries ?? []).forEach(entry => add(entry, 'history', {visitedAt: entry?.visitedAt}));
  Object.values(frecency.entries ?? frecency).forEach(entry => add(entry, 'frecency', {frecencyEntry: entry}));
  return [...candidates.values()].filter(item => {
    const result = fuzzyMatch(query, item.path, item.bookmarkName ?? '');
    if (!result.matched) return false;
    item.score = result.score + (item.frecencyEntry ? computeFrecency(item.frecencyEntry, nowMs) : 0)
      + (item.sources.includes('qcd') ? 15 : 0) + (item.sources.includes('bookmark') ? 10 : 0)
      + (item.visitedAt == null ? 0 : Math.max(0, 5 - (nowMs - item.visitedAt) / 86400000));
    delete item.frecencyEntry;
    return true;
  }).sort((a, b) => b.score - a.score || a.path.localeCompare(b.path)).slice(0, Math.max(0, limit));
}

