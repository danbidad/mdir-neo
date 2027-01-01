import path from 'node:path';
import stringWidth from 'string-width';
import { formatDriveFooterDetail, formatDriveListLabel, resolveDriveListTier } from '../../core/drives.js';
import { getBoxChars } from '../../renderer/ansi.js';
import { fileGrid, fitMiddle, fitText, pageStart } from '../layout.js';
import { formatByteSize, formatCompactInteger } from '../number-format.js';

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

const FKEY_LABELS = Object.freeze([
  ['1', 'help?', '?'], ['2', 'Rename', 'R'], ['3', 'Preview', 'P'], ['4', 'Edit', 'E'],
  ['5', 'copY', 'Y'], ['6', 'Move', 'M'], ['7', 'mKdir', 'K'], ['8', 'DEL', 'DEL'],
  ['9', 'menU', 'U'], ['10', 'Tree', 'T'], ['11', 'Bookmk', 'B', 'Bookmark'], ['12', 'Quit', 'Q'],
]);

const CMD_FKEY_LABELS = Object.freeze([
  ['1', 'help', ''], ['2', '', ''], ['3', 'History', 'H'], ['4', 'Job', 'J'],
  ['5', 'select', ''], ['6', '', ''], ['7', '', ''], ['8', '', ''],
  ['9', '', ''], ['10', 'Tree', 'T'], ['11', 'Bookmk', 'B', 'Bookmark'], ['12', 'Quit', 'Q'],
]);

const FILE_FKEY_DROP_ORDER = Object.freeze(['12', '11', '10', '9', '8', '7', '6', '5', '4', '3', '2']);
const CMD_FKEY_DROP_ORDER = Object.freeze(['9', '8', '7', '6', '2', '12', '11', '10', '1', '5', '4', '3']);

function fkeyBarRequiredWidth(items) {
  if (!items.length) return 0;
  let total = items.length - 1;
  for (let i = 0; i < items.length; i++) {
    const [num, label] = items[i];
    const numText = i === 0 ? `F${num}` : num;
    total += stringWidth(numText) + stringWidth(label);
  }
  return total;
}

export function selectMainFunctionKeys(width, { cmdFocused = false } = {}) {
  const labels = cmdFocused ? CMD_FKEY_LABELS : FKEY_LABELS;
  const dropOrder = cmdFocused ? CMD_FKEY_DROP_ORDER : FILE_FKEY_DROP_ORDER;
  const hidden = new Set();
  let visible = [...labels];
  for (const dropNum of dropOrder) {
    if (visible.length <= 1 || fkeyBarRequiredWidth(visible) <= width) break;
    hidden.add(dropNum);
    visible = labels.filter(([num]) => !hidden.has(num));
  }
  let slack = width - fkeyBarRequiredWidth(visible);
  if (slack > 0) {
    visible = visible.map(item => {
      const [num, label, hotkey, fullLabel] = item;
      if (!fullLabel) return item;
      const extra = stringWidth(fullLabel) - stringWidth(label);
      if (extra > 0 && slack >= extra) {
        slack -= extra;
        return [num, fullLabel, hotkey];
      }
      return item;
    });
  }
  return visible;
}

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
 *   Row 2:     Top Horizontal Divider (cyan ═╤═, hidden in compact)
 *   Body:      Multi-column File Grid with vertical │ dividers
 *   Bottom H:  Bottom Horizontal Divider (cyan ═╧═, hidden in compact)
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
export function formatCmdPrompt(location, platform = process.platform) {
  const scheme = location?.scheme ?? 'local';
  if (scheme === 'sftp') {
    const raw = String(location?.rootId || '').trim();
    const withoutUser = raw.includes('@') ? raw.slice(raw.lastIndexOf('@') + 1) : raw;
    const host = withoutUser.replace(/:\d+$/, '');
    return host ? `ssh:${host}$ ` : 'ssh$ ';
  }
  if (platform === 'win32') {
    const raw = String(location?.rootId || location?.path || '');
    const m = /^([A-Za-z]):/.exec(raw);
    if (m) return `${m[1].toUpperCase()}:> `;
    return '> ';
  }
  if (platform === 'darwin') return '% ';
  return '$ ';
}

export function renderMainScreen(buffer, model, theme, { ascii = false, noColor = false } = {}) {
  const { width, height } = buffer;
  const box = getBoxChars('single', ascii);
  const scheme = model.location?.scheme ?? 'local';
  const cmdFocused = Boolean(model.cmdline?.focused);
  const showCmd = Boolean(model.cmdline?.visible ?? (model.cmdline?.focused || model.cmdline?.hasContent));
  const prompt = formatCmdPrompt(model.location, model.platform);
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
    const labelStyle = { fg: theme.functionKeyLabelFg, bg: fbarBg };
    const hotkeyStyle = { fg: theme.functionKeyHotkeyFg ?? 'red', bg: fbarBg, bold: true };
    buffer.fillRect(0, 0, width, 1, labelStyle);
    const fkeyLabels = selectMainFunctionKeys(width, { cmdFocused });
    const count = fkeyLabels.length;
    const required = fkeyBarRequiredWidth(fkeyLabels);
    const slack = Math.max(0, width - required);
    const padEach = count > 0 ? Math.floor(slack / count) : 0;
    const padExtra = count > 0 ? slack % count : 0;
    let x = 0;
    for (let i = 0; i < count && x < width; i++) {
      const [num, label, hotkeyText = ''] = fkeyLabels[i];
      const numText = i === 0 ? `F${num}` : num;
      const baseW = stringWidth(numText) + stringWidth(label);
      const slotW = Math.min(width - x, baseW + padEach + (i < padExtra ? 1 : 0));
      const nw = buffer.drawText(x, 0, numText, { fg: theme.functionKeyNumFg, bg: theme.functionKeyNumBg }, slotW);
      const labelBudget = Math.max(0, slotW - nw);
      const fitted = fitText(label, labelBudget).text;
      const hkIdx = hotkeyText ? fitted.indexOf(hotkeyText) : -1;
      if (hkIdx >= 0) {
        let cx = x + nw;
        let rem = labelBudget;
        const before = fitted.slice(0, hkIdx);
        if (before && rem > 0) {
          const used = buffer.drawText(cx, 0, before, labelStyle, rem);
          cx += used;
          rem -= used;
        }
        if (rem > 0) {
          const used = buffer.drawText(cx, 0, fitted.slice(hkIdx, hkIdx + hotkeyText.length), hotkeyStyle, rem);
          cx += used;
          rem -= used;
        }
        const after = fitted.slice(hkIdx + hotkeyText.length);
        if (after && rem > 0) {
          buffer.drawText(cx, 0, after, labelStyle, rem);
        }
      } else {
        buffer.drawText(x + nw, 0, fitted, labelStyle, labelBudget);
      }
      x += slotW;
      if (i < count - 1 && x < width) {
        buffer.setCell(x, 0, box.v, 1, { fg: theme.functionKeyDividerFg ?? theme.headerFg, bg: fbarBg });
        x += 1;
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

  // Precompute divider x-positions for connecting ╤ / │ / ╧
  const dividerXs = [];
  let accX = 0;
  for (let c = 0; c < grid.columns - 1; c++) {
    accX += grid.widths[c];
    dividerXs.push(accX);
    accX += 1;
  }
  const hDividerChar = ascii ? '=' : '═';
  const topJunctionChar = ascii ? '+' : '╤';
  const bottomJunctionChar = ascii ? '+' : '╧';

  // === BAND 3: TOP HORIZONTAL DIVIDER (════╤════) ===
  if (layout.topDividerRows > 0) {
    const divY = layout.gridTop - 1;
    const divStyle = { fg: borderFg, bg: theme.background };
    buffer.drawHLine(0, divY, width, divStyle, hDividerChar);
    for (const dx of dividerXs) buffer.setCell(dx, divY, topJunctionChar, 1, divStyle);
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
            ? '[ Up-Dir ]'.padStart(13)
            : entry.kind === 'directory'
            ? '[ SubDir ]'.padStart(13)
            : entry.kind === 'symlink'
            ? (entry.error ? '[SymLink!]' : entry.linkTargetKind === 'directory' ? '[Dir-Link]' : '[ SymLink ]').padStart(13)
            : formatCompactInteger(entry.size).padStart(13);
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

  // === BAND 5: BOTTOM HORIZONTAL DIVIDER (════╧════) ===
  let nextY = layout.gridTop + layout.gridHeight;
  if (layout.bottomDividerRows > 0) {
    const divStyle = { fg: borderFg, bg: theme.background };
    buffer.drawHLine(0, nextY, width, divStyle, hDividerChar);
    for (const dx of dividerXs) buffer.setCell(dx, nextY, bottomJunctionChar, 1, divStyle);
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
      const files = entries.filter(e => e.kind === 'file' || (e.kind === 'symlink' && e.linkTargetKind !== 'directory'));
      const dirs = entries.filter(e => e.kind === 'directory' || (e.kind === 'symlink' && e.linkTargetKind === 'directory'));
      const totalBytes = files.reduce((sum, f) => sum + Math.max(0, f.size || 0), 0);
      const selCount = model.selection?.size ?? 0;
      const selBytes = selCount > 0
        ? entries.filter(e => model.selection.has(e.path)).reduce((s, f) => s + Math.max(0, f.size || 0), 0)
        : 0;

      let sx = 1;
      if (selCount > 0) {
        sx += buffer.drawText(sx, stY, `${selCount}`, stHi, width - sx);
        sx += buffer.drawText(sx, stY, ' Selected (', stStyle, width - sx);
        sx += buffer.drawText(sx, stY, formatCompactInteger(selBytes), stHi, width - sx);
        sx += buffer.drawText(sx, stY, ' byte)  ', stStyle, width - sx);
      }
      sx += buffer.drawText(sx, stY, `${files.length}`, stHi, width - sx);
      sx += buffer.drawText(sx, stY, ' File, ', stStyle, width - sx);
      sx += buffer.drawText(sx, stY, `${dirs.length}`, stHi, width - sx);
      sx += buffer.drawText(sx, stY, ' Dir, ', stStyle, width - sx);
      sx += buffer.drawText(sx, stY, formatCompactInteger(totalBytes), stHi, width - sx);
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

  // === BAND 7: BOTTOM CURSOR ITEM FULL INFO & QUICK KEYS BAR (cyan in mdir: whiteBright info, black dividers, tight quick keys) ===
  const infoY = height - 1;
  const infoStyle = { fg: theme.footerFg, bg: theme.footerBg };
  const infoDivStyle = { fg: 'black', bg: theme.footerBg };
  // bold: true on shortcut keys also breaks font ligatures (e.g. `:=` in Cascadia Code) so `=` keeps its black fg
  const quickKeyStyle = { fg: theme.footerHighlight, bg: theme.footerBg, bold: true };
  const quickLabelStyle = { fg: theme.functionKeyLabelFg ?? 'black', bg: theme.footerBg };
  const quickHotkeyStyle = { fg: theme.functionKeyHotkeyFg ?? 'red', bg: theme.footerBg, bold: true };
  buffer.fillRect(0, infoY, width, 1, infoStyle);

  const cur = entries[cursor];
  const quickSegments = [];
  if (!layout.compact && width >= 79) {
    quickSegments.push(
      [box.v, infoDivStyle],
      ['Tab', quickKeyStyle],
      ['=명령줄', quickLabelStyle],
    );
    if (width >= 90) {
      quickSegments.push(
        [box.v, infoDivStyle],
        ['Any+J', quickKeyStyle],
        ['=', quickLabelStyle],
        ['J', quickHotkeyStyle],
        ['ob', quickLabelStyle],
      );
    }
    if (width >= 103) {
      quickSegments.push(
        [box.v, infoDivStyle],
        ['Any+O', quickKeyStyle],
        ['=', quickLabelStyle],
        ['O', quickHotkeyStyle],
        ['ption', quickLabelStyle],
      );
    }
  }
  const quickRightW = quickSegments.reduce((sum, [text]) => sum + stringWidth(text), 0);
  const infoBudget = Math.max(8, width - quickRightW);

  if (cur) {
    if (cur.kind === 'drive') {
      buffer.drawText(0, infoY, formatDriveFooterDetail(cur, Math.max(1, infoBudget)), infoStyle, infoBudget);
    } else {
      const rawSizeStr = cur.kind === 'parent'
        ? '<UP-DIR>'
        : cur.kind === 'directory'
        ? '<SUBDIR>'
        : cur.kind === 'symlink'
        ? (cur.error ? '<SYMLINK!>' : cur.linkTargetKind === 'directory' ? '<DIR-LINK>' : '<SYMLINK>')
        : formatCompactInteger(cur.size);
      const sizeStr = rawSizeStr.padStart(13);
      const dateStr = formatMdirDate(cur.mtimeMs);
      const timeStr = formatMdirTime(cur.mtimeMs);
      const attrStr = formatAttr(cur);
      const linkArrow = ascii ? '>' : '→';
      const nameOrLink = (cur.kind === 'symlink' && cur.linkTarget) ? `${linkArrow} ${cur.linkTarget}` : cur.name;
      let ix = 0;
      ix += buffer.drawText(ix, infoY, sizeStr, infoStyle, infoBudget - ix);
      if (ix < infoBudget) ix += buffer.drawText(ix, infoY, box.v, infoDivStyle, infoBudget - ix);
      if (ix < infoBudget) ix += buffer.drawText(ix, infoY, `${dateStr} ${timeStr}`, infoStyle, infoBudget - ix);
      if (ix < infoBudget) ix += buffer.drawText(ix, infoY, box.v, infoDivStyle, infoBudget - ix);
      if (ix < infoBudget) ix += buffer.drawText(ix, infoY, attrStr, infoStyle, infoBudget - ix);
      if (ix < infoBudget) ix += buffer.drawText(ix, infoY, box.v, infoDivStyle, infoBudget - ix);
      if (ix < infoBudget) {
        buffer.drawText(ix, infoY, fitText(nameOrLink, Math.max(1, infoBudget - ix)).text, infoStyle, Math.max(1, infoBudget - ix));
      }
    }
  }

  if (quickSegments.length > 0) {
    let qx = width - quickRightW;
    for (const [text, style] of quickSegments) {
      if (qx >= width) break;
      qx += buffer.drawText(qx, infoY, text, style, width - qx);
    }
  }

  return cursorPos;
}
