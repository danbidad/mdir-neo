import { detectLanguage, tokenizeLine } from '../../core/syntax.js';
import { fitMiddle, fitText } from '../layout.js';
import { formatByteSize } from '../number-format.js';

/**
 * Direct ANSI renderer for Text/HEX chunked viewer, Image viewer, and PDF viewer.
 */
export function renderViewerView(buffer, state, theme, { noColor = false } = {}) {
  const { width, height } = buffer;
  const compact = width < 50 || height < 15;
  const bgStyle = { fg: theme.viewerFg, bg: theme.viewerBg };
  buffer.fillRect(0, 0, width, height, bgStyle);

  // Header bar (row 0)
  const headerStyle = { fg: theme.headerFg, bg: theme.headerBg, bold: true };
  buffer.fillRect(0, 0, width, 1, headerStyle);

  const kind = state.kind ?? 'text'; // 'text' | 'hex' | 'image' | 'pdf'
  const fileName = state.name ?? '';
  let badge = '[VIEW]';
  let metaRight = '';

  if (kind === 'image') {
    const m = state.imagePreview?.meta;
    badge = '';
    metaRight = m ? `${m.format} ${m.width}x${m.height} · ${formatByteSize(m.size)}` : '';
  } else if (kind === 'pdf') {
    badge = `[PDF · ${state.pdf?.modeLabel ?? 'Text'}]`;
    metaRight = state.pdf ? `${state.pdf.page}/${state.pdf.totalPages}쪽` : '';
  } else {
    badge = kind === 'hex' ? '[HEX]' : `[TEXT · ${(state.encoding || 'utf8').toUpperCase()}]`;
    const pct = state.size > 0 ? Math.min(100, Math.round(((state.nextOffset ?? 0) / state.size) * 100)) : 100;
    metaRight = `${formatByteSize(state.size ?? 0)} · ${pct}%${state.wrap ? ' · WRAP' : ''}`;
  }

  const headPrefix = badge ? ` ${badge} ` : ' ';
  const maxNameWidth = Math.max(10, width - headPrefix.length - metaRight.length - (metaRight ? 3 : 1));
  const headLeft = `${headPrefix}${fitMiddle(fileName, maxNameWidth).text}`;
  buffer.drawText(0, 0, headLeft, headerStyle, width);
  if (metaRight && width > metaRight.length + 4) {
    buffer.drawText(width - metaRight.length - 1, 0, metaRight, { fg: theme.headerHighlight, bg: theme.headerBg, bold: true }, metaRight.length + 1);
  }

  const footerRows = (kind === 'image' || compact) ? 1 : 2;
  const bodyTop = 1;
  const bodyHeight = Math.max(1, height - 1 - footerRows);

  if (kind === 'image') {
    const preview = state.imagePreview;
    state.imageLayout = null;
    if (preview?.cells?.length) {
      const cellRows = preview.cells.length;
      const cols = preview.cols ?? preview.cells[0]?.length ?? 0;
      const startY = bodyTop + Math.max(0, Math.floor((bodyHeight - cellRows) / 2));
      const startX = Math.max(0, Math.floor((width - cols) / 2));
      state.imageLayout = { startX, startY, cols, cellRows };
      for (let r = 0; r < cellRows && startY + r < bodyTop + bodyHeight; r++) {
        const row = preview.cells[r];
        for (let c = 0; c < row.length && startX + c < width; c++) {
          const cell = row[c];
          buffer.setCell(startX + c, startY + r, '▀', 1, { fg: cell.fg, bg: cell.bg });
        }
      }
    } else if (preview?.error) {
      const msgY = bodyTop + Math.floor(bodyHeight / 2);
      const msg = fitText(preview.error, Math.max(10, width - 4)).text;
      const msgX = Math.max(1, Math.floor((width - msg.length) / 2));
      buffer.drawText(msgX, msgY, msg, { fg: theme.statusFg, bg: theme.viewerBg }, width - msgX);
    }
  } else if (kind === 'pdf') {
    const lines = state.pdf?.lines ?? [];
    const scroll = Math.max(0, state.scrollTop ?? 0);
    for (let i = 0; i < bodyHeight; i++) {
      const line = lines[scroll + i];
      if (line === undefined) break;
      buffer.drawText(1, bodyTop + i, fitText(line, width - 2).text, bgStyle, width - 2);
    }
  } else if (kind === 'hex') {
    const rows = state.rows ?? [];
    for (let i = 0; i < bodyHeight && i < rows.length; i++) {
      const r = rows[i];
      const y = bodyTop + i;
      const addrW = buffer.drawText(1, y, r.address + '  ', { fg: theme.viewerLineNumFg, bg: theme.viewerBg }, width - 2);
      const hexW = buffer.drawText(1 + addrW, y, r.hex + '  ', { fg: theme.viewerFg, bg: theme.viewerBg }, width - 2 - addrW);
      buffer.drawText(1 + addrW + hexW, y, r.ascii, { fg: theme.syntaxString, bg: theme.viewerBg }, width - 2 - addrW - hexW);
    }
  } else {
    // Text mode with ANSI 16-color syntax highlight & match highlight
    const lang = detectLanguage(fileName);
    const rows = state.rows ?? [];
    for (let i = 0; i < bodyHeight && i < rows.length; i++) {
      const row = rows[i];
      const y = bodyTop + i;
      const text = row.text ?? '';
      const tokens = tokenizeLine(text, lang);
      let col = 0;
      for (const tok of tokens) {
        if (col >= width) break;
        const fg = theme[tok.colorKey] ?? theme.viewerFg;
        col += buffer.drawText(col, y, tok.text, { fg, bg: theme.viewerBg }, width - col);
      }
      // Highlight search match if present
      const matches = row.line?.matches ?? [];
      for (const m of matches) {
        if (m.start < text.length) {
          const seg = text.slice(m.start, m.end);
          buffer.drawText(m.start, y, seg, { fg: theme.viewerMatchFg, bg: theme.viewerMatchBg, bold: true, inverse: Boolean(noColor) }, width - m.start);
        }
      }
    }
  }

  // Footer
  if (kind === 'image') {
    const hintY = height - 1;
    const hintStyle = { fg: theme.footerFg, bg: theme.footerBg };
    buffer.fillRect(0, hintY, width, 1, hintStyle);
    const hint = state.statusMessage ? ` ${state.statusMessage}` : ' Esc/Q 닫기';
    buffer.drawText(0, hintY, fitText(hint, width).text, hintStyle, width);
  } else {
    const statusY = height - footerRows;
    const statusStyle = { fg: theme.statusFg, bg: theme.statusBg };
    buffer.fillRect(0, statusY, width, 1, statusStyle);
    const statusMsg = state.searchPrompt
      ? ` 검색: ${state.searchInput}█`
      : (state.statusMessage || ` ${fileName}`);
    buffer.drawText(0, statusY, fitText(statusMsg, width).text, statusStyle, width);

    if (!compact) {
      const hintY = height - 1;
      const hintStyle = { fg: theme.footerFg, bg: theme.footerBg };
      buffer.fillRect(0, hintY, width, 1, hintStyle);
      const hint = kind === 'pdf'
        ? ' ←→/PgUp/PgDn 페이지 이동  ↑↓ 스크롤  / 검색  Esc/Q 닫기'
        : ' ↑↓/PgUp/PgDn 탐색  Shift+X(F8) HEX  Shift+C(F9) 인코딩  Shift+W 줄바꿈  / 검색(n/N)  Shift+E(F4) 편집  Esc/Shift+Q 닫기';
      buffer.drawText(0, hintY, fitText(hint, width).text, hintStyle, width);
    }
  }
}
