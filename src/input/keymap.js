/**
 * 5-environment MDIR shortcut resolver.
 * Primary shortcuts: Shift + A-Z / Shift + 0-7 or 9 / ~ / symbol keys (*, +, -, /, =, ,, etc.)
 * Unified modifiers: Shift, Alt, Ctrl (excluding 6 colliding terminal Ctrl keys).
 * Function keys: F1..F12 (modifier-agnostic duplicate aliases).
 */

export const CTRL_EXCLUDED = Object.freeze(new Set(['c', 'h', 'i', 'j', 'm', '[']));

export const SHIFT_NUMBER_TO_SLOT = Object.freeze({
  '!': '1', '@': '2', '#': '3', '$': '4', '%': '5',
  '^': '6', '&': '7', '(': '9', ')': '0',
  '~': '~',
});

export const LETTER_ACTIONS = Object.freeze({
  // File operations
  c: 'clipboard-copy',
  x: 'clipboard-cut',
  v: 'clipboard-paste',
  m: 'move',
  d: 'drive-menu',
  r: 'rename',
  k: 'mkdir',
  p: 'view',
  e: 'edit',
  a: 'archive-menu',
  i: 'attributes',
  l: 'link-menu',
  // Navigation
  t: 'mcd',
  g: 'dir-picker',
  b: 'bookmarks',
  h: 'history',
  n: 'sftp',
  f: 'find',
  // List & System
  s: 'sort-menu',
  w: 'columns-cycle',
  z: 'toggle-hidden',
  u: 'pulldown-menu',
  j: 'job-menu',
  y: 'copy',
  o: 'setup',
  q: 'quit',
});

export const FKEY_ACTIONS = Object.freeze({
  f1: 'help',
  f2: 'rename',
  f3: 'view',
  f4: 'edit',
  f5: 'copy',
  f6: 'move',
  f7: 'mkdir',
  f8: 'delete',
  f9: 'pulldown-menu',
  f10: 'mcd',
  f11: 'bookmarks',
  f12: 'quit',
});

export const NAV_KEYS = Object.freeze({
  up: 'up',
  down: 'down',
  left: 'left',
  right: 'right',
  pageup: 'page-up',
  pagedown: 'page-down',
  home: 'home',
  end: 'end',
});

/**
 * Resolve a workspace slot key (`~`, `1`..`7`, `9`, `0`) from a NormalizedKeyEvent.
 * Plain digits `0`..`9` without modifiers are NOT workspace keys (they are jump search).
 */
export function resolveWorkspaceSlot(ev) {
  if (!ev) return null;
  if (ev.key === '~' || (ev.key === '`' && (ev.shift || ev.alt || ev.ctrl))) return '~';
  if (Object.hasOwn(SHIFT_NUMBER_TO_SLOT, ev.key)) return SHIFT_NUMBER_TO_SLOT[ev.key];
  if (/^[0-79]$/.test(ev.key) && (ev.shift || ev.alt || ev.ctrl)) return ev.key;
  return null;
}

/**
 * Resolve a unified Shift / Alt / Ctrl + A..Z command letter.
 * Returns lowercase letter or null if not a modified command letter (or excluded Ctrl).
 * Pass `{ allowAllCtrl: true }` on dedicated non-typing screens (e.g. Setup, Viewer)
 * where Ctrl+S / Ctrl+Q should also match alongside Shift and Alt.
 */
export function resolveCommandLetter(ev, { allowAllCtrl = false } = {}) {
  if (!ev || !/^[a-z]$/.test(ev.key)) return null;
  if (!allowAllCtrl && ev.ctrl && !ev.alt && !ev.shift && CTRL_EXCLUDED.has(ev.key)) return null;
  if (ev.shift || ev.alt || ev.ctrl) return ev.key;
  return null;
}

const CJK_CHAR_RE = /^[\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}\p{Script=Bopomofo}]$/u;

export function isCjkChar(key) {
  return typeof key === 'string' && CJK_CHAR_RE.test(key);
}

/**
 * Returns true if the key event should start or continue instant jump search.
 * Accepts ASCII alphanumeric (plus `.`, `_`, `-` while search is active) and CJK characters.
 */
export function isJumpSearchChar(ev, { searchActive = false } = {}) {
  if (!ev || ev.ctrl || ev.alt || ev.meta) return false;
  if (isCjkChar(ev.key)) return true;
  if (ev.shift) return false;
  return searchActive ? /^[a-z0-9._-]$/.test(ev.key) : /^[a-z0-9]$/.test(ev.key);
}

const SHIFTED_SYMBOL_MAP = Object.freeze({
  '/': '?',
  ',': '<',
  '.': '>',
  '=': '+',
  '-': '_',
  '[': '{',
  ']': '}',
  ';': ':',
  "'": '"',
  '\\': '|',
  '`': '~',
  '8': '*',
});

export function resolveSymbolKey(ev) {
  if (!ev) return '';
  if (ev.shift && !ev.keypad) {
    if (typeof ev.text === 'string' && ev.text.length === 1 && ev.text !== ev.key && !/^[A-Za-z0-9\s]$/.test(ev.text)) {
      return ev.text;
    }
    if (Object.hasOwn(SHIFTED_SYMBOL_MAP, ev.key)) {
      return SHIFTED_SYMBOL_MAP[ev.key];
    }
  }
  return ev.key;
}

/**
 * Resolve a key event in the main file list screen.
 * Returns `{ type, ... }` or `null`.
 */
export function resolveFileListKey(ev, { searchActive = false } = {}) {
  if (!ev) return null;
  const symbolKey = resolveSymbolKey(ev);

  // 1. Jump search active mode
  if (searchActive) {
    if (ev.key === 'escape') return { type: 'cancel-search' };
    if (ev.key === 'backspace' && !ev.ctrl && !ev.alt && !ev.shift) return { type: 'search-backspace' };
    if (ev.key === 'f9') return { type: FKEY_ACTIONS.f9 };
    if (isJumpSearchChar(ev, { searchActive: true })) {
      return { type: 'jump-search', text: ev.key };
    }
    if (symbolKey === '[' || symbolKey === '{') return { type: 'prev-match' };
    if (symbolKey === ']' || symbolKey === '}') return { type: 'next-match' };
    // Any other navigation/enter/command key cancels search and executes immediately.
    const next = resolveFileListKey(ev, { searchActive: false });
    return next ? { ...next, clearSearch: true } : null;
  }

  // 2. Plain lowercase a-z, 0-9, or CJK character starts instant jump search
  if (isJumpSearchChar(ev, { searchActive: false })) {
    return { type: 'jump-search', text: ev.key };
  }

  // 4. Function keys (F1..F12, modifier-agnostic)
  if (Object.hasOwn(FKEY_ACTIONS, ev.key)) {
    return { type: FKEY_ACTIONS[ev.key] };
  }

  // 4. Navigation keys (Shift+Arrow / PageUp / PageDown / Home / End select ranges in the grid;
  //    Alt/Ctrl+Left / Alt/Ctrl+Right browse directory history;
  //    Alt/Ctrl+Up / Alt/Ctrl+Down behave like Alt/Ctrl+PageUp / PageDown;
  //    Alt/Ctrl+PageUp / PageDown / Home / End jump to current screen edge first, then original move)
  if (ev.shift && !ev.alt && !ev.ctrl) {
    if (ev.key === 'up') return { type: 'select-up' };
    if (ev.key === 'down') return { type: 'select-down' };
    if (ev.key === 'left') return { type: 'select-left' };
    if (ev.key === 'right') return { type: 'select-right' };
    if (ev.key === 'pageup') return { type: 'select-page-up' };
    if (ev.key === 'pagedown') return { type: 'select-page-down' };
    if (ev.key === 'home') return { type: 'select-home' };
    if (ev.key === 'end') return { type: 'select-end' };
  }
  if (ev.alt || ev.ctrl) {
    if (ev.key === 'up') return { type: 'screen-page-up' };
    if (ev.key === 'down') return { type: 'screen-page-down' };
    if (ev.key === 'left') return { type: 'history-back' };
    if (ev.key === 'right') return { type: 'history-forward' };
    if (ev.key === 'pageup') return { type: 'screen-page-up' };
    if (ev.key === 'pagedown') return { type: 'screen-page-down' };
    if (ev.key === 'home') return { type: 'screen-home' };
    if (ev.key === 'end') return { type: 'screen-end' };
  }
  if (Object.hasOwn(NAV_KEYS, ev.key)) {
    return { type: NAV_KEYS[ev.key] };
  }

  // 6. Enter variants: Shift/Ctrl/Alt+Enter inserts filename to cmdline; plain Enter opens
  if (ev.key === 'enter') {
    if (ev.shift || ev.ctrl || ev.alt) return { type: 'insert-filename' };
    return { type: 'open' };
  }

  // 7. Workspace slots (~, Shift+1..0, Alt/Ctrl+1..0)
  const slot = resolveWorkspaceSlot(ev);
  if (slot !== null) {
    return { type: 'workspace-slot', slot };
  }

  // 8. Unified Shift/Alt/Ctrl + A..Z
  const letter = resolveCommandLetter(ev);
  if (letter && Object.hasOwn(LETTER_ACTIONS, letter)) {
    return { type: LETTER_ACTIONS[letter] };
  }

  // 9. Symbol & special keys (Ctrl/Alt/Shift-agnostic for symbols)
  switch (symbolKey) {
    case 'space': return { type: 'toggle-selection' };
    case '*': return { type: 'invert-selection' };
    case '+': return { type: 'select-pattern' };
    case '-': return { type: 'deselect-pattern' };
    case '/': return { type: 'find' };
    case '[':
    case '{':
      return { type: 'drive-start' };
    case ']':
    case '}':
      return { type: 'drive-end' };
    case '<': return { type: 'history-back' };
    case '>': return { type: 'history-forward' };
    case '=': return { type: 'invert-selection', includeDirs: true };
    case ',': return { type: 'insert-filename' };
    case '"':
    case "'":
      return { type: 'cmdline-filename' };
    case 'tab':
      return { type: 'toggle-cmdline' };
    case 'backspace':
      if (ev.shift || ev.alt || ev.ctrl) return { type: 'history-back' };
      return { type: 'parent' };
    case '.': return { type: 'start-dir' };
    case '\\': return { type: 'root' };
    case '?': return { type: 'help' };
    case 'insert':
      if (ev.ctrl) return { type: 'clipboard-copy' };
      if (ev.shift) return { type: 'clipboard-paste' };
      return { type: 'toggle-selection' };
    case 'delete':
      if (ev.shift || ev.alt || ev.ctrl) return { type: 'clipboard-cut' };
      return { type: 'delete' };
    case 'escape': return { type: 'escape' };
    default: return null;
  }
}
