/**
 * Miller Columns state manager for deep local MCD navigation and SFTP lazy MCD.
 */
export class MillerColumnsState {
  #columns = []; // Array<{ dirPath: string, title: string, entries: Array<{ name, path }>, cursor: number }>
  #listDirs;
  #basePath;
  #searchBuffer = '';
  #searchOriginCursor = -1;

  constructor({ basePath, listDirs }) {
    this.#basePath = basePath;
    this.#listDirs = listDirs;
  }

  get columns() { return this.#columns; }
  get basePath() { return this.#basePath; }
  get searchBuffer() { return this.#searchBuffer; }

  get activeColumn() {
    return this.#columns.at(-1) ?? null;
  }

  get selectedPath() {
    const col = this.activeColumn;
    if (!col) return this.#basePath;
    const item = col.entries[col.cursor];
    return item ? item.path : col.dirPath;
  }

  clearSearch() {
    this.#searchBuffer = '';
    this.#searchOriginCursor = -1;
  }

  async init(targetPath = this.#basePath, { separator = '/' } = {}) {
    this.#columns = [];
    this.clearSearch();
    await this.#pushColumn(this.#basePath);

    // If targetPath is deeper than basePath, walk down to select it
    if (targetPath && targetPath !== this.#basePath) {
      const baseNorm = this.#basePath.replace(/[\\/]+$/, '');
      const targetNorm = targetPath.replace(/[\\/]+$/, '');
      if (targetNorm.toLowerCase().startsWith(baseNorm.toLowerCase())) {
        const rel = targetNorm.slice(baseNorm.length).replace(/^[\\/]+/, '');
        const parts = rel ? rel.split(/[\\/]+/).filter(Boolean) : [];
        for (const part of parts) {
          const col = this.activeColumn;
          if (!col) break;
          const idx = col.entries.findIndex(e => e.name.toLowerCase() === part.toLowerCase());
          if (idx < 0) break;
          col.cursor = idx;
          if (part !== parts.at(-1)) {
            await this.#pushColumn(col.entries[idx].path);
          }
        }
      }
    }
    return this;
  }

  async #pushColumn(dirPath) {
    let entries = [];
    try {
      entries = await this.#listDirs(dirPath);
    } catch {
      entries = [];
    }
    const title = dirPath.split(/[\\/]/).filter(Boolean).at(-1) || dirPath;
    this.#columns.push({ dirPath, title, entries, cursor: 0 });
  }

  moveUp() {
    this.clearSearch();
    const col = this.activeColumn;
    if (!col || !col.entries.length) return;
    col.cursor = Math.max(0, col.cursor - 1);
  }

  moveDown() {
    this.clearSearch();
    const col = this.activeColumn;
    if (!col || !col.entries.length) return;
    col.cursor = Math.min(col.entries.length - 1, col.cursor + 1);
  }

  moveHome() {
    this.clearSearch();
    const col = this.activeColumn;
    if (!col || !col.entries.length) return;
    col.cursor = 0;
  }

  moveEnd() {
    this.clearSearch();
    const col = this.activeColumn;
    if (!col || !col.entries.length) return;
    col.cursor = col.entries.length - 1;
  }

  movePageUp(step = 10) {
    this.clearSearch();
    const col = this.activeColumn;
    if (!col || !col.entries.length) return;
    col.cursor = Math.max(0, col.cursor - Math.max(1, step));
  }

  movePageDown(step = 10) {
    this.clearSearch();
    const col = this.activeColumn;
    if (!col || !col.entries.length) return;
    col.cursor = Math.min(col.entries.length - 1, col.cursor + Math.max(1, step));
  }

  async enterChild() {
    this.clearSearch();
    const col = this.activeColumn;
    if (!col || !col.entries.length) return false;
    const item = col.entries[col.cursor];
    if (!item) return false;
    await this.#pushColumn(item.path);
    return true;
  }

  leaveParent() {
    this.clearSearch();
    if (this.#columns.length <= 1) {
      return { exitToMap: true };
    }
    this.#columns.pop();
    return { exitToMap: false };
  }

  jumpSearch(char) {
    const col = this.activeColumn;
    if (!col || !col.entries.length) return -1;
    if (!this.#searchBuffer) {
      this.#searchOriginCursor = col.cursor;
    }
    this.#searchBuffer += char;
    return this.#applySearch(col, this.#searchOriginCursor);
  }

  backspaceSearch() {
    const col = this.activeColumn;
    if (!this.#searchBuffer) return;
    this.#searchBuffer = Array.from(this.#searchBuffer).slice(0, -1).join('');
    if (!this.#searchBuffer) {
      this.#searchOriginCursor = -1;
    } else if (col) {
      this.#applySearch(col, this.#searchOriginCursor);
    }
  }

  nextMatch() {
    const col = this.activeColumn;
    if (!this.#searchBuffer || !col) return -1;
    return this.#applySearch(col, col.cursor, { direction: 1 });
  }

  prevMatch() {
    const col = this.activeColumn;
    if (!this.#searchBuffer || !col) return -1;
    return this.#applySearch(col, col.cursor, { direction: -1 });
  }

  #applySearch(col, afterIndex, { direction = 1 } = {}) {
    const q = this.#searchBuffer.normalize('NFC').toLowerCase();
    const n = col.entries.length;
    if (!n) return -1;
    const step = direction < 0 ? -1 : 1;
    const start = afterIndex >= 0
      ? ((afterIndex + step) % n + n) % n
      : (step < 0 ? n - 1 : 0);
    for (let o = 0; o < n; o++) {
      const i = ((start + o * step) % n + n) % n;
      if (col.entries[i].name.normalize('NFC').toLowerCase().startsWith(q)) { col.cursor = i; return i; }
    }
    for (let o = 0; o < n; o++) {
      const i = ((start + o * step) % n + n) % n;
      if (col.entries[i].name.normalize('NFC').toLowerCase().includes(q)) { col.cursor = i; return i; }
    }
    return -1;
  }

  async refreshActiveColumn() {
    const col = this.activeColumn;
    if (!col) return;
    const prevName = col.entries[col.cursor]?.name;
    try {
      col.entries = await this.#listDirs(col.dirPath);
    } catch {
      col.entries = [];
    }
    if (prevName) {
      const idx = col.entries.findIndex(e => e.name === prevName);
      col.cursor = idx >= 0 ? idx : Math.min(col.cursor, Math.max(0, col.entries.length - 1));
    } else {
      col.cursor = 0;
    }
  }
}
