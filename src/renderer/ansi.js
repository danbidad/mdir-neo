/**
 * Low-level ANSI 16-color SGR, terminal control sequences, and box-drawing glyphs.
 */

export const ESC = '\x1b';
export const CSI = '\x1b[';

export const ALT_SCREEN_ON = '\x1b[?1049h';
export const ALT_SCREEN_OFF = '\x1b[?1049l';
export const CURSOR_HIDE = '\x1b[?25l';
export const CURSOR_SHOW = '\x1b[?25h';
export const SYNC_START = '\x1b[?2026h';
export const SYNC_END = '\x1b[?2026l';
export const SGR_RESET = '\x1b[0m';
export const CLEAR_SCREEN = '\x1b[2J\x1b[H';

export const FG_CODES = Object.freeze({
  black: 30,
  red: 31,
  green: 32,
  yellow: 33,
  blue: 34,
  magenta: 35,
  cyan: 36,
  white: 37,
  blackBright: 90,
  redBright: 91,
  greenBright: 92,
  yellowBright: 93,
  blueBright: 94,
  magentaBright: 95,
  cyanBright: 96,
  whiteBright: 97,
});

export const BG_CODES = Object.freeze({
  black: 40,
  red: 41,
  green: 42,
  yellow: 43,
  blue: 44,
  magenta: 45,
  cyan: 46,
  white: 47,
  blackBright: 100,
  redBright: 101,
  greenBright: 102,
  yellowBright: 103,
  blueBright: 104,
  magentaBright: 105,
  cyanBright: 106,
  whiteBright: 107,
});

/**
 * Official IBM VGA 16-color hardware palette (matches Windows MDIR III & DOS Mdir III 3.10 screenshots).
 * Used when `colorMode` resolves to `'vga'` (e.g. Windows Terminal where Campbell overrides ANSI cyan to sky blue).
 */
export const VGA_PALETTE = Object.freeze({
  black:         Object.freeze([0, 0, 0]),       // #000000
  blue:          Object.freeze([0, 0, 170]),     // #0000aa
  green:         Object.freeze([0, 170, 0]),     // #00aa00
  cyan:          Object.freeze([0, 170, 170]),   // #00aaaa
  red:           Object.freeze([170, 0, 0]),     // #aa0000
  magenta:       Object.freeze([170, 0, 170]),   // #aa00aa
  yellow:        Object.freeze([170, 85, 0]),    // #aa5500 (authentic DOS brown)
  white:         Object.freeze([170, 170, 170]), // #aaaaaa
  blackBright:   Object.freeze([85, 85, 85]),    // #555555
  blueBright:    Object.freeze([85, 85, 255]),   // #5555ff
  greenBright:   Object.freeze([85, 255, 85]),   // #55ff55
  cyanBright:    Object.freeze([85, 255, 255]),  // #55ffff
  redBright:     Object.freeze([255, 85, 85]),   // #ff5555
  magentaBright: Object.freeze([255, 85, 255]),  // #ff55ff
  yellowBright:  Object.freeze([255, 255, 85]),  // #ffff55
  whiteBright:   Object.freeze([255, 255, 255]), // #ffffff
});

export const BOX_SINGLE = Object.freeze({
  tl: '┌', tr: '┐', bl: '└', br: '┘',
  h: '─', v: '│',
  lt: '├', rt: '┤', tt: '┬', bt: '┴', cross: '┼',
});

export const BOX_DOUBLE = Object.freeze({
  tl: '╔', tr: '╗', bl: '╚', br: '╝',
  h: '═', v: '║',
  lt: '╠', rt: '╣', tt: '╦', bt: '╩', cross: '╬',
});

export const BOX_ASCII = Object.freeze({
  tl: '+', tr: '+', bl: '+', br: '+',
  h: '-', v: '|',
  lt: '+', rt: '+', tt: '+', bt: '+', cross: '+',
});

export function getBoxChars(style = 'single', ascii = false) {
  if (ascii) return BOX_ASCII;
  return style === 'double' ? BOX_DOUBLE : BOX_SINGLE;
}

export function moveTo(row1Based, col1Based) {
  return `\x1b[${row1Based};${col1Based}H`;
}

export function isNoColor(env = process.env) {
  return env?.NO_COLOR !== undefined && env.NO_COLOR !== '';
}

export function normalizeColorMode(mode = 'auto') {
  if (mode === 'vga' || mode === 'truecolor') return 'vga';
  if (mode === 'ansi16' || mode === '16') return 'ansi16';
  return 'auto';
}

/**
 * Use exact DOS/VGA RGB truecolor on Windows and modern 256-color/truecolor terminals
 * (including SSH sessions from Windows Terminal where `TERM=xterm-256color`) so non-standard
 * default palettes like Windows Terminal's Campbell (`cyan` -> `#3A96DD` sky blue) still
 * render authentic MDIR colors. Fall back to ANSI 16-color on legacy/console terminals.
 */
// Darkened cyan background for VS Code's default `minimumContrastRatio: 4.5`:
// keeps authentic whiteBright (#ffffff, contrast 4.97) and yellowBright (#ffff55, contrast 4.65)
// intact without VS Code rewriting the text to dark colors.
export const VSCODE_CYAN_BG = Object.freeze([0, 125, 125]); // #007d7d

const MODERN_TRUECOLOR_TERM_RE = /256color|truecolor|direct|kitty|alacritty|wezterm|ghostty|foot|tmux|screen/i;

export function resolveColorMode(configMode = 'auto', env = process.env, platform = process.platform) {
  const mode = normalizeColorMode(configMode);
  if (mode === 'vga') return 'vga';
  if (mode === 'ansi16') return 'ansi16';
  const term = env?.TERM || '';
  if (term === 'dumb' || term === 'linux' || term === 'vt100') return 'ansi16';
  if (platform === 'win32' || env?.TERM_PROGRAM === 'vscode' || env?.WT_SESSION) return 'vga';
  if (/^(truecolor|24bit)$/i.test(env?.COLORTERM || '')) return 'vga';
  if (MODERN_TRUECOLOR_TERM_RE.test(term)) return 'vga';
  return 'ansi16';
}

export function shouldUseVsCodeCyanBg(env = process.env, vscodeHighContrast = true) {
  return Boolean(vscodeHighContrast) && env?.TERM_PROGRAM === 'vscode';
}

export function shouldUseAsciiBorders(configAscii = false, env = process.env) {
  return Boolean(configAscii) || env?.TERM === 'dumb';
}

export function sameStyle(a, b, noColor = false) {
  if (!a || !b) return false;
  if (a.bold !== b.bold || a.inverse !== b.inverse || a.underline !== b.underline || a.strikethrough !== b.strikethrough) return false;
  if (noColor) return true;
  return a.fg === b.fg && a.bg === b.bg;
}

function pushColorCodes(codes, isFg, colorName, truecolor, vscodeCyanBg = false) {
  if (typeof colorName === 'string' && colorName.length === 7 && colorName[0] === '#') {
    const r = parseInt(colorName.slice(1, 3), 16);
    const g = parseInt(colorName.slice(3, 5), 16);
    const b = parseInt(colorName.slice(5, 7), 16);
    if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
      codes.push(isFg ? 38 : 48, 2, r, g, b);
      return;
    }
  }
  if (truecolor) {
    const rgb = (!isFg && vscodeCyanBg && colorName === 'cyan')
      ? VSCODE_CYAN_BG
      : (VGA_PALETTE[colorName] ?? (isFg ? VGA_PALETTE.white : VGA_PALETTE.black));
    codes.push(isFg ? 38 : 48, 2, rgb[0], rgb[1], rgb[2]);
  } else {
    codes.push(isFg ? (FG_CODES[colorName] ?? 37) : (BG_CODES[colorName] ?? 40));
  }
}

/**
 * Emit minimal SGR sequence transitioning from `prev` style to `next` style.
 * When `noColor` is false, explicit fg & bg are always guaranteed (ANSI 16-color by default,
 * or exact VGA RGB truecolor when `truecolor` is true).
 */
export function sgrTransition(prev, next, noColor = false, truecolor = false, vscodeCyanBg = false) {
  if (prev && sameStyle(prev, next, noColor)) return '';

  const codes = [];
  const needReset = !prev
    || (prev.bold && !next.bold)
    || (prev.inverse && !next.inverse)
    || (prev.underline && !next.underline)
    || (prev.strikethrough && !next.strikethrough);

  if (needReset) {
    codes.push(0);
    if (next.bold) codes.push(1);
    if (next.underline) codes.push(4);
    if (next.inverse) codes.push(7);
    if (next.strikethrough) codes.push(9);
    if (!noColor) {
      pushColorCodes(codes, true, next.fg, truecolor, vscodeCyanBg);
      pushColorCodes(codes, false, next.bg, truecolor, vscodeCyanBg);
    }
    return `\x1b[${codes.join(';')}m`;
  }

  if (next.bold && !prev.bold) codes.push(1);
  if (next.underline && !prev.underline) codes.push(4);
  if (next.inverse && !prev.inverse) codes.push(7);
  if (next.strikethrough && !prev.strikethrough) codes.push(9);
  if (!noColor) {
    if (next.fg !== prev.fg) pushColorCodes(codes, true, next.fg, truecolor, vscodeCyanBg);
    if (next.bg !== prev.bg) pushColorCodes(codes, false, next.bg, truecolor, vscodeCyanBg);
  }
  return codes.length ? `\x1b[${codes.join(';')}m` : '';
}
