import { fitText, layoutLineViewport } from '../layout.js';
import { formatByteSize } from '../number-format.js';

function modalStyles(theme, noColor = false) {
  const accentFg = theme.modalTitleBg && theme.modalTitleBg !== theme.modalBg
    ? theme.footerHighlight
    : theme.modalTitleFg;
  return {
    fill: { fg: theme.modalFg, bg: theme.modalBg },
    border: { fg: theme.modalBorder, bg: theme.modalBg, bold: true },
    title: { fg: theme.modalTitleFg, bg: theme.modalTitleBg ?? theme.modalBg, bold: true },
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
    fillStyle: s.fill, borderStyle: s.border, boxType: 'double', title: modal.title || '확인', titleStyle: s.title, ascii, shadow: true,
  });

  for (let i = 0; i < lines.length && by + 2 + i < by + boxH - 3; i++) {
    buffer.drawText(bx + 2, by + 2 + i, fitText(lines[i], boxW - 4).text, s.fill, boxW - 4);
  }

  buffer.drawBoxDivider(bx, by + boxH - 3, boxW, s.border, { boxType: 'double', ascii });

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
    fillStyle: s.fill, borderStyle: s.border, boxType: 'double', title: '명령 실행 확인', titleStyle: s.title, ascii, shadow: true,
  });

  buffer.drawText(bx + 2, by + 1, fitText(`작업 위치: ${modal.cwdLabel || modal.cwd || ''}`, boxW - 4).text, s.accent, boxW - 4);
  for (let i = 0; i < cmdLines.length && by + 3 + i < by + boxH - 3; i++) {
    buffer.fillRect(bx + 2, by + 3 + i, boxW - 4, 1, s.input);
    buffer.drawText(bx + 3, by + 3 + i, fitText(cmdLines[i], boxW - 6).text, s.input, boxW - 6);
  }

  buffer.drawBoxDivider(bx, by + boxH - 3, boxW, s.border, { boxType: 'double', ascii });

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
  const boxW = Math.min(buffer.width - 4, 62);
  const boxH = 8;
  const bx = Math.max(1, Math.floor((buffer.width - boxW) / 2));
  const by = Math.max(1, Math.floor((buffer.height - boxH) / 2));

  buffer.drawBox({ x: bx, y: by, width: boxW, height: boxH }, {
    fillStyle: s.fill, borderStyle: s.border, boxType: 'double', title: modal.title || '입력', titleStyle: s.title, ascii, shadow: true,
  });

  if (modal.prompt) {
    buffer.drawText(bx + 2, by + 1, fitText(modal.prompt, boxW - 4).text, s.fill, boxW - 4);
  }

  const inputW = boxW - 4;
  const text = modal.editor ? modal.editor.getText() : String(modal.value ?? '');
  const col = modal.editor ? modal.editor.cursor.col : text.length;
  const vp = layoutLineViewport(text, inputW, { cursorCol: col });
  buffer.fillRect(bx + 2, by + 3, inputW, 1, s.input);
  buffer.drawText(bx + 2, by + 3, vp.text, s.input, inputW);

  buffer.drawBoxDivider(bx, by + 5, boxW, s.border, { boxType: 'double', ascii });
  buffer.drawText(bx + 2, by + 6, 'Enter 확인  Esc 취소', s.accent, boxW - 4);

  return { visible: true, x: bx + 2 + vp.cursorX, y: by + 3 };
}

/**
 * Fast Keyboard Menu Modal (Sort, Archive, Job, mY menu, Bookmarks, Associations, Help).
 */
export function renderMenuModal(buffer, modal, theme, { ascii = false, noColor = false } = {}) {
  const s = modalStyles(theme, noColor);
  const items = modal.items ?? [];
  const boxW = Math.min(buffer.width - 4, Math.max(44, modal.width ?? 66));
  const boxH = Math.min(buffer.height - 2, Math.max(8, items.length + 5));
  const bx = Math.max(1, Math.floor((buffer.width - boxW) / 2));
  const by = Math.max(1, Math.floor((buffer.height - boxH) / 2));

  buffer.drawBox({ x: bx, y: by, width: boxW, height: boxH }, {
    fillStyle: s.fill, borderStyle: s.border, boxType: 'double', title: modal.title || '메뉴', titleStyle: s.title, ascii, shadow: true,
  });

  const listH = Math.max(1, boxH - 5);
  const cursor = Math.max(0, Math.min(modal.cursor ?? 0, Math.max(0, items.length - 1)));
  const scroll = Math.max(0, cursor - Math.floor(listH / 2));

  for (let i = 0; i < listH; i++) {
    const idx = scroll + i;
    if (idx >= items.length) break;
    const item = items[idx];
    const y = by + 1 + i;
    const isSel = !modal.readOnly && idx === cursor;
    if (isSel) buffer.fillRect(bx + 1, y, boxW - 2, 1, s.sel);
    const keyPrefix = item.hotkey ? `[${item.hotkey}] ` : '';
    const right = item.detail ? `  ${item.detail}` : '';
    buffer.drawText(bx + 2, y, fitText(keyPrefix + item.label + right, boxW - 4).text, isSel ? s.sel : s.fill, boxW - 4);
  }

  buffer.drawBoxDivider(bx, by + boxH - 3, boxW, s.border, { boxType: 'double', ascii });
  const hint = modal.hint || '↑↓ 이동  Enter 선택  Esc 닫기';
  buffer.drawText(bx + 2, by + boxH - 2, fitText(hint, boxW - 4).text, s.accent, boxW - 4);
  return null;
}

/**
 * Progress Modal (File copy/move/delete, Archive scan, SFTP transfer).
 */
export function renderProgressModal(buffer, modal, theme, { ascii = false, noColor = false } = {}) {
  const s = modalStyles(theme, noColor);
  const boxW = Math.min(buffer.width - 4, 60);
  const boxH = 8;
  const bx = Math.max(1, Math.floor((buffer.width - boxW) / 2));
  const by = Math.max(1, Math.floor((buffer.height - boxH) / 2));

  buffer.drawBox({ x: bx, y: by, width: boxW, height: boxH }, {
    fillStyle: s.fill, borderStyle: s.border, boxType: 'double', title: modal.title || '작업 진행 중', titleStyle: s.title, ascii, shadow: true,
  });

  buffer.drawText(bx + 2, by + 2, fitText(modal.item || modal.message || '', boxW - 4).text, s.fill, boxW - 4);

  const barW = boxW - 4;
  const ratio = modal.total > 0 ? Math.max(0, Math.min(1, (modal.done ?? 0) / modal.total)) : 0;
  const filled = Math.round(barW * ratio);
  const bar = (ascii ? '#' : '█').repeat(filled) + (ascii ? '-' : '░').repeat(barW - filled);
  buffer.drawText(bx + 2, by + 4, bar, s.accent, barW);

  const stats = modal.statsText || (modal.total > 0
    ? `${formatByteSize(modal.done ?? 0)} / ${formatByteSize(modal.total)} (${Math.round(ratio * 100)}%)`
    : `${modal.count ?? 0}개 항목 처리 중...`);
  buffer.drawText(bx + 2, by + 5, fitText(`${stats}   Esc 취소`, boxW - 4).text, s.accent, boxW - 4);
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

  const statusTag = modal.running ? '실행 중... (Shift/Ctrl+C·Esc 중단)' : `완료 (종료코드 ${modal.exitCode ?? 0})`;
  buffer.drawBox({ x: bx, y: by, width: boxW, height: boxH }, {
    fillStyle: { fg: theme.viewerFg, bg: theme.viewerBg },
    borderStyle: s.border,
    boxType: 'double',
    title: `명령 출력 · ${statusTag}`,
    titleStyle: s.title,
    ascii,
    shadow: true,
  });

  const lines = modal.lines ?? [];
  const viewH = Math.max(1, boxH - 4);
  const maxScroll = Math.max(0, lines.length - viewH);
  const scroll = Math.max(0, Math.min(modal.scrollTop ?? maxScroll, maxScroll));
  modal.scrollTop = scroll;

  for (let i = 0; i < viewH; i++) {
    const line = lines[scroll + i];
    if (line === undefined) break;
    buffer.drawText(bx + 2, by + 1 + i, fitText(line, boxW - 4).text, { fg: theme.viewerFg, bg: theme.viewerBg }, boxW - 4);
  }

  buffer.drawBoxDivider(bx, by + boxH - 3, boxW, s.border, { boxType: 'double', ascii });
  const hint = modal.running
    ? '↑↓/PgUp/PgDn 스크롤  Shift/Ctrl+C·Esc 실행 중단'
    : '↑↓/PgUp/PgDn/Home/End 스크롤  Esc/Q 닫기';
  buffer.drawText(bx + 2, by + boxH - 2, fitText(hint, boxW - 4).text, s.accent, boxW - 4);
  return null;
}
