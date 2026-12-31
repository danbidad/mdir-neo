import { EventEmitter } from 'node:events';
import { StringDecoder } from 'node:string_decoder';
import { needsEscapeTimeout, parseKeys } from './key-parser.js';

const owners = new WeakMap();
const PASTE_ON = '\x1b[?2004h';
const PASTE_OFF = '\x1b[?2004l';
const FOCUS_ON = '\x1b[?1004h';
const FOCUS_OFF = '\x1b[?1004l';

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

  constructor({ stdin = process.stdin, stdout = process.stdout } = {}) {
    super();
    this.#stdin = stdin;
    this.#stdout = stdout;
    this.resume();
  }

  #read = (chunk) => {
    clearTimeout(this.#timer);
    const text = typeof chunk === 'string' ? chunk : this.#decoder.write(chunk);
    this.#dispatch(this.#pending + text);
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
        this.#stdout.write(PASTE_ON + FOCUS_ON);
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
      if (pasteEnabled) this.#stdout.write(FOCUS_OFF + PASTE_OFF);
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
      if (pasteEnabled) this.#stdout.write(FOCUS_OFF + PASTE_OFF);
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
