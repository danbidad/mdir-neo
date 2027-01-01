import stringWidth from 'string-width';
import { getBoxChars } from './ansi.js';

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export function normalizeStyle(style = {}, fallback = {}) {
  return {
    fg: style.fg ?? fallback.fg ?? 'white',
    bg: style.bg ?? fallback.bg ?? 'black',
    bold: Boolean(style.bold ?? fallback.bold ?? false),
    inverse: Boolean(style.inverse ?? fallback.inverse ?? false),
    underline: Boolean(style.underline ?? fallback.underline ?? false),
    strikethrough: Boolean(style.strikethrough ?? fallback.strikethrough ?? false),
  };
}

export function cellEquals(a, b) {
  return a.char === b.char
    && a.width === b.width
    && a.fg === b.fg
    && a.bg === b.bg
    && a.bold === b.bold
    && a.inverse === b.inverse
    && a.underline === b.underline
    && a.strikethrough === b.strikethrough;
}

export function charCellWidth(grapheme) {
  if (!grapheme) return 0;
  const code = grapheme.codePointAt(0);
  if (grapheme.length === 1 && code >= 0x20 && code <= 0x7e) return 1;
  const w = stringWidth(grapheme);
  if (w <= 0) return 0;
  return w >= 2 ? 2 : 1;
}

/**
 * 2D terminal cell buffer with strict full-width (2-cell) boundary protection.
 */
export class ScreenBuffer {
  constructor(width, height, defaultStyle = {}) {
    this.width = Math.max(0, Math.floor(width));
    this.height = Math.max(0, Math.floor(height));
    this.defaultStyle = normalizeStyle(defaultStyle);
    this.cells = new Array(this.width * this.height);
    this.clear(this.defaultStyle);
  }

  clear(style = this.defaultStyle) {
    const s = normalizeStyle(style, this.defaultStyle);
    for (let i = 0; i < this.cells.length; i++) {
      this.cells[i] = { char: ' ', width: 1, ...s };
    }
  }

  inBounds(x, y) {
    return x >= 0 && y >= 0 && x < this.width && y < this.height;
  }

  getCell(x, y) {
    if (!this.inBounds(x, y)) return null;
    return this.cells[y * this.width + x];
  }

  #clearToSpace(x, y, styleOverride) {
    if (!this.inBounds(x, y)) return;
    const idx = y * this.width + x;
    const prev = this.cells[idx];
    this.cells[idx] = {
      char: ' ',
      width: 1,
      fg: styleOverride?.fg ?? prev.fg,
      bg: styleOverride?.bg ?? prev.bg,
      bold: styleOverride?.bold ?? prev.bold,
      inverse: styleOverride?.inverse ?? prev.inverse,
      underline: styleOverride?.underline ?? prev.underline,
      strikethrough: styleOverride?.strikethrough ?? prev.strikethrough,
    };
  }

  /**
   * Write a single glyph (1-cell or 2-cell) while keeping wide-char pairs valid.
   */
  setCell(x, y, char, cellWidth, style) {
    if (!this.inBounds(x, y)) return;
    const s = normalizeStyle(style, this.defaultStyle);
    const idx = y * this.width + x;
    const existing = this.cells[idx];

    // If overwriting the trailing half of a wide char, blank its leading half.
    if (existing.width === 0 && x > 0) {
      this.#clearToSpace(x - 1, y);
    }
    // If overwriting the leading half of a wide char, blank its trailing half.
    if (existing.width === 2 && x + 1 < this.width) {
      this.#clearToSpace(x + 1, y);
    }

    if (cellWidth === 2) {
      // Cannot fit a 2-cell glyph at the rightmost column; write a space instead.
      if (x + 1 >= this.width) {
        this.cells[idx] = { char: ' ', width: 1, ...s };
        return;
      }
      const next = this.cells[idx + 1];
      if (next.width === 2 && x + 2 < this.width) {
        this.#clearToSpace(x + 2, y);
      }
      this.cells[idx] = { char, width: 2, ...s };
      this.cells[idx + 1] = { char: '', width: 0, ...s };
      return;
    }

    this.cells[idx] = { char: char || ' ', width: 1, ...s };
  }

  fillRect(x, y, w, h, style, char = ' ') {
    const s = normalizeStyle(style, this.defaultStyle);
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(this.width, Math.floor(x + w));
    const y1 = Math.min(this.height, Math.floor(y + h));
    for (let row = y0; row < y1; row++) {
      for (let col = x0; col < x1; col++) {
        this.setCell(col, row, char, 1, s);
      }
    }
  }

  /**
   * Draw text at (x, y) clipped to maxWidth cells. Returns number of cells written.
   */
  drawText(x, y, text, style, maxWidth = this.width - x) {
    if (y < 0 || y >= this.height || !text) return 0;
    const budget = Math.min(Math.max(0, Math.floor(maxWidth)), this.width - x);
    if (budget <= 0) return 0;
    const s = normalizeStyle(style, this.defaultStyle);

    let col = Math.floor(x);
    let used = 0;
    for (const { segment } of graphemes.segment(String(text))) {
      if (segment === '\n' || segment === '\r') break;
      const w = charCellWidth(segment);
      if (w === 0) continue;
      if (used + w > budget) {
        // If a 2-cell character doesn't fit in the last 1 cell, fill that cell cleanly.
        if (used < budget && col >= 0 && col < this.width) {
          this.setCell(col, y, ' ', 1, s);
          used += 1;
        }
        break;
      }
      if (col >= 0 && col < this.width) {
        this.setCell(col, y, segment, w, s);
      }
      col += w;
      used += w;
    }
    return used;
  }

  drawHLine(x, y, length, style, char = '─') {
    if (y < 0 || y >= this.height || length <= 0) return;
    const s = normalizeStyle(style, this.defaultStyle);
    const x0 = Math.max(0, Math.floor(x));
    const x1 = Math.min(this.width, Math.floor(x + length));
    for (let col = x0; col < x1; col++) {
      this.setCell(col, y, char, 1, s);
    }
  }

  drawVLine(x, y, length, style, char = '│') {
    if (x < 0 || x >= this.width || length <= 0) return;
    const s = normalizeStyle(style, this.defaultStyle);
    const y0 = Math.max(0, Math.floor(y));
    const y1 = Math.min(this.height, Math.floor(y + length));
    for (let row = y0; row < y1; row++) {
      this.setCell(x, row, char, 1, s);
    }
  }

  drawBox({ x, y, width, height }, {
    fillStyle,
    borderStyle,
    boxType = 'single',
    ascii = false,
    title = '',
    titleStyle,
    titleHotkey = '',
    titleHotkeyStyle,
    shadow = false,
  } = {}) {
    if (width < 2 || height < 2) return;
    const b = getBoxChars(boxType, ascii);
    const bs = normalizeStyle(borderStyle ?? fillStyle, this.defaultStyle);
    if (shadow) {
      const shadowStyle = { fg: 'blackBright', bg: 'black', bold: false, inverse: false, underline: false };
      for (let row = y + 1; row <= y + height; row++) {
        if (this.inBounds(x + width, row)) {
          const prev = this.getCell(x + width, row);
          this.setCell(x + width, row, prev?.width === 1 ? prev.char : ' ', 1, shadowStyle);
        }
        if (this.inBounds(x + width + 1, row)) {
          const prev = this.getCell(x + width + 1, row);
          this.setCell(x + width + 1, row, prev?.width === 1 ? prev.char : ' ', 1, shadowStyle);
        }
      }
      for (let col = x + 2; col < x + width + 2; col++) {
        if (this.inBounds(col, y + height)) {
          const prev = this.getCell(col, y + height);
          this.setCell(col, y + height, prev?.width === 1 ? prev.char : ' ', 1, shadowStyle);
        }
      }
    }
    if (fillStyle) {
      this.fillRect(x, y, width, height, fillStyle, ' ');
    }
    this.setCell(x, y, b.tl, 1, bs);
    this.setCell(x + width - 1, y, b.tr, 1, bs);
    this.setCell(x, y + height - 1, b.bl, 1, bs);
    this.setCell(x + width - 1, y + height - 1, b.br, 1, bs);
    this.drawHLine(x + 1, y, width - 2, bs, b.h);
    this.drawHLine(x + 1, y + height - 1, width - 2, bs, b.h);
    this.drawVLine(x, y + 1, height - 2, bs, b.v);
    this.drawVLine(x + width - 1, y + 1, height - 2, bs, b.v);

    if (title && width > 2 && height > 2) {
      const contentW = width - 2;
      const ts = normalizeStyle(titleStyle ?? bs, this.defaultStyle);
      this.fillRect(x + 1, y + 1, contentW, 1, ts, ' ');
      const titleText = String(title);
      const titleW = Math.min(stringWidth(titleText), contentW);
      const startX = x + 1 + Math.max(0, Math.floor((contentW - titleW) / 2));
      const maxDrawW = Math.max(0, x + width - 1 - startX);
      const hk = typeof titleHotkey === 'string' && titleHotkey.length === 1 ? titleHotkey : '';
      let hi = -1;
      if (hk) {
        hi = titleText.indexOf(hk.toUpperCase());
        if (hi < 0) hi = titleText.toLowerCase().indexOf(hk.toLowerCase());
      }
      if (hi >= 0) {
        const hs = normalizeStyle(titleHotkeyStyle ?? { ...ts, fg: 'red', bold: true }, ts);
        let curX = startX;
        let rem = maxDrawW;
        const before = titleText.slice(0, hi);
        if (before && rem > 0) {
          const used = this.drawText(curX, y + 1, before, ts, rem);
          curX += used;
          rem -= used;
        }
        if (rem > 0) {
          const used = this.drawText(curX, y + 1, titleText[hi], hs, rem);
          curX += used;
          rem -= used;
        }
        const after = titleText.slice(hi + 1);
        if (after && rem > 0) {
          this.drawText(curX, y + 1, after, ts, rem);
        }
      } else {
        this.drawText(startX, y + 1, titleText, ts, maxDrawW);
      }
    }
  }

  drawBoxDivider(x, y, width, style, { boxType = 'single', ascii = false } = {}) {
    if (width < 2 || y < 0 || y >= this.height) return;
    const b = getBoxChars(boxType, ascii);
    const s = normalizeStyle(style, this.defaultStyle);
    this.setCell(x, y, b.lt, 1, s);
    this.drawHLine(x + 1, y, width - 2, s, ascii ? '-' : '─');
    this.setCell(x + width - 1, y, b.rt, 1, s);
  }

  clone() {
    const copy = new ScreenBuffer(this.width, this.height, this.defaultStyle);
    for (let i = 0; i < this.cells.length; i++) {
      copy.cells[i] = { ...this.cells[i] };
    }
    return copy;
  }

  toPlainLines() {
    const lines = [];
    for (let y = 0; y < this.height; y++) {
      let line = '';
      for (let x = 0; x < this.width; x++) {
        const cell = this.cells[y * this.width + x];
        if (cell.width !== 0) line += cell.char;
      }
      lines.push(line);
    }
    return lines;
  }
}
