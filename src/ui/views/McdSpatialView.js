import stringWidth from 'string-width';
import { fitMiddle, fitText } from '../layout.js';
import { getBoxChars } from '../../renderer/ansi.js';
import { charCellWidth } from '../../renderer/screen-buffer.js';

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function isWordBoundary(prevSeg, currSeg) {
  // Strong delimiter breaks (after delimiter, or before opening bracket).
  if (prevSeg === ' ' || prevSeg === '-' || prevSeg === '_' || prevSeg === '.' || prevSeg === '/' || prevSeg === '\\') {
    return true;
  }
  if (currSeg === '(' || currSeg === '[') return true;
  // camelCase / PascalCase boundary: lowercase or digit followed by uppercase ASCII.
  if (/[a-z0-9]/.test(prevSeg) && /[A-Z]/.test(currSeg)) return true;
  // Boundary between acronym and Word (e.g. "XMLParser" -> break before "Parser" checked via caller if needed).
  return false;
}

/**
 * Wrap a directory label into at most `maxLines` lines respecting 2-cell wide chars.
 * Prefers meaningful boundaries (spaces, '-', '_', '.', '(', camelCase/PascalCase),
 * avoids leaving tiny orphan prefixes, and ellipsizes only the final line if needed.
 */
export function wrapLabelLines(text, maxWidth, maxLines = 1, continuationIndent = 0) {
  const budget = Math.max(1, Math.floor(maxWidth));
  const limit = Math.max(1, Math.floor(maxLines));
  const indent = Math.max(0, Math.min(budget - 1, Math.floor(continuationIndent)));
  const source = String(text ?? '');
  if (!source) return [''];
  if (limit === 1 || stringWidth(source) <= budget) {
    return [fitText(source, budget).text];
  }

  const tokens = [];
  for (const { segment } of graphemes.segment(source)) {
    const w = charCellWidth(segment);
    if (w > 0) tokens.push({ segment, w });
  }

  const lines = [];
  let start = 0;
  while (start < tokens.length && lines.length < limit) {
    const lineBudget = lines.length > 0 ? Math.max(1, budget - indent) : budget;
    const minBreakFill = Math.max(3, Math.floor(lineBudget * 0.35));
    if (lines.length === limit - 1) {
      const rest = tokens.slice(start).map(t => t.segment).join('');
      lines.push(fitText(rest, lineBudget).text);
      break;
    }

    let used = 0;
    let end = start;
    let strongBreak = -1;
    let softBreak = -1;
    let anyBreak = -1;
    while (end < tokens.length) {
      const tk = tokens[end];
      if (used + tk.w > lineBudget) break;
      used += tk.w;
      end++;
      if (end < tokens.length && used >= minBreakFill) {
        const prev = tokens[end - 1].segment;
        const curr = tokens[end].segment;
        if (prev === ' ' || prev === '-' || prev === '_' || prev === '.' || prev === '/' || prev === '\\'
          || curr === '(' || curr === '[') {
          strongBreak = end;
        } else if (isWordBoundary(prev, curr)) {
          softBreak = end;
        }
      } else if (end < tokens.length && isWordBoundary(tokens[end - 1].segment, tokens[end].segment)) {
        anyBreak = end;
      }
    }

    if (end >= tokens.length) {
      lines.push(tokens.slice(start, end).map(t => t.segment).join(''));
      break;
    }
    if (end === start) {
      lines.push(tokens[start].segment);
      start++;
      continue;
    }

    // Also allow breaking on the exact edge if token[end] starts a new word (e.g. camelCase right at budget).
    if (end < tokens.length && end > start) {
      const prev = tokens[end - 1].segment;
      const curr = tokens[end].segment;
      if (used >= minBreakFill && isWordBoundary(prev, curr)) {
        if (prev === ' ' || prev === '-' || prev === '_' || prev === '.' || curr === '(' || curr === '[') {
          strongBreak = end;
        } else {
          softBreak = end;
        }
      }
    }

    const cut = strongBreak > start
      ? strongBreak
      : (softBreak > start ? softBreak : (anyBreak > start && used > 4 ? anyBreak : end));
    const slice = tokens.slice(start, cut).map(t => t.segment).join('');
    lines.push(slice.trimEnd() || slice);
    start = cut;
    while (start < tokens.length && tokens[start].segment === ' ') start++;
  }

  return lines.length ? lines : [''];
}

/**
 * Render MCD Stage 1 (NCD/MCD 2D Fixed Spatial Map) or Stage 2 (Miller Columns) into ScreenBuffer.
 */
export function renderMcdView(buffer, state, theme, { ascii = false, noColor = false } = {}) {
  const { width, height } = buffer;
  const compact = width < 50 || height < 15;
  const box = getBoxChars('single', ascii);

  const bgStyle = { fg: theme.mcdDir, bg: theme.mcdBg };
  buffer.fillRect(0, 0, width, height, bgStyle);

  // Header bar (row 0): centered "MdirNEO Change Directory" with black text and red M / C / D initials
  const activePath = state.stage === 'miller'
    ? state.miller?.selectedPath ?? ''
    : state.rows[state.cursor]?.node.path ?? state.rootPath ?? '';
  const mcdHeadBg = state.scheme === 'sftp' ? theme.headerSftpBg : (theme.mcdHeaderBg ?? theme.headerBg);
  const mcdHeadFg = state.scheme === 'sftp' ? theme.headerSftpFg : (theme.mcdHeaderFg ?? theme.headerFg);
  const mcdHeadHi = state.scheme === 'sftp' ? theme.headerSftpFg : (theme.mcdHeaderHighlight ?? theme.headerHighlight);
  const headerStyle = { fg: mcdHeadFg, bg: mcdHeadBg, bold: false };
  const headerHiStyle = { fg: mcdHeadHi, bg: mcdHeadBg, bold: false };
  buffer.fillRect(0, 0, width, 1, headerStyle);
  const titleSegments = [
    ['M', headerHiStyle],
    ['dirNEO ', headerStyle],
    ['C', headerHiStyle],
    ['hange ', headerStyle],
    ['D', headerHiStyle],
    ['irectory', headerStyle],
  ];
  const titleLen = titleSegments.reduce((sum, [text]) => sum + text.length, 0);
  let hx = Math.max(0, Math.floor((width - titleLen) / 2));
  for (const [text, style] of titleSegments) {
    if (hx >= width) break;
    hx += buffer.drawText(hx, 0, text, style, width - hx);
  }
  const hiddenLabel = state.showHidden ? '+숨김' : '-숨김';
  const badgeW = stringWidth(hiddenLabel);
  const badgeX = width - badgeW;
  if (badgeX > hx) {
    const hiddenBadgeStyle = {
      fg: theme.hidden ?? 'blackBright',
      bg: mcdHeadBg,
      bold: false,
    };
    buffer.drawText(badgeX, 0, hiddenLabel, hiddenBadgeStyle, badgeW);
  }

  const footerRows = compact ? 1 : 2;
  const bodyTop = 1;
  const bodyHeight = Math.max(1, height - 1 - footerRows);

  if (state.scanning) {
    const msg = ` 디렉터리 지도 스캔 중... (${state.scanCount ?? 0}개 폴더)  Esc 취소 `;
    buffer.drawText(Math.max(0, Math.floor((width - msg.length) / 2)), bodyTop + Math.floor(bodyHeight / 2), msg, {
      fg: theme.mcdStatus, bg: theme.mcdBg, bold: true,
    }, width);
  } else if (state.stage === 'miller' && state.miller) {
    renderMillerColumns(buffer, state.miller, theme, { top: bodyTop, height: bodyHeight, width, ascii, box, noColor });
  } else if (width < 50) {
    renderCompactVerticalMap(buffer, state, theme, { top: bodyTop, height: bodyHeight, width, noColor });
  } else {
    renderNcdSpatialMap(buffer, state, theme, { top: bodyTop, height: bodyHeight, width, ascii, box, noColor });
  }

  // Footer row 1: current path / deep-path hint / jump search (matches MdirIII MCD blue bg + white text)
  const statusY = height - footerRows;
  const statusStyle = { fg: theme.mcdDir, bg: theme.mcdBg };
  buffer.fillRect(0, statusY, width, 1, statusStyle);
  const searchInfo = state.searchBuffer ? ` [검색: ${state.searchBuffer}] ` : '';
  const searchWidth = searchInfo ? stringWidth(searchInfo) : 0;
  const curRowNode = state.stage === 'map' ? state.rows[state.cursor]?.node : null;
  const ellipsisHint = curRowNode?.kind === 'ellipsis'
    ? ` (하위 ${curRowNode.totalChildren ?? '?'}개 폴더 · Enter/→ 트리에 펼치기)`
    : '';
  const deepHint = !ellipsisHint && state.stage === 'map' && state.deepSourcePath
    ? ` (깊은 경로: ${fitMiddle(state.deepSourcePath, Math.max(10, width - 35)).text} · → 칼럼)`
    : '';
  const sizeInfo = state.dirSizeText ? ` · ${state.dirSizeText}` : '';
  const statusNote = state.statusMessage ? ` · ${state.statusMessage}` : '';
  const suffixInfo = `${sizeInfo}${ellipsisHint}${deepHint}${statusNote}`;
  const pathBudget = Math.max(10, width - searchWidth - stringWidth(suffixInfo) - 2);
  const statusLine = ` ${fitMiddle(activePath, pathBudget).text}${suffixInfo}`;
  buffer.drawText(0, statusY, statusLine, statusStyle, Math.max(0, width - searchWidth));
  if (searchInfo) {
    // original/BLACK.COL offset 96 (0x5f): whiteBright on magenta quick search badge
    const searchStyle = theme.name === 'mdir'
      ? { fg: 'whiteBright', bg: 'magenta', bold: true }
      : { fg: theme.quickSearchFg, bg: theme.quickSearchBg, bold: true };
    buffer.drawText(Math.max(0, width - searchWidth), statusY, searchInfo, searchStyle, searchWidth);
  }

  // Footer row 2: MDIR III function key bar (same slot/divider structure as MainScreenView, keeping MCD footer colors)
  if (!compact) {
    const hintY = height - 1;
    const fBg = theme.mcdFooterBg ?? theme.footerBg;
    const fFg = theme.mcdFooterFg ?? theme.footerFg;
    const fKeyFg = theme.mcdFooterKeyFg ?? theme.footerHighlight;
    const hintStyle = { fg: fFg, bg: fBg };
    const keyStyle = { fg: fKeyFg, bg: fBg, bold: true };
    const divStyle = { fg: fFg, bg: fBg };
    buffer.fillRect(0, hintY, width, 1, hintStyle);

    const visibleKeys = selectMcdFunctionKeys(width);
    const count = visibleKeys.length;
    if (count > 0) {
      const slotW = Math.floor(width / count);
      for (let i = 0; i < count; i++) {
        const [num, label] = visibleKeys[i];
        const x = i * slotW;
        const numText = i === 0 ? `F${num}` : String(num);
        const nw = buffer.drawText(x, hintY, numText, keyStyle, slotW);
        const labelBudget = Math.max(0, slotW - nw - (i < count - 1 ? 1 : 0));
        buffer.drawText(x + nw, hintY, fitText(label, labelBudget).text, hintStyle, labelBudget);
        if (i < count - 1 && x + slotW - 1 < width) {
          buffer.setCell(x + slotW - 1, hintY, box.v, 1, divStyle);
        }
      }
    }
  }
}

const MCD_FKEYS = Object.freeze([
  [1, '도움'], [2, '이름'], [3, '크기'], [4, '열닫'],
  [5, '복사'], [6, '이동'], [7, '생성'], [8, '삭제'],
  [9, '메뉴'], [10, '취소'], [11, '북마크'], [12, '종료'],
]);

// Priority order in which MCD function keys are hidden when terminal width narrows:
// F1 first, then F12 -> F11 -> F10 -> F9, then F3 -> F4, then remaining from the back (F8 -> F5).
const MCD_FKEY_DROP_ORDER = Object.freeze([1, 12, 11, 10, 9, 3, 4, 8, 7, 6, 5]);
const MCD_FKEY_MIN_SLOT_W = 8;

export function selectMcdFunctionKeys(width) {
  const maxVisible = Math.max(1, Math.min(MCD_FKEYS.length, Math.floor(width / MCD_FKEY_MIN_SLOT_W)));
  const dropCount = MCD_FKEYS.length - maxVisible;
  const hidden = new Set(MCD_FKEY_DROP_ORDER.slice(0, dropCount));
  return MCD_FKEYS.filter(([num]) => !hidden.has(num));
}

const ncdLayoutCache = new WeakMap();

/**
 * Find first index i in `list` where `getY(list[i]) >= targetY`.
 */
function lowerBoundY(list, targetY, getY) {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (getY(list[mid]) < targetY) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Compute (and memoize) authentic NCD/MCD 2D column-by-depth layout:
 * - Each depth occupies a fixed horizontal column.
 * - A parent shares the exact same row (y) as its first child.
 * - Leaf nodes each occupy a new row.
 */
export function buildNcdLayout(rows, width, maxDepth = 3) {
  const cached = ncdLayoutCache.get(rows);
  if (cached && cached.width === width && cached.maxDepth === maxDepth) {
    return cached;
  }

  const childrenOf = new Map();
  let actualMaxDepth = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.depth > actualMaxDepth) actualMaxDepth = row.depth;
    if (row.parentIndex >= 0) {
      let list = childrenOf.get(row.parentIndex);
      if (!list) {
        list = [];
        childrenOf.set(row.parentIndex, list);
      }
      list.push(i);
    }
  }

  const depthCount = Math.max(1, actualMaxDepth);
  // 2-cell connector right after parent column end: '<parent>┬─<child>'
  const gapW = 2;
  const rootName = rows[0]?.node?.name ?? '';
  const rootColW = Math.max(3, Math.min(10, stringWidth(rootName)));
  // Measure per-depth widths using p90 + caps so a single UUID/hash folder never bloats a column,
  // while keeping normal folder names readable (preferring 2-line width only when space is tight).
  // Deep chains beyond maxDepth (4, 5, 6...) are all laid out and scrolled horizontally when wider than the viewport.
  const minColW = 16;
  const twoLineMinW = 18;
  const maxInnerCap = 26;
  const maxLeafCap = 36;
  const preWidths = rows._precomputed?.widthsP90;
  const primaryDepths = Math.min(depthCount, Math.max(1, maxDepth));
  const avail = Math.max(depthCount * minColW, width - 2 - rootColW - gapW * depthCount);
  const repWidth = new Array(depthCount + 1).fill(minColW);
  const desired = new Array(depthCount + 1).fill(minColW);

  if (preWidths && preWidths.length > depthCount) {
    // Fast path: reuse precomputed p90 widths from split render cache without scanning/sorting rows.
    for (let d = 1; d <= depthCount; d++) {
      const cap = d === depthCount ? maxLeafCap : (d > primaryDepths ? 18 : maxInnerCap);
      repWidth[d] = Math.max(minColW, Math.min(cap, preWidths[d] ?? minColW));
      const compactTarget = Math.min(repWidth[d], Math.max(twoLineMinW, Math.ceil(repWidth[d] / 2)));
      desired[d] = Math.max(minColW, Math.min(cap, compactTarget));
    }
  } else {
    const widthsByDepth = Array.from({ length: depthCount + 1 }, () => []);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const d = row.depth;
      if (d < 1 || d > depthCount) continue;
      const rawName = row.node.kind === 'ellipsis'
        ? row.node.name
        : row.node.name + (row.hasHiddenDeeper ? '›' : '');
      const w = !/[^\x20-\x7e]/.test(rawName) ? rawName.length : stringWidth(rawName);
      widthsByDepth[d].push(w);
    }

    for (let d = 1; d <= depthCount; d++) {
      const list = widthsByDepth[d];
      if (!list.length) {
        repWidth[d] = minColW;
        desired[d] = minColW;
        continue;
      }
      list.sort((a, b) => a - b);
      const p90 = list.length >= 5
        ? list[Math.min(list.length - 1, Math.floor((list.length - 1) * 0.9))]
        : list[list.length - 1];
      const cap = d === depthCount ? maxLeafCap : (d > primaryDepths ? 18 : maxInnerCap);
      repWidth[d] = Math.max(minColW, Math.min(cap, p90));
      const compactTarget = Math.min(repWidth[d], Math.max(twoLineMinW, Math.ceil(repWidth[d] / 2)));
      desired[d] = Math.max(minColW, Math.min(cap, compactTarget));
    }
  }

  // Water-filling allocation: assign exact desired width to levels under fair share,
  // redistributing surplus width to wider levels.
  const allocated = new Array(depthCount + 1).fill(minColW);
  const order = [];
  for (let d = 1; d <= depthCount; d++) order.push(d);
  order.sort((a, b) => desired[a] - desired[b]);

  let remaining = avail;
  let leftCount = depthCount;
  for (const d of order) {
    const fair = Math.max(minColW, Math.floor(remaining / leftCount));
    allocated[d] = desired[d] <= fair ? desired[d] : fair;
    remaining -= allocated[d];
    leftCount--;
  }
  // When spare width exists, gently unfold columns up to their capped p90 width (deepest-first) for readability.
  if (remaining > 0) {
    const byDepthDesc = [];
    for (let d = depthCount; d >= 1; d--) byDepthDesc.push(d);
    for (const d of byDepthDesc) {
      if (remaining <= 0) break;
      const room = repWidth[d] - allocated[d];
      if (room > 0) {
        const give = Math.min(room, remaining);
        allocated[d] += give;
        remaining -= give;
      }
    }
  }

  const colX = [1];
  const colW = [rootColW];
  for (let d = 1; d <= depthCount; d++) {
    colX.push(colX[d - 1] + colW[d - 1] + gapW);
    colW.push(allocated[d]);
  }
  const totalWidth = colX[depthCount] + colW[depthCount] + 1;

  const nodeY = new Int32Array(rows.length);
  nodeY.fill(-1);
  const parentLastY = new Int32Array(rows.length);
  parentLastY.fill(-1);
  let nextY = 0;

  // Allow long directory names (exceeding their column width) to take 2 rows even on leaf nodes.
  const minNodeHeight = idx => {
    const row = rows[idx];
    if (row.node.kind === 'ellipsis') return 1;
    const d = row.depth;
    if (d > depthCount) return 1;
    const rawName = row.node.name + (row.hasHiddenDeeper ? '›' : '');
    const cw = colW[d];
    if (rawName.length * 2 <= cw) return 1;
    if (!/[^\x20-\x7e]/.test(rawName) && rawName.length <= cw) return 1;
    return stringWidth(rawName) > cw ? 2 : 1;
  };

  // Iterative post-order DFS so deeply nested / huge trees never risk stack overflow.
  const roots = [];
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].parentIndex < 0) roots.push(i);
  }
  const stack = [];
  for (let i = roots.length - 1; i >= 0; i--) {
    stack.push({ idx: roots[i], entered: false });
  }
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    const children = childrenOf.get(frame.idx);
    if (!children || children.length === 0) {
      stack.pop();
      const y = nextY;
      nextY += minNodeHeight(frame.idx);
      nodeY[frame.idx] = y;
      parentLastY[frame.idx] = y;
      continue;
    }
    if (!frame.entered) {
      frame.entered = true;
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push({ idx: children[i], entered: false });
      }
      continue;
    }
    stack.pop();
    const firstY = nodeY[children[0]];
    const needed = minNodeHeight(frame.idx);
    if (nextY - firstY < needed) nextY = firstY + needed;
    nodeY[frame.idx] = firstY;
    parentLastY[frame.idx] = nodeY[children[children.length - 1]];
  }

  // Group nodes by depth (already in ascending y order because DFS visits children in order).
  const colRows = Array.from({ length: depthCount + 1 }, () => []);
  const parentRowsByDepth = Array.from({ length: depthCount }, () => []);
  for (let i = 0; i < rows.length; i++) {
    const d = rows[i].depth;
    if (d > depthCount || nodeY[i] < 0) continue;
    colRows[d].push(i);
    if (d < depthCount && childrenOf.has(i)) {
      parentRowsByDepth[d].push(i);
    }
  }

  // Precompute max spare lines below each node (0 means unbounded at bottom of column).
  const availableLines = new Int32Array(rows.length);
  availableLines.fill(1);
  for (let d = 0; d <= depthCount; d++) {
    const list = colRows[d];
    for (let k = 0; k < list.length; k++) {
      const idx = list[k];
      availableLines[idx] = k + 1 < list.length
        ? Math.max(1, nodeY[list[k + 1]] - nodeY[idx])
        : 0;
    }
  }

  const layout = {
    width,
    maxDepth,
    childrenOf,
    nodeY,
    parentLastY,
    colRows,
    parentRowsByDepth,
    availableLines,
    wrapCache: new Map(),
    totalRows: Math.max(1, nextY),
    totalWidth,
    colX,
    colW,
    depthCount,
    gapW,
  };
  ncdLayoutCache.set(rows, layout);
  return layout;
}

function getWrappedLines(layout, rawName, colW, maxLines) {
  const contIndent = colW > 1 ? 1 : 0;
  const key = `${colW}\0${maxLines}\0${contIndent}\0${rawName}`;
  let lines = layout.wrapCache.get(key);
  if (!lines) {
    lines = wrapLabelLines(rawName, colW, maxLines, contIndent);
    if (layout.wrapCache.size > 4000) layout.wrapCache.clear();
    layout.wrapCache.set(key, lines);
  }
  return lines;
}

function getMcdDepthFg(theme, depth) {
  if (depth <= 0) return theme.mcdDir;
  const palette = [
    theme.mcdDepth1,
    theme.mcdDepth2,
    theme.mcdDepth3,
    theme.mcdDepth4,
    theme.mcdDepth5,
  ].filter(Boolean);
  if (!palette.length) return theme.mcdDir;
  return palette[(depth - 1) % palette.length];
}

/**
 * Decide whether moving vertically from `oldY` to `newY` can jump directly
 * (both positions fit in one screen) or should animate intermediate scroll frames.
 */
export function computeMcdScrollPlan(oldY, newY, currentTop, viewportHeight, totalRows) {
  const height = Math.max(1, viewportHeight);
  const maxScroll = Math.max(0, totalRows - height);
  const startTop = Math.max(0, Math.min(currentTop ?? 0, maxScroll));
  const targetTop = newY < startTop
    ? Math.max(0, newY)
    : (newY >= startTop + height ? Math.min(maxScroll, newY - height + 1) : startTop);
  const fitsTogether = Math.abs(newY - oldY) < height;
  if (fitsTogether || startTop === targetTop) {
    return { animate: false, startTop, targetTop, frames: [targetTop] };
  }
  const distance = Math.abs(targetTop - startTop);
  const frameCount = Math.max(12, Math.min(24, Math.ceil(distance / Math.max(1, height * 0.25))));
  const frames = [];
  for (let i = 1; i <= frameCount; i++) {
    const t = i / frameCount;
    // Ease-out cubic so motion starts briskly and settles gently on the destination row.
    const eased = 1 - Math.pow(1 - t, 3);
    frames.push(Math.round(startTop + (targetTop - startTop) * eased));
  }
  frames[frames.length - 1] = targetTop;
  return { animate: true, startTop, targetTop, frames };
}

/**
 * Find the nearest target node for modified (Shift/Ctrl/Alt) Up or Right diagonal
 * movement within the currently visible MCD spatial map viewport.
 */
export function findMcdDiagonalTarget(rows, cursor, layout, {
  scrollTop = 0,
  height = 1,
  scrollX = 0,
  width = 80,
}, direction) {
  if (!rows?.length || cursor < 0 || cursor >= rows.length || !layout) return -1;
  const curRow = rows[cursor];
  const curDepth = curRow.depth;
  const curY = layout.nodeY[cursor];
  if (curY < 0) return -1;

  const viewTop = Math.max(0, scrollTop);
  const viewBottom = viewTop + Math.max(1, height) - 1;
  const viewLeft = Math.max(0, scrollX);
  const viewRight = viewLeft + Math.max(1, width) - 1;
  const getNodeY = idx => layout.nodeY[idx];

  const isColVisible = d => {
    if (d < 0 || d > layout.depthCount) return false;
    const x0 = layout.colX[d];
    const x1 = x0 + layout.colW[d] - 1;
    return x1 >= viewLeft && x0 <= viewRight;
  };

  if (direction === 'up') {
    let bestIdx = -1;
    let bestDy = Infinity;
    let bestDd = Infinity;

    for (let d = curDepth; d <= layout.depthCount; d++) {
      if (!isColVisible(d)) continue;
      const list = layout.colRows[d];
      if (!list?.length) continue;
      const start = lowerBoundY(list, viewTop, getNodeY);
      for (let k = start; k < list.length; k++) {
        const idx = list[k];
        const y = layout.nodeY[idx];
        if (y >= curY || y > viewBottom) break;
        const dy = curY - y;
        const dd = d - curDepth;
        if (dy < bestDy || (dy === bestDy && dd < bestDd)) {
          bestDy = dy;
          bestDd = dd;
          bestIdx = idx;
        }
      }
    }
    return bestIdx;
  }

  if (direction === 'right') {
    let bestIdx = -1;
    let bestDd = Infinity;
    let bestDy = Infinity;

    for (let d = curDepth + 1; d <= layout.depthCount; d++) {
      if (!isColVisible(d)) continue;
      const list = layout.colRows[d];
      if (!list?.length) continue;
      const start = lowerBoundY(list, viewTop, getNodeY);
      for (let k = start; k < list.length; k++) {
        const idx = list[k];
        const y = layout.nodeY[idx];
        if (y > curY || y > viewBottom) break;
        const dd = d - curDepth;
        const dy = curY - y;
        if (dd < bestDd || (dd === bestDd && dy < bestDy)) {
          bestDd = dd;
          bestDy = dy;
          bestIdx = idx;
        }
      }
    }
    return bestIdx;
  }

  return -1;
}

/**
 * Find the target row index for PageUp (`direction < 0`) or PageDown (`direction > 0`)
 * in the MCD spatial map, jumping approximately `pageHeight - 1` rows within the same depth.
 */
export function findMcdPageTarget(rows, cursor, layout, pageHeight, direction) {
  if (!rows?.length || cursor < 0 || cursor >= rows.length || !layout) return cursor;
  const curDepth = rows[cursor].depth;
  const curY = layout.nodeY[cursor];
  const list = layout.colRows[curDepth];
  if (!list?.length || curY < 0) return cursor;

  const step = Math.max(1, Math.floor(pageHeight) - 1);
  const targetY = direction < 0 ? curY - step : curY + step;

  let bestIdx = cursor;
  let bestDist = Infinity;
  for (let k = 0; k < list.length; k++) {
    const idx = list[k];
    const y = layout.nodeY[idx];
    if (direction < 0 && y >= curY) continue;
    if (direction > 0 && y <= curY) continue;
    const dist = Math.abs(y - targetY);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = idx;
    }
  }
  return bestIdx;
}

function renderNcdSpatialMap(buffer, state, theme, { top, height, width, ascii = false, box, noColor }) {
  const { rows, cursor } = state;
  if (!rows?.length) {
    buffer.drawText(2, top + 1, '(표시할 폴더가 없습니다)', { fg: theme.hidden, bg: theme.mcdBg }, width - 4);
    return;
  }

  const layout = buildNcdLayout(rows, width, state.maxDepth ?? 3);
  const cursorRow = rows[cursor];
  const cursorY = layout.nodeY[cursor] >= 0 ? layout.nodeY[cursor] : 0;
  const maxScroll = Math.max(0, layout.totalRows - height);
  const scrollTop = Math.max(0, Math.min(state.scrollTop ?? 0, maxScroll));
  const effectiveTop = state.animatingScroll
    ? scrollTop
    : (cursorY < scrollTop
      ? cursorY
      : (cursorY >= scrollTop + height ? cursorY - height + 1 : scrollTop));
  state.scrollTop = effectiveTop;
  const viewBottom = effectiveTop + height - 1;

  // Horizontal scroll: auto-follow cursor column unless user explicitly panned right past end-of-branch.
  const maxScrollX = Math.max(0, (layout.totalWidth ?? width) - width);
  let scrollX = Math.max(0, Math.min(state.scrollX ?? 0, maxScrollX));
  if (!state.manualScrollX && cursorRow && cursorRow.depth <= layout.depthCount) {
    const cx0 = layout.colX[cursorRow.depth];
    const cx1 = cx0 + layout.colW[cursorRow.depth];
    if (cx0 - scrollX < 1) scrollX = Math.max(0, cx0 - 1);
    else if (cx1 - scrollX > width - 1) scrollX = Math.min(maxScrollX, cx1 - (width - 1));
  }
  state.scrollX = scrollX;

  const setCellClipped = (worldX, screenY, ch, style) => {
    const sx = worldX - scrollX;
    if (sx < 0 || sx >= width) return;
    buffer.setCell(sx, screenY, ch, 1, style);
  };
  const drawHLineClipped = (worldStart, screenY, len, style, ch) => {
    const sx0 = Math.max(0, worldStart - scrollX);
    const sx1 = Math.min(width, worldStart + len - scrollX);
    if (sx1 > sx0) buffer.drawHLine(sx0, screenY, sx1 - sx0, style, ch);
  };

  // Highlight ancestor chain of current cursor continuously from root to active child
  const activeChain = new Set();
  const activeChildOf = new Map();
  for (let idx = cursor; idx >= 0; ) {
    activeChain.add(idx);
    const parent = rows[idx]?.parentIndex ?? -1;
    if (parent >= 0) activeChildOf.set(parent, idx);
    if (idx === 0 || parent < 0) break;
    idx = parent;
  }

  const lineStyle = { fg: theme.mcdTree, bg: theme.mcdBg };
  const activeLineStyle = { fg: theme.mcdStatus, bg: theme.mcdBg, bold: true };
  const getNodeY = idx => layout.nodeY[idx];

  // 1. Draw connecting tree lines using binary search over viewport rows only (O(log N + visible))
  for (let d = 0; d < layout.depthCount; d++) {
    const parents = layout.parentRowsByDepth[d];
    if (!parents.length) continue;

    // Include any parent whose last child reaches effectiveTop.
    let start = lowerBoundY(parents, effectiveTop, getNodeY);
    if (start > 0) {
      while (start > 0 && layout.parentLastY[parents[start - 1]] >= effectiveTop) {
        start--;
      }
    }

    const childDepth = d + 1;
    const connectorX = layout.colX[childDepth] - 2;
    const pStartX = layout.colX[d];

    for (let pi = start; pi < parents.length; pi++) {
      const pIdx = parents[pi];
      const py = layout.nodeY[pIdx];
      if (py > viewBottom) break;

      const children = layout.childrenOf.get(pIdx);
      const firstChildY = py;
      const lastChildY = layout.parentLastY[pIdx];
      if (lastChildY < effectiveTop) continue;

      const isBranchActive = activeChain.has(pIdx);
      const branchStyle = isBranchActive ? activeLineStyle : lineStyle;

      if (py >= effectiveTop && py <= viewBottom && connectorX > pStartX) {
        drawHLineClipped(pStartX, top + (py - effectiveTop), connectorX - pStartX, branchStyle, box.h);
      }

      if (children.length === 1) {
        if (py >= effectiveTop && py <= viewBottom) {
          const screenY = top + (py - effectiveTop);
          const childActive = activeChain.has(children[0]);
          const cs = childActive ? activeLineStyle : lineStyle;
          setCellClipped(connectorX, screenY, box.h, cs);
          setCellClipped(connectorX + 1, screenY, box.h, cs);
        }
        continue;
      }

      const activeChildIdx = activeChildOf.get(pIdx);
      const activeChildY = activeChildIdx !== undefined ? layout.nodeY[activeChildIdx] : -1;

      const vStart = Math.max(firstChildY, effectiveTop);
      const vEnd = Math.min(lastChildY, viewBottom);
      for (let y = vStart; y <= vEnd; y++) {
        const segStyle = (activeChildY >= 0 && y >= firstChildY && y <= activeChildY)
          ? activeLineStyle
          : lineStyle;
        setCellClipped(connectorX, top + (y - effectiveTop), box.v, segStyle);
      }

      // Binary search only the children that fall inside [effectiveTop, viewBottom]
      const cStart = lowerBoundY(children, effectiveTop, getNodeY);
      for (let ci = cStart; ci < children.length; ci++) {
        const cIdx = children[ci];
        const cy = layout.nodeY[cIdx];
        if (cy > viewBottom) break;
        const screenY = top + (cy - effectiveTop);
        const glyph = ci === 0 ? box.tt : (ci === children.length - 1 ? box.bl : box.lt);
        const isChildActive = activeChain.has(cIdx);
        const trunkStyle = (activeChildY >= 0 && cy >= firstChildY && cy <= activeChildY)
          ? activeLineStyle
          : lineStyle;
        const armStyle = isChildActive ? activeLineStyle : lineStyle;
        setCellClipped(connectorX, screenY, glyph, trunkStyle);
        setCellClipped(connectorX + 1, screenY, box.h, armStyle);
      }
    }
  }

  // 2. Draw only visible folder labels per depth column (including one preceding node that may wrap down)
  for (let d = 0; d <= layout.depthCount; d++) {
    const list = layout.colRows[d];
    if (!list.length) continue;
    const x = layout.colX[d];
    const colW = layout.colW[d];
    const sx = x - scrollX;
    if (sx + colW <= 0 || sx >= width) continue;

    let start = lowerBoundY(list, effectiveTop, getNodeY);
    if (start > 0) start--;

    for (let liIdx = start; liIdx < list.length; liIdx++) {
      const i = list[liIdx];
      const y = layout.nodeY[i];
      if (y > viewBottom) break;

      const row = rows[i];
      const isCursor = i === cursor;
      const isEllipsis = row.node.kind === 'ellipsis';
      const isAncestor = !isCursor && activeChain.has(i);
      const hasChildren = layout.childrenOf.has(i);
      const suffix = !isEllipsis && row.hasHiddenDeeper ? '›' : '';
      const rawName = row.node.name + suffix;
      const rawMax = layout.availableLines[i];
      const maxLines = isEllipsis ? 1 : (rawMax === 0 ? Math.max(1, viewBottom - y + 1) : rawMax);
      const lines = getWrappedLines(layout, rawName, colW, maxLines);
      if (y + lines.length - 1 < effectiveTop) continue;

      for (let li = 0; li < lines.length; li++) {
        const docY = y + li;
        if (docY < effectiveTop || docY > viewBottom) continue;
        const screenY = top + (docY - effectiveTop);
        const lineText = lines[li];
        const indent = li > 0 && colW > 1 ? 1 : 0;
        const drawX = sx + indent;
        const drawW = Math.max(1, colW - indent);

        if (isCursor) {
          const curStyle = {
            fg: theme.mcdCurrentFg,
            bg: theme.mcdCurrentBg,
            bold: true,
            // Avoid double-flipping fg/bg in color mode; rely on inverse only under NO_COLOR.
            inverse: Boolean(noColor),
          };
          buffer.fillRect(sx, screenY, colW, 1, curStyle);
          buffer.drawText(drawX, screenY, lineText, curStyle, drawW);
        } else {
          const fg = isEllipsis
            ? theme.mcdStatus
            : (isAncestor ? theme.mcdStatus : getMcdDepthFg(theme, row.depth));
          const style = {
            fg,
            bg: theme.mcdBg,
            bold: isEllipsis || isAncestor || (fg !== 'black' && fg !== 'white'),
          };
          if (indent > 0) {
            buffer.fillRect(sx, screenY, indent, 1, { fg: theme.mcdDir, bg: theme.mcdBg });
          }
          const used = buffer.drawText(drawX, screenY, lineText, style, drawW);
          // On the first row only, keep the outgoing horizontal bridge touching the parent label.
          if ((li > 0 || !hasChildren) && indent + used < colW) {
            buffer.fillRect(drawX + used, screenY, colW - indent - used, 1, { fg: theme.mcdDir, bg: theme.mcdBg });
          }
        }
      }
    }
  }
}

function renderCompactVerticalMap(buffer, state, theme, { top, height, width, noColor }) {
  const { rows, cursor } = state;
  if (!rows?.length) {
    buffer.drawText(2, top + 1, '(표시할 폴더가 없습니다)', { fg: theme.hidden, bg: theme.mcdBg }, width - 4);
    return;
  }

  const scrollTop = Math.max(0, Math.min(state.scrollTop ?? 0, Math.max(0, rows.length - height)));
  const effectiveTop = cursor < scrollTop ? cursor : (cursor >= scrollTop + height ? cursor - height + 1 : scrollTop);
  state.scrollTop = effectiveTop;

  for (let i = 0; i < height; i++) {
    const idx = effectiveTop + i;
    if (idx >= rows.length) break;
    const row = rows[idx];
    const y = top + i;
    const isCursor = idx === cursor;

    const lineBg = isCursor ? theme.mcdCurrentBg : theme.mcdBg;
    const prefixStyle = { fg: isCursor ? theme.mcdCurrentFg : theme.mcdTree, bg: lineBg };
    const nameStyle = {
      fg: isCursor ? theme.mcdCurrentFg : (row.depth <= 0 ? theme.mcdStatus : getMcdDepthFg(theme, row.depth)),
      bg: lineBg,
      bold: true,
      inverse: isCursor && Boolean(noColor),
    };

    if (isCursor) buffer.fillRect(0, y, width, 1, { fg: theme.mcdCurrentFg, bg: lineBg, inverse: Boolean(noColor) });

    const suffix = row.hasHiddenDeeper ? ' ›' : '';
    const prefixUsed = buffer.drawText(1, y, row.prefix, prefixStyle, width - 2);
    const nameBudget = Math.max(1, width - 2 - prefixUsed);
    const label = fitText(row.node.name + suffix, nameBudget).text;
    buffer.drawText(1 + prefixUsed, y, label, nameStyle, nameBudget);
  }
}

function renderMillerColumns(buffer, miller, theme, { top, height, width, box, noColor }) {
  const cols = miller.columns;
  const maxVisible = width < 60 ? 2 : width < 100 ? 3 : 4;
  const visibleCount = Math.min(Math.max(2, maxVisible), Math.max(1, cols.length));
  const startCol = Math.max(0, cols.length - visibleCount);
  const shown = cols.slice(startCol);
  const colWidth = Math.max(10, Math.floor((width - (shown.length - 1)) / shown.length));

  for (let c = 0; c < shown.length; c++) {
    const col = shown[c];
    const isActive = startCol + c === cols.length - 1;
    const x = c * (colWidth + 1);
    const w = c === shown.length - 1 ? width - x : colWidth;

    // Column header
    const colHeadStyle = isActive
      ? { fg: theme.mcdStatus, bg: theme.mcdBg, bold: true, underline: true }
      : { fg: theme.mcdTree, bg: theme.mcdBg, underline: true };
    buffer.drawText(x + 1, top, fitText(col.title, w - 2).text, colHeadStyle, w - 2);

    const listHeight = Math.max(1, height - 1);
    const scroll = Math.max(0, col.cursor - Math.floor(listHeight / 2));

    if (!col.entries.length) {
      buffer.drawText(x + 1, top + 1, '(하위 폴더 없음)', { fg: theme.hidden, bg: theme.mcdBg }, w - 2);
    } else {
      for (let r = 0; r < listHeight; r++) {
        const idx = scroll + r;
        if (idx >= col.entries.length) break;
        const item = col.entries[idx];
        const y = top + 1 + r;
        const isSel = idx === col.cursor;
        const style = isSel
          ? (isActive
            ? { fg: theme.mcdCurrentFg, bg: theme.mcdCurrentBg, bold: true, inverse: Boolean(noColor) }
            : { fg: theme.mcdStatus, bg: theme.mcdBg, bold: true })
          : { fg: theme.mcdDir, bg: theme.mcdBg };
        if (isSel && isActive) buffer.fillRect(x, y, w, 1, style);
        buffer.drawText(x + 1, y, fitText(item.name + '/', w - 2).text, style, w - 2);
      }
    }

    if (c < shown.length - 1) {
      buffer.drawVLine(x + w, top, height, { fg: theme.mcdTree, bg: theme.mcdBg }, box.v);
    }
  }
}
