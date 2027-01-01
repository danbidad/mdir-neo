import assert from 'node:assert/strict';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { needsEscapeTimeout, parseKeys } from '../../src/input/key-parser.js';
import { TerminalInput } from '../../src/input/terminal-input.js';

const ESC = '\x1b';
const csi = ESC + '[';
const ss3 = ESC + 'O';
const keys = (input, options) => parseKeys(input, options).events;
const numbers = [11, 12, 13, 14, 15, 17, 18, 19, 20, 21, 23, 24];

test('normalizes all F-keys and each modifier across VT and Kitty encodings', () => {
  for (const [index, number] of numbers.entries()) {
    const key = 'f' + (index + 1);
    const raw = csi + number + '~';
    assert.deepEqual(keys(raw), [{ key, text: '', raw, ctrl: false, alt: false, shift: false, meta: false }]);
    for (const [parameter, flag] of [[2, 'shift'], [3, 'alt'], [5, 'ctrl']]) {
      const variants = [csi + number + ';' + parameter + '~', csi + (57364 + index) + ';' + parameter + 'u'];
      if (index < 4) variants.push(csi + '1;' + parameter + 'PQRS'[index]);
      for (const sequence of variants) {
        assert.deepEqual(keys(sequence), [{
          key, text: '', raw: sequence, ctrl: flag === 'ctrl', alt: flag === 'alt',
          shift: flag === 'shift', meta: false,
        }]);
      }
    }
    if (index < 4) assert.equal(keys(ss3 + 'PQRS'[index])[0].key, key);
    if (index < 5) assert.equal(keys(csi + '[' + 'ABCDE'[index])[0].key, key);
  }
});

test('recognizes navigation, control bytes, and printable characters', () => {
  const sequences = [
    ['2~', 'insert'], ['3~', 'delete'], ['H', 'home'], ['F', 'end'],
    ['5~', 'pageup'], ['6~', 'pagedown'],
    ['A', 'up'], ['B', 'down'], ['C', 'right'], ['D', 'left'],
  ];
  for (const [suffix, expected] of sequences) {
    assert.equal(keys(csi + suffix)[0].key, expected);
    if (suffix.length === 1) assert.equal(keys(ss3 + suffix)[0].key, expected);
  }
  assert.deepEqual(keys('\x08\x7f\r\n\t' + csi + 'Z ').map(({ key }) => key),
    ['backspace', 'backspace', 'enter', 'enter', 'tab', 'tab', 'space']);
  assert.equal(keys('\r')[0].ctrl, false);
  assert.equal(keys('\n')[0].ctrl, true);
  assert.deepEqual(keys(csi + '27;5;13~')[0], {
    key: 'enter', text: '', raw: csi + '27;5;13~', ctrl: true, alt: false, shift: false, meta: false,
  });
  assert.deepEqual(keys(csi + '27;2;13~')[0], {
    key: 'enter', text: '', raw: csi + '27;2;13~', ctrl: false, alt: false, shift: true, meta: false,
  });
  assert.equal(keys('\x0c')[0].ctrl, true);
  assert.equal(keys('\x0c')[0].key, 'l');
  assert.equal(keys('X')[0].shift, true);
});

test('retains incomplete tokens and treats bracketed paste as literal text', () => {
  assert.deepEqual(parseKeys(ESC), { events: [], pending: ESC });
  assert.equal(needsEscapeTimeout(ESC), true);
  assert.equal(keys(ESC, { flushEscape: true })[0].key, 'escape');
  const payload = '한글\r\n' + csi + '24~' + ESC + '\t';
  const input = csi + '200~' + payload + csi + '201~';
  const result = keys(input + 'a');
  assert.equal(result[0].key, 'paste');
  assert.equal(result[0].text, payload);
  assert.equal(result[1].key, 'a');
});

test('TerminalInput decodes split UTF-8 and escape sequences and releases terminal modes', async (t) => {
  const stdin = new PassThrough();
  const writes = [];
  const rawMode = [];
  stdin.setRawMode = (enabled) => { rawMode.push(enabled); stdin.isRaw = enabled; };
  const terminal = new TerminalInput({ stdin, stdout: { isTTY: true, write: text => writes.push(text) } });
  t.after(() => { terminal.dispose(); stdin.destroy(); });
  await new Promise(resolve => setImmediate(resolve));
  const events = [];
  terminal.on('key', key => events.push(key));
  const korean = Buffer.from('한글');
  for (const byte of korean) stdin.write(Buffer.from([byte]));
  stdin.write(ESC + '[24~');
  stdin.write(ESC + '[O');
  stdin.write(ESC + '[I');
  assert.deepEqual(events.map(key => key.key), ['한', '글', 'f12', 'focus-out', 'focus-in']);
  terminal.dispose();
  assert.deepEqual(rawMode, [true, false]);
  assert.deepEqual(writes, [
    csi + '?2004h' + csi + '?1004h' + csi + '>4;2m' + csi + '>1u',
    csi + '<u' + csi + '>4;0m' + csi + '?1004l' + csi + '?2004l',
  ]);
});
