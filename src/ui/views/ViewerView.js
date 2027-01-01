import { formatVideoDuration } from '../../core/media-preview.js';
import { detectLanguage, tokenizeLine } from '../../core/syntax.js';
import { displayWidth, fitMiddle, fitText } from '../layout.js';
import { formatByteSize } from '../number-format.js';

/**
 * Direct ANSI renderer for Text/HEX chunked viewer, Image/Animation viewer, Video preview, and PDF viewer.
 */
export function renderViewerView(buffer, state, theme, { noColor = false, useGraphic = true } = {}) {
  const { width, height } = buffer;
  const compact = width < 50 || height < 15;
  const bgStyle = { fg: theme.viewerFg, bg: theme.viewerBg };
  buffer.fillRect(0, 0, width, height, bgStyle);

  // Header bar (row 0)
  const headerStyle = { fg: theme.headerFg, bg: theme.headerBg, bold: true };
  buffer.fillRect(0, 0, width, 1, headerStyle);

  const kind = state.kind ?? 'text'; // 'text' | 'hex' | 'image' | 'video' | 'pdf'
  const fileName = state.name ?? '';
  let badge = '[VIEW]';
  let metaRight = '';

  if (kind === 'image') {
    const p = state.imagePreview;
    const m = p?.meta;
    badge = '';
    if (m) {
      const animTag = p?.animated && p.frames?.length > 1
        ? ` · ${state.playing === false ? '일시정지 ' : ''}${(state.frameIndex ?? 0) + 1}/${p.frames.length}`
        : '';
      metaRight = `${m.format} ${m.width}x${m.height} · ${formatByteSize(m.size)}${animTag}`;
    }
  } else if (kind === 'video') {
    const m = state.videoMeta;
    badge = '';
    const idx = state.frameIndex ?? 0;
    const total = state.timestamps?.length ?? 0;
    const ts = state.timestamps?.[idx] ?? 0;
    const dims = m?.width && m?.height ? ` ${m.width}x${m.height}` : '';
    const durPart = m?.duration > 0 ? ` · ${formatVideoDuration(ts)}/${formatVideoDuration(m.duration)}` : '';
    const stepPart = total > 1 ? ` · ${state.playing === false ? '일시정지 ' : ''}${idx + 1}/${total}` : '';
    metaRight = m ? `${m.codec || m.format}${dims}${durPart}${stepPart}` : '';
  } else if (kind === 'pdf') {
    badge = `[PDF · ${state.pdf?.modeLabel ?? 'Text'}]`;
    metaRight = state.pdf ? `${state.pdf.page}/${state.pdf.totalPages}쪽` : '';
  } else {
    badge = kind === 'hex' ? '[HEX]' : `[TEXT · ${(state.encoding || 'utf8').toUpperCase()}]`;
    const pct = state.size > 0 ? Math.min(100, Math.round(((state.nextOffset ?? 0) / state.size) * 100)) : 100;
    metaRight = `${formatByteSize(state.size ?? 0)} · ${pct}%${state.wrap ? ' · WRAP' : ''}`;
  }

  const headPrefix = badge ? ` ${badge} ` : ' ';
  const metaRightW = displayWidth(metaRight);
  const maxNameWidth = Math.max(10, width - displayWidth(headPrefix) - metaRightW - (metaRight ? 3 : 1));
  const headLeft = `${headPrefix}${fitMiddle(fileName, maxNameWidth).text}`;
  buffer.drawText(0, 0, headLeft, headerStyle, width);
  if (metaRight && width > metaRightW + 4) {
    buffer.drawText(width - metaRightW - 1, 0, metaRight, { fg: theme.headerHighlight, bg: theme.headerBg, bold: true }, metaRightW + 1);
  }

  const isVisualMedia = kind === 'image' || kind === 'video';
  const footerRows = (isVisualMedia || compact) ? 1 : 2;
  const bodyTop = 1;
  const bodyHeight = Math.max(1, height - 1 - footerRows);

  if (isVisualMedia) {
    const preview = kind === 'video' ? state.currentFrame : state.imagePreview;
    const activeFrame = (kind === 'image' && preview?.animated && preview.frames?.length)
      ? (preview.frames[state.frameIndex ?? 0] ?? preview.frames[0])
      : preview;
    state.imageLayout = null;
    if (activeFrame?.graphicSequence && useGraphic) {
      const cellRows = Math.min(bodyHeight, preview.graphicRows ?? preview.cellRows ?? activeFrame.cells?.length ?? 0);
      const cols = Math.min(width, preview.graphicCols ?? preview.cols ?? activeFrame.cells?.[0]?.length ?? 0);
      const startY = bodyTop + Math.max(0, Math.floor((bodyHeight - cellRows) / 2));
      const startX = Math.max(0, Math.floor((width - cols) / 2));
      state.imageLayout = { startX, startY, cols, cellRows };
    } else if (activeFrame?.cells?.length) {
      const cellRows = activeFrame.cells.length;
      const cols = preview.cols ?? activeFrame.cells[0]?.length ?? 0;
      const startY = bodyTop + Math.max(0, Math.floor((bodyHeight - cellRows) / 2));
      const startX = Math.max(0, Math.floor((width - cols) / 2));
      state.imageLayout = { startX, startY, cols, cellRows };
      for (let r = 0; r < cellRows && startY + r < bodyTop + bodyHeight; r++) {
        const row = activeFrame.cells[r];
        for (let c = 0; c < row.length && startX + c < width; c++) {
          const cell = row[c];
          buffer.setCell(startX + c, startY + r, '▀', 1, { fg: cell.fg, bg: cell.bg });
        }
      }
    } else if (preview?.error || state.videoError) {
      const msgY = bodyTop + Math.floor(bodyHeight / 2);
      const msg = fitText(preview?.error || state.videoError, Math.max(10, width - 4)).text;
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
  if (isVisualMedia) {
    const hintY = height - 1;
    const hintStyle = { fg: theme.footerFg, bg: theme.footerBg };
    buffer.fillRect(0, hintY, width, 1, hintStyle);
    let defaultHint = ' Esc/Q 닫기';
    if (kind === 'video') {
      defaultHint = ' ←→ 구간 탐색  Space 자동넘김(1초)  Esc/Q 닫기';
    } else if (state.imagePreview?.animated && state.imagePreview.frames?.length > 1) {
      defaultHint = ' Space 재생/일시정지  ←→ 프레임 이동  Esc/Q 닫기';
    }
    const hint = state.statusMessage ? ` ${state.statusMessage}` : defaultHint;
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
        : ' ↑↓/PgUp/PgDn 탐색  Any+X(F8) HEX  Any+C(F9) 인코딩  Any+W 줄바꿈  / 검색(n/N)  Any+E(F4) 편집  Esc/Any+Q 닫기';
      buffer.drawText(0, hintY, fitText(hint, width).text, hintStyle, width);
    }
  }
}
