import { readClipboard, writeClipboard } from './clipboard.js';

const WORD_CHAR = /[\p{L}\p{N}_]/u;

function comparePos(a, b) {
  if (a.row !== b.row) return a.row - b.row;
  return a.col - b.col;
}

/**
 * Shared modern text editing buffer supporting both single-line and multi-line modes.
 * Used by Dir Picker input mode, Command Line Mode, and Built-in Text Editor.
 *
 * Features:
 * - Ctrl+Left/Right word movement (path/word segment aware)
 * - Shift+Left/Right/Up/Down/Home/End & Ctrl+Shift+Left/Right selection
 * - 3-way clipboard (Ctrl+C/X/V, Alt+C/X/V, Ctrl+Insert / Shift+Delete / Shift+Insert + bracketed paste)
 * - Undo / Redo stack
 */
export class TextEditorBuffer {
  #lines = [''];
  #cursor = { row: 0, col: 0 };
  #anchor = null; // selection anchor { row, col } | null
  #multiline = true;
  #undoStack = [];
  #redoStack = [];
  #dirty = false;
  #maxUndo = 200;

  constructor(initialText = '', { multiline = true } = {}) {
    this.#multiline = multiline;
    this.setText(initialText, { recordUndo: false, resetDirty: true });
  }

  get lines() { return this.#lines; }
  get lineCount() { return this.#lines.length; }
  get cursor() { return { ...this.#cursor }; }
  get dirty() { return this.#dirty; }
  get multiline() { return this.#multiline; }

  getText() {
    return this.#lines.join('\n');
  }

  setText(text, { recordUndo = true, resetDirty = false, cursorToEnd = true } = {}) {
    if (recordUndo) this.#pushUndo();
    const raw = String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    this.#lines = this.#multiline ? raw.split('\n') : [raw.replace(/\n/g, ' ')];
    if (!this.#lines.length) this.#lines = [''];
    this.#anchor = null;
    if (cursorToEnd) {
      const lastRow = this.#lines.length - 1;
      this.#cursor = { row: lastRow, col: this.#lines[lastRow].length };
    } else {
      this.#cursor = { row: 0, col: 0 };
    }
    if (resetDirty) {
      this.#dirty = false;
      this.#undoStack = [];
      this.#redoStack = [];
    } else {
      this.#dirty = true;
    }
  }

  markSaved() {
    this.#dirty = false;
  }

  setCursor(row, col, { select = false } = {}) {
    if (select && !this.#anchor) this.#anchor = { ...this.#cursor };
    if (!select) this.#anchor = null;
    const r = Math.max(0, Math.min(row, this.#lines.length - 1));
    const c = Math.max(0, Math.min(col, this.#lines[r].length));
    this.#cursor = { row: r, col: c };
    if (this.#anchor && comparePos(this.#anchor, this.#cursor) === 0) {
      this.#anchor = null;
    }
  }

  setCursorFromOffset(offset) {
    let remaining = Math.max(0, offset);
    for (let r = 0; r < this.#lines.length; r++) {
      const len = this.#lines[r].length;
      if (remaining <= len) {
        this.setCursor(r, remaining);
        return;
      }
      remaining -= len + 1;
    }
    const last = this.#lines.length - 1;
    this.setCursor(last, this.#lines[last].length);
  }

  getCursorOffset() {
    let offset = 0;
    for (let r = 0; r < this.#cursor.row; r++) {
      offset += this.#lines[r].length + 1;
    }
    return offset + this.#cursor.col;
  }

  hasSelection() {
    return Boolean(this.#anchor && comparePos(this.#anchor, this.#cursor) !== 0);
  }

  getSelectionRange() {
    if (!this.hasSelection()) return null;
    return comparePos(this.#anchor, this.#cursor) <= 0
      ? { start: { ...this.#anchor }, end: { ...this.#cursor } }
      : { start: { ...this.#cursor }, end: { ...this.#anchor } };
  }

  getSelectedText() {
    const range = this.getSelectionRange();
    if (!range) return '';
    const { start, end } = range;
    if (start.row === end.row) {
      return this.#lines[start.row].slice(start.col, end.col);
    }
    const parts = [this.#lines[start.row].slice(start.col)];
    for (let r = start.row + 1; r < end.row; r++) parts.push(this.#lines[r]);
    parts.push(this.#lines[end.row].slice(0, end.col));
    return parts.join('\n');
  }

  clearSelection() {
    this.#anchor = null;
  }

  selectAll() {
    this.#anchor = { row: 0, col: 0 };
    const last = this.#lines.length - 1;
    this.#cursor = { row: last, col: this.#lines[last].length };
  }

  #snapshot() {
    return {
      lines: [...this.#lines],
      cursor: { ...this.#cursor },
      anchor: this.#anchor ? { ...this.#anchor } : null,
    };
  }

  #pushUndo() {
    this.#undoStack.push(this.#snapshot());
    if (this.#undoStack.length > this.#maxUndo) this.#undoStack.shift();
    this.#redoStack = [];
  }

  undo() {
    if (!this.#undoStack.length) return false;
    this.#redoStack.push(this.#snapshot());
    const prev = this.#undoStack.pop();
    this.#lines = prev.lines;
    this.#cursor = prev.cursor;
    this.#anchor = prev.anchor;
    this.#dirty = true;
    return true;
  }

  redo() {
    if (!this.#redoStack.length) return false;
    this.#undoStack.push(this.#snapshot());
    const next = this.#redoStack.pop();
    this.#lines = next.lines;
    this.#cursor = next.cursor;
    this.#anchor = next.anchor;
    this.#dirty = true;
    return true;
  }

  #deleteSelectionInternal() {
    const range = this.getSelectionRange();
    if (!range) return false;
    const { start, end } = range;
    const before = this.#lines[start.row].slice(0, start.col);
    const after = this.#lines[end.row].slice(end.col);
    this.#lines.splice(start.row, end.row - start.row + 1, before + after);
    this.#cursor = { ...start };
    this.#anchor = null;
    this.#dirty = true;
    return true;
  }

  insertText(text) {
    if (!text) return;
    this.#pushUndo();
    this.#deleteSelectionInternal();
    const cleaned = String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const normalized = this.#multiline ? cleaned : cleaned.replace(/\n/g, ' ');
    const parts = normalized.split('\n');
    const { row, col } = this.#cursor;
    const line = this.#lines[row];
    const before = line.slice(0, col);
    const after = line.slice(col);

    if (parts.length === 1) {
      this.#lines[row] = before + parts[0] + after;
      this.#cursor = { row, col: col + parts[0].length };
    } else {
      const inserted = [before + parts[0], ...parts.slice(1, -1), parts.at(-1) + after];
      this.#lines.splice(row, 1, ...inserted);
      this.#cursor = { row: row + parts.length - 1, col: parts.at(-1).length };
    }
    this.#dirty = true;
  }

  insertNewline() {
    if (!this.#multiline) return false;
    this.insertText('\n');
    return true;
  }

  backspace() {
    if (this.hasSelection()) {
      this.#pushUndo();
      this.#deleteSelectionInternal();
      return true;
    }
    const { row, col } = this.#cursor;
    if (row === 0 && col === 0) return false;
    this.#pushUndo();
    if (col > 0) {
      const line = this.#lines[row];
      this.#lines[row] = line.slice(0, col - 1) + line.slice(col);
      this.#cursor = { row, col: col - 1 };
    } else {
      const prevLen = this.#lines[row - 1].length;
      this.#lines[row - 1] += this.#lines[row];
      this.#lines.splice(row, 1);
      this.#cursor = { row: row - 1, col: prevLen };
    }
    this.#dirty = true;
    return true;
  }

  deleteWordLeft() {
    if (this.hasSelection()) {
      this.#pushUndo();
      this.#deleteSelectionInternal();
      return true;
    }
    const { row, col } = this.#cursor;
    if (row === 0 && col === 0) return false;
    this.moveLeft({ select: true, word: true });
    if (!this.hasSelection()) return false;
    this.#pushUndo();
    this.#deleteSelectionInternal();
    return true;
  }

  deleteForward() {
    if (this.hasSelection()) {
      this.#pushUndo();
      this.#deleteSelectionInternal();
      return true;
    }
    const { row, col } = this.#cursor;
    const line = this.#lines[row];
    if (col < line.length) {
      this.#pushUndo();
      this.#lines[row] = line.slice(0, col) + line.slice(col + 1);
      this.#dirty = true;
      return true;
    }
    if (row + 1 < this.#lines.length) {
      this.#pushUndo();
      this.#lines[row] += this.#lines[row + 1];
      this.#lines.splice(row + 1, 1);
      this.#dirty = true;
      return true;
    }
    return false;
  }

  moveLeft({ select = false, word = false } = {}) {
    if (!select && this.hasSelection()) {
      const { start } = this.getSelectionRange();
      this.setCursor(start.row, start.col);
      return;
    }
    let { row, col } = this.#cursor;
    if (word) {
      if (col === 0 && row > 0) {
        row--;
        col = this.#lines[row].length;
      } else {
        const line = this.#lines[row];
        while (col > 0 && !WORD_CHAR.test(line[col - 1])) col--;
        while (col > 0 && WORD_CHAR.test(line[col - 1])) col--;
      }
    } else if (col > 0) {
      col--;
    } else if (row > 0) {
      row--;
      col = this.#lines[row].length;
    }
    this.setCursor(row, col, { select });
  }

  moveRight({ select = false, word = false } = {}) {
    if (!select && this.hasSelection()) {
      const { end } = this.getSelectionRange();
      this.setCursor(end.row, end.col);
      return;
    }
    let { row, col } = this.#cursor;
    const line = this.#lines[row];
    if (word) {
      if (col >= line.length && row + 1 < this.#lines.length) {
        row++;
        col = 0;
      } else {
        while (col < line.length && WORD_CHAR.test(line[col])) col++;
        while (col < line.length && !WORD_CHAR.test(line[col])) col++;
      }
    } else if (col < line.length) {
      col++;
    } else if (row + 1 < this.#lines.length) {
      row++;
      col = 0;
    }
    this.setCursor(row, col, { select });
  }

  moveUp({ select = false } = {}) {
    if (this.#cursor.row > 0) {
      this.setCursor(this.#cursor.row - 1, this.#cursor.col, { select });
      return true;
    }
    return false;
  }

  moveDown({ select = false } = {}) {
    if (this.#cursor.row + 1 < this.#lines.length) {
      this.setCursor(this.#cursor.row + 1, this.#cursor.col, { select });
      return true;
    }
    return false;
  }

  moveHome({ select = false } = {}) {
    this.setCursor(this.#cursor.row, 0, { select });
  }

  moveEnd({ select = false } = {}) {
    this.setCursor(this.#cursor.row, this.#lines[this.#cursor.row].length, { select });
  }

  copySelection({ useSystemClipboard = true } = {}) {
    const text = this.hasSelection() ? this.getSelectedText() : '';
    if (!text) return '';
    if (useSystemClipboard) writeClipboard(text);
    return text;
  }

  cutSelection({ useSystemClipboard = true } = {}) {
    const text = this.copySelection({ useSystemClipboard });
    if (!text) return '';
    this.#pushUndo();
    this.#deleteSelectionInternal();
    return text;
  }

  pasteClipboard({ useSystemClipboard = true, text = null } = {}) {
    const content = text ?? (useSystemClipboard ? readClipboard() : '');
    if (!content) return false;
    this.insertText(content);
    return true;
  }

  find(query, { fromRow = this.#cursor.row, fromCol = this.#cursor.col, caseSensitive = false } = {}) {
    if (!query) return null;
    const needle = caseSensitive ? query : query.toLowerCase();
    for (let pass = 0; pass < 2; pass++) {
      const startRow = pass === 0 ? fromRow : 0;
      const endRow = pass === 0 ? this.#lines.length : fromRow + 1;
      for (let r = startRow; r < endRow; r++) {
        const hay = caseSensitive ? this.#lines[r] : this.#lines[r].toLowerCase();
        const startCol = (pass === 0 && r === fromRow) ? fromCol : 0;
        const idx = hay.indexOf(needle, startCol);
        if (idx >= 0) {
          this.#anchor = { row: r, col: idx };
          this.#cursor = { row: r, col: idx + query.length };
          return { row: r, col: idx, length: query.length };
        }
      }
    }
    return null;
  }

  replaceAll(query, replacement, { caseSensitive = false } = {}) {
    if (!query) return 0;
    const flags = caseSensitive ? 'g' : 'gi';
    const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(escaped, flags);
    let count = 0;
    const nextLines = this.#lines.map(line => line.replace(regex, () => { count++; return replacement; }));
    if (count > 0) {
      this.#pushUndo();
      this.#lines = nextLines;
      this.#anchor = null;
      this.#cursor = {
        row: Math.min(this.#cursor.row, this.#lines.length - 1),
        col: Math.min(this.#cursor.col, this.#lines[Math.min(this.#cursor.row, this.#lines.length - 1)].length),
      };
      this.#dirty = true;
    }
    return count;
  }

  /**
   * Handle standard editing key events (returns true if consumed).
   */
  handleKey(ev, { useSystemClipboard = true } = {}) {
    if (!ev) return false;

    // Bracketed paste
    if (ev.key === 'paste') {
      this.insertText(ev.text);
      return true;
    }

    // 3-way clipboard: Copy
    if ((ev.key === 'c' && ev.ctrl && (ev.shift || this.hasSelection()))
      || (ev.key === 'c' && ev.alt)
      || (ev.key === 'insert' && ev.ctrl)) {
      this.copySelection({ useSystemClipboard });
      return true;
    }
    // 3-way clipboard: Cut
    if ((ev.key === 'x' && (ev.ctrl || ev.alt))
      || (ev.key === 'delete' && ev.shift)) {
      this.cutSelection({ useSystemClipboard });
      return true;
    }
    // 3-way clipboard: Paste
    if ((ev.key === 'v' && (ev.ctrl || ev.alt))
      || (ev.key === 'insert' && ev.shift)) {
      this.pasteClipboard({ useSystemClipboard });
      return true;
    }

    // Select All (Ctrl+A / Alt+A)
    if (ev.key === 'a' && (ev.ctrl || ev.alt)) {
      this.selectAll();
      return true;
    }
    // Undo / Redo (Ctrl+Z/Y and Alt+Z/Y)
    if (ev.key === 'z' && (ev.ctrl || ev.alt)) {
      this.undo();
      return true;
    }
    if (ev.key === 'y' && (ev.ctrl || ev.alt)) {
      this.redo();
      return true;
    }

    // Navigation & selection
    if (ev.key === 'left') { this.moveLeft({ select: ev.shift, word: ev.ctrl }); return true; }
    if (ev.key === 'right') { this.moveRight({ select: ev.shift, word: ev.ctrl }); return true; }
    if (ev.key === 'up' && this.#multiline) { return this.moveUp({ select: ev.shift }); }
    if (ev.key === 'down' && this.#multiline) { return this.moveDown({ select: ev.shift }); }
    if (ev.key === 'home') { this.moveHome({ select: ev.shift }); return true; }
    if (ev.key === 'end') { this.moveEnd({ select: ev.shift }); return true; }

    // Editing
    if (ev.key === 'backspace') {
      if (ev.ctrl || ev.alt) this.deleteWordLeft();
      else this.backspace();
      return true;
    }
    if (ev.key === 'delete') { this.deleteForward(); return true; }

    // Printable character
    if (ev.text && !ev.ctrl && !ev.alt) {
      this.insertText(ev.text);
      return true;
    }
    if (ev.key === 'space' && !ev.ctrl && !ev.alt) {
      this.insertText(' ');
      return true;
    }

    return false;
  }
}
