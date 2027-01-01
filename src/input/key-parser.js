/**
 * @typedef {{
 *   key: string, // Named key, lower-case ASCII letter, or single Unicode character.
 *   text: string, // Printable text or the complete content of a bracketed paste.
 *   ctrl: boolean,
 *   alt: boolean,
 *   shift: boolean,
 *   meta: boolean,
 *   keypad?: boolean,
 *   raw: string // Original UTF-8-decoded token, including its escape sequences.
 * }} NormalizedKeyEvent
 */

const ESC = '\x1b';
const PASTE_START = ESC + '[200~';
const PASTE_END = ESC + '[201~';
const letterKeys = {
  A: 'up', B: 'down', C: 'right', D: 'left', E: 'clear',
  F: 'end', H: 'home', P: 'f1', Q: 'f2', R: 'f3', S: 'f4', Z: 'tab',
};
const numberedKeys = {
  1: 'home', 2: 'insert', 3: 'delete', 4: 'end', 5: 'pageup', 6: 'pagedown',
  7: 'home', 8: 'end', 11: 'f1', 12: 'f2', 13: 'f3', 14: 'f4', 15: 'f5',
  17: 'f6', 18: 'f7', 19: 'f8', 20: 'f9', 21: 'f10', 23: 'f11', 24: 'f12',
};
const keypadText = '0123456789./*-+';
const kittyKeypadNavigation = [
  'left', 'right', 'up', 'down', 'pageup', 'pagedown',
  'home', 'end', 'insert', 'delete', 'clear',
];
const controlKeys = {
  8: 'backspace', 9: 'tab', 10: 'enter', 13: 'enter', 27: 'escape', 127: 'backspace',
};
const escapeSequence = /^\x1b(?:\[\[[A-E]|O[0-9;]*[A-Za-z]|\[\[[56]~|\[\d+[$^@]|\[[0-?]*[ -/]*[@-~])/;
const partialSequence = /^\x1b(?:\[\[(?:[56])?|O[0-9;]*|\[[0-?]*[ -/]*)$/;

/** @returns {NormalizedKeyEvent} */
function event(raw, key, text = '', modifiers = 0, keypad = false) {
  return {
    key, text, raw,
    shift: Boolean(modifiers & 1),
    alt: Boolean(modifiers & 2),
    ctrl: Boolean(modifiers & 4),
    meta: Boolean(modifiers & (8 | 16 | 32)),
    ...(keypad ? { keypad: true } : {}),
  };
}

function codepointText(code) {
  if (code >= 32 && code <= 0x10ffff && !(code >= 127 && code <= 159)
    && !(code >= 0xd800 && code <= 0xdfff)) {
    return String.fromCodePoint(code);
  }
  return '';
}

function character(raw, code, modifiers = 0, enhanced = false, associatedText = '') {
  if (enhanced) {
    if (code >= 57364 && code <= 57375) return event(raw, 'f' + (code - 57363), '', modifiers);
    if (code >= 57348 && code <= 57357) {
      const names = ['insert', 'delete', 'left', 'right', 'up', 'down', 'pageup', 'pagedown', 'home', 'end'];
      return event(raw, names[code - 57348], '', modifiers);
    }
    if (code >= 57399 && code <= 57413) {
      const text = keypadText[code - 57399];
      return event(raw, text, text, modifiers, true);
    }
    if (code >= 57414 && code <= 57416) {
      const key = ['enter', '=', ','][code - 57414];
      return event(raw, key, key === 'enter' ? '' : key, modifiers, true);
    }
    if (code >= 57417 && code <= 57427) {
      return event(raw, kittyKeypadNavigation[code - 57417], '', modifiers, true);
    }
    // Unmapped Kitty functional keys are protocol data.
    if (code >= 57344 && code <= 63743) return;
  }
  if (controlKeys[code]) {
    const mods = (!enhanced && (code === 8 || code === 10)) ? (modifiers | 4) : modifiers;
    return event(raw, controlKeys[code], '', mods);
  }
  if (code < 32) {
    const key = code === 0 ? 'space' : 'abcdefghijklmnopqrstuvwxyz[\\]^_'[code - 1];
    return event(raw, key, '', modifiers | 4);
  }
  const text = codepointText(code);
  if (!text) return;
  const key = /^[A-Z]$/.test(text) ? text.toLowerCase() : text;
  if (!enhanced && key !== text) modifiers |= 1;
  const printable = associatedText || (enhanced && (modifiers & (4 | 8 | 16 | 32)) ? '' : text);
  return event(raw, key === ' ' ? 'space' : key, printable, modifiers);
}

function decodeSequence(raw, alt) {
  const code = raw.slice(2);
  const csi = raw[1] === '[';
  const inherited = alt ? 2 : 0;
  if (csi && !alt && code === 'I') return event(raw, 'focus-in');
  if (csi && !alt && code === 'O') return event(raw, 'focus-out');
  const kitty = csi && /^(\d+)(?::(\d*)(?::\d+)?)?(?:;(\d*)(?::([123]))?(?:;([\d:]+))?)?u$/.exec(code);
  if (kitty) {
    const [, primary, shifted, modifier, type, text] = kitty;
    if (type === '3') return;
    const modifiers = (Number(modifier || 1) - 1) | inherited;
    const typed = text?.split(':').map(value => codepointText(Number(value))).join('')
      || (shifted && modifiers & 1 ? codepointText(Number(shifted)) : '');
    return character(raw, Number(primary), modifiers, true, typed);
  }
  const modifiedChar = csi && /^27;(\d+);(\d+)~$/.exec(code);
  if (modifiedChar) {
    return character(raw, Number(modifiedChar[2]), (Number(modifiedChar[1]) - 1) | inherited, true);
  }
  const linuxFunction = csi && /^\[([A-E])$/.exec(code);
  if (linuxFunction) return event(raw, 'f' + (linuxFunction[1].charCodeAt(0) - 64), '', inherited);
  if (!csi) {
    const index = 'pqrstuvwxynojmk'.indexOf(code);
    const text = code.length === 1 && keypadText[index];
    if (text) return event(raw, text, text, inherited, true);
    if (code === 'M') return event(raw, 'enter', '', inherited, true);
  }
  const legacy = /^(\d+)([$^@])$/.exec(code);
  if (legacy && numberedKeys[legacy[1]]) {
    return event(raw, numberedKeys[legacy[1]], '', inherited | { $: 1, '^': 4, '@': 5 }[legacy[2]]);
  }
  if (/^[a-e]$/.test(code)) {
    return event(raw, letterKeys[code.toUpperCase()], '', inherited | (csi ? 1 : 4));
  }
  const special = /^(\[?\d*)(?:;(\d+)(?::([123]))?)?([A-Z~])$/.exec(code);
  if (!special) return;
  const [, number, modifier, type, final] = special;
  if (type === '3') return;
  const key = final === '~' ? numberedKeys[number.replace(/^\[/, '')]
    : (number === '' || number === '1') && letterKeys[final];
  if (key) return event(raw, key, '', (Number(modifier || 1) - 1) | inherited | (final === 'Z' ? 1 : 0));
}

/**
 * Parse complete tokens and return an incomplete suffix for the next chunk.
 * Input strings must already be UTF-8 decoded. Set flushEscape after the
 * escape timeout, never to terminate an unfinished bracketed paste.
 */
export function parseKeys(input, { flushEscape = false } = {}) {
  /** @type {NormalizedKeyEvent[]} */
  const events = [];
  let offset = 0;
  while (offset < input.length) {
    const start = offset;
    const first = input.codePointAt(offset);
    if (first !== 27) {
      offset += first > 0xffff ? 2 : 1;
      const key = character(input.slice(start, offset), first);
      if (key) events.push(key);
      continue;
    }

    const remaining = input.slice(offset);
    if (remaining.startsWith(PASTE_START)) {
      const end = input.indexOf(PASTE_END, offset + PASTE_START.length);
      if (end < 0) break;
      offset = end + PASTE_END.length;
      events.push(event(input.slice(start, offset), 'paste', input.slice(start + PASTE_START.length, end)));
      continue;
    }

    const alt = remaining.startsWith(ESC + ESC) && remaining.length > 2;
    const sequence = alt ? remaining.slice(1) : remaining;
    const match = escapeSequence.exec(sequence);
    // Linux console sequences start with CSI [ which is itself a CSI final.
    const partial = partialSequence.test(sequence);
    if (match && !(partial && sequence.startsWith(ESC + '[['))) {
      offset += match[0].length + Number(alt);
      const key = decodeSequence(match[0], alt);
      if (key) events.push(alt ? { ...key, raw: ESC + key.raw } : key);
      continue;
    }
    if (sequence === ESC || partial || remaining === ESC + ESC) {
      if (!flushEscape) break;
      if (sequence.length > 2 && partial) {
        offset = input.length;
        continue;
      }
    }
    const next = remaining.codePointAt(1);
    if (next === undefined || next === 27 && (flushEscape || !alt)) {
      events.push(event(ESC, 'escape'));
      offset++;
      continue;
    }
    offset += next > 0xffff ? 3 : 2;
    const key = character(input.slice(start, offset), next, 2);
    if (key) events.push(key);
  }
  return { events, pending: input.slice(offset) };
}

export function needsEscapeTimeout(pending) {
  // After the introducer has parameters, later chunks can finish the sequence
  // without a deadline. The bare introducer could still be Alt+[ or Alt+O.
  return pending === ESC || pending === ESC + ESC || pending === ESC + '[' || pending === ESC + 'O';
}
