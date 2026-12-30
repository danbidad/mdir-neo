import { readFile } from 'node:fs/promises';
import mdir from './mdir.js';
import nc from './nc.js';

export { mdir, nc };
export const DEFAULT_THEME = 'mdir';

export const ANSI16_COLORS = Object.freeze([
  'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
  'blackBright', 'redBright', 'greenBright', 'yellowBright',
  'blueBright', 'magentaBright', 'cyanBright', 'whiteBright',
]);

const ANSI16_SET = new Set(ANSI16_COLORS);

export function isAnsi16Color(value) {
  return typeof value === 'string' && ANSI16_SET.has(value);
}

export function normalizeThemeName(name) {
  if (name === 'nc' || name === 'blue') return 'nc';
  if (name === 'mdir' || name === 'black') return 'mdir';
  return DEFAULT_THEME;
}

export function isVsCodeTerminal(env = process.env) {
  return env?.TERM_PROGRAM === 'vscode';
}

export function resolveTheme(name = DEFAULT_THEME, overrides = {}) {
  const normalized = normalizeThemeName(name);
  const base = normalized === 'nc' ? nc : mdir;
  const result = { ...base };
  if (overrides && typeof overrides === 'object' && !Array.isArray(overrides)) {
    for (const [key, value] of Object.entries(overrides)) {
      if (key !== 'name' && Object.hasOwn(base, key) && isAnsi16Color(value)) {
        result[key] = value;
      }
    }
  }
  return Object.freeze(result);
}

export async function loadTheme(name = DEFAULT_THEME, file) {
  if (!file) return resolveTheme(name);
  const overrides = JSON.parse(await readFile(file, 'utf8'));
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
    throw new TypeError('Theme overrides must be an object');
  }
  return resolveTheme(name, overrides);
}
