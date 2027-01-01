import { TextEditorBuffer } from '../../core/text-editor-buffer.js';
import { formatDocument } from '../../core/formatter.js';
import { detectLanguage, tokenizeLine } from '../../core/syntax.js';
import { fitMiddle, fitText } from '../layout.js';

/**
 * Practical intermediate built-in text editor (Spec 8 R4 / D6):
 * - 16-color syntax highlighting
 * - JSON / XML / HTML one-key formatting (F7) with line/col error reporting
 * - Block selection, 3-way clipboard, Undo/Redo, Find/Replace (Ctrl+F), Ctrl+S Save
 * - Unsaved changes confirmation on Esc ([저장 / 저장 안 함 / 취소])
 */
export class EditorController {
  constructor({ filePath, name, content = '', onSave = null } = {}) {
    this.filePath = filePath;
    this.name = name || filePath;
    this.lang = detectLanguage(this.name);
    this.buffer = new TextEditorBuffer(content, { multiline: true });
    this.buffer.setCursor(0, 0);
    this.onSave = onSave;
    this.scrollTop = 0;
    this.scrollLeft = 0;
    this.statusMessage = '';
    this.findMode = false; // 'find' | 'replace' | false
    this.findQuery = '';
    this.replaceQuery = '';
    this.unsavedConfirm = false; // true when Esc pressed with dirty buffer
    this.unsavedFocus = 2; // 0=저장, 1=저장 안 함, 2=취소 (safe default)
  }

  get dirty() {
    return this.buffer.dirty;
  }

  async save() {
    if (!this.onSave) {
      this.buffer.markSaved();
      this.statusMessage = '저장 완료';
      return true;
    }
    try {
      await this.onSave(this.buffer.getText());
      this.buffer.markSaved();
      this.statusMessage = '저장 완료';
      return true;
    } catch (error) {
      this.statusMessage = `저장 실패: ${error.message}`;
      return false;
    }
  }

  formatCurrent() {
    const res = formatDocument(this.buffer.getText(), this.lang);
    if (!res.ok) {
      this.statusMessage = `포맷 오류 (${res.line}행 ${res.col}열): ${res.error}`;
      return false;
    }
    this.buffer.setText(res.formatted, { recordUndo: true, cursorToEnd: false });
    this.statusMessage = `${this.lang.toUpperCase()} 문서 포맷팅 완료`;
    return true;
  }

  /**
   * Handle key event. Returns `{ action: 'none' | 'close' }`.
   */
  async handleKey(ev, { pageHeight = 16 } = {}) {
    if (!ev) return { action: 'none' };

    // Unsaved changes modal
    if (this.unsavedConfirm) {
      if (ev.key === 'escape') {
        this.unsavedConfirm = false;
        return { action: 'none' };
      }
      if (ev.key === 'left') { this.unsavedFocus = (this.unsavedFocus + 2) % 3; return { action: 'none' }; }
      if (ev.key === 'right' || ev.key === 'tab') { this.unsavedFocus = (this.unsavedFocus + 1) % 3; return { action: 'none' }; }
      if (ev.key === 'y') {
        const ok = await this.save();
        if (ok) return { action: 'close' };
        this.unsavedConfirm = false;
        return { action: 'none' };
      }
      if (ev.key === 'n') return { action: 'close' };
      if (ev.key === 'enter') {
        if (this.unsavedFocus === 0) {
          const ok = await this.save();
          if (ok) return { action: 'close' };
          this.unsavedConfirm = false;
          return { action: 'none' };
        }
        if (this.unsavedFocus === 1) return { action: 'close' };
        this.unsavedConfirm = false;
        return { action: 'none' };
      }
      return { action: 'none' };
    }

    // Find / Replace bar
    if (this.findMode) {
      if (ev.key === 'escape') { this.findMode = false; return { action: 'none' }; }
      if (ev.key === 'tab') {
        this.findMode = this.findMode === 'find' ? 'replace' : 'find';
        return { action: 'none' };
      }
      if (ev.key === 'enter') {
        if (this.findMode === 'find') {
          const hit = this.buffer.find(this.findQuery, {
            fromRow: this.buffer.cursor.row,
            fromCol: this.buffer.cursor.col,
          });
          this.statusMessage = hit ? `일치 위치: ${hit.row + 1}행 ${hit.col + 1}열` : '일치 항목 없음';
        } else {
          const count = this.buffer.replaceAll(this.findQuery, this.replaceQuery);
          this.statusMessage = `${count}건 치환 완료`;
          this.findMode = false;
        }
        return { action: 'none' };
      }
      if (ev.key === 'backspace') {
        if (this.findMode === 'find') this.findQuery = this.findQuery.slice(0, -1);
        else this.replaceQuery = this.replaceQuery.slice(0, -1);
        return { action: 'none' };
      }
      if (ev.text && !ev.ctrl && !ev.alt) {
        if (this.findMode === 'find') this.findQuery += ev.text;
        else this.replaceQuery += ev.text;
      }
      return { action: 'none' };
    }

    // Esc -> close or confirm unsaved
    if (ev.key === 'escape') {
      if (this.dirty) {
        this.unsavedConfirm = true;
        this.unsavedFocus = 2; // safe default: Cancel
        return { action: 'none' };
      }
      return { action: 'close' };
    }

    // Ctrl+S / Alt+S / F2 -> Save (typing screen: Shift+S types literal 'S')
    if ((ev.key === 's' && (ev.ctrl || ev.alt)) || ev.key === 'f2') {
      await this.save();
      return { action: 'none' };
    }

    // Ctrl+F / Alt+F / F3 -> Find / Replace
    if ((ev.key === 'f' && (ev.ctrl || ev.alt)) || ev.key === 'f3') {
      this.findMode = 'find';
      return { action: 'none' };
    }

    // F7 / Ctrl+P / Alt+P -> Pretty-print JSON/XML/HTML
    if (ev.key === 'f7' || (ev.key === 'p' && (ev.ctrl || ev.alt))) {
      this.formatCurrent();
      return { action: 'none' };
    }

    // Enter -> newline
    if (ev.key === 'enter') {
      this.buffer.insertNewline();
      return { action: 'none' };
    }

    // Tab -> 2 spaces
    if (ev.key === 'tab' && !ev.ctrl && !ev.alt) {
      this.buffer.insertText('  ');
      return { action: 'none' };
    }

    // PageUp / PageDown
    if (ev.key === 'pageup') {
      this.buffer.setCursor(Math.max(0, this.buffer.cursor.row - pageHeight), this.buffer.cursor.col, { select: ev.shift });
      return { action: 'none' };
    }
    if (ev.key === 'pagedown') {
      this.buffer.setCursor(Math.min(this.buffer.lineCount - 1, this.buffer.cursor.row + pageHeight), this.buffer.cursor.col, { select: ev.shift });
      return { action: 'none' };
    }

    this.buffer.handleKey(ev);
    this.statusMessage = '';
    return { action: 'none' };
  }
}

export function renderEditorView(screen, editor, theme, { ascii = false, noColor = false } = {}) {
  const { width, height } = screen;
  const compact = width < 50 || height < 15;
  const bgStyle = { fg: theme.viewerFg, bg: theme.viewerBg };
  screen.fillRect(0, 0, width, height, bgStyle);

  // Header
  const headerStyle = { fg: theme.headerFg, bg: theme.headerBg, bold: true };
  screen.fillRect(0, 0, width, 1, headerStyle);
  const dirtyMark = editor.dirty ? ' *' : '';
  const pos = `${editor.buffer.cursor.row + 1}:${editor.buffer.cursor.col + 1} [${editor.lang.toUpperCase()}]`;
  const title = ` [EDIT] ${fitMiddle(editor.name, Math.max(10, width - pos.length - 14)).text}${dirtyMark}`;
  screen.drawText(0, 0, title, headerStyle, width);
  screen.drawText(Math.max(0, width - pos.length - 1), 0, pos, { fg: theme.headerHighlight, bg: theme.headerBg, bold: true }, pos.length + 1);

  const footerRows = compact ? 1 : 2;
  const bodyTop = 1;
  const bodyHeight = Math.max(1, height - 1 - footerRows);
  const gutterW = Math.max(4, String(editor.buffer.lineCount).length + 2);
  const textW = Math.max(1, width - gutterW);

  const cursor = editor.buffer.cursor;
  if (cursor.row < editor.scrollTop) editor.scrollTop = cursor.row;
  if (cursor.row >= editor.scrollTop + bodyHeight) editor.scrollTop = cursor.row - bodyHeight + 1;
  if (cursor.col < editor.scrollLeft) editor.scrollLeft = cursor.col;
  if (cursor.col >= editor.scrollLeft + textW) editor.scrollLeft = cursor.col - textW + 2;

  const sel = editor.buffer.getSelectionRange();
  const selStyle = { fg: theme.modalSelectionFg, bg: theme.modalSelectionBg, inverse: Boolean(noColor) };

  for (let i = 0; i < bodyHeight; i++) {
    const lineIdx = editor.scrollTop + i;
    const y = bodyTop + i;
    if (lineIdx >= editor.buffer.lineCount) {
      screen.drawText(0, y, '~'.padStart(gutterW - 1, ' '), { fg: theme.viewerLineNumFg, bg: theme.viewerBg }, gutterW);
      continue;
    }
    const lineNum = String(lineIdx + 1).padStart(gutterW - 1, ' ') + ' ';
    screen.drawText(0, y, lineNum, { fg: theme.viewerLineNumFg, bg: theme.viewerBg }, gutterW);

    const line = editor.buffer.lines[lineIdx];
    const visible = line.slice(editor.scrollLeft, editor.scrollLeft + textW);
    const tokens = tokenizeLine(visible, editor.lang);
    let col = 0;
    for (const tok of tokens) {
      if (col >= textW) break;
      const fg = theme[tok.colorKey] ?? theme.viewerFg;
      col += screen.drawText(gutterW + col, y, tok.text, { fg, bg: theme.viewerBg }, textW - col);
    }

    if (sel && lineIdx >= sel.start.row && lineIdx <= sel.end.row) {
      const sCol = lineIdx === sel.start.row ? sel.start.col : 0;
      const eCol = lineIdx === sel.end.row ? sel.end.col : line.length;
      const vs = Math.max(0, sCol - editor.scrollLeft);
      const ve = Math.min(textW, eCol - editor.scrollLeft);
      if (ve > vs) {
        screen.drawText(gutterW + vs, y, line.slice(editor.scrollLeft + vs, editor.scrollLeft + ve), selStyle, ve - vs);
      }
    }
  }

  // Status / Find bar
  const statusY = height - footerRows;
  const statusStyle = { fg: theme.statusFg, bg: theme.statusBg };
  screen.fillRect(0, statusY, width, 1, statusStyle);
  const statusText = editor.findMode === 'find'
    ? ` 찾기(Enter 실행 / Tab 바꾸기): ${editor.findQuery}█`
    : editor.findMode === 'replace'
    ? ` 바꾸기("${editor.findQuery}" → ): ${editor.replaceQuery}█`
    : ` ${editor.statusMessage || editor.filePath || editor.name}`;
  screen.drawText(0, statusY, fitText(statusText, width).text, statusStyle, width);

  if (!compact) {
    const hintY = height - 1;
    const hintStyle = { fg: theme.footerFg, bg: theme.footerBg };
    screen.fillRect(0, hintY, width, 1, hintStyle);
    const hint = ' Ctrl/Alt+S 저장  F7/Alt+P 포맷(JSON/XML/HTML)  Ctrl/Alt+F 찾기  Ctrl/Alt+Z/Y 되돌리기  Esc 닫기';
    screen.drawText(0, hintY, fitText(hint, width).text, hintStyle, width);
  }

  // Unsaved confirm modal
  if (editor.unsavedConfirm) {
    const boxW = Math.min(width - 4, 48);
    const boxH = 8;
    const bx = Math.floor((width - boxW) / 2);
    const by = Math.floor((height - boxH) / 2);
    screen.drawBox({ x: bx, y: by, width: boxW, height: boxH }, {
      fillStyle: { fg: theme.modalFg, bg: theme.modalBg },
      borderStyle: { fg: theme.modalBorder, bg: theme.modalBg },
      boxType: 'single',
      title: 'Unsaved Changes',
      titleStyle: { fg: theme.modalTitleFg, bg: theme.modalTitleBg ?? theme.modalBg, bold: true, inverse: Boolean(noColor) },
      ascii,
    });
    screen.drawText(bx + 2, by + 3, '변경 사항을 저장하고 닫을까요?', { fg: theme.modalFg, bg: theme.modalBg }, boxW - 4);
    const btns = ['[Y] 저장', '[N] 저장 안 함', '[Esc] 취소'];
    let x = bx + 3;
    for (let i = 0; i < btns.length; i++) {
      const active = i === editor.unsavedFocus;
      const st = active
        ? { fg: theme.modalButtonActiveFg, bg: theme.modalButtonActiveBg, bold: true, inverse: Boolean(noColor) }
        : { fg: theme.modalButtonFg, bg: theme.modalButtonBg };
      screen.drawText(x, by + 5, ` ${btns[i]} `, st, boxW - 4);
      x += btns[i].length + 4;
    }
    return null;
  }

  if (editor.findMode) return null;
  return {
    visible: true,
    x: Math.min(width - 1, gutterW + (cursor.col - editor.scrollLeft)),
    y: bodyTop + (cursor.row - editor.scrollTop),
  };
}
