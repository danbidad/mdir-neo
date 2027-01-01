import { TextEditorBuffer } from '../../core/text-editor-buffer.js';
import { readClipboard, writeClipboard } from '../../core/clipboard.js';
import { resolveCommandLetter, resolveWorkspaceSlot } from '../../input/keymap.js';
import { fitMiddle, fitText, layoutLineViewport } from '../layout.js';

/**
 * Central Path Input Dialog with integrated Upper Visited History and Lower Operation History.
 * - Default state: Selection Hub (`mode = 'hub'`)
 * - Explicit text typing: Input Mode (`mode = 'input'`, switched via e/Tab/Insert, Esc returns to hub)
 * - Upper history (`focusZone = 'visited'`): index 0 is newest (closest to center box)
 * - Center box (`focusZone = 'center'`)
 * - Lower history (`focusZone = 'operation'`): index 0 is newest (closest to center box)
 */
export class DirPickerController {
  constructor({
    mode = 'navigate',
    title = 'Select Directory',
    titleHotkey = '',
    initialPath = '',
    visitedHistory = [],
    operationHistory = [],
    onResolveWorkspaceSlot = null,
    onDeleteVisited = null,
    onDeleteOperation = null,
    onCompletePath = null,
  } = {}) {
    this.purpose = mode;
    this.title = title;
    this.titleHotkey = titleHotkey;
    this.inputMode = false; // false = Selection Hub, true = Input Mode
    this.focusZone = 'center'; // 'visited' | 'center' | 'operation'
    this.visitedIndex = 0; // 0 = newest (just above center)
    this.operationIndex = 0; // 0 = newest (just below center)
    this.visitedHistory = [...visitedHistory];
    this.operationHistory = [...operationHistory];
    this.editor = new TextEditorBuffer(initialPath, { multiline: false });
    this.lastFilledSlot = null;
    this.lastFilledUsedHome = false;
    this.onResolveWorkspaceSlot = onResolveWorkspaceSlot;
    this.onDeleteVisited = onDeleteVisited;
    this.onDeleteOperation = onDeleteOperation;
    this.onCompletePath = onCompletePath;
  }

  get value() {
    return this.editor.getText();
  }

  setPath(newPath) {
    this.editor.setText(newPath, { recordUndo: true, cursorToEnd: true });
    this.focusZone = 'center';
  }

  #syncFromHistory() {
    if (this.focusZone === 'visited' && this.visitedHistory[this.visitedIndex]) {
      this.editor.setText(this.visitedHistory[this.visitedIndex], { recordUndo: false, cursorToEnd: true });
    } else if (this.focusZone === 'operation' && this.operationHistory[this.operationIndex]) {
      this.editor.setText(this.operationHistory[this.operationIndex], { recordUndo: false, cursorToEnd: true });
    }
  }

  /**
   * Process a NormalizedKeyEvent.
   * Returns `{ action: 'none' | 'confirm' | 'cancel' | 'open-mcd' | 'open-bookmarks', path? }`.
   */
  handleKey(ev, { pageSize = 5 } = {}) {
    if (!ev) return { action: 'none' };

    // === INPUT MODE ===
    if (this.inputMode) {
      if (ev.key === 'escape') {
        this.inputMode = false;
        this.focusZone = 'center';
        return { action: 'none' };
      }
      if (ev.key === 'enter') {
        return { action: 'confirm', path: this.value.trim() };
      }
      if (ev.key === 'tab') {
        if (this.onCompletePath) {
          const completed = this.onCompletePath(this.value);
          if (completed && completed !== this.value) {
            this.editor.setText(completed, { recordUndo: true, cursorToEnd: true });
          }
        }
        return { action: 'none' };
      }
      this.editor.handleKey(ev);
      return { action: 'none' };
    }

    // === SELECTION HUB MODE ===
    if (ev.key === 'escape') return { action: 'cancel' };
    if (ev.key === 'enter') return { action: 'confirm', path: this.value.trim() };

    // Enter Input Mode explicitly
    if ((!ev.ctrl && !ev.alt && !ev.shift && ev.key === 'e') || ev.key === 'tab' || ev.key === 'insert') {
      this.inputMode = true;
      this.focusZone = 'center';
      return { action: 'none' };
    }

    // MCD (Shift+T / F10)
    if (ev.key === 'f10' || resolveCommandLetter(ev) === 't') {
      return { action: 'open-mcd', path: this.value.trim() };
    }

    // Bookmarks list (Shift+B / F11)
    if (ev.key === 'f11' || resolveCommandLetter(ev) === 'b') {
      return { action: 'open-bookmarks' };
    }

    // Hub full-path clipboard (Shift+C / Shift+X / Shift+V)
    const letter = resolveCommandLetter(ev);
    if (letter === 'c') {
      writeClipboard(this.value);
      return { action: 'none', status: '경로를 클립보드에 복사했습니다.' };
    }
    if (letter === 'x') {
      writeClipboard(this.value);
      this.editor.setText('', { recordUndo: true });
      return { action: 'none', status: '경로를 잘라냈습니다.' };
    }
    if (letter === 'v') {
      const text = readClipboard();
      if (text) this.setPath(text.split('\n')[0].trim());
      return { action: 'none' };
    }

    // Workspace / Bookmark instant fill (~, Shift+1..0)
    const slot = resolveWorkspaceSlot(ev);
    if (slot !== null && this.onResolveWorkspaceSlot) {
      const preferHome = this.lastFilledSlot === slot && !this.lastFilledUsedHome;
      const resolved = this.onResolveWorkspaceSlot(slot, { preferHome });
      if (resolved) {
        this.setPath(resolved);
        this.lastFilledSlot = slot;
        this.lastFilledUsedHome = preferHome;
      }
      return { action: 'none' };
    }

    // Up/Down dual history navigation
    if (ev.key === 'up') {
      if (this.focusZone === 'center') {
        if (this.visitedHistory.length) {
          this.focusZone = 'visited';
          this.visitedIndex = 0;
          this.#syncFromHistory();
        }
      } else if (this.focusZone === 'visited') {
        if (this.visitedIndex + 1 < this.visitedHistory.length) {
          this.visitedIndex++;
          this.#syncFromHistory();
        }
      } else if (this.focusZone === 'operation') {
        if (this.operationIndex > 0) {
          this.operationIndex--;
          this.#syncFromHistory();
        } else {
          this.focusZone = 'center';
        }
      }
      return { action: 'none' };
    }

    if (ev.key === 'down') {
      if (this.focusZone === 'center') {
        if (this.operationHistory.length) {
          this.focusZone = 'operation';
          this.operationIndex = 0;
          this.#syncFromHistory();
        }
      } else if (this.focusZone === 'operation') {
        if (this.operationIndex + 1 < this.operationHistory.length) {
          this.operationIndex++;
          this.#syncFromHistory();
        }
      } else if (this.focusZone === 'visited') {
        if (this.visitedIndex > 0) {
          this.visitedIndex--;
          this.#syncFromHistory();
        } else {
          this.focusZone = 'center';
        }
      }
      return { action: 'none' };
    }

    // PageUp / PageDown
    if (ev.key === 'pageup') {
      if (this.focusZone === 'operation') {
        if (this.operationIndex - pageSize < 0) {
          this.focusZone = 'center';
        } else {
          this.operationIndex -= pageSize;
          this.#syncFromHistory();
        }
      } else if (this.visitedHistory.length) {
        this.focusZone = 'visited';
        this.visitedIndex = Math.min(this.visitedHistory.length - 1, this.visitedIndex + pageSize);
        this.#syncFromHistory();
      }
      return { action: 'none' };
    }

    if (ev.key === 'pagedown') {
      if (this.focusZone === 'visited') {
        if (this.visitedIndex - pageSize < 0) {
          this.focusZone = 'center';
        } else {
          this.visitedIndex -= pageSize;
          this.#syncFromHistory();
        }
      } else if (this.operationHistory.length) {
        this.focusZone = 'operation';
        this.operationIndex = Math.min(this.operationHistory.length - 1, this.operationIndex + pageSize);
        this.#syncFromHistory();
      }
      return { action: 'none' };
    }

    // Smart Home / End (Spec 5 D6)
    if (ev.key === 'home') {
      if (this.focusZone === 'operation') {
        this.focusZone = 'center';
      } else if (this.visitedHistory.length) {
        this.focusZone = 'visited';
        this.visitedIndex = this.visitedHistory.length - 1;
        this.#syncFromHistory();
      }
      return { action: 'none' };
    }

    if (ev.key === 'end') {
      if (this.focusZone === 'visited') {
        this.focusZone = 'center';
      } else if (this.operationHistory.length) {
        this.focusZone = 'operation';
        this.operationIndex = this.operationHistory.length - 1;
        this.#syncFromHistory();
      }
      return { action: 'none' };
    }

    // Delete history item (Spec 5 D6)
    if (ev.key === 'delete') {
      if (this.focusZone === 'visited' && this.visitedHistory.length) {
        const [removed] = this.visitedHistory.splice(this.visitedIndex, 1);
        this.onDeleteVisited?.(removed);
        if (!this.visitedHistory.length) {
          this.focusZone = 'center';
        } else {
          this.visitedIndex = Math.min(this.visitedIndex, this.visitedHistory.length - 1);
          this.#syncFromHistory();
        }
      } else if (this.focusZone === 'operation' && this.operationHistory.length) {
        const [removed] = this.operationHistory.splice(this.operationIndex, 1);
        this.onDeleteOperation?.(removed);
        if (!this.operationHistory.length) {
          this.focusZone = 'center';
        } else {
          this.operationIndex = Math.min(this.operationIndex, this.operationHistory.length - 1);
          this.#syncFromHistory();
        }
      }
      return { action: 'none' };
    }

    return { action: 'none' };
  }
}

/**
 * Render the DirPicker modal (Upper Visited + Center Input Box + Lower Operation History).
 */
export function renderDirPickerModal(buffer, picker, theme, { ascii = false, noColor = false } = {}) {
  const { width, height } = buffer;
  const compact = height < 15;
  const boxW = Math.min(width - 2, Math.max(44, Math.floor(width * 0.86)));
  const boxX = Math.max(1, Math.floor((width - boxW) / 2));

  const centerH = 6;
  const maxHistRows = compact ? 2 : Math.max(3, Math.floor((height - centerH - 6) / 2));
  const upperH = Math.min(maxHistRows + 3, Math.max(4, Math.floor((height - centerH) / 2)));
  const lowerH = Math.min(maxHistRows + 3, Math.max(4, height - centerH - upperH));
  const totalH = upperH + centerH + lowerH;
  const startY = Math.max(0, Math.floor((height - totalH) / 2));

  const accentFg = theme.modalTitleBg && theme.modalTitleBg !== theme.modalBg
    ? theme.footerHighlight
    : theme.modalTitleFg;
  const fillStyle = { fg: theme.modalFg, bg: theme.modalBg };
  const borderStyle = { fg: theme.modalBorder, bg: theme.modalBg };
  const titleStyle = { fg: theme.modalTitleFg, bg: theme.modalTitleBg ?? theme.modalBg, bold: true, inverse: Boolean(noColor) };
  const selStyle = { fg: theme.modalSelectionFg, bg: theme.modalSelectionBg, bold: true, inverse: Boolean(noColor) };

  // 1. Upper Box: Visited History (newest at bottom of upper box, closest to center)
  buffer.drawBox({ x: boxX, y: startY, width: boxW, height: upperH }, {
    fillStyle, borderStyle, title: 'Visited History (Del)', titleStyle, ascii, shadow: true,
  });
  const upperVisible = Math.max(1, upperH - 3);
  const vStart = Math.max(0, picker.visitedIndex - Math.floor(upperVisible / 2));
  for (let row = 0; row < upperVisible; row++) {
    // Bottom-most row inside upper box corresponds to index vStart (newest)
    const histIdx = vStart + (upperVisible - 1 - row);
    const y = startY + 2 + row;
    if (histIdx < 0 || histIdx >= picker.visitedHistory.length) continue;
    const isSel = picker.focusZone === 'visited' && histIdx === picker.visitedIndex;
    if (isSel) buffer.fillRect(boxX + 1, y, boxW - 2, 1, selStyle);
    const text = fitMiddle(picker.visitedHistory[histIdx], boxW - 4).text;
    buffer.drawText(boxX + 2, y, text, isSel ? selStyle : fillStyle, boxW - 4);
  }

  // 2. Center Box: Active Path Input
  const centerY = startY + upperH;
  const modeTag = picker.inputMode ? '[Input]' : '[Hub]';
  buffer.drawBox({ x: boxX, y: centerY, width: boxW, height: centerH }, {
    fillStyle, borderStyle, boxType: 'single', title: `${picker.title} ${modeTag}`, titleStyle, titleHotkey: picker.titleHotkey, ascii, shadow: true,
  });

  const inputY = centerY + 2;
  const inputW = boxW - 4;
  const inputStyle = { fg: theme.modalInputFg, bg: theme.modalInputBg };
  buffer.fillRect(boxX + 2, inputY, inputW, 1, inputStyle);
  const pathText = picker.value;
  const cursorCol = picker.editor.cursor.col;
  const vp = layoutLineViewport(pathText, inputW, { cursorCol });
  buffer.drawText(boxX + 2, inputY, vp.text, inputStyle, inputW);

  const hintY = centerY + 4;
  const hint = picker.inputMode
    ? 'Tab 자동완성  Ctrl+←→ 단어  Shift+←→ 선택  Esc 허브복귀  Enter 확정'
    : '↑↓ 히스토리  Del 삭제  Any+T/F10 MCD  Any+B/F11 북마크  e 직접입력';
  buffer.drawText(boxX + 2, hintY, fitText(hint, boxW - 4).text, { fg: accentFg, bg: theme.modalBg }, boxW - 4);

  // 3. Lower Box: Operation History (newest at top of lower box, closest to center)
  const lowerY = centerY + centerH;
  buffer.drawBox({ x: boxX, y: lowerY, width: boxW, height: lowerH }, {
    fillStyle, borderStyle, title: 'Operation History (Del)', titleStyle, ascii, shadow: true,
  });
  const lowerVisible = Math.max(1, lowerH - 3);
  const oStart = Math.max(0, picker.operationIndex - Math.floor(lowerVisible / 2));
  for (let row = 0; row < lowerVisible; row++) {
    const histIdx = oStart + row;
    const y = lowerY + 2 + row;
    if (histIdx < 0 || histIdx >= picker.operationHistory.length) continue;
    const isSel = picker.focusZone === 'operation' && histIdx === picker.operationIndex;
    if (isSel) buffer.fillRect(boxX + 1, y, boxW - 2, 1, selStyle);
    const text = fitMiddle(picker.operationHistory[histIdx], boxW - 4).text;
    buffer.drawText(boxX + 2, y, text, isSel ? selStyle : fillStyle, boxW - 4);
  }

  return picker.inputMode
    ? { visible: true, x: boxX + 2 + vp.cursorX, y: inputY }
    : null;
}
