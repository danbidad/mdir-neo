import stringWidth from 'string-width';

const graphemes = new Intl.Segmenter(undefined, {granularity: 'grapheme'});
const ellipsis = '…';

export function displayWidth(text) {
  return stringWidth(text);
}

function takeCells(segments, budget, fromEnd = false) {
  let text = '';
  let width = 0;
  for (const segment of segments) {
    const cells = displayWidth(segment);
    if (width + cells > budget) break;
    text = fromEnd ? segment + text : text + segment;
    width += cells;
  }
  return {text, width};
}

const segmentsOf = text => Array.from(graphemes.segment(text), ({segment}) => segment);
const cells = value => Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
const emptyText = () => ({text: '', width: 0});

export function layoutLineViewport(line, width, { cursorCol = 0, scrollCells = null, selStart = null, selEnd = null } = {}) {
  const budget = cells(width);
  if (budget === 0) return { text: '', startCell: 0, cursorCell: 0, cursorX: 0, selection: null };

  const segments = [];
  let totalCells = 0;
  for (const { index, segment } of graphemes.segment(String(line ?? ''))) {
    const segmentCells = Math.max(0, Math.min(2, displayWidth(segment)));
    segments.push({
      start: index,
      end: index + segment.length,
      text: segment,
      cells: segmentCells,
      cellStart: totalCells,
      cellEnd: totalCells + segmentCells,
    });
    totalCells += segmentCells;
  }

  function colToCell(col) {
    if (col <= 0) return 0;
    for (const segment of segments) {
      if (col < segment.end) return segment.cellStart;
    }
    return totalCells;
  }

  const cursorCell = colToCell(cursorCol);
  const margin = budget >= 4 ? 2 : budget >= 2 ? 1 : 0;
  const startCell = scrollCells == null
    ? Math.max(0, cursorCell - (budget - margin))
    : Math.max(0, Math.floor(scrollCells));
  const endCell = startCell + budget;
  const cursorX = Math.max(0, Math.min(budget - 1, cursorCell - startCell));

  let text = '';
  for (const segment of segments) {
    if (segment.cellEnd <= startCell) continue;
    if (segment.cellStart < startCell) {
      text += ' ';
      continue;
    }
    if (segment.cellEnd > endCell) break;
    text += segment.text;
  }

  let selection = null;
  if (selStart != null && selEnd != null && selEnd > selStart) {
    for (const segment of segments) {
      if (segment.start >= selEnd) break;
      if (segment.end <= selStart || segment.cellStart < startCell || segment.cellEnd > endCell) continue;
      selection ??= { x: segment.cellStart - startCell, text: '', width: 0 };
      selection.text += segment.text;
      selection.width += segment.cells;
    }
  }

  return { text, startCell, cursorCell, cursorX, selection };
}

export function fitText(text, width) {
  const budget = cells(width);
  if (!budget) return emptyText();
  const actual = displayWidth(text);
  if (actual <= budget) return {text, width: actual};
  const head = takeCells(segmentsOf(text), budget - 1);
  return {text: head.text + ellipsis, width: head.width + 1};
}

export function fitMiddle(text, width, {preserveExt = false} = {}) {
  const budget = cells(width);
  if (!budget) return emptyText();
  const actual = displayWidth(text);
  if (actual <= budget) return {text, width: actual};
  if (preserveExt) {
    const dot = text.lastIndexOf('.');
    if (dot > 0 && dot < text.length - 1) {
      const extension = text.slice(dot);
      const extensionWidth = displayWidth(extension);
      if (extensionWidth < budget) {
        const head = takeCells(segmentsOf(text.slice(0, dot)), budget - extensionWidth - 1);
        return {text: head.text + ellipsis + extension, width: head.width + 1 + extensionWidth};
      }
    }
  }

  const segments = segmentsOf(text);
  const head = takeCells(segments, Math.ceil((budget - 1) / 2));
  const tail = takeCells(segments.reverse(), budget - head.width - 1, true);
  return {
    text: head.text + ellipsis + tail.text,
    width: head.width + 1 + tail.width,
  };
}

export function padText(text, width) {
  const budget = cells(width);
  const fitted = fitText(text, budget);
  return fitted.text + ' '.repeat(budget - fitted.width);
}

export function fileGrid(count, width, height, mode = 'auto', {verticalDivider = true, autoRows = height} = {}) {
  count = cells(count);
  width = cells(width);
  const rows = cells(height);
  const gap = Number(verticalDivider);
  if (!width || !rows) return {height: rows, rows, columns: 0, widths: [], capacity: 0, pages: 0, gap};

  const refRows = Math.max(1, cells(autoRows) || rows);
  const automatic = Math.min(Math.ceil(count / refRows), Math.floor((width + gap) / (12 + gap)));
  const requested = Number.isInteger(mode) && mode >= 1 && mode <= 6 ? mode : automatic;
  const columns = Math.max(1, Math.min(6, requested, Math.floor((width + gap) / (1 + gap))));
  const usable = width - gap * (columns - 1);
  const base = Math.floor(usable / columns);
  const widths = Array.from({length: columns}, (_, index) => base + Number(index < usable % columns));
  const capacity = columns * rows;
  return {height: rows, rows, columns, widths, capacity, pages: Math.ceil(count / capacity), gap};
}

export function moveInGrid(key, index, count, grid) {
  if (!count) return 0;
  const {height, widths, capacity} = grid;
  if (key.home) return 0;
  if (key.end) return count - 1;
  if (!capacity) return index;

  const start = pageStart(index, capacity);
  const end = Math.min(count - 1, start + capacity - 1);
  if (key.screenHome) return index !== start ? start : 0;
  if (key.screenEnd) return index !== end ? end : count - 1;
  if (key.screenPageUp) return index !== start ? start : Math.max(0, index - capacity);
  if (key.screenPageDown) return index !== end ? end : Math.min(count - 1, index + capacity);

  const row = index % height;
  if (key.pageDown) return Math.min(count - 1, index + capacity);
  if (key.pageUp) return Math.max(0, index - capacity);
  if (key.upArrow) return Math.max(0, index - 1);
  if (key.downArrow) return Math.min(count - 1, index + 1);
  if (key.leftArrow && index >= height) return index - height;
  if (key.rightArrow && Math.floor(index / height) < Math.floor((count - 1) / height)) {
    return Math.min(count - 1, index + height);
  }
  return index;
}

export function pageStart(selected, pageSize) {
  return pageSize > 0 ? Math.floor(selected / pageSize) * pageSize : 0;
}
