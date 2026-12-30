import {
  ALT_SCREEN_OFF,
  ALT_SCREEN_ON,
  CURSOR_HIDE,
  CURSOR_SHOW,
  SGR_RESET,
  SYNC_END,
  SYNC_START,
  isNoColor,
  moveTo,
  resolveColorMode,
  sgrTransition,
  shouldUseAsciiBorders,
  shouldUseVsCodeCyanBg,
} from './ansi.js';
import { ScreenBuffer, cellEquals, normalizeStyle } from './screen-buffer.js';

/**
 * Direct ANSI double-buffered terminal renderer.
 * Computes minimal dirty cell runs between front and back buffers and writes
 * each frame in a single stdout.write wrapped with DEC 2026 synchronized output.
 */
export class ScreenRenderer {
  #stdout;
  #env;
  #platform;
  #noColor;
  #truecolor;
  #vscodeCyanBg;
  #syncOutput;
  #asciiBorders;
  #inAltScreen = false;
  #cursorHidden = false;
  #front;
  #back;
  #frameTimer = null;
  #pendingRender = null;
  #resizeTimer = null;
  #disposed = false;

  constructor({
    stdout = process.stdout,
    env = process.env,
    platform = process.platform,
    width,
    height,
    asciiBorders = false,
    colorMode = 'auto',
    vscodeHighContrast = true,
    syncOutput = true,
  } = {}) {
    this.#stdout = stdout;
    this.#env = env;
    this.#platform = platform;
    this.#noColor = isNoColor(env);
    this.#truecolor = resolveColorMode(colorMode, env, platform) === 'vga';
    this.#vscodeCyanBg = shouldUseVsCodeCyanBg(env, vscodeHighContrast);
    this.#asciiBorders = shouldUseAsciiBorders(asciiBorders, env);
    this.#syncOutput = Boolean(syncOutput) && env?.TERM !== 'dumb';
    const w = width ?? stdout.columns ?? 80;
    const h = height ?? stdout.rows ?? 24;
    this.#front = new ScreenBuffer(w, h);
    this.#back = new ScreenBuffer(w, h);
    this.invalidate();
  }

  get width() { return this.#back.width; }
  get height() { return this.#back.height; }
  get noColor() { return this.#noColor; }
  get truecolor() { return this.#truecolor; }
  get vscodeCyanBg() { return this.#vscodeCyanBg; }
  get asciiBorders() { return this.#asciiBorders; }
  get buffer() { return this.#back; }
  get frontBuffer() { return this.#front; }
  get inAltScreen() { return this.#inAltScreen; }

  setAsciiBorders(value) {
    this.#asciiBorders = shouldUseAsciiBorders(value, this.#env);
  }

  setColorMode(mode, vscodeHighContrast) {
    const next = resolveColorMode(mode, this.#env, this.#platform) === 'vga';
    const nextCyan = vscodeHighContrast === undefined
      ? this.#vscodeCyanBg
      : shouldUseVsCodeCyanBg(this.#env, vscodeHighContrast);
    if (next !== this.#truecolor || nextCyan !== this.#vscodeCyanBg) {
      this.#truecolor = next;
      this.#vscodeCyanBg = nextCyan;
      this.invalidate();
    }
  }

  resize(width, height) {
    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));
    if (w === this.#back.width && h === this.#back.height) return false;
    this.#front = new ScreenBuffer(w, h);
    this.#back = new ScreenBuffer(w, h);
    this.invalidate();
    return true;
  }

  /**
   * Mark front buffer invalid so the next flush redraws every cell.
   */
  invalidate() {
    for (let i = 0; i < this.#front.cells.length; i++) {
      this.#front.cells[i] = { char: '\0', width: -1, fg: '', bg: '', bold: false, inverse: false, underline: false };
    }
  }

  beginFrame(defaultStyle = { fg: 'white', bg: 'black' }) {
    this.#back.defaultStyle = normalizeStyle(defaultStyle);
    this.#back.clear(this.#back.defaultStyle);
    return this.#back;
  }

  /**
   * Replace the back buffer with a prepared ScreenBuffer (e.g., curtain animation).
   */
  loadBuffer(sourceBuffer) {
    if (sourceBuffer.width !== this.#back.width || sourceBuffer.height !== this.#back.height) {
      this.resize(sourceBuffer.width, sourceBuffer.height);
    }
    for (let i = 0; i < sourceBuffer.cells.length; i++) {
      this.#back.cells[i] = { ...sourceBuffer.cells[i] };
    }
  }

  /**
   * Diff back buffer against front buffer and emit minimal ANSI runs in one write.
   * Returns number of bytes written.
   */
  flush({ forceFull = false, cursor = null } = {}) {
    if (forceFull) this.invalidate();
    const width = this.#back.width;
    const height = this.#back.height;
    const front = this.#front.cells;
    const back = this.#back.cells;

    let out = '';
    let activeStyle = null;
    let curX = -1;
    let curY = -1;

    for (let y = 0; y < height; y++) {
      const rowOffset = y * width;
      for (let x = 0; x < width; x++) {
        const idx = rowOffset + x;
        const next = back[idx];
        const prev = front[idx];
        if (!forceFull && cellEquals(prev, next)) continue;

        // If a trailing wide cell changed without its leader, back up one cell so
        // the terminal renders the full 2-cell glyph cleanly.
        if (next.width === 0) {
          front[idx] = { ...next };
          continue;
        }

        if (curY !== y || curX !== x) {
          out += moveTo(y + 1, x + 1);
          curY = y;
          curX = x;
        }
        const sgr = sgrTransition(activeStyle, next, this.#noColor, this.#truecolor, this.#vscodeCyanBg);
        if (sgr) {
          out += sgr;
          activeStyle = next;
        }
        out += next.char;
        curX += next.width;

        front[idx] = { ...next };
        if (next.width === 2 && x + 1 < width) {
          front[idx + 1] = { ...back[idx + 1] };
        }
      }
    }

    if (cursor && cursor.visible && cursor.x >= 0 && cursor.y >= 0 && cursor.x < width && cursor.y < height) {
      out += moveTo(cursor.y + 1, cursor.x + 1);
      if (this.#cursorHidden) {
        out += CURSOR_SHOW;
        this.#cursorHidden = false;
      }
    } else if (!this.#cursorHidden) {
      out += CURSOR_HIDE;
      this.#cursorHidden = true;
    }

    if (!out) return 0;

    const payload = (this.#syncOutput ? SYNC_START : '')
      + out
      + SGR_RESET
      + (this.#syncOutput ? SYNC_END : '');
    this.#stdout.write(payload);
    return Buffer.byteLength(payload, 'utf8');
  }

  /**
   * Coalesce rapid state changes into ~60fps (16ms) render ticks.
   */
  scheduleRender(renderFn, { immediate = false } = {}) {
    if (this.#disposed) return;
    this.#pendingRender = renderFn;
    if (immediate) {
      clearTimeout(this.#frameTimer);
      this.#frameTimer = null;
      const fn = this.#pendingRender;
      this.#pendingRender = null;
      fn?.();
      return;
    }
    if (this.#frameTimer) return;
    this.#frameTimer = setTimeout(() => {
      this.#frameTimer = null;
      const fn = this.#pendingRender;
      this.#pendingRender = null;
      if (!this.#disposed) fn?.();
    }, 16);
  }

  /**
   * Debounced terminal resize listener (~16ms).
   */
  attachResize(onResize) {
    const handler = () => {
      clearTimeout(this.#resizeTimer);
      this.#resizeTimer = setTimeout(() => {
        if (this.#disposed) return;
        const w = this.#stdout.columns ?? 80;
        const h = this.#stdout.rows ?? 24;
        if (this.resize(w, h)) {
          onResize(w, h);
        }
      }, 16);
    };
    this.#stdout.on('resize', handler);
    return () => {
      clearTimeout(this.#resizeTimer);
      this.#stdout.off('resize', handler);
    };
  }

  enterAltScreen() {
    if (this.#inAltScreen) return;
    this.#inAltScreen = true;
    this.#cursorHidden = true;
    this.#stdout.write(ALT_SCREEN_ON + CURSOR_HIDE);
    this.invalidate();
  }

  leaveAltScreen() {
    if (!this.#inAltScreen && !this.#cursorHidden) return;
    this.#inAltScreen = false;
    this.#cursorHidden = false;
    const endSync = this.#syncOutput ? SYNC_END : '';
    this.#stdout.write(endSync + SGR_RESET + CURSOR_SHOW + ALT_SCREEN_OFF);
  }

  dispose() {
    this.#disposed = true;
    clearTimeout(this.#frameTimer);
    clearTimeout(this.#resizeTimer);
    this.#frameTimer = null;
    this.#resizeTimer = null;
    this.#pendingRender = null;
    this.leaveAltScreen();
  }
}
