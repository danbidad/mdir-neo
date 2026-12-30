import { TextEditorBuffer } from './text-editor-buffer.js';
import { escapeShellArg } from './shell-escape.js';
import { displayWidth, layoutLineViewport, padText } from '../ui/layout.js';

/**
 * Multiline command-line input controller with Tab round-trip preservation,
 * filename/path insertion, history browsing, and Enter confirmation trigger.
 */
export class CommandLineController {
  #editor = new TextEditorBuffer('', { multiline: true });
  #focused = false;
  #history = [];
  #historyIndex = -1; // -1 = editing current draft
  #draft = '';
  #scrollTop = 0;

  constructor(initialHistory = []) {
    this.#history = [...initialHistory];
  }

  get focused() { return this.#focused; }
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
  }

  blur() {
    this.#focused = false;
  }

  toggleFocus() {
    this.#focused = !this.#focused;
    return this.#focused;
  }

  clear() {
    this.#editor.setText('', { recordUndo: true, resetDirty: true });
    this.#historyIndex = -1;
    this.#draft = '';
    this.#scrollTop = 0;
  }

  prefill(text, cursorOffset = null, { focus = true } = {}) {
    this.#editor.setText(text, { recordUndo: true, cursorToEnd: cursorOffset === null });
    if (cursorOffset !== null) this.#editor.setCursorFromOffset(cursorOffset);
    this.#historyIndex = -1;
    if (focus) this.#focused = true;
  }

  insertFilenames(names, dialect = 'posix') {
    if (!names?.length) return;
    const snippet = names.map(n => escapeShellArg(n, dialect)).join(' ') + ' ';
    this.#editor.insertText(snippet);
    this.#historyIndex = -1;
  }

  insertPath(pathStr, dialect = 'posix') {
    if (!pathStr) return;
    this.#editor.insertText(escapeShellArg(pathStr, dialect) + ' ');
    this.#historyIndex = -1;
  }

  /**
   * Handle a key event while command line is focused.
   * Returns `{ action: 'none' | 'blur' | 'confirm-execute' | 'insert-dir-picker', command? }`.
   */
  handleKey(ev) {
    if (!ev) return { action: 'none' };

    // Tab returns to file list preserving text & cursor
    if (ev.key === 'tab' && !ev.ctrl && !ev.alt) {
      this.#focused = false;
      return { action: 'blur' };
    }

    // Esc returns to file list (preserving text if non-empty)
    if (ev.key === 'escape') {
      this.#focused = false;
      return { action: 'blur' };
    }

    // Ctrl+U / Alt+U clears command line
    if (ev.key === 'u' && (ev.ctrl || ev.alt)) {
      this.clear();
      return { action: 'none' };
    }

    // F10 / Ctrl+G / Alt+G invokes Dir Picker to insert path
    if (ev.key === 'f10' || (ev.key === 'g' && (ev.ctrl || ev.alt))) {
      return { action: 'insert-dir-picker' };
    }

    // Universal newline: Shift/Alt/Ctrl+Enter or Ctrl/Alt+J (including combined modifiers)
    if ((ev.key === 'enter' && (ev.shift || ev.alt || ev.ctrl)) || (ev.key === 'j' && (ev.ctrl || ev.alt))) {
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

  /**
   * Compute height (1..5 lines) when visible.
   */
  visibleHeight(maxLines = 5) {
    return Math.max(1, Math.min(maxLines, this.#editor.lineCount));
  }

  /**
   * Render command line bar at `[y .. y + height - 1]` and return terminal cursor position if focused.
   */
  render(buffer, theme, { y, height, prompt = '$ ', noColor = false } = {}) {
    const width = buffer.width;
    const lines = this.#editor.lines;
    const cursor = this.#editor.cursor;
    const sel = this.#editor.getSelectionRange();

    if (cursor.row < this.#scrollTop) this.#scrollTop = cursor.row;
    if (cursor.row >= this.#scrollTop + height) this.#scrollTop = cursor.row - height + 1;

    const baseStyle = { fg: theme.cmdFg, bg: theme.cmdBg };
    const promptStyle = { fg: theme.cmdPromptFg, bg: theme.cmdBg, bold: true };
    const selStyle = { fg: theme.modalSelectionFg, bg: theme.modalSelectionBg, inverse: Boolean(noColor) };

    buffer.fillRect(0, y, width, height, baseStyle);

    const promptW = displayWidth(prompt);
    const textW = Math.max(1, width - promptW);
    let cursorPos = null;

    for (let i = 0; i < height; i++) {
      const lineIdx = this.#scrollTop + i;
      if (lineIdx >= lines.length) break;
      const rowY = y + i;
      const prefix = lineIdx === 0 ? prompt : padText('· ', promptW);
      buffer.drawText(0, rowY, prefix, promptStyle, promptW);

      const line = lines[lineIdx];
      const hasSel = sel && lineIdx >= sel.start.row && lineIdx <= sel.end.row;
      const sCol = lineIdx === sel?.start.row ? sel.start.col : 0;
      const eCol = lineIdx === sel?.end.row ? sel.end.col : line.length;
      const vp = layoutLineViewport(line, textW, {
        cursorCol: lineIdx === cursor.row ? cursor.col : 0,
        scrollCells: lineIdx === cursor.row ? null : 0,
        selStart: hasSel ? sCol : null,
        selEnd: hasSel ? eCol : null,
      });
      buffer.drawText(promptW, rowY, vp.text, baseStyle, textW);
      if (vp.selection) {
        buffer.drawText(promptW + vp.selection.x, rowY, vp.selection.text, selStyle, vp.selection.width);
      }

      if (this.#focused && lineIdx === cursor.row) {
        cursorPos = {
          visible: true,
          x: Math.min(width - 1, promptW + vp.cursorX),
          y: rowY,
        };
      }
    }
    return cursorPos;
  }
}
