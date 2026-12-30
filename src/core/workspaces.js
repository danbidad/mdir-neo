import os from 'node:os';
import { localLocation } from '../vfs/uri.js';

export const BOOKMARK_SLOTS = Object.freeze(['1', '2', '3', '4', '5', '6', '7']);

export const WORKSPACE_SLOTS = Object.freeze(['~', ...BOOKMARK_SLOTS, '9', '0']);

export function buildBookmarkMenuItems({ workspaces, qcd = [], formatDisplayPath = loc => loc?.path ?? '' } = {}) {
  const tildeWs = workspaces?.getSlot?.('~') ?? null;
  const tildeLoc = tildeWs?.location ?? tildeWs?.homeLocation ?? null;
  const tildeDetail = tildeLoc ? formatDisplayPath(tildeLoc) : '';
  const tildePath = tildeLoc?.path ?? null;
  const items = [
    { hotkey: '~', label: '홈 (고정 · 설정 불가)', detail: tildeDetail, slotIndex: '~', path: tildePath, readOnlySlot: true },
  ];
  for (const slotKey of BOOKMARK_SLOTS) {
    const i = Number(slotKey);
    const slot = qcd[i];
    items.push({
      hotkey: slotKey,
      label: slot ? `${i}번: ${slot.name}` : `${i}번: (비어 있음)`,
      detail: slot?.path || '',
      slotIndex: i,
      path: slot?.path || null,
      readOnlySlot: false,
    });
  }
  return items;
}

export function createWorkspaceSlotState(slot, {
  location = null,
  homeLocation = null,
  label = '',
  kind = 'local',
  sftpProfile = null,
  archiveSession = null,
  returnSlot = null,
} = {}) {
  return {
    slot,
    kind, // 'local' | 'archive' | 'sftp'
    opened: Boolean(location),
    location,
    homeLocation: homeLocation ?? location,
    label,
    sftpProfile,
    archiveSession,
    returnSlot,
    entries: [],
    cursor: 0,
    cursorPath: null,
    selection: new Set(),
    sort: { mode: 'name', descending: false },
    filter: { spec: '', showHidden: false },
    navHistory: location ? [{ ...location }] : [],
    navIndex: location ? 0 : -1,
  };
}

/**
 * Manages all 10 MDIR workspace slots (~, 1..7, 9=Archive, 0=SFTP) and the
 * shared file clipboard (Shift+C copy / Shift+X cut / Shift+V paste).
 */
export class WorkspaceManager {
  #slots = new Map();
  #activeSlot = '~';
  #homeDir;
  #platform;
  #clipboard = null; // { mode: 'copy' | 'cut', sourceSlot, sourceLocation, items: VfsEntry[] }

  constructor({ launchLocation, homeDir = os.homedir(), qcd = [], platform = process.platform } = {}) {
    this.#homeDir = homeDir;
    this.#platform = platform;
    const launch = launchLocation ?? localLocation(process.cwd(), platform);
    const userHome = localLocation(homeDir, platform);

    for (const slot of WORKSPACE_SLOTS) {
      if (slot === '~') {
        this.#slots.set('~', createWorkspaceSlotState('~', {
          location: launch,
          homeLocation: userHome,
          label: 'HOME',
          kind: 'local',
        }));
      } else if (slot === '9') {
        this.#slots.set('9', createWorkspaceSlotState('9', {
          label: 'ARC',
          kind: 'archive',
        }));
      } else if (slot === '0') {
        this.#slots.set('0', createWorkspaceSlotState('0', {
          label: 'SFTP',
          kind: 'sftp',
        }));
      } else {
        const idx = Number(slot);
        const saved = qcd[idx];
        const homeLoc = saved?.path ? (saved.path.startsWith('sftp://') ? null : localLocation(saved.path, platform)) : null;
        this.#slots.set(slot, createWorkspaceSlotState(slot, {
          location: null,
          homeLocation: homeLoc,
          label: saved?.name ?? '',
          kind: saved?.sftpProfile ? 'sftp' : 'local',
          sftpProfile: saved?.sftpProfile ?? null,
        }));
      }
    }
  }

  get activeSlot() { return this.#activeSlot; }
  get current() { return this.#slots.get(this.#activeSlot); }
  get clipboard() { return this.#clipboard; }

  getSlot(slot) {
    return this.#slots.get(String(slot)) ?? null;
  }

  listSlots() {
    return WORKSPACE_SLOTS.map(s => this.#slots.get(s));
  }

  badgeFor(slot = this.#activeSlot) {
    const ws = this.#slots.get(String(slot));
    if (!ws) return `[${slot}]`;
    if (ws.slot === '9' || ws.kind === 'archive') return '[9:ARC]';
    if (ws.kind === 'sftp') return `[${ws.slot}:SFTP]`;
    return `[${ws.slot}]`;
  }

  setClipboard(mode, sourceSlot, sourceLocation, items) {
    if (!items?.length) {
      this.#clipboard = null;
      return;
    }
    this.#clipboard = {
      mode: mode === 'cut' ? 'cut' : 'copy',
      sourceSlot,
      sourceLocation,
      items: [...items],
    };
  }

  clearClipboard() {
    this.#clipboard = null;
  }

  /**
   * Sync bookmark slots 1..7 from updated config.qcd.
   */
  syncBookmarks(qcd = []) {
    for (const slotKey of BOOKMARK_SLOTS) {
      const i = Number(slotKey);
      const ws = this.#slots.get(slotKey);
      const saved = qcd[i];
      if (!saved?.path) {
        if (!ws.opened) {
          ws.homeLocation = null;
          ws.label = '';
          ws.sftpProfile = null;
          ws.kind = 'local';
        }
      } else {
        ws.label = saved.name || '';
        ws.sftpProfile = saved.sftpProfile ?? null;
        if (!saved.path.startsWith('sftp://')) {
          ws.homeLocation = localLocation(saved.path);
        }
      }
    }
  }

  /**
   * Register a local or SFTP bookmark home on slot 1..7 and optionally activate it.
   */
  registerSlot(slot, { location, homeLocation, label = '', kind = 'local', sftpProfile = null, activate = true }) {
    const key = String(slot);
    const ws = this.#slots.get(key);
    if (!ws) return null;
    ws.kind = kind;
    ws.homeLocation = homeLocation ?? location;
    ws.location = location ?? ws.homeLocation;
    ws.opened = Boolean(ws.location);
    ws.label = label;
    ws.sftpProfile = sftpProfile;
    if (activate) this.#activeSlot = key;
    return ws;
  }

  /**
   * Activate a workspace slot following Spec 3 D1 / D7 / D8.
   * Returns an instruction object for the controller to execute.
   */
  activateSlot(slot) {
    const key = String(slot);
    const ws = this.#slots.get(key);
    if (!ws) return { action: 'noop' };

    // Slot 9: dedicated archive workspace
    if (key === '9') {
      if (!ws.opened || !ws.location) {
        return { action: 'empty-archive', slot: '9' };
      }
      if (this.#activeSlot === '9') {
        // Re-pressing 9 while in archive returns to archive root '/'
        return { action: 'go-home', slot: '9', location: { ...ws.location, path: '/' } };
      }
      this.#activeSlot = '9';
      return { action: 'switch', slot: '9', location: ws.location };
    }

    // Slot 0: dedicated default SFTP workspace
    if (key === '0') {
      if (!ws.opened || !ws.location) {
        return { action: 'needs-sftp-connect', slot: '0' };
      }
      if (this.#activeSlot === '0') {
        return { action: 'go-home', slot: '0', location: ws.homeLocation ?? ws.location };
      }
      this.#activeSlot = '0';
      return { action: 'switch', slot: '0', location: ws.location };
    }

    // Slot ~: launch dir on switch, user $HOME on re-press
    if (key === '~') {
      if (this.#activeSlot === '~') {
        const userHome = localLocation(this.#homeDir, this.#platform);
        ws.location = userHome;
        return { action: 'go-home', slot: '~', location: userHome };
      }
      this.#activeSlot = '~';
      return { action: 'switch', slot: '~', location: ws.location };
    }

    // Slots 1..7: bookmark + independent workspace
    if (!ws.opened && !ws.homeLocation && !ws.sftpProfile) {
      return { action: 'needs-register', slot: key };
    }
    if (this.#activeSlot === key) {
      const home = ws.homeLocation ?? ws.location;
      if (home) {
        ws.location = home;
        return { action: 'go-home', slot: key, location: home };
      }
      return { action: 'noop' };
    }
    if (!ws.opened) {
      ws.opened = true;
      ws.location = ws.homeLocation;
    }
    this.#activeSlot = key;
    return { action: 'switch', slot: key, location: ws.location };
  }

  /**
   * Open an archive in dedicated slot 9, preserving the caller workspace untouched.
   */
  openArchiveInSlot9(archiveLocation, archiveSession) {
    const returnSlot = this.#activeSlot === '9' ? (this.#slots.get('9').returnSlot ?? '~') : this.#activeSlot;
    const ws9 = this.#slots.get('9');
    ws9.kind = 'archive';
    ws9.opened = true;
    ws9.location = archiveLocation;
    ws9.homeLocation = { ...archiveLocation, path: '/' };
    ws9.archiveSession = archiveSession;
    ws9.returnSlot = returnSlot;
    ws9.cursor = 0;
    ws9.cursorPath = null;
    ws9.selection = new Set();
    this.#activeSlot = '9';
    return ws9;
  }

  /**
   * Leave slot 9 back to the caller workspace (while keeping slot 9 mounted for quick return).
   */
  leaveArchiveToCaller() {
    const ws9 = this.#slots.get('9');
    const targetSlot = ws9.returnSlot && ws9.returnSlot !== '9' ? ws9.returnSlot : '~';
    this.#activeSlot = targetSlot;
    return this.#slots.get(targetSlot);
  }

  /**
   * Open SFTP connection in slot `0` (default) or `1..7`.
   */
  bindSftpSlot(slot, location, profile) {
    const key = String(slot ?? '0');
    const ws = this.#slots.get(key);
    if (!ws) return null;
    ws.kind = 'sftp';
    ws.opened = true;
    ws.location = location;
    ws.homeLocation = location;
    ws.sftpProfile = profile;
    ws.label = profile?.name || profile?.host || 'SFTP';
    ws.cursor = 0;
    ws.cursorPath = null;
    ws.selection = new Set();
    this.#activeSlot = key;
    return ws;
  }

  disconnectSftpSlot(slot) {
    const key = String(slot);
    const ws = this.#slots.get(key);
    if (!ws || ws.kind !== 'sftp') return;
    ws.opened = false;
    ws.location = null;
    ws.entries = [];
    ws.selection = new Set();
    if (key === '0') {
      ws.homeLocation = null;
      ws.sftpProfile = null;
    }
    if (this.#activeSlot === key) {
      this.#activeSlot = '~';
    }
  }

  /**
   * Resolve path for Dir Picker workspace quick-fill (Spec 5 D3):
   * First press returns current working path of that slot;
   * re-press returns that slot's home path.
   */
  getPickerPathForSlot(slot, { preferHome = false } = {}) {
    const ws = this.#slots.get(String(slot));
    if (!ws) return null;
    if (preferHome) {
      return ws.homeLocation ?? ws.location ?? null;
    }
    return ws.location ?? ws.homeLocation ?? null;
  }
}
