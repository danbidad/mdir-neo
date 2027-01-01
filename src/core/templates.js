import { escapeShellArg } from './shell-escape.js';

/**
 * Normalize a Job Menu folder path (e.g. "Dev\\Git/" -> "Dev/Git", "" for root).
 */
export function normalizeJobFolder(folder = '') {
  if (typeof folder !== 'string') return '';
  const parts = folder
    .replaceAll('\\', '/')
    .split('/')
    .map(s => s.trim())
    .filter(s => s && s !== '.' && s !== '..');
  return parts.join('/');
}

/**
 * Determine current Job target category from selected entries or cursor entry.
 */
export function detectJobTarget(selectedEntries = [], cursorEntry = null) {
  const items = selectedEntries.length ? selectedEntries : (cursorEntry ? [cursorEntry] : []);
  if (!items.length) return { target: 'none', items: [] };
  if (items.length > 1) return { target: 'multi-file', items };
  const single = items[0];
  if (single.kind === 'directory') return { target: 'directory', items };
  if (single.kind === 'file' || single.kind === 'symlink') return { target: 'single-file', items };
  return { target: 'none', items: [] };
}

const PLACEHOLDER_RE = /\{\{\s*([^{}]+?)\s*\}\}/g;
const KNOWN_PLACEHOLDERS = new Set(['file', 'files', 'dir', 'cursor']);
const CURSOR_MARKER = '{{cursor}}';

/**
 * Analyze `{{ ... }}` placeholders in a Job template against the currently selected/cursor items.
 * Determines whether the command can be executed immediately (`canRunNow`) or needs editing first.
 */
export function analyzeJobTemplate(template, targetItems = []) {
  const raw = String(template ?? '');
  const placeholders = [];
  let match;
  PLACEHOLDER_RE.lastIndex = 0;
  while ((match = PLACEHOLDER_RE.exec(raw)) !== null) {
    placeholders.push(match[1].trim().toLowerCase());
  }

  const hasCursor = placeholders.includes('cursor');
  const hasFile = placeholders.includes('file');
  const hasFiles = placeholders.includes('files');
  const hasDir = placeholders.includes('dir');
  const hasUnknownPlaceholder = placeholders.some(p => !KNOWN_PLACEHOLDERS.has(p));
  const usesSelection = hasFile || hasFiles || hasDir;

  let canRunNow = !hasCursor && !hasUnknownPlaceholder;
  if (canRunNow && hasFile) {
    canRunNow = targetItems.length === 1 && (targetItems[0].kind === 'file' || targetItems[0].kind === 'symlink');
  }
  if (canRunNow && hasFiles) {
    canRunNow = targetItems.length >= 1;
  }
  if (canRunNow && hasDir) {
    canRunNow = targetItems.length === 1 && targetItems[0].kind === 'directory';
  }

  return {
    placeholders,
    hasCursor,
    hasFile,
    hasFiles,
    hasDir,
    hasUnknownPlaceholder,
    usesSelection,
    canRunNow,
  };
}

/**
 * Build the folder + command listing for a given folder path inside Job Menu.
 */
export function listJobMenuEntries(jobs = [], jobFolders = [], currentFolder = '', targetItems = []) {
  const cur = normalizeJobFolder(currentFolder);
  const prefix = cur ? `${cur}/` : '';
  const childFolderSet = new Set();

  const registerFolderPath = rawPath => {
    const norm = normalizeJobFolder(rawPath);
    if (!norm) return;
    if (cur) {
      if (!norm.startsWith(prefix)) return;
      const rest = norm.slice(prefix.length);
      const nextSeg = rest.split('/')[0];
      if (nextSeg) childFolderSet.add(nextSeg);
    } else {
      const firstSeg = norm.split('/')[0];
      if (firstSeg) childFolderSet.add(firstSeg);
    }
  };

  for (const f of jobFolders) registerFolderPath(f);
  for (const job of jobs) registerFolderPath(job.folder || '');

  const folders = [...childFolderSet]
    .sort((a, b) => a.localeCompare(b))
    .map(name => ({
      name,
      path: cur ? `${cur}/${name}` : name,
    }));

  const currentJobs = jobs
    .filter(job => normalizeJobFolder(job.folder || '') === cur)
    .map(job => ({
      ...job,
      folder: cur,
      analysis: analyzeJobTemplate(job.template, targetItems),
    }));

  const parentFolder = cur.includes('/') ? cur.slice(0, cur.lastIndexOf('/')) : (cur ? '' : null);

  return {
    currentFolder: cur,
    parentFolder,
    folders,
    jobs: currentJobs,
  };
}

/**
 * Expand a Job template with OS-shell-escaped placeholders and compute cursor offset.
 */
export function expandCommandTemplate(template, {
  file = '',
  files = [],
  dir = '',
  dialect = 'posix',
} = {}) {
  const escapedFile = file ? escapeShellArg(file, dialect) : '';
  const escapedFiles = files.length ? files.map(f => escapeShellArg(f, dialect)).join(' ') : escapedFile;
  const escapedDir = dir ? escapeShellArg(dir, dialect) : '';

  let expanded = String(template ?? '')
    .replaceAll('{{file}}', escapedFile)
    .replaceAll('{{files}}', escapedFiles)
    .replaceAll('{{dir}}', escapedDir);

  const markerIdx = expanded.indexOf(CURSOR_MARKER);
  if (markerIdx >= 0) {
    expanded = expanded.slice(0, markerIdx) + expanded.slice(markerIdx + CURSOR_MARKER.length);
    return { command: expanded, cursorOffset: markerIdx };
  }
  return { command: expanded, cursorOffset: expanded.length };
}
