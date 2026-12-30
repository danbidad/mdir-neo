import { escapeShellArg } from './shell-escape.js';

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

export function filterJobsForTarget(jobs = [], target) {
  return jobs.filter(job => job.target === 'any' || job.target === target);
}

const CURSOR_MARKER = '{{cursor}}';

/**
 * Expand a Job or mY menu template with OS-shell-escaped placeholders and compute cursor offset.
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
