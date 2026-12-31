/**
 * Miller Columns state manager for deep local MCD navigation and SFTP lazy MCD.
 */
export class MillerColumnsState {
  #columns = []; // Array<{ dirPath: string, title: string, entries: Array<{ name, path }>, cursor: number }>
  #listDirs;
  #basePath;
  #searchBuffer = '';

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
  }

  async init(targetPath = this.#basePath, { separator = '/' } = {}) {
    this.#columns = [];
    this.#searchBuffer = '';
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
    this.#searchBuffer = '';
    const col = this.activeColumn;
    if (!col || !col.entries.length) return;
    col.cursor = Math.max(0, col.cursor - 1);
  }

  moveDown() {
    this.#searchBuffer = '';
    const col = this.activeColumn;
    if (!col || !col.entries.length) return;
    col.cursor = Math.min(col.entries.length - 1, col.cursor + 1);
  }

  moveHome() {
    this.#searchBuffer = '';
    const col = this.activeColumn;
    if (!col || !col.entries.length) return;
    col.cursor = 0;
  }

  moveEnd() {
    this.#searchBuffer = '';
    const col = this.activeColumn;
    if (!col || !col.entries.length) return;
    col.cursor = col.entries.length - 1;
  }

  movePageUp(step = 10) {
    this.#searchBuffer = '';
    const col = this.activeColumn;
    if (!col || !col.entries.length) return;
    col.cursor = Math.max(0, col.cursor - Math.max(1, step));
  }

  movePageDown(step = 10) {
    this.#searchBuffer = '';
    const col = this.activeColumn;
    if (!col || !col.entries.length) return;
    col.cursor = Math.min(col.entries.length - 1, col.cursor + Math.max(1, step));
  }

  async enterChild() {
    this.#searchBuffer = '';
    const col = this.activeColumn;
    if (!col || !col.entries.length) return false;
    const item = col.entries[col.cursor];
    if (!item) return false;
    await this.#pushColumn(item.path);
    return true;
  }

  leaveParent() {
    this.#searchBuffer = '';
    if (this.#columns.length <= 1) {
      return { exitToMap: true };
    }
    this.#columns.pop();
    return { exitToMap: false };
  }

  jumpSearch(char) {
    const col = this.activeColumn;
    if (!col || !col.entries.length) return -1;
    this.#searchBuffer += char;
    return this.#applySearch(col, -1);
  }

  backspaceSearch() {
    const col = this.activeColumn;
    if (!this.#searchBuffer) return;
    this.#searchBuffer = Array.from(this.#searchBuffer).slice(0, -1).join('');
    if (this.#searchBuffer && col) this.#applySearch(col, -1);
  }

  nextMatch() {
    const col = this.activeColumn;
    if (!this.#searchBuffer || !col) return -1;
    return this.#applySearch(col, col.cursor);
  }

  #applySearch(col, afterIndex) {
    const q = this.#searchBuffer.normalize('NFC').toLowerCase();
    const n = col.entries.length;
    const start = afterIndex >= 0 ? (afterIndex + 1) % n : 0;
    for (let o = 0; o < n; o++) {
      const i = (start + o) % n;
      if (col.entries[i].name.normalize('NFC').toLowerCase().startsWith(q)) { col.cursor = i; return i; }
    }
    for (let o = 0; o < n; o++) {
      const i = (start + o) % n;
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
