import { TextEditorBuffer } from './text-editor-buffer.js';
import { escapeShellArg } from './shell-escape.js';
import { displayWidth, padText } from '../ui/layout.js';

/**
 * Multiline command-line input controller with Tab round-trip preservation,
 * filename/path insertion, history browsing, and Enter confirmation trigger.
 */
export class CommandLineController {
  #editor = new TextEditorBuffer('', { multiline: true });
  #focused = false;
  #hidden = false;
  #history = [];
  #historyIndex = -1; // -1 = editing current draft
  #draft = '';
  #scrollTop = 0;

  constructor(initialHistory = []) {
    this.#history = [...initialHistory];
  }

  get focused() { return this.#focused; }
  get visible() { return this.#focused || (this.hasContent && !this.#hidden); }
  get editor() { return this.#editor; }
  get text() { return this.#editor.getText(); }
  get hasContent() { return this.#editor.getText().length > 0; }
  get lineCount() { return this.#editor.lineCount; }

  setHistory(history = []) {
    this.#history = [...history];
    this.#historyIndex = -1;
  }

  focus() {
    this.#focused = true;
    this.#hidden = false;
  }

  blur() {
    this.#focused = false;
  }

  hide() {
    this.#focused = false;
    this.#hidden = true;
  }

  toggleFocus() {
    this.#focused = !this.#focused;
    if (this.#focused) this.#hidden = false;
    return this.#focused;
  }

  clear() {
    this.#editor.setText('', { recordUndo: true, resetDirty: true });
    this.#historyIndex = -1;
    this.#draft = '';
    this.#scrollTop = 0;
    this.#hidden = false;
  }

  prefill(text, cursorOffset = null, { focus = true } = {}) {
    this.#editor.setText(text, { recordUndo: true, cursorToEnd: cursorOffset === null });
    if (cursorOffset !== null) this.#editor.setCursorFromOffset(cursorOffset);
    this.#historyIndex = -1;
    this.#hidden = false;
    if (focus) this.#focused = true;
  }

  #leadingSpacePrefix() {
    const text = this.#editor.getText();
    const offset = this.#editor.getCursorOffset();
    const before = text.slice(0, offset);
    return (!before || !/\s$/.test(before)) ? ' ' : '';
  }

  insertFilenames(names, dialect = 'posix') {
    if (!names?.length) return;
    const prefix = this.#leadingSpacePrefix();
    const snippet = prefix + names.map(n => escapeShellArg(n, dialect)).join(' ') + ' ';
    this.#editor.insertText(snippet);
    this.#historyIndex = -1;
    this.#hidden = false;
  }

  insertPath(pathStr, dialect = 'posix') {
    if (!pathStr) return;
    const prefix = this.#leadingSpacePrefix();
    this.#editor.insertText(prefix + escapeShellArg(pathStr, dialect) + ' ');
    this.#historyIndex = -1;
    this.#hidden = false;
  }

  getCursorOffset() {
    return this.#editor.getCursorOffset();
  }

  replaceRange(startOffset, endOffset, replacement) {
    const text = this.#editor.getText();
    const start = Math.max(0, Math.min(startOffset, text.length));
    const end = Math.max(start, Math.min(endOffset, text.length));
    const nextText = text.slice(0, start) + replacement + text.slice(end);
    this.#editor.setText(nextText, { recordUndo: true, cursorToEnd: false });
    this.#editor.setCursorFromOffset(start + replacement.length);
    this.#historyIndex = -1;
    this.#hidden = false;
  }

  /**
   * Handle a key event while command line is focused.
   * Returns `{ action: 'none' | 'blur' | 'help' | 'confirm-execute' | 'insert-dir-picker' | 'insert-mcd' | 'insert-bookmark' | 'open-history' | 'complete' | 'quit', command? }`.
   */
  handleKey(ev) {
    if (!ev) return { action: 'none' };
    const hasCtrlOrAlt = Boolean(ev.ctrl || ev.alt);

    // F1 opens command-line help; F3 opens history; F4 opens Job menu; F5 triggers completion; F9 is disabled in cmdline mode
    if (ev.key === 'f1') {
      return { action: 'help' };
    }
    if (ev.key === 'f3') {
      return { action: 'open-history' };
    }
    if (ev.key === 'f4') {
      return { action: 'open-job' };
    }
    if (ev.key === 'f5') {
      return { action: 'complete' };
    }
    if (ev.key === 'f9') {
      return { action: 'none' };
    }

    // Tab returns to file list preserving current command text & cursor
    if (ev.key === 'tab' && !ev.ctrl && !ev.alt) {
      this.#focused = false;
      return { action: 'blur' };
    }

    // Esc clears command line and exits command-line mode
    if (ev.key === 'escape') {
      this.clear();
      this.#focused = false;
      return { action: 'blur' };
    }

    // Ctrl/Alt+U (including Ctrl+Shift, Alt+Shift, Ctrl+Alt) clears command line
    if (ev.key === 'u' && hasCtrlOrAlt) {
      this.clear();
      return { action: 'none' };
    }

    // F10 / Ctrl|Alt+T opens MCD tree picker to insert path
    if (ev.key === 'f10' || (ev.key === 't' && hasCtrlOrAlt)) {
      return { action: 'insert-mcd' };
    }
    // F11 / Ctrl|Alt+B opens Bookmarks to insert path
    if (ev.key === 'f11' || (ev.key === 'b' && hasCtrlOrAlt)) {
      return { action: 'insert-bookmark' };
    }
    // F12 / Ctrl|Alt+Q quits
    if (ev.key === 'f12' || (ev.key === 'q' && hasCtrlOrAlt)) {
      return { action: 'quit' };
    }

    // Ctrl|Alt+G invokes Dir Picker to insert path
    if (ev.key === 'g' && hasCtrlOrAlt) {
      return { action: 'insert-dir-picker' };
    }

    // Ctrl|Alt+H (including Ctrl+Shift+H etc.) or Any+Up / Any+Down opens command history modal (plain Shift+H types 'H')
    if ((ev.key === 'h' && hasCtrlOrAlt)
      || ((ev.key === 'up' || ev.key === 'down') && (ev.shift || ev.ctrl || ev.alt))) {
      return { action: 'open-history' };
    }

    // Ctrl|Alt+J (including Ctrl+Shift+J etc.) opens Job menu (plain Shift+J types 'J')
    if (ev.key === 'j' && hasCtrlOrAlt) {
      return { action: 'open-job' };
    }

    // Ctrl|Alt+S (including Ctrl+Shift+S etc.) saves current command line to Job menu (plain Shift+S types 'S')
    if (ev.key === 's' && hasCtrlOrAlt) {
      return { action: 'save-job' };
    }

    // Universal newline: Shift/Alt/Ctrl+Enter (including legacy Ctrl+J/LF 0x0A parsed as Ctrl+Enter)
    if (ev.key === 'enter' && (ev.shift || ev.alt || ev.ctrl)) {
      this.#editor.insertNewline();
      this.#historyIndex = -1;
      return { action: 'none' };
    }

    // Enter: if line ends with trailing backslash '\', treat as line continuation; otherwise confirm-execute
    if (ev.key === 'enter' && !ev.ctrl && !ev.alt) {
      const { row, col } = this.#editor.cursor;
      const currentLine = this.#editor.lines[row] ?? '';
      if (col > 0 && currentLine[col - 1] === '\\' && col === currentLine.length) {
        this.#editor.insertNewline();
        this.#historyIndex = -1;
        return { action: 'none' };
      }
      const cmd = this.#editor.getText().trim();
      if (!cmd) return { action: 'none' };
      return { action: 'confirm-execute', command: cmd };
    }

    // History navigation on first line (Up) / last line (Down)
    if (ev.key === 'up' && !ev.shift && !ev.ctrl && !ev.alt && this.#editor.cursor.row === 0) {
      if (this.#history.length) {
        if (this.#historyIndex < 0) {
          this.#draft = this.#editor.getText();
          this.#historyIndex = 0;
        } else if (this.#historyIndex + 1 < this.#history.length) {
          this.#historyIndex++;
        }
        this.#editor.setText(this.#history[this.#historyIndex], { recordUndo: false, cursorToEnd: true });
      }
      return { action: 'none' };
    }

    if (ev.key === 'down' && !ev.shift && !ev.ctrl && !ev.alt && this.#editor.cursor.row === this.#editor.lineCount - 1) {
      if (this.#historyIndex >= 0) {
        this.#historyIndex--;
        const nextText = this.#historyIndex < 0 ? this.#draft : this.#history[this.#historyIndex];
        this.#editor.setText(nextText, { recordUndo: false, cursorToEnd: true });
      }
      return { action: 'none' };
    }

    // Delegate everything else to shared modern TextEditorBuffer
    if (this.#editor.handleKey(ev)) {
      this.#historyIndex = -1;
    }
    return { action: 'none' };
  }

  #layoutVisualRows(textW) {
    const rows = [];
    const cursor = this.#editor.cursor;
    const sel = this.#editor.getSelectionRange();
    const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    for (const [lineIdx, line] of this.#editor.lines.entries()) {
      let start = 0, rowWidth = 0, wrapIdx = 0;
      const push = end => {
        const text = line.slice(start, end);
        let selection = null;
        if (sel && lineIdx >= sel.start.row && lineIdx <= sel.end.row) {
          const a = lineIdx === sel.start.row ? sel.start.col : 0;
          const b = lineIdx === sel.end.row ? sel.end.col : line.length;
          const selected = [...segmenter.segment(text)].filter(g => start + g.index < b && start + g.index + g.segment.length > a);
          if (selected.length) {
            const first = selected[0].index;
            const last = selected[selected.length - 1];
            const selectedText = text.slice(first, last.index + last.segment.length);
            selection = { x: displayWidth(text.slice(0, first)), text: selectedText, width: displayWidth(selectedText) };
          }
        }
        rows.push({ lineIdx, wrapIdx: wrapIdx++, text, width: rowWidth, colStart: start, colEnd: end, selection });
        start = end;
        rowWidth = 0;
      };
      for (const { segment, index } of segmenter.segment(line)) {
        const w = displayWidth(segment);
        if (rowWidth > 0 && rowWidth + w > textW) push(index);
        rowWidth += w;
      }
      push(line.length);
      if (cursor.row === lineIdx && cursor.col === line.length && textW > 1 && rows[rows.length - 1].width >= textW) push(line.length);
    }
    let cursorVisualRow = rows.findIndex((row, i) => row.lineIdx === cursor.row && cursor.col >= row.colStart &&
      (cursor.col < row.colEnd || (cursor.col === row.colEnd && (i + 1 === rows.length || rows[i + 1].lineIdx !== row.lineIdx))));
    if (cursorVisualRow < 0) cursorVisualRow = 0;
    const row = rows[cursorVisualRow];
    let cursorVisualX = 0;
    for (const g of segmenter.segment(row.text)) {
      if (row.colStart + g.index + g.segment.length > cursor.col) break;
      cursorVisualX += displayWidth(g.segment);
    }
    return { rows, cursorVisualRow, cursorVisualX };
  }

  /** Compute the visible height, including soft-wrapped rows when width is known. */
  visibleHeight(maxLines = 3, { width, prompt = '$ ' } = {}) {
    const count = Number.isFinite(width) && width > 0
      ? this.#layoutVisualRows(Math.max(1, width - displayWidth(prompt))).rows.length
      : this.#editor.lineCount;
    return Math.max(1, Math.min(maxLines, count));
  }

  /**
   * Render command line bar at `[y .. y + height - 1]` and return terminal cursor position if focused.
   */
  render(buffer, theme, { y, height, prompt = '$ ', noColor = false } = {}) {
    const width = buffer.width;
    const focused = this.#focused;

    const promptW = displayWidth(prompt);
    const textW = Math.max(1, width - promptW);
    const { rows, cursorVisualRow, cursorVisualX } = this.#layoutVisualRows(textW);
    if (cursorVisualRow < this.#scrollTop) this.#scrollTop = cursorVisualRow;
    if (cursorVisualRow >= this.#scrollTop + height) this.#scrollTop = cursorVisualRow - height + 1;
    this.#scrollTop = Math.max(0, Math.min(this.#scrollTop, Math.max(0, rows.length - height)));

    const inactiveFg = theme.cmdInactiveFg ?? 'blackBright';
    const inactivePromptFg = theme.cmdInactivePromptFg ?? 'blackBright';
    const baseStyle = { fg: focused ? theme.cmdFg : inactiveFg, bg: theme.cmdBg };
    const promptStyle = {
      fg: focused ? theme.cmdPromptFg : inactivePromptFg,
      bg: theme.cmdBg,
      bold: focused,
    };
    const inactiveCursorStyle = { fg: inactiveFg, bg: theme.cmdBg, inverse: true };
    const selStyle = { fg: theme.modalSelectionFg, bg: theme.modalSelectionBg, inverse: Boolean(noColor) };

    buffer.fillRect(0, y, width, height, baseStyle);

    let cursorPos = null;

    for (let i = 0; i < height; i++) {
      const visualIdx = this.#scrollTop + i;
      const vRow = rows[visualIdx];
      if (!vRow) break;
      const rowY = y + i;
      const prefix = vRow.wrapIdx > 0 ? ' '.repeat(promptW)
        : vRow.lineIdx === 0 ? prompt : padText('\u00b7 ', promptW);
      buffer.drawText(0, rowY, prefix, promptStyle, promptW);
      buffer.drawText(promptW, rowY, vRow.text, baseStyle, textW);
      if (focused && vRow.selection) {
        buffer.drawText(promptW + vRow.selection.x, rowY, vRow.selection.text, selStyle, vRow.selection.width);
      }

      if (visualIdx === cursorVisualRow) {
        const cx = Math.min(width - 1, promptW + cursorVisualX);
        if (focused) {
          cursorPos = {
            visible: true,
            x: cx,
            y: rowY,
          };
        } else {
          const cell = buffer.getCell(cx, rowY);
          if (cell?.width === 0 && cx > 0) {
            const lead = buffer.getCell(cx - 1, rowY);
            if (lead?.width === 2) {
              buffer.setCell(cx - 1, rowY, lead.char, 2, inactiveCursorStyle);
            } else {
              buffer.setCell(cx, rowY, cell.char, cell.width || 1, inactiveCursorStyle);
            }
          } else if (cell) {
            buffer.setCell(cx, rowY, cell.char, cell.width || 1, inactiveCursorStyle);
          }
        }
      }
    }
    return cursorPos;
  }
}
