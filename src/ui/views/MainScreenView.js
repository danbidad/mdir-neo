import path from 'node:path';
import stringWidth from 'string-width';
import { formatDriveFooterDetail, formatDriveListLabel, resolveDriveListTier } from '../../core/drives.js';
import { getBoxChars } from '../../renderer/ansi.js';
import { fileGrid, fitMiddle, fitText, pageStart } from '../layout.js';
import { formatByteSize, formatInteger } from '../number-format.js';

const EXEC_COM_EXTS = new Set(['.com', '.sh', '.bash', '.zsh', '.ps1']);
const EXEC_BAT_EXTS = new Set(['.bat', '.cmd', '.btm']);
const DOC_EXTS = new Set(['.txt', '.md', '.doc', '.docx', '.hwp', '.pdf', '.log', '.rst', '.csv']);
const BACKUP_EXTS = new Set(['.bak', '.tmp', '.old', '.swp']);
const SOURCE_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.go', '.rs', '.c', '.cpp', '.cc', '.h',
  '.java', '.cs', '.rb', '.php', '.html', '.htm', '.css', '.scss',
]);
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.svg', '.mp4', '.mkv', '.avi', '.mov']);
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.flac', '.ogg', '.m4a', '.mid', '.midi']);

const FKEY_LABELS = [
  ['1', '도움'], ['2', '이름'], ['3', '보기'], ['4', '편집'],
  ['5', '복사'], ['6', '이동'], ['7', '폴더'], ['8', '삭제'],
  ['9', '메뉴'], ['10', 'MCD'], ['11', '북마크'], ['12', '종료'],
];

/**
 * Authentic MDIR III (BLACK.COL / BLUE.COL) per-extension 16-color classification.
 */
function entryColorKey(entry) {
  if (entry.kind === 'drive') return 'drive';
  if (entry.kind === 'directory' || entry.kind === 'parent') return 'directory';
  if (entry.kind === 'symlink') return 'symlink';
  // Dotfiles (e.g. .gitconfig, .claude.json) render as regular files in MDIR III instead of dim hidden gray.
  if (entry.isHidden && !entry.name?.startsWith('.')) return 'hidden';
  if (entry.archiveFormat) return 'archive';

  const ext = path.extname(entry.name || '').toLowerCase();
  if (EXEC_BAT_EXTS.has(ext)) return 'execBat';
  if (EXEC_COM_EXTS.has(ext)) return 'execCom';
  if (entry.isExecutable || ext === '.exe') return 'executable';
  if (DOC_EXTS.has(ext)) return 'document';
  if (BACKUP_EXTS.has(ext)) return 'backup';
  if (SOURCE_EXTS.has(ext)) return 'source';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  return 'text';
}

function formatMdirDate(ms) {
  if (!ms || !Number.isFinite(ms)) return '        ';
  const d = new Date(ms);
  const pad = n => String(n).padStart(2, '0');
  return `${String(d.getFullYear()).slice(-2)}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function formatMdirTime(ms) {
  if (!ms || !Number.isFinite(ms)) return '     ';
  const d = new Date(ms);
  const pad = n => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * Midnight Commander (mc)-style 1-cell prefix symbol before file/directory names:
 *   `/` directory, `~` symlink to directory, `@` symlink to file, `!` broken symlink,
 *   `&` hard link (nlink > 1), `*` executable, `|` FIFO, `=` socket, `+` block, `-` char, ` ` regular file.
 */
export function entryPrefixSymbol(entry) {
  if (!entry || entry.kind === 'drive') return '';
  if (entry.kind === 'directory' || entry.kind === 'parent') return '/';
  if (entry.kind === 'symlink') {
    if (entry.error) return '!';
    return entry.linkTargetKind === 'directory' ? '~' : '@';
  }
  const fileType = typeof entry.mode === 'number' ? (entry.mode & 0o170000) : 0;
  if (fileType === 0o010000) return '|';
  if (fileType === 0o140000) return '=';
  if (fileType === 0o060000) return '+';
  if (fileType === 0o020000) return '-';
  if (entry.kind === 'file') {
    if (Number(entry.nlink) > 1) return '&';
    if (entry.isExecutable) return '*';
  }
  return ' ';
}

function formatAttr(entry) {
  if (entry.kind === 'drive') return 'DRV ';
  const d = entry.kind === 'directory' || entry.kind === 'parent' ? 'D' : '.';
  const r = entry.isReadOnly ? 'R' : '.';
  const h = entry.isHidden ? 'H' : '.';
  const x = entry.isExecutable ? 'X' : '.';
  return `${d}${r}${h}${x}`;
}

/**
 * Authentic MDIR III 5-band layout:
 *   Row 0:     Top Function Key Bar (when not compact & height >= 16)
 *   Row 1:     Path / Volume Header Bar (bright gray on mdir)
 *   Row 2:     Top Horizontal Divider (cyan ─┬─, hidden in compact)
 *   Body:      Multi-column File Grid with vertical │ dividers
 *   Bottom H:  Bottom Horizontal Divider (cyan ─┴─, hidden in compact)
 *   Cmd Bar:   Optional 1..5 line command bar
 *   Status 1:  Bright gray Folder Summary Bar (hidden in compact)
 *   Status 2:  Cyan Cursor Item Full Info & Quick Key Bar (always shown)
 */
export function computeMainLayout(width, height, { cmdBarHeight = 0 } = {}) {
  const compact = width < 50 || height < 15;
  const fkeyRows = (!compact && height >= 16) ? 1 : 0;
  const pathRows = 1;
  const topDividerRows = compact ? 0 : 1;
  const bottomDividerRows = compact ? 0 : 1;
  const statusSummaryRows = compact ? 0 : 1;
  const cursorInfoRows = 1;

  const gridTop = fkeyRows + pathRows + topDividerRows;
  const chromeTotal = gridTop + bottomDividerRows + cmdBarHeight + statusSummaryRows + cursorInfoRows;
  const gridHeight = Math.max(1, height - chromeTotal);

  return {
    compact,
    fkeyRows,
    pathRows,
    topDividerRows,
    gridTop,
    gridHeight,
    bottomDividerRows,
    cmdBarHeight,
    statusSummaryRows,
    cursorInfoRows,
  };
}

/**
 * Render authentic MDIR III main file browser into `buffer`.
 * Returns terminal cursor position if command-line bar is focused, else null.
 */
export function renderMainScreen(buffer, model, theme, { ascii = false, noColor = false } = {}) {
  const { width, height } = buffer;
  const box = getBoxChars('single', ascii);
  const scheme = model.location?.scheme ?? 'local';
  const cmdFocused = Boolean(model.cmdline?.focused);
  const showCmd = Boolean(model.cmdline?.focused || model.cmdline?.hasContent);
  const prompt = scheme === 'sftp' ? 'sftp$ ' : '$ ';
  const cmdBarHeight = showCmd ? model.cmdline.visibleHeight(Math.min(3, Math.max(1, height - 8)), { width, prompt }) : 0;
  const layout = computeMainLayout(width, height, { cmdBarHeight });

  // Explicit full-screen background fill (Spec 1 D9: safe on light IDE themes)
  buffer.fillRect(0, 0, width, height, { fg: theme.text, bg: theme.background });

  const borderFg = scheme === 'archive' ? theme.archiveBorder
    : scheme === 'sftp' ? theme.sftpBorder
    : theme.separator;

  // === BAND 1: TOP FUNCTION KEY BAR (Row 0, classic MDIR III cyan bar) ===
  if (layout.fkeyRows > 0) {
    const fbarBg = theme.functionKeyLabelBg;
    buffer.fillRect(0, 0, width, 1, { fg: theme.functionKeyLabelFg, bg: fbarBg });
    const count = width >= 96 ? 12 : width >= 68 ? 10 : 8;
    const slotW = Math.floor(width / count);
    for (let i = 0; i < count; i++) {
      const [num, label] = FKEY_LABELS[i];
      const x = i * slotW;
      const numText = i === 0 ? `F${num}` : num;
      const nw = buffer.drawText(x, 0, numText, { fg: theme.functionKeyNumFg, bg: theme.functionKeyNumBg }, slotW);
      const labelBudget = Math.max(0, slotW - nw - 1);
      buffer.drawText(x + nw, 0, fitText(label, labelBudget).text, {
        fg: theme.functionKeyLabelFg, bg: fbarBg,
      }, labelBudget);
      if (i < count - 1 && x + slotW - 1 < width) {
        buffer.setCell(x + slotW - 1, 0, box.v, 1, { fg: theme.functionKeyDividerFg ?? theme.headerFg, bg: fbarBg });
      }
    }
  }

  // === BAND 2: PATH & VOLUME BAR (bright gray in mdir, cyan in nc) ===
  const pathY = layout.fkeyRows;
  const headerBg = scheme === 'archive' ? theme.headerArchiveBg
    : scheme === 'sftp' ? theme.headerSftpBg
    : theme.headerBg;
  const headerFg = scheme === 'archive' ? theme.headerArchiveFg
    : scheme === 'sftp' ? theme.headerSftpFg
    : theme.headerFg;
  const headerHi = scheme === 'local' ? theme.headerHighlight : headerFg;
  const headerStyle = { fg: headerFg, bg: headerBg };
  buffer.fillRect(0, pathY, width, 1, headerStyle);

  const badge = model.workspaceBadge || '[~]';
  const displayPath = model.displayPath || '';
  const clipBadge = model.clipboard
    ? ` [${model.clipboard.mode === 'cut' ? '잘라내기' : '복사'}:${model.clipboard.items.length}]`
    : '';
  const rightBox = model.searchBuffer
    ? ` [찾기: ${model.searchBuffer}] `
    : clipBadge
    ? `${clipBadge} `
    : ` ${scheme === 'archive' ? 'Archive' : scheme === 'sftp' ? 'SFTP' : 'Volume'} `;

  const rightBoxW = stringWidth(rightBox);
  let px = 0;
  px += buffer.drawText(px, pathY, ` ${badge} `, { fg: headerHi, bg: headerBg }, width - px);
  px += buffer.drawText(px, pathY, 'Path ', headerStyle, width - px);
  const pathBudget = Math.max(4, width - px - rightBoxW - 1);
  buffer.drawText(px, pathY, fitMiddle(displayPath, pathBudget).text, headerStyle, pathBudget);

  if (width > px + rightBoxW) {
    const rightStyle = model.searchBuffer
      ? { fg: theme.quickSearchFg, bg: theme.quickSearchBg }
      : headerStyle;
    buffer.drawText(width - rightBoxW, pathY, rightBox, rightStyle, rightBoxW);
  }

  // === GRID GEOMETRY ===
  const entries = model.visibleEntries ?? [];
  const baseLayout = cmdBarHeight > 0 ? computeMainLayout(width, height, { cmdBarHeight: 0 }) : layout;
  const grid = fileGrid(entries.length, width, layout.gridHeight, model.columnMode ?? 'auto', {
    verticalDivider: true,
    autoRows: baseLayout.gridHeight,
  });
  const cursor = Math.max(0, Math.min(model.cursor ?? 0, Math.max(0, entries.length - 1)));
  const start = pageStart(cursor, grid.capacity);

  // Precompute divider x-positions for connecting ┬ / │ / ┴
  const dividerXs = [];
  let accX = 0;
  for (let c = 0; c < grid.columns - 1; c++) {
    accX += grid.widths[c];
    dividerXs.push(accX);
    accX += 1;
  }

  // === BAND 3: TOP HORIZONTAL DIVIDER (────┬────) ===
  if (layout.topDividerRows > 0) {
    const divY = layout.gridTop - 1;
    const divStyle = { fg: borderFg, bg: theme.background };
    buffer.drawHLine(0, divY, width, divStyle, box.h);
    for (const dx of dividerXs) buffer.setCell(dx, divY, box.tt, 1, divStyle);
  }

  // === BAND 4: MULTI-COLUMN FILE GRID ===
  const clip = model.clipboard;
  const clipLoc = clip?.sourceLocation;
  const isWinLocalPath = p => typeof p === 'string' && /^(?:[a-z]:|\\\\)/i.test(p);
  const normCutKey = p => (scheme === 'local' && isWinLocalPath(p) ? p.toLowerCase() : p);
  const cutPaths = (
    clip?.mode === 'cut'
    && clip.items?.length > 0
    && (!clipLoc || (clipLoc.scheme === scheme && (scheme === 'local' || clipLoc.rootId === model.location?.rootId)))
  )
    ? new Set(clip.items.map(i => normCutKey(i.path)))
    : null;

  const driveEntries = entries.filter(e => e.kind === 'drive');
  const minColBudget = grid.widths.length > 0 ? Math.max(1, Math.min(...grid.widths) - 1) : 1;
  const driveTier = resolveDriveListTier(driveEntries, minColBudget);
  let colX = 0;
  for (let c = 0; c < grid.columns; c++) {
    const colW = grid.widths[c];
    for (let r = 0; r < layout.gridHeight; r++) {
      const idx = start + c * layout.gridHeight + r;
      const y = layout.gridTop + r;
      if (idx >= entries.length) continue;
      const entry = entries[idx];
      const isCursor = idx === cursor;
      const isSelected = Boolean(model.selection?.has(entry.path));
      const isCut = Boolean(cutPaths && entry.path && cutPaths.has(normCutKey(entry.path)));

      const entryFg = theme[entryColorKey(entry)] ?? theme.text;
      let fg = entryFg;
      let bg = theme.background;
      // Authentic DOS/MDIR 16-color palette has no bold attribute; bold causes terminals
      // to promote dark yellow (brown) drives to yellowBright and black cursor fg to gray.
      let bold = false;
      let inverse = false;
      let underline = false;
      const strikethrough = isCut;
      const hiddenFg = theme.hidden ?? 'blackBright';
      const isDimEntry = entryFg === hiddenFg;
      const activeCursorBg = theme.name === 'mdir'
        ? (isDimEntry
          ? theme.text
          : (entryFg && entryFg !== theme.background && entryFg !== theme.cursorFg ? entryFg : theme.cursorBg))
        : theme.cursorBg;
      const activeCursorFg = (theme.name === 'mdir' && isDimEntry)
        ? hiddenFg
        : theme.cursorFg;

      if (isCursor && isSelected) {
        if (cmdFocused) {
          fg = theme.cursorInactiveSelectedFg ?? theme.cursorSelectedFg;
          bg = theme.cursorInactiveSelectedBg ?? 'blackBright';
        } else {
          bg = activeCursorBg;
          fg = bg === theme.cursorSelectedFg ? theme.cursorFg : theme.cursorSelectedFg;
        }
        inverse = Boolean(noColor);
        underline = true;
      } else if (isCursor) {
        if (cmdFocused) {
          fg = theme.cursorInactiveFg ?? 'black';
          bg = theme.cursorInactiveBg ?? 'blackBright';
        } else {
          bg = activeCursorBg;
          fg = activeCursorFg;
        }
        inverse = Boolean(noColor);
      } else if (isSelected) {
        fg = theme.selection;
        underline = true;
      } else if (isCut) {
        fg = hiddenFg;
      }

      const cellStyle = { fg, bg, bold, inverse, underline: false, strikethrough: false };
      const nameStyle = { ...cellStyle, underline, strikethrough };
      const prefixStyle = (isSelected || (isCursor && (cmdFocused || bg === hiddenFg))) ? nameStyle : { ...cellStyle, fg: hiddenFg };
      if (isCursor) buffer.fillRect(colX, y, colW, 1, cellStyle);

      const mark = isSelected ? (ascii ? '*' : '✓') : ' ';
      const prefix = entryPrefixSymbol(entry);
      if (grid.columns === 1) {
        // Authentic MDIR III 1-column detail table: NAME  [ SubDir ] / size  YY-MM-DD HH:MM  ATTR
        if (entry.kind === 'drive') {
          const text = formatDriveListLabel(entry, Math.max(1, colW - 1), { tier: driveTier });
          buffer.drawText(colX, y, `${mark}${text}`, cellStyle, colW);
        } else {
          const sizeCol = entry.kind === 'parent'
            ? ' [ Up-Dir ]'
            : entry.kind === 'directory'
            ? ' [ SubDir ]'
            : formatInteger(entry.size).padStart(11);
          const dateCol = formatMdirDate(entry.mtimeMs);
          const timeCol = formatMdirTime(entry.mtimeMs);
          const attrCol = formatAttr(entry);
          const meta = width >= 54
            ? ` ${sizeCol}  ${dateCol} ${timeCol}  ${attrCol}`
            : ` ${sizeCol}`;
          const nameBudget = Math.max(5, colW - meta.length - 2);
          const fitted = fitMiddle(entry.name, nameBudget, { preserveExt: entry.kind === 'file' }).text;
          buffer.drawText(colX, y, mark, cellStyle, 1);
          buffer.drawText(colX + 1, y, prefix, prefixStyle, 1);
          buffer.drawText(colX + 2, y, fitted, nameStyle, Math.max(0, colW - 2));
          if (colW > meta.length + 6) {
            buffer.drawText(colX + colW - meta.length, y, meta, cellStyle, meta.length);
          }
        }
      } else {
        // Multi-column cell: adaptive width formatting for drives, clean MDIR III style for entries
        if (entry.kind === 'drive') {
          const text = formatDriveListLabel(entry, Math.max(1, colW - 1), { tier: driveTier });
          buffer.drawText(colX, y, `${mark}${text}`, cellStyle, colW);
        } else {
          const fitted = fitMiddle(entry.name, Math.max(2, colW - 2), { preserveExt: entry.kind === 'file' }).text;
          buffer.drawText(colX, y, mark, cellStyle, 1);
          buffer.drawText(colX + 1, y, prefix, prefixStyle, 1);
          buffer.drawText(colX + 2, y, fitted, nameStyle, Math.max(0, colW - 2));
        }
      }
    }

    colX += colW;
    if (c < grid.columns - 1) {
      buffer.drawVLine(colX, layout.gridTop, layout.gridHeight, { fg: borderFg, bg: theme.background }, box.v);
      colX += 1;
    }
  }

  // === BAND 5: BOTTOM HORIZONTAL DIVIDER (────┴────) ===
  let nextY = layout.gridTop + layout.gridHeight;
  if (layout.bottomDividerRows > 0) {
    const divStyle = { fg: borderFg, bg: theme.background };
    buffer.drawHLine(0, nextY, width, divStyle, box.h);
    for (const dx of dividerXs) buffer.setCell(dx, nextY, box.bt, 1, divStyle);
    nextY += 1;
  }

  // === OPTIONAL MULTILINE COMMAND LINE BAR ===
  let cursorPos = null;
  if (showCmd && cmdBarHeight > 0) {
    cursorPos = model.cmdline.render(buffer, theme, { y: nextY, height: cmdBarHeight, prompt, noColor });
    nextY += cmdBarHeight;
  }

  // === BAND 6: STATUS SUMMARY BAR (bright gray in mdir, authentic MDIR III counts & free space) ===
  if (layout.statusSummaryRows > 0) {
    const stY = height - 2;
    const stStyle = { fg: theme.statusFg, bg: theme.statusBg };
    const stHi = { fg: theme.statusHighlight, bg: theme.statusBg };
    buffer.fillRect(0, stY, width, 1, stStyle);

    if (model.statusMessage) {
      buffer.drawText(1, stY, fitText(model.statusMessage, width - 2).text, stHi, width - 2);
    } else {
      const files = entries.filter(e => e.kind === 'file' || e.kind === 'symlink');
      const dirs = entries.filter(e => e.kind === 'directory');
      const totalBytes = files.reduce((sum, f) => sum + Math.max(0, f.size || 0), 0);
      const selCount = model.selection?.size ?? 0;
      const selBytes = selCount > 0
        ? entries.filter(e => model.selection.has(e.path)).reduce((s, f) => s + Math.max(0, f.size || 0), 0)
        : 0;

      let sx = 1;
      if (selCount > 0) {
        sx += buffer.drawText(sx, stY, `${selCount}`, stHi, width - sx);
        sx += buffer.drawText(sx, stY, ' Selected (', stStyle, width - sx);
        sx += buffer.drawText(sx, stY, formatInteger(selBytes), stHi, width - sx);
        sx += buffer.drawText(sx, stY, ' byte)  ', stStyle, width - sx);
      }
      sx += buffer.drawText(sx, stY, `${files.length}`, stHi, width - sx);
      sx += buffer.drawText(sx, stY, ' File, ', stStyle, width - sx);
      sx += buffer.drawText(sx, stY, `${dirs.length}`, stHi, width - sx);
      sx += buffer.drawText(sx, stY, ' Dir, ', stStyle, width - sx);
      sx += buffer.drawText(sx, stY, formatInteger(totalBytes), stHi, width - sx);
      sx += buffer.drawText(sx, stY, ' byte.', stStyle, width - sx);

      if (model.diskSpace && width > sx + 22) {
        sx += buffer.drawText(sx, stY, '  ', stStyle, width - sx);
        sx += buffer.drawText(sx, stY, formatByteSize(model.diskSpace.free), stHi, width - sx);
        sx += buffer.drawText(sx, stY, ' free.', stStyle, width - sx);
      }

      const sortCode = { name: 'N', ext: 'E', size: 'S', time: 'T', order: 'O' }[model.sort?.mode || 'name'] || 'N';
      const colFlag = typeof model.columnMode === 'number' && model.columnMode > 0 ? ` ${model.columnMode}단` : ' auto';
      const rightFlags = ` ${sortCode}${model.sort?.descending ? '↓' : '↑'}${colFlag} `;
      const imeLabel = model.imeMode === 'ko' ? ' [한] ' : model.imeMode === 'en' ? ' [영] ' : '';
      const imeW = imeLabel ? stringWidth(imeLabel) : 0;
      const rightFlagsW = stringWidth(rightFlags);
      if (width > sx + rightFlagsW + imeW) {
        if (imeLabel) {
          const imeStyle = model.imeMode === 'ko'
            ? { fg: 'whiteBright', bg: 'red' }
            : stStyle;
          buffer.drawText(width - rightFlagsW - imeW, stY, imeLabel, imeStyle, imeW);
        }
        buffer.drawText(width - rightFlagsW, stY, rightFlags, stHi, rightFlagsW);
      }
    }
  }

  // === BAND 7: BOTTOM CURSOR ITEM FULL INFO & QUICK KEYS BAR (cyan in mdir: whiteBright info, yellowBright quick keys) ===
  const infoY = height - 1;
  const infoStyle = { fg: theme.footerFg, bg: theme.footerBg };
  const infoHi = { fg: theme.footerHighlight, bg: theme.footerBg };
  buffer.fillRect(0, infoY, width, 1, infoStyle);

  const cur = entries[cursor];
  const quickRight = (!layout.compact && width >= 78) ? ' │ F10=MCD │ F11=북마크 │ Any+O=셋업 ' : '';
  const quickRightW = quickRight ? stringWidth(quickRight) : 0;
  const infoBudget = Math.max(8, width - quickRightW);

  if (cur) {
    if (cur.kind === 'drive') {
      buffer.drawText(1, infoY, formatDriveFooterDetail(cur, Math.max(1, infoBudget - 1)), infoStyle, infoBudget - 1);
    } else {
      const sizeStr = cur.kind === 'parent' ? '<UP-DIR>' : cur.kind === 'directory' ? '<SUBDIR>' : formatInteger(cur.size);
      const dateStr = formatMdirDate(cur.mtimeMs);
      const timeStr = formatMdirTime(cur.mtimeMs);
      const attrStr = formatAttr(cur);
      const linkStr = cur.linkTarget ? ` → ${cur.linkTarget}` : '';
      let ix = 1;
      ix += buffer.drawText(ix, infoY, sizeStr, infoStyle, infoBudget - ix);
      ix += buffer.drawText(ix, infoY, ` │ ${dateStr} ${timeStr} │ ${attrStr} │ `, infoStyle, infoBudget - ix);
      buffer.drawText(ix, infoY, fitText(cur.name + linkStr, Math.max(1, infoBudget - ix)).text, infoStyle, Math.max(1, infoBudget - ix));
    }
  }

  if (quickRight) {
    let qx = width - quickRightW;
    const parts = quickRight.split(/(F10=MCD|F11=북마크|Any\+O=셋업)/);
    for (const part of parts) {
      if (!part) continue;
      const isKey = part === 'F10=MCD' || part === 'F11=북마크' || part === 'Any+O=셋업';
      qx += buffer.drawText(qx, infoY, part, isKey ? infoHi : infoStyle, width - qx);
    }
  }

  return cursorPos;
}
