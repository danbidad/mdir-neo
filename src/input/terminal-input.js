import { EventEmitter } from 'node:events';
import { StringDecoder } from 'node:string_decoder';
import { needsEscapeTimeout, parseKeys } from './key-parser.js';

const owners = new WeakMap();
const PASTE_ON = '\x1b[?2004h';
const PASTE_OFF = '\x1b[?2004l';
const FOCUS_ON = '\x1b[?1004h';
const FOCUS_OFF = '\x1b[?1004l';
const MODIFY_OTHER_KEYS_ON = '\x1b[>4;2m';
const MODIFY_OTHER_KEYS_OFF = '\x1b[>4;0m';
const KITTY_KB_ON = '\x1b[>1u';
const KITTY_KB_OFF = '\x1b[<u';
const TERMINAL_MODES_ON = PASTE_ON + FOCUS_ON + MODIFY_OTHER_KEYS_ON + KITTY_KB_ON;
const TERMINAL_MODES_OFF = KITTY_KB_OFF + MODIFY_OTHER_KEYS_OFF + FOCUS_OFF + PASTE_OFF;

/** Emits normalized 'key' events. Construction starts listening immediately. */
export class TerminalInput extends EventEmitter {
  #stdin;
  #stdout;
  #decoder = new StringDecoder('utf8');
  #pending = '';
  #timer;
  #active = false;
  #disposed = false;
  #wasRaw;
  #pasteEnabled = false;
  #generation = 0;
  #cellSize = null;
  #cellSizeWaiters = [];

  constructor({ stdin = process.stdin, stdout = process.stdout } = {}) {
    super();
    this.#stdin = stdin;
    this.#stdout = stdout;
    this.resume();
  }

  get cellSize() {
    return this.#cellSize;
  }

  queryCellSize(timeoutMs = 50) {
    if (!this.#active || !this.#stdout?.isTTY) return Promise.resolve(this.#cellSize);
    return new Promise(resolve => {
      const waiter = {
        resolve: size => {
          clearTimeout(waiter.timer);
          resolve(size);
        },
        timer: setTimeout(() => {
          const idx = this.#cellSizeWaiters.indexOf(waiter);
          if (idx >= 0) this.#cellSizeWaiters.splice(idx, 1);
          resolve(this.#cellSize);
        }, timeoutMs),
      };
      this.#cellSizeWaiters.push(waiter);
      try {
        this.#stdout.write('\x1b[16t');
      } catch {
        const idx = this.#cellSizeWaiters.indexOf(waiter);
        if (idx >= 0) this.#cellSizeWaiters.splice(idx, 1);
        waiter.resolve(this.#cellSize);
      }
    });
  }

  #extractCellSize(input) {
    return input.replace(/\x1b\[6;(\d+);(\d+)t/g, (_m, hStr, wStr) => {
      const h = Number(hStr);
      const w = Number(wStr);
      if (w > 0 && w <= 256 && h > 0 && h <= 256) {
        this.#cellSize = { width: w, height: h };
        if (this.#cellSizeWaiters.length) {
          const waiters = this.#cellSizeWaiters.splice(0);
          for (const waiter of waiters) waiter.resolve(this.#cellSize);
        }
      }
      return '';
    });
  }

  #read = (chunk) => {
    clearTimeout(this.#timer);
    const text = typeof chunk === 'string' ? chunk : this.#decoder.write(chunk);
    const combined = this.#extractCellSize(this.#pending + text);
    this.#dispatch(combined);
    if (this.#active && needsEscapeTimeout(this.#pending)) {
      this.#timer = setTimeout(() => this.#dispatch(this.#pending, true), 25);
    }
  };

  #dispatch(input, flushEscape = false) {
    const generation = this.#generation;
    const { events, pending } = parseKeys(input, { flushEscape });
    this.#pending = pending;
    for (const key of events) {
      // A key handler can suspend input or dispose it while processing a chunk.
      if (generation !== this.#generation) break;
      this.emit('key', key);
    }
  }

  #end = () => this.dispose();

  resume() {
    if (this.#active || this.#disposed) return;
    if (owners.has(this.#stdin)) throw new Error('stdin is already owned by a TerminalInput');
    if (this.#stdin.readableEnded || this.#stdin.destroyed) return;
    owners.set(this.#stdin, this);
    this.#active = true;
    this.#wasRaw = Boolean(this.#stdin.isRaw);
    try {
      if (this.#stdin.isTTY) this.#stdin.setRawMode?.(true);
      else if (!this.#wasRaw) this.#stdin.setRawMode?.(true);
      if (this.#stdout.isTTY) {
        this.#pasteEnabled = true;
        this.#stdout.write(TERMINAL_MODES_ON);
      }
      this.#stdin.once('end', this.#end);
      this.#stdin.on('data', this.#read);
      this.#stdin.resume();
    } catch (error) {
      this.pause();
      throw error;
    }
  }

  /**
   * Async handoff for spawning a child process that inherits stdin.
   * Waits for Node's nextTick native TTY readStop before switching back to cooked mode,
   * preventing Windows libuv from starting an orphaned blocking ReadConsoleW line-read thread.
   */
  async suspend() {
    if (!this.#active) return;
    this.#active = false;
    this.#generation++;
    clearTimeout(this.#timer);
    this.#pending = '';
    this.#decoder = new StringDecoder('utf8');
    this.#stdin.off('data', this.#read);
    this.#stdin.off('end', this.#end);
    this.#stdin.pause();
    const pasteEnabled = this.#pasteEnabled;
    this.#pasteEnabled = false;
    try {
      if (pasteEnabled) this.#stdout.write(TERMINAL_MODES_OFF);
      if (this.#stdin.isTTY) {
        await new Promise(resolve => process.nextTick(resolve));
      }
    } finally {
      try {
        if (!this.#wasRaw) this.#stdin.setRawMode?.(false);
      } finally {
        owners.delete(this.#stdin);
      }
    }
  }

  pause() {
    if (!this.#active) return;
    this.#active = false;
    this.#generation++;
    clearTimeout(this.#timer);
    this.#pending = '';
    this.#decoder = new StringDecoder('utf8');
    this.#stdin.off('data', this.#read);
    this.#stdin.off('end', this.#end);
    this.#stdin.pause();
    const pasteEnabled = this.#pasteEnabled;
    this.#pasteEnabled = false;
    try {
      if (pasteEnabled) this.#stdout.write(TERMINAL_MODES_OFF);
    } finally {
      try {
        if (!this.#wasRaw) this.#stdin.setRawMode?.(false);
      } finally {
        owners.delete(this.#stdin);
      }
    }
  }

  dispose() {
    this.#disposed = true;
    this.pause();
  }
}
