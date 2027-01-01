import { readFileSync } from 'node:fs';
import { displayWidth, fitText, layoutLineViewport } from '../layout.js';
import { formatByteSize } from '../number-format.js';

let APP_VERSION = '0.2.0';
try {
  const pkg = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'));
  if (pkg?.version) APP_VERSION = String(pkg.version);
} catch {
  // Fallback to default version string
}

function modalStyles(theme, noColor = false) {
  const accentFg = theme.modalTitleBg && theme.modalTitleBg !== theme.modalBg
    ? theme.footerHighlight
    : theme.modalTitleFg;
  return {
    fill: { fg: theme.modalFg, bg: theme.modalBg },
    border: { fg: theme.modalBorder, bg: theme.modalBg, bold: true },
    title: { fg: theme.modalTitleFg, bg: theme.modalTitleBg ?? theme.modalBg, bold: true, inverse: Boolean(noColor) },
    accent: { fg: accentFg, bg: theme.modalBg, bold: true },
    btn: { fg: theme.modalButtonFg, bg: theme.modalButtonBg },
    btnActive: { fg: theme.modalButtonActiveFg, bg: theme.modalButtonActiveBg, bold: true, inverse: Boolean(noColor) },
    input: { fg: theme.modalInputFg, bg: theme.modalInputBg },
    sel: { fg: theme.modalSelectionFg, bg: theme.modalSelectionBg, bold: true, inverse: Boolean(noColor) },
  };
}

/**
 * Predictable procedural Confirm Modal (authentic MDIR III shadowed dialog; destructive defaults to Cancel).
 */
export function renderConfirmModal(buffer, modal, theme, { ascii = false, noColor = false } = {}) {
  const s = modalStyles(theme, noColor);
  const lines = Array.isArray(modal.lines) ? modal.lines : [String(modal.message ?? '')];
  const buttons = modal.buttons ?? ['실행', '취소'];
  const boxW = Math.min(buffer.width - 4, Math.max(42, ...lines.map(l => l.length + 6)));
  const boxH = Math.min(buffer.height - 2, lines.length + 7);
  const bx = Math.max(1, Math.floor((buffer.width - boxW) / 2));
  const by = Math.max(1, Math.floor((buffer.height - boxH) / 2));

  buffer.drawBox({ x: bx, y: by, width: boxW, height: boxH }, {
    fillStyle: s.fill, borderStyle: s.border, boxType: 'single', title: modal.title || 'Confirm', titleStyle: s.title, titleHotkey: modal.titleHotkey, ascii, shadow: true,
  });

  for (let i = 0; i < lines.length && by + 3 + i < by + boxH - 3; i++) {
    buffer.drawText(bx + 2, by + 3 + i, fitText(lines[i], boxW - 4).text, s.fill, boxW - 4);
  }

  buffer.drawBoxDivider(bx, by + boxH - 3, boxW, s.border, { boxType: 'single', ascii });

  let x = bx + 3;
  const btnY = by + boxH - 2;
  for (let i = 0; i < buttons.length; i++) {
    const label = ` ${buttons[i]} `;
    const active = i === (modal.focus ?? buttons.length - 1);
    const used = buffer.drawText(x, btnY, label, active ? s.btnActive : s.btn, boxW - 4);
    x += used + 2;
  }
  return null;
}

/**
 * Command Execution Confirmation Modal (Spec 6 D4):
 * [Y]/Enter Direct Terminal | [P] Internal Scrollable Popup | [N]/Esc Return to Edit
 */
export function renderCmdConfirmModal(buffer, modal, theme, { ascii = false, noColor = false } = {}) {
  const s = modalStyles(theme, noColor);
  const cmdLines = String(modal.command ?? '').split('\n').slice(0, 6);
  const boxW = Math.min(buffer.width - 4, 72);
  const boxH = Math.min(buffer.height - 2, cmdLines.length + 9);
  const bx = Math.max(1, Math.floor((buffer.width - boxW) / 2));
  const by = Math.max(1, Math.floor((buffer.height - boxH) / 2));

  buffer.drawBox({ x: bx, y: by, width: boxW, height: boxH }, {
    fillStyle: s.fill, borderStyle: s.border, boxType: 'single', title: 'Confirm Command', titleStyle: s.title, ascii, shadow: true,
  });

  buffer.drawText(bx + 2, by + 2, fitText(`작업 위치: ${modal.cwdLabel || modal.cwd || ''}`, boxW - 4).text, s.accent, boxW - 4);
  for (let i = 0; i < cmdLines.length && by + 4 + i < by + boxH - 3; i++) {
    buffer.fillRect(bx + 2, by + 4 + i, boxW - 4, 1, s.input);
    buffer.drawText(bx + 3, by + 4 + i, fitText(cmdLines[i], boxW - 6).text, s.input, boxW - 6);
  }

  buffer.drawBoxDivider(bx, by + boxH - 3, boxW, s.border, { boxType: 'single', ascii });

  const btns = ['[Y] 터미널 실행', '[P] 내부 팝업 출력', '[N] 편집 복귀'];
  let x = bx + 2;
  const btnY = by + boxH - 2;
  for (let i = 0; i < btns.length; i++) {
    const active = i === (modal.focus ?? 0);
    const used = buffer.drawText(x, btnY, ` ${btns[i]} `, active ? s.btnActive : s.btn, boxW - 4);
    x += used + 2;
  }
  return null;
}

/**
 * Single-line Input Modal (mkdir, rename, pattern select, etc.).
 */
export function renderInputModal(buffer, modal, theme, { ascii = false, noColor = false } = {}) {
  const s = modalStyles(theme, noColor);
  const hasCheckbox = Boolean(modal.checkbox);
  const boxW = Math.min(buffer.width - 4, 62);
  const boxH = hasCheckbox ? 11 : 9;
  const bx = Math.max(1, Math.floor((buffer.width - boxW) / 2));
  const by = Math.max(1, Math.floor((buffer.height - boxH) / 2));

  buffer.drawBox({ x: bx, y: by, width: boxW, height: boxH }, {
    fillStyle: s.fill, borderStyle: s.border, boxType: 'single', title: modal.title || 'Input', titleStyle: s.title, titleHotkey: modal.titleHotkey, ascii, shadow: true,
  });

  if (modal.prompt) {
    buffer.drawText(bx + 2, by + 3, fitText(modal.prompt, boxW - 4).text, s.fill, boxW - 4);
  }

  const inputW = boxW - 4;
  const text = modal.editor ? modal.editor.getText() : String(modal.value ?? '');
  const col = modal.editor ? modal.editor.cursor.col : text.length;
  const vp = layoutLineViewport(text, inputW, { cursorCol: col });
  buffer.fillRect(bx + 2, by + 4, inputW, 1, s.input);
  buffer.drawText(bx + 2, by + 4, vp.text, s.input, inputW);

  if (hasCheckbox) {
    const checkY = by + 6;
    const isCheckFocused = modal.focus === 'checkbox';
    const mark = modal.checkbox.checked ? '[x]' : '[ ]';
    const checkText = `${mark} ${modal.checkbox.label ?? ''}`;
    if (isCheckFocused) buffer.fillRect(bx + 1, checkY, boxW - 2, 1, s.sel);
    buffer.drawText(bx + 2, checkY, fitText(checkText, boxW - 4).text, isCheckFocused ? s.sel : s.fill, boxW - 4);
  }

  const divY = by + (hasCheckbox ? 8 : 6);
  const hint = hasCheckbox
    ? 'Enter 확인  Tab/↑↓ 옵션  Space 토글  Esc 취소'
    : 'Enter 확인  Esc 취소';
  buffer.drawBoxDivider(bx, divY, boxW, s.border, { boxType: 'single', ascii });
  buffer.drawText(bx + 2, divY + 1, fitText(hint, boxW - 4).text, s.accent, boxW - 4);

  if (hasCheckbox && modal.focus === 'checkbox') return null;
  return { visible: true, x: bx + 2 + vp.cursorX, y: by + 4 };
}

/**
 * Fast Keyboard Menu Modal (Sort, Archive, Job, mY menu, Bookmarks, Associations, Help).
 */
export function renderMenuModal(buffer, modal, theme, { ascii = false, noColor = false } = {}) {
  const s = modalStyles(theme, noColor);
  const items = modal.items ?? [];
  const boxW = Math.min(buffer.width - 4, Math.max(44, modal.width ?? 66));
  const boxH = Math.min(buffer.height - 2, Math.max(9, items.length + 5));
  const bx = Math.max(1, Math.floor((buffer.width - boxW) / 2));
  const by = Math.max(1, Math.floor((buffer.height - boxH) / 2));

  buffer.drawBox({ x: bx, y: by, width: boxW, height: boxH }, {
    fillStyle: s.fill, borderStyle: s.border, boxType: 'single', title: modal.title || 'Menu', titleStyle: s.title, titleHotkey: modal.titleHotkey, ascii, shadow: true,
  });

  const listH = Math.max(1, boxH - 5);
  const cursor = Math.max(0, Math.min(modal.cursor ?? 0, Math.max(0, items.length - 1)));
  const maxScroll = Math.max(0, items.length - listH);
  const scroll = Math.max(0, Math.min(cursor - Math.floor(listH / 2), maxScroll));

  for (let i = 0; i < listH; i++) {
    const idx = scroll + i;
    if (idx >= items.length) break;
    const item = items[idx];
    const y = by + 2 + i;
    const isSel = !modal.readOnly && idx === cursor;
    if (isSel) buffer.fillRect(bx + 1, y, boxW - 2, 1, s.sel);
    const keyPrefix = item.hotkey ? `[${item.hotkey}] ` : '';
    const right = item.detail ? `  ${item.detail}` : '';
    buffer.drawText(bx + 2, y, fitText(keyPrefix + item.label + right, boxW - 4).text, isSel ? s.sel : s.fill, boxW - 4);
  }

  buffer.drawBoxDivider(bx, by + boxH - 3, boxW, s.border, { boxType: 'single', ascii });
  const hint = modal.hint || '↑↓/PgUp/PgDn/Home/End 이동  Enter 선택  Esc 닫기';
  buffer.drawText(bx + 2, by + boxH - 2, fitText(hint, boxW - 4).text, s.accent, boxW - 4);
  return null;
}

/**
 * Progress Modal (File copy/move/delete, Archive scan, SFTP transfer).
 */
export function renderProgressModal(buffer, modal, theme, { ascii = false, noColor = false } = {}) {
  const s = modalStyles(theme, noColor);
  const boxW = Math.min(buffer.width - 4, 60);
  const boxH = 9;
  const bx = Math.max(1, Math.floor((buffer.width - boxW) / 2));
  const by = Math.max(1, Math.floor((buffer.height - boxH) / 2));

  buffer.drawBox({ x: bx, y: by, width: boxW, height: boxH }, {
    fillStyle: s.fill, borderStyle: s.border, boxType: 'single', title: modal.title || 'Progress', titleStyle: s.title, titleHotkey: modal.titleHotkey, ascii, shadow: true,
  });

  buffer.drawText(bx + 2, by + 3, fitText(modal.item || modal.message || '', boxW - 4).text, s.fill, boxW - 4);

  const barW = boxW - 4;
  const fillCh = ascii ? '#' : '█';
  const emptyCh = ascii ? '-' : '░';
  let bar;
  let ratio = 0;
  if (modal.indeterminate && !(modal.total > 0)) {
    const pulseW = Math.min(8, Math.max(2, Math.floor(barW / 5)));
    const span = Math.max(1, barW - pulseW);
    const cycle = span * 2;
    const step = (modal.phase ?? 0) % cycle;
    const pos = step <= span ? step : cycle - step;
    bar = emptyCh.repeat(pos) + fillCh.repeat(pulseW) + emptyCh.repeat(Math.max(0, barW - pos - pulseW));
  } else {
    ratio = modal.total > 0 ? Math.max(0, Math.min(1, (modal.done ?? 0) / modal.total)) : 0;
    const filled = Math.round(barW * ratio);
    bar = fillCh.repeat(filled) + emptyCh.repeat(barW - filled);
  }
  buffer.drawText(bx + 2, by + 5, bar, s.accent, barW);

  const stats = modal.statsText || (modal.total > 0
    ? `${formatByteSize(modal.done ?? 0)} / ${formatByteSize(modal.total)} (${Math.round(ratio * 100)}%)`
    : `${modal.count ?? 0}개 항목 처리 중...`);
  const footer = modal.abortController ? `${stats}   Esc 취소` : stats;
  buffer.drawText(bx + 2, by + 6, fitText(footer, boxW - 4).text, s.accent, boxW - 4);
  return null;
}

/**
 * Internal Scrollable Command Output Modal (Spec 6 R7 / D4 [P] mode).
 */
export function renderOutputModal(buffer, modal, theme, { ascii = false, noColor = false } = {}) {
  const s = modalStyles(theme, noColor);
  const boxW = Math.max(20, buffer.width - 4);
  const boxH = Math.max(8, buffer.height - 2);
  const bx = 2;
  const by = 1;

  const statusTag = modal.running ? 'Running' : `Exit ${modal.exitCode ?? 0}`;
  buffer.drawBox({ x: bx, y: by, width: boxW, height: boxH }, {
    fillStyle: { fg: theme.viewerFg, bg: theme.viewerBg },
    borderStyle: s.border,
    boxType: 'single',
    title: `Command Output (${statusTag})`,
    titleStyle: s.title,
    ascii,
    shadow: true,
  });

  const lines = modal.lines ?? [];
  const viewH = Math.max(1, boxH - 5);
  const maxScroll = Math.max(0, lines.length - viewH);
  const scroll = Math.max(0, Math.min(modal.scrollTop ?? maxScroll, maxScroll));
  modal.scrollTop = scroll;

  for (let i = 0; i < viewH; i++) {
    const line = lines[scroll + i];
    if (line === undefined) break;
    buffer.drawText(bx + 2, by + 2 + i, fitText(line, boxW - 4).text, { fg: theme.viewerFg, bg: theme.viewerBg }, boxW - 4);
  }

  buffer.drawBoxDivider(bx, by + boxH - 3, boxW, s.border, { boxType: 'single', ascii });
  const hint = modal.running
    ? '↑↓/PgUp/PgDn 스크롤  Any+C·Esc 실행 중단'
    : '↑↓/PgUp/PgDn/Home/End 스크롤  Esc/Q 닫기';
  buffer.drawText(bx + 2, by + boxH - 2, fitText(hint, boxW - 4).text, s.accent, boxW - 4);
  return null;
}

/**
 * Authentic Mdir III DOS-style startup splash modal:
 * single-line white border (`┌─┐│└─┘`) with no outer margin,
 * inverted full-width title bar on row 1, blank spacer on row 2, centered notice lines below.
 * Closes on any key press or after the auto-close timeout.
 */
export function renderIntroModal(buffer, modal, _theme, { ascii = false, noColor = false } = {}) {
  const fillStyle = { fg: 'whiteBright', bg: 'magenta', bold: false };
  const borderStyle = { fg: 'whiteBright', bg: 'magenta', bold: false };
  const titleBarStyle = { fg: 'black', bg: 'whiteBright', bold: false, inverse: Boolean(noColor) };
  const textStyle = { fg: 'whiteBright', bg: 'magenta', bold: false };
  const highlightTextStyle = { fg: 'yellowBright', bg: 'magenta', bold: true };

  const title = modal?.title ?? `Mdir NEO v${APP_VERSION}, 한재윤`;
  const lines = Array.isArray(modal?.lines)
    ? modal.lines
    : ['한국의 전설, Mdir III의 후속을 자처합니다.', '누구든 사용하셔도 좋습니다.'];

  const maxTextW = Math.max(displayWidth(title), ...lines.map(l => displayWidth(l)));
  const boxW = Math.min(Math.max(12, buffer.width - 2), Math.max(44, maxTextW + 8));
  const contentW = Math.max(1, boxW - 2);
  const boxH = Math.min(Math.max(5, buffer.height - 2), lines.length + 4);

  const bx = Math.max(0, Math.floor((buffer.width - boxW) / 2));
  const by = Math.max(0, Math.floor((buffer.height - boxH) / 2));

  buffer.drawBox({ x: bx, y: by, width: boxW, height: boxH }, {
    fillStyle,
    borderStyle,
    boxType: 'single',
    ascii,
    shadow: false,
  });

  const drawCentered = (y, text, style) => {
    const fitted = fitText(text, contentW);
    const padX = bx + 1 + Math.max(0, Math.floor((contentW - fitted.width) / 2));
    buffer.drawText(padX, y, fitted.text, style, contentW);
  };

  // Full-width white title bar immediately below top border
  const titleY = by + 1;
  if (titleY < by + boxH - 1) {
    buffer.fillRect(bx + 1, titleY, contentW, 1, titleBarStyle, ' ');
    drawCentered(titleY, title, titleBarStyle);
  }

  // Blank spacer row at by + 2, then centered notice lines
  for (let i = 0; i < lines.length; i++) {
    const y = by + 3 + i;
    if (y >= by + boxH - 1) break;
    drawCentered(y, lines[i], i === 1 ? highlightTextStyle : textStyle);
  }
  return null;
}

/**
 * Interactive filterable Command/Path Completion Picker Modal.
 */
export function renderCompletionModal(buffer, modal, theme, { ascii = false, noColor = false } = {}) {
  const s = modalStyles(theme, noColor);
  const items = modal.items ?? [];
  const total = modal.allItems?.length ?? items.length;
  const hasHint = Boolean(modal.hint);
  const overhead = hasHint ? 8 : 6;
  const boxW = Math.min(buffer.width - 4, Math.max(52, modal.width ?? 70));
  const maxListH = Math.max(4, Math.min(14, buffer.height - overhead - 2));
  const listH = Math.max(4, Math.min(maxListH, Math.max(items.length, 4)));
  const boxH = Math.min(buffer.height - 2, listH + overhead);
  const bx = Math.max(1, Math.floor((buffer.width - boxW) / 2));
  const by = Math.max(1, Math.floor((buffer.height - boxH) / 2));

  buffer.drawBox({ x: bx, y: by, width: boxW, height: boxH }, {
    fillStyle: s.fill,
    borderStyle: s.border,
    boxType: 'single',
    title: modal.title || 'Select',
    titleStyle: s.title,
    titleHotkey: modal.titleHotkey,
    ascii,
    shadow: true,
  });

  // Blank spacer on row by + 2, filter input bar on row by + 3
  const filterY = by + 3;
  const countLabel = ` ${items.length}/${total}`;
  const countW = displayWidth(countLabel);
  const prefixLabel = 'Filter: ';
  const prefixW = displayWidth(prefixLabel);
  const inputX = bx + 2 + prefixW;
  const inputW = Math.max(8, boxW - 4 - prefixW - countW);
  const query = modal.editor ? modal.editor.getText() : '';
  const col = modal.editor ? modal.editor.cursor.col : query.length;
  const vp = layoutLineViewport(query, inputW, { cursorCol: col });

  buffer.drawText(bx + 2, filterY, prefixLabel, s.accent, prefixW);
  buffer.fillRect(inputX, filterY, inputW, 1, s.input);
  buffer.drawText(inputX, filterY, vp.text, s.input, inputW);
  buffer.drawText(bx + boxW - 2 - countW, filterY, countLabel, s.accent, countW);

  buffer.drawBoxDivider(bx, by + 4, boxW, s.border, { boxType: 'single', ascii });

  const visibleRows = Math.max(1, boxH - overhead);
  const cursor = Math.max(0, Math.min(modal.cursor ?? 0, Math.max(0, items.length - 1)));
  const maxScroll = Math.max(0, items.length - visibleRows);
  const scroll = Math.max(0, Math.min(cursor - Math.floor(visibleRows / 2), maxScroll));
  const rowW = boxW - 4;

  if (items.length === 0) {
    if (query.length > 0) {
      buffer.drawText(bx + 2, by + 5, fitText('(일치하는 항목 없음)', rowW).text, s.fill, rowW);
    }
  } else {
    for (let i = 0; i < visibleRows; i++) {
      const idx = scroll + i;
      if (idx >= items.length) break;
      const item = items[idx];
      const y = by + 5 + i;
      const isSel = idx === cursor;
      const style = isSel ? s.sel : s.fill;
      if (isSel) buffer.fillRect(bx + 1, y, boxW - 2, 1, s.sel);
      const detail = item.detail ? ` ${item.detail}` : '';
      const detailW = displayWidth(detail);
      const labelMaxW = Math.max(1, rowW - detailW);
      buffer.drawText(bx + 2, y, fitText(item.label ?? item.value ?? '', labelMaxW).text, style, labelMaxW);
      if (detail) {
        buffer.drawText(bx + boxW - 2 - detailW, y, detail, style, detailW);
      }
    }
  }

  if (hasHint) {
    buffer.drawBoxDivider(bx, by + boxH - 3, boxW, s.border, { boxType: 'single', ascii });
    buffer.drawText(bx + 2, by + boxH - 2, fitText(modal.hint, boxW - 4).text, s.accent, boxW - 4);
  }

  return { visible: true, x: inputX + vp.cursorX, y: filterY };
}
