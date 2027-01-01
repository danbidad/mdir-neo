import { fitText } from '../layout.js';

/**
 * Unified Job Menu Modal with folders, immediate-run indicator (▶), edit-in-cmdline (E), and save-from-cmdline (S).
 */
export function renderJobMenuModal(buffer, modal, theme, { ascii = false, noColor = false } = {}) {
  const fill = { fg: theme.modalFg, bg: theme.modalBg };
  const border = { fg: theme.modalBorder, bg: theme.modalBg };
  const titleStyle = { fg: theme.modalTitleFg, bg: theme.modalTitleBg, bold: true };
  const sel = { fg: theme.modalSelectionFg, bg: theme.modalSelectionBg, bold: true, inverse: Boolean(noColor) };
  const accent = { fg: theme.footerHighlight, bg: theme.modalBg, bold: true };
  const runnableStyle = { fg: theme.executable ?? 'greenBright', bg: theme.modalBg, bold: true };
  const folderStyle = { fg: theme.directory ?? 'cyanBright', bg: theme.modalBg, bold: true };

  const items = modal.items ?? [];
  const boxW = Math.min(buffer.width - 4, Math.max(54, modal.width ?? 74));
  const boxH = Math.min(buffer.height - 2, Math.max(11, items.length + 7));
  const bx = Math.max(1, Math.floor((buffer.width - boxW) / 2));
  const by = Math.max(1, Math.floor((buffer.height - boxH) / 2));

  const folderLabel = modal.currentFolder ? `/${modal.currentFolder}` : '/';
  const title = `My Job Templates (${folderLabel})`;

  buffer.drawBox({ x: bx, y: by, width: boxW, height: boxH }, {
    fillStyle: fill, borderStyle: border, boxType: 'single', title, titleStyle, titleHotkey: 'J', ascii, shadow: true,
  });

  // Info header line (row by + 2)
  const targetInfo = modal.targetSummary ? `대상: ${modal.targetSummary}` : '대상: 없음';
  const runIcon = ascii ? '>' : '▶';
  const editIcon = ascii ? '~' : '✎';
  const headerLine = `${targetInfo}   (${runIcon} 바로실행  ${editIcon} 편집후실행)`;
  buffer.drawText(bx + 2, by + 2, fitText(headerLine, boxW - 4).text, accent, boxW - 4);
  buffer.drawBoxDivider(bx, by + 3, boxW, border, { boxType: 'single', ascii });

  const listTop = by + 4;
  const listH = Math.max(1, boxH - 7);
  const cursor = Math.max(0, Math.min(modal.cursor ?? 0, Math.max(0, items.length - 1)));
  const maxScroll = Math.max(0, items.length - listH);
  const scroll = Math.max(0, Math.min(cursor - Math.floor(listH / 2), maxScroll));

  if (items.length === 0) {
    buffer.drawText(bx + 2, listTop, fitText('(비어 있음 — A: 새 명령 추가, S: 명령줄 저장, K: 새 폴더)', boxW - 4).text, fill, boxW - 4);
  } else {
    for (let i = 0; i < listH; i++) {
      const idx = scroll + i;
      if (idx >= items.length) break;
      const item = items[idx];
      const y = listTop + i;
      const isSel = idx === cursor;
      if (isSel) buffer.fillRect(bx + 1, y, boxW - 2, 1, sel);

      let cx = bx + 2;
      let rem = boxW - 4;
      if (item.kind === 'parent' || item.kind === 'folder') {
        const icon = ascii ? '[DIR] ' : '📁 ';
        const used = buffer.drawText(cx, y, icon, isSel ? sel : folderStyle, rem);
        cx += used;
        rem -= used;
        const label = item.kind === 'parent' ? '.. (상위 폴더)' : `${item.name}/`;
        buffer.drawText(cx, y, fitText(label, rem).text, isSel ? sel : folderStyle, rem);
      } else {
        const badge = item.canRunNow ? `${runIcon} ` : `${editIcon} `;
        const badgeStyle = isSel ? sel : (item.canRunNow ? runnableStyle : accent);
        const used = buffer.drawText(cx, y, badge, badgeStyle, rem);
        cx += used;
        rem -= used;
        const keyPrefix = item.hotkey ? `[${item.hotkey}] ` : '';
        const right = item.template ? `  ${item.template}` : '';
        buffer.drawText(cx, y, fitText(keyPrefix + item.name + right, rem).text, isSel ? sel : fill, rem);
      }
    }
  }

  buffer.drawBoxDivider(bx, by + boxH - 3, boxW, border, { boxType: 'single', ascii });
  const hint = modal.hasCmdText
    ? 'Enter 실행/열기  E 명령줄편집  S 명령줄저장  A 추가  K 폴더  Del 삭제  Esc 닫기'
    : 'Enter 실행/열기  E 명령줄편집  A 추가  K 폴더  Del 삭제  Esc 닫기';
  buffer.drawText(bx + 2, by + boxH - 2, fitText(hint, boxW - 4).text, accent, boxW - 4);
  return null;
}
