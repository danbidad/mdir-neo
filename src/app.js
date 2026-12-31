import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path, { posix } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createWriteStream } from 'node:fs';
import { getConfigPaths } from './config/paths.js';
import { createNavigationStore, setQcdSlot } from './config/navigation-store.js';
import { resolveTheme } from './config/themes/index.js';
import { CommandLineController } from './core/cmdline-controller.js';
import { DriveCache } from './core/drives.js';
import { createImeMonitor } from './core/ime-status.js';
import { detectEnvironment } from './core/env-detect.js';
import { compileFileSpec, filterEntries, findNextMatch, findPrevMatch } from './core/filtering.js';
import { createLink, updateSymlinkTarget } from './core/link-operations.js';
import {
  computeDirectorySize,
  expandDirectoryNode,
  expandEllipsisNode,
  filterSpatialRows,
  findBestNodeForPath,
  flattenSpatialMap,
  insertDirectoryNode,
  jumpSearchMap,
  loadMcdCache,
  moveFirstChild,
  moveParent,
  moveSameDepth,
  refreshDepthFourChildren,
  removeDirectoryNode,
  renameDirectoryNode,
  saveMcdCache,
  scanSpatialMap,
} from './core/mcd-map.js';
import { buildImagePreview, isImageFile, isPdfFile, loadPdfPage } from './core/media-preview.js';
import { MillerColumnsState } from './core/miller-columns.js';
import { formatExecutablePrefill } from './core/shell-escape.js';
import { sortEntries } from './core/sorting.js';
import { loadSshConfigHosts } from './core/ssh-config.js';
import { detectJobTarget, expandCommandTemplate, filterJobsForTarget } from './core/templates.js';
import { TextEditorBuffer } from './core/text-editor-buffer.js';
import { openViewer } from './core/viewer.js';
import { WorkspaceManager, buildBookmarkMenuItems } from './core/workspaces.js';
import { isJumpSearchChar, resolveCommandLetter, resolveFileListKey, resolveWorkspaceSlot } from './input/keymap.js';
import { TerminalInput } from './input/terminal-input.js';
import { CLEAR_SCREEN, CURSOR_SHOW, SGR_RESET, SYNC_END, moveTo } from './renderer/ansi.js';
import { captureShellScreen } from './renderer/console-capture.js';
import { playCloseCurtain, playOpenCurtain, playOpenCurtainOverlay, shouldAnimate } from './renderer/curtain-animation.js';
import { ScreenRenderer } from './renderer/screen-renderer.js';
import { detectShell } from './shell/platform.js';
import { openWithDefaultApp, runShellCommand } from './shell/runner.js';
import { fileGrid, moveInGrid } from './ui/layout.js';
import { formatByteSize, formatInteger } from './ui/number-format.js';
import {
  renderCmdConfirmModal,
  renderConfirmModal,
  renderInputModal,
  renderMenuModal,
  renderOutputModal,
  renderProgressModal,
} from './ui/modals/CommonModals.js';
import { DirPickerController, renderDirPickerModal } from './ui/modals/DirPickerModal.js';
import {
  buildMcdPulldownCategories,
  buildPulldownCategories,
  createPulldownMenuState,
  handlePulldownMenuKey,
  renderPulldownMenu,
} from './ui/modals/PulldownMenuModal.js';
import { SftpConnectController, renderSftpConnectModal } from './ui/modals/SftpConnectModal.js';
import { EditorController, renderEditorView } from './ui/views/EditorView.js';
import { computeMainLayout, renderMainScreen } from './ui/views/MainScreenView.js';
import { buildNcdLayout, computeMcdScrollPlan, findMcdDiagonalTarget, findMcdPageTarget, renderMcdView } from './ui/views/McdSpatialView.js';
import { renderSetupView, SetupController } from './ui/views/SetupView.js';
import { renderViewerView } from './ui/views/ViewerView.js';
import { ArchiveVfs } from './vfs/archive-vfs.js';
import { LocalVfs } from './vfs/local-vfs.js';
import { VfsRegistry } from './vfs/registry.js';
import { SftpVfs } from './vfs/sftp-vfs.js';
import { runTransfer as runVfsTransfer } from './vfs/transfer.js';
import { localLocation, parseVfsUri } from './vfs/uri.js';
import { runArchiveOperation } from './core/archive-operations.js';

const selectable = entry => entry && !['drive', 'parent'].includes(entry.kind);
const ENCODING_CYCLE = ['utf8', 'cp949', 'euc-kr'];

/**
 * Direct-ANSI MDIR Application Controller implementing all 10 finalized specs.
 */
export class MdirApp {
  constructor({
    startPath = process.cwd(),
    startInMcd = false,
    mcdOnly = false,
    themeOverride = null,
    colorModeOverride = null,
    noAnimation = false,
    printCwdFile = null,
    stdin = process.stdin,
    stdout = process.stdout,
    env = process.env,
    platform = process.platform,
    configPaths = getConfigPaths({ platform, env }),
  } = {}) {
    this.startPath = startPath;
    this.startInMcd = startInMcd;
    this.mcdOnly = mcdOnly;
    this.mcdSelectedPath = null;
    this.mcdCancelled = false;
    this.themeOverride = themeOverride;
    this.colorModeOverride = colorModeOverride;
    this.noAnimation = noAnimation;
    this.printCwdFile = printCwdFile;
    this.stdin = stdin;
    this.stdout = stdout;
    this.env = env;
    this.platform = platform;
    this.configPaths = configPaths;

    this.localVfs = new LocalVfs();
    this.sftpVfs = new SftpVfs();
    this.registry = new VfsRegistry();
    this.registry.register(this.localVfs);
    this.registry.register(this.sftpVfs);

    this.driveCache = new DriveCache({ platform });
    this.cmdline = new CommandLineController();
    this.shell = detectShell({ env, platform });

    this.screen = 'files'; // 'files' | 'mcd' | 'viewer' | 'editor' | 'setup'
    this.modal = null; // { type, ... }
    this.searchBuffer = '';
    this.statusMessage = '';
    this.statusTimer = null;
    this.diskSpace = null;
    this.visibleEntries = [];
    this.dirCursorMemory = new Map();
    this.dirColumnModes = new Map();
    this.imeMode = null;
    this.imeMonitor = null;
    this.terminalFocused = true;

    this.mcdState = null;
    this.mcdMemoryCache = new Map();
    this.viewerState = null;
    this.editorCtrl = null;
    this.setupCtrl = null;
    this.envInfo = null;
    this.sessionTempDir = null;
    this.archiveCache = null;
    this.archiveVfs = null;
    this.running = false;
    this.exitResolver = null;
    this.shellBackdrop = null;
    this._usedOverlayCurtain = false;
    this._openingCurtain = false;
  }

  get config() { return this.store.config; }
  get theme() {
    return resolveTheme(this.themeOverride ?? this.config.theme, this.config.themeOverrides);
  }
  get ws() { return this.workspaces.current; }

  setStatus(message, durationMs = 3000) {
    this.statusMessage = message || '';
    clearTimeout(this.statusTimer);
    if (message && durationMs > 0) {
      this.statusTimer = setTimeout(() => {
        this.statusMessage = '';
        this.requestRender();
      }, durationMs);
    }
    this.requestRender();
  }

  async init() {
    this.store = await createNavigationStore(this.configPaths, { platform: this.platform });
    this.cmdline.setHistory(this.store.commandHistory.entries);

    this.sessionTempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mdir-session-'));
    this.archiveVfs = new ArchiveVfs(this.registry, { tempRoot: path.join(this.sessionTempDir, 'arc-cache') });
    this.registry.register(this.archiveVfs);

    this.workspaces = new WorkspaceManager({
      launchLocation: localLocation(this.startPath, this.platform),
      homeDir: os.homedir(),
      qcd: this.config.qcd,
    });

    this.renderer = new ScreenRenderer({
      stdout: this.stdout,
      env: this.env,
      platform: this.platform,
      asciiBorders: this.config.asciiBorders,
      colorMode: this.colorModeOverride ?? this.config.colorMode,
      vscodeHighContrast: this.config.vscodeHighContrast,
    });

    // Track local IME state and enforce English on shortcut screens.
    this.imeMonitor = createImeMonitor({
      platform: this.platform,
      env: this.env,
      stdout: this.stdout,
      cacheDir: this.configPaths.cache,
      initialPolicy: 'en',
      onChange: mode => {
        if (mode !== this.imeMode) {
          this.imeMode = mode;
          if (!this._openingCurtain) this.requestRender();
        }
      },
    });

    // Silent background environment probe (never blocks startup or shows popups)
    this.envPromise = detectEnvironment({ platform: this.platform, env: this.env })
      .then(info => { this.envInfo = info; })
      .catch(() => {});

    // Background Windows drive cache refresh (fast stat/statfs entries first, labels follow silently)
    if (this.platform === 'win32') {
      this.driveRefreshPromise = this.driveCache.refresh().then(() => {
        if (this.ws.location?.scheme === 'local' && !this._openingCurtain) {
          this.rebuildVisibleEntries();
          this.requestRender();
        }
      }).catch(() => {});
      this.driveFastPromise = this.driveCache.fastReady.catch(() => {});
    } else {
      this.driveRefreshPromise = Promise.resolve();
      this.driveFastPromise = Promise.resolve();
    }
  }

  async start() {
    this._openingCurtain = true;
    await this.init();
    this.running = true;

    let emergencyCleanupStarted = false;
    const cleanupSignals = async () => {
      if (emergencyCleanupStarted) return;
      emergencyCleanupStarted = true;
      await this.forceEmergencyCleanup();
      process.exit(1);
    };
    this._sigHandler = cleanupSignals;
    process.on('SIGINT', cleanupSignals);
    process.on('SIGTERM', cleanupSignals);

    const animate = shouldAnimate({
      stdout: this.stdout,
      width: this.renderer.width,
      height: this.renderer.height,
      env: this.env,
      enabled: this.config.openCloseAnimation && !this.noAnimation,
    });
    if (animate) {
      this.shellBackdrop = await captureShellScreen({
        width: this.renderer.width,
        height: this.renderer.height,
        platform: this.platform,
        env: this.env,
        cacheDir: this.configPaths.cache,
      });
    }

    // Run directory listing and drive scanning in parallel with the opening curtain so the
    // very first painted frame already has the final entry count and column layout.
    const loadPromise = this.loadLocation(this.ws.location, { recordHistory: true });
    const driveWait = this.platform === 'win32'
      ? Promise.race([this.driveFastPromise, new Promise(r => setTimeout(r, 500))])
      : Promise.resolve();
    const startupDataPromise = Promise.all([loadPromise, driveWait]).then(() => {
      this.rebuildVisibleEntries();
    });

    let skippedChunk = null;
    if (animate) {
      const sizeOnly = {
        width: this.renderer.width,
        height: this.renderer.height,
        defaultStyle: { fg: this.theme.text, bg: this.theme.background },
      };
      const options = {
        stdin: this.stdin,
        bg: this.theme.background,
        // Use neutral white divider instead of theme.border ('cyan', which renders greenish on several palettes).
        edgeFg: 'white',
        ascii: this.renderer.asciiBorders,
        revealSource: false,
      };
      let curtainPromise;
      if (this.shellBackdrop) {
        this.renderer.enterAltScreen();
        this.renderer.loadBuffer(this.shellBackdrop);
        this.renderer.flush();
        curtainPromise = playOpenCurtain(this.renderer, sizeOnly, {
          ...options,
          backdrop: this.shellBackdrop,
          splitBackdrop: true,
          flushFinal: false,
        });
      } else {
        this._usedOverlayCurtain = true;
        curtainPromise = playOpenCurtainOverlay(this.renderer, sizeOnly, {
          ...options,
          stdout: this.stdout,
        });
      }
      [skippedChunk] = await Promise.all([curtainPromise, startupDataPromise]);
      if (this._usedOverlayCurtain && !this.shellBackdrop) {
        this.renderer.enterAltScreen();
      }
    } else {
      this.renderer.enterAltScreen();
      await startupDataPromise;
    }
    this._openingCurtain = false;

    if (this.startInMcd) {
      await this.openMcd({ caller: 'main' });
    } else {
      this.renderNow({ forceFull: true });
    }

    this.detachResize = this.renderer.attachResize(() => {
      if (this.screen === 'viewer' && this.viewerState?.kind === 'image' && this.viewerState.filePath) {
        const target = this.viewerState;
        buildImagePreview(target.filePath, {
          width: this.renderer.width,
          height: this.renderer.height,
          envInfo: this.envInfo,
          cacheDir: this.configPaths.cache,
          platform: this.platform,
        }).then(imagePreview => {
          if (this.screen === 'viewer' && this.viewerState === target) {
            target.imagePreview = imagePreview;
            target.graphicRenderedKey = null;
            this.renderNow({ forceFull: true });
          }
        }).catch(() => {});
        return;
      }
      this.renderNow({ forceFull: true });
    });

    this.input = new TerminalInput({ stdin: this.stdin, stdout: this.stdout });
    this.input.on('key', ev => {
      this.handleKey(ev).catch(err => {
        this.setStatus(`오류: ${err.message}`);
      });
    });

    if (skippedChunk) {
      this.stdin.emit('data', skippedChunk);
    }

    await new Promise(resolve => { this.exitResolver = resolve; });
  }

  async shutdown({ animate = true } = {}) {
    if (!this.running) return;
    this.running = false;
    clearTimeout(this.statusTimer);
    process.off('SIGINT', this._sigHandler);
    process.off('SIGTERM', this._sigHandler);
    this.detachResize?.();
    this.input?.dispose();
    const imeCleanup = this.imeMonitor?.dispose();

    const doCloseAnim = animate && shouldAnimate({
      stdout: this.stdout,
      width: this.renderer.width,
      height: this.renderer.height,
      env: this.env,
      enabled: this.config.openCloseAnimation && !this.noAnimation,
    });

    if (doCloseAnim) {
      await playCloseCurtain(this.renderer, this.renderer.frontBuffer.clone(), {
        bg: this.theme.background,
        edgeFg: 'white',
        ascii: this.renderer.asciiBorders,
        backdrop: this.shellBackdrop,
        splitBackdrop: Boolean(this.shellBackdrop),
      });
    }

    await imeCleanup;
    this.renderer.dispose();
    if (this._usedOverlayCurtain && !this.shellBackdrop) {
      this.stdout.write(SGR_RESET + CLEAR_SCREEN);
    }

    // Persist last local cwd if requested
    if (this.printCwdFile) {
      if (this.mcdOnly) {
        if (!this.mcdCancelled && this.mcdSelectedPath) {
          await fs.writeFile(this.printCwdFile, this.mcdSelectedPath + '\n', 'utf8').catch(() => {});
        }
      } else {
        const localLoc = this.ws.location?.scheme === 'local'
          ? this.ws.location.path
          : this.workspaces.getSlot('~')?.location?.path;
        if (localLoc) {
          await fs.writeFile(this.printCwdFile, localLoc + '\n', 'utf8').catch(() => {});
        }
      }
    } else if (this.mcdOnly && !this.mcdCancelled && this.mcdSelectedPath) {
      this.stdout.write(this.mcdSelectedPath + '\n');
    }

    await this.cleanupResources();
    // Ensure terminal restore sequences are flushed before returning control to the shell.
    if (this.stdout?.isTTY && typeof this.stdout.write === 'function') {
      await new Promise(resolve => this.stdout.write('', () => resolve()));
    }
    this.exitResolver?.();
  }

  forceEmergencyCleanup() {
    clearTimeout(this.statusTimer);
    try { this.input?.dispose(); } catch {}
    let imeCleanup;
    try { imeCleanup = this.imeMonitor?.dispose(); } catch {}
    if (this._openingCurtain && this._usedOverlayCurtain && !this.renderer?.inAltScreen) {
      try { this.stdout.write(SYNC_END + SGR_RESET + CURSOR_SHOW); } catch {}
    }
    try { this.renderer?.dispose(); } catch {}
    if (this.sessionTempDir) {
      fs.rm(this.sessionTempDir, { recursive: true, force: true }).catch(() => {});
    }
    return Promise.resolve(imeCleanup).catch(() => {});
  }

  async cleanupResources() {
    await this.viewerState?.session?.close?.().catch(() => {});
    await this.sftpVfs.disconnectAll().catch(() => {});
    await this.archiveVfs?.closeAll?.().catch(() => {});
    await this.store?.flush?.().catch(() => {});
    if (this.sessionTempDir) {
      await fs.rm(this.sessionTempDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  requestRender({ immediate = false, forceFull = false } = {}) {
    if (!this.renderer || this._openingCurtain) return;
    if (forceFull) {
      this.renderNow({ forceFull: true });
      return;
    }
    this.renderer.scheduleRender(() => this.renderNow(), { immediate });
  }

  isTextInputActive() {
    if (this.modal) return ['input', 'sftp-connect', 'dir-picker'].includes(this.modal.type);
    return this.screen === 'editor' || (this.screen === 'files' && Boolean(this.cmdline?.focused));
  }

  syncImePolicy() {
    if (this.terminalFocused === false) {
      this.imeMonitor?.setPolicy('paused');
      return;
    }
    this.imeMonitor?.setPolicy(this.isTextInputActive() ? 'free' : 'en');
  }

  renderNow({ flush = true, forceFull = false } = {}) {
    this.syncImePolicy();
    if (!this.renderer) return;
    const theme = this.theme;
    const ascii = this.renderer.asciiBorders;
    const buf = this.renderer.beginFrame({ fg: theme.text, bg: theme.background });

    let cursorPos = null;
    const noColor = this.renderer.noColor;
    if (this.screen === 'mcd' && this.mcdState) {
      renderMcdView(buf, this.mcdState, theme, { ascii, noColor });
    } else if (this.screen === 'viewer' && this.viewerState) {
      renderViewerView(buf, this.viewerState, theme, { noColor });
    } else if (this.screen === 'editor' && this.editorCtrl) {
      cursorPos = renderEditorView(buf, this.editorCtrl, theme, { ascii, noColor });
    } else if (this.screen === 'setup' && this.setupCtrl) {
      renderSetupView(buf, this.setupCtrl, theme, { ascii, noColor });
    } else {
      cursorPos = renderMainScreen(buf, {
        location: this.ws.location,
        workspaceBadge: this.workspaces.badgeFor(),
        displayPath: this.formatDisplayPath(this.ws.location),
        visibleEntries: this.visibleEntries,
        cursor: this.ws.cursor,
        selection: this.ws.selection,
        columnMode: this.getCurrentColumnMode(),
        sort: this.ws.sort,
        diskSpace: this.diskSpace,
        statusMessage: this.statusMessage,
        searchBuffer: this.searchBuffer,
        clipboard: this.workspaces.clipboard,
        cmdline: this.cmdline,
        imeMode: this.imeMode,
      }, theme, { ascii, noColor });
    }

    // Active modal overlay
    if (this.modal) {
      switch (this.modal.type) {
        case 'pulldown':
          cursorPos = renderPulldownMenu(buf, this.modal, theme, { ascii, noColor });
          break;
        case 'dir-picker':
          cursorPos = renderDirPickerModal(buf, this.modal.ctrl, theme, { ascii, noColor });
          break;
        case 'sftp-connect':
          cursorPos = renderSftpConnectModal(buf, this.modal.ctrl, theme, { ascii, noColor });
          break;
        case 'confirm':
          cursorPos = renderConfirmModal(buf, this.modal, theme, { ascii, noColor });
          break;
        case 'cmd-confirm':
          cursorPos = renderCmdConfirmModal(buf, this.modal, theme, { ascii, noColor });
          break;
        case 'input':
          cursorPos = renderInputModal(buf, this.modal, theme, { ascii, noColor });
          break;
        case 'menu':
          cursorPos = renderMenuModal(buf, this.modal, theme, { ascii, noColor });
          break;
        case 'progress':
          cursorPos = renderProgressModal(buf, this.modal, theme, { ascii, noColor });
          break;
        case 'output':
          cursorPos = renderOutputModal(buf, this.modal, theme, { ascii, noColor });
          break;
      }
    }

    if (flush) {
      const wroteBytes = this.renderer.flush({ forceFull, cursor: cursorPos });
      const imgViewer = this.screen === 'viewer' && !this.modal && this.viewerState?.kind === 'image'
        ? this.viewerState
        : null;
      const graphic = imgViewer?.imagePreview?.graphicSequence;
      const layout = imgViewer?.imageLayout;
      if (graphic && layout && this.stdout?.isTTY) {
        const key = `${this.renderer.width}x${this.renderer.height}:${layout.startX},${layout.startY}`;
        if (forceFull || wroteBytes > 0 || imgViewer.graphicRenderedKey !== key) {
          this.stdout.write(moveTo(layout.startY + 1, layout.startX + 1) + graphic);
          imgViewer.graphicRenderedKey = key;
        }
      }
    }
  }

  formatDisplayPath(loc) {
    if (!loc) return '';
    if (loc.scheme === 'archive') {
      const arcName = path.basename(this.ws.archiveSession?.hostFilePath || loc.rootId);
      return `${arcName}:${loc.path}`;
    }
    if (loc.scheme === 'sftp') {
      return `sftp://${loc.rootId}${loc.path}`;
    }
    return loc.path;
  }

  #locationKey(loc) {
    if (!loc) return '';
    const scheme = loc.scheme ?? 'local';
    const rootId = loc.rootId ?? '';
    const raw = String(loc.path ?? '');
    if (scheme === 'local' && this.platform === 'win32') {
      return `${scheme}|${rootId.toLowerCase()}|${raw.replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase()}`;
    }
    return `${scheme}|${rootId}|${raw.replace(/\/+$/, '') || '/'}`;
  }

  #sameEntryPath(a, b, scheme = this.ws?.location?.scheme ?? 'local') {
    if (!a || !b) return false;
    if (a === b) return true;
    if (scheme === 'local' && this.platform === 'win32') {
      const norm = p => String(p).replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase();
      return norm(a) === norm(b);
    }
    const norm = p => String(p).replace(/\/+$/, '') || '/';
    return norm(a) === norm(b);
  }

  rebuildVisibleEntries({ preserveCursorPath = null, resetCursor = false, fallbackCursor = null } = {}) {
    const ws = this.ws;
    const prevPath = preserveCursorPath ?? (resetCursor ? null : this.visibleEntries[ws.cursor]?.path);
    const scheme = ws.location?.scheme ?? 'local';
    const filtered = filterEntries(ws.entries, {
      spec: ws.filter?.spec ?? '',
      showHidden: Boolean(this.config.showHidden),
      caseSensitive: this.platform !== 'win32',
    });
    const sorted = sortEntries(filtered, ws.sort ?? { mode: 'name', descending: false });

    const list = [];
    const parentLoc = this.registry.parent(ws.location);
    if (parentLoc || ws.location?.scheme === 'archive') {
      list.push({
        kind: 'parent',
        name: '..',
        path: parentLoc?.path ?? '..',
        size: 0,
        mtimeMs: 0,
      });
    }
    list.push(...sorted);

    // Spec 2 R6 / D1: Windows local directories append inline drives at the end (hide empty/unready drives)
    if (this.platform === 'win32' && ws.location?.scheme === 'local') {
      for (const drv of this.driveCache.cached) {
        if (!drv.ready || drv.totalBytes === 0) continue;
        list.push(drv);
      }
    }

    this.visibleEntries = list;
    if (resetCursor && !preserveCursorPath) {
      ws.cursor = 0;
    } else if (prevPath) {
      const idx = list.findIndex(e => this.#sameEntryPath(e.path, prevPath, scheme));
      if (idx >= 0) {
        ws.cursor = idx;
      } else if (Number.isInteger(fallbackCursor)) {
        ws.cursor = Math.max(0, Math.min(fallbackCursor, Math.max(0, list.length - 1)));
      } else {
        ws.cursor = Math.min(ws.cursor, Math.max(0, list.length - 1));
      }
    } else {
      ws.cursor = Math.max(0, Math.min(ws.cursor, Math.max(0, list.length - 1)));
    }
  }

  async loadLocation(location, { selectPath = null, recordHistory = false, restoreSavedCursor = false, recordNav = true } = {}) {
    if (!location) return;
    const provider = this.registry.get(location.scheme);
    const listing = await provider.list(location);
    if (listing.error) {
      this.setStatus(`목록 열기 실패: ${listing.error.message}`);
      return;
    }
    const ws = this.ws;
    const prevLoc = ws.location;
    const isSameLocation = Boolean(prevLoc)
      && prevLoc.scheme === location.scheme
      && prevLoc.rootId === location.rootId
      && this.#sameEntryPath(prevLoc.path, location.path, location.scheme);

    if (prevLoc && !isSameLocation) {
      this.dirCursorMemory ??= new Map();
      const prevEntry = this.visibleEntries[ws.cursor];
      this.dirCursorMemory.set(this.#locationKey(prevLoc), {
        path: prevEntry?.path ?? null,
        cursor: ws.cursor,
      });
    }

    ws.location = location;
    ws.entries = listing.entries;
    ws.selection = new Set([...ws.selection].filter(p => listing.entries.some(e => e.path === p)));
    this.diskSpace = listing.diskSpace ?? null;
    this.searchBuffer = '';

    if (recordNav && location.scheme !== 'archive') {
      ws.navHistory ??= [];
      ws.navIndex ??= -1;
      const currentNav = ws.navIndex >= 0 ? ws.navHistory[ws.navIndex] : null;
      if (!currentNav || !this.sameLocationDir(currentNav, location)) {
        ws.navHistory = ws.navHistory.slice(0, ws.navIndex + 1);
        ws.navHistory.push({ ...location });
        if (ws.navHistory.length > 100) ws.navHistory.shift();
        ws.navIndex = ws.navHistory.length - 1;
      }
    }

    if (recordHistory && location.scheme === 'local') {
      this.store.recordVisitedPath(location.path);
      if (this.platform === 'win32' && /^[A-Za-z]:/.test(location.path)) {
        this.store.setDriveLastPath(location.path[0], location.path);
      }
    } else if (recordHistory && location.scheme === 'sftp') {
      this.store.recordVisitedPath(`sftp://${location.rootId}${location.path}`);
    }

    const saved = (!isSameLocation && restoreSavedCursor)
      ? this.dirCursorMemory?.get(this.#locationKey(location))
      : null;
    const targetPath = selectPath ?? saved?.path ?? null;
    const fallbackCursor = saved?.cursor ?? (isSameLocation ? ws.cursor : 0);

    this.rebuildVisibleEntries({
      preserveCursorPath: targetPath,
      resetCursor: !targetPath && !isSameLocation,
      fallbackCursor,
    });
    this.requestRender();
  }

  // ==================== KEY DISPATCH ====================

  async handleKey(ev) {
    if (!ev) return;

    if (ev.key === 'focus-out') {
      this.terminalFocused = false;
      this.syncImePolicy();
      return;
    }
    if (ev.key === 'focus-in') {
      this.terminalFocused = true;
      this.syncImePolicy();
      return;
    }
    if (this.terminalFocused === false) {
      this.terminalFocused = true;
      this.syncImePolicy();
    }

    // 1. Modal takes priority
    if (this.modal) {
      await this.handleModalKey(ev);
      this.requestRender();
      return;
    }

    // 2. Non-files full screens
    if (this.screen === 'mcd') {
      await this.handleMcdKey(ev);
      this.requestRender();
      return;
    }
    if (this.screen === 'viewer') {
      await this.handleViewerKey(ev);
      this.requestRender();
      return;
    }
    if (this.screen === 'editor') {
      const res = await this.editorCtrl.handleKey(ev, { pageHeight: Math.max(5, this.renderer.height - 4) });
      if (res.action === 'close') {
        await this.closeEditor();
      }
      this.requestRender();
      return;
    }
    if (this.screen === 'setup') {
      const res = this.setupCtrl.handleKey(ev);
      if (res.action === 'save') {
        this.store.setConfig(res.config);
        this.renderer.setAsciiBorders(this.config.asciiBorders);
        this.renderer.setColorMode(this.colorModeOverride ?? this.config.colorMode, this.config.vscodeHighContrast);
        this.screen = 'files';
        this.setupCtrl = null;
        this.rebuildVisibleEntries();
        this.setStatus('설정을 저장했습니다.');
      } else if (res.action === 'cancel') {
        this.screen = 'files';
        this.setupCtrl = null;
      }
      this.requestRender();
      return;
    }

    // 3. Command line focused
    if (this.cmdline.focused && ev.key !== 'f9') {
      const res = this.cmdline.handleKey(ev);
      if (res.action === 'confirm-execute') {
        this.openCommandConfirm(res.command);
      } else if (res.action === 'insert-dir-picker') {
        this.openDirPicker({
          mode: 'insert-cmd',
          title: '명령어에 삽입할 경로 선택',
          initialPath: this.formatDisplayPath(this.ws.location),
          onConfirm: selected => {
            if (selected) this.cmdline.insertPath(selected, this.ws.location?.scheme === 'sftp' ? 'posix' : this.shell.dialect);
          },
        });
      }
      this.requestRender();
      return;
    }

    // 4. Main file list
    const action = resolveFileListKey(ev, { searchActive: this.searchBuffer.length > 0 });
    if (!action) return;
    if (action.clearSearch) this.searchBuffer = '';
    await this.executeFileListAction(action);
    this.requestRender();
  }

  async executeFileListAction(action) {
    const ws = this.ws;
    const entries = this.visibleEntries;
    const cur = entries[ws.cursor];

    switch (action.type) {
      case 'force-redraw':
        this.renderNow({ forceFull: true });
        return;

      case 'jump-search': {
        this.searchBuffer += action.text;
        const idx = findNextMatch(entries, this.searchBuffer, -1, { mode: 'prefix' });
        const fallback = idx >= 0 ? idx : findNextMatch(entries, this.searchBuffer, -1, { mode: 'contains' });
        if (fallback >= 0) ws.cursor = fallback;
        return;
      }
      case 'search-backspace': {
        this.searchBuffer = Array.from(this.searchBuffer).slice(0, -1).join('');
        if (this.searchBuffer) {
          const idx = findNextMatch(entries, this.searchBuffer, -1, { mode: 'prefix' });
          if (idx >= 0) ws.cursor = idx;
        }
        return;
      }
      case 'link-menu':
        this.openLinkMenu();
        return;

      case 'next-match':
      case 'prev-match': {
        const backward = action.type === 'prev-match';
        if (this.searchBuffer) {
          const finder = backward ? findPrevMatch : findNextMatch;
          const idx = finder(entries, this.searchBuffer, ws.cursor, { mode: 'prefix' });
          const fallback = idx >= 0 ? idx : finder(entries, this.searchBuffer, ws.cursor, { mode: 'contains' });
          if (fallback >= 0) ws.cursor = fallback;
          return;
        }
        if (this.lastFindPattern && entries.length > 0) {
          const match = compileFileSpec(this.lastFindPattern, { caseSensitive: false, dos: false });
          for (let offset = 1; offset <= entries.length; offset++) {
            const idx = backward
              ? (ws.cursor - offset + entries.length) % entries.length
              : (ws.cursor + offset) % entries.length;
            if (selectable(entries[idx]) && match(entries[idx].name)) {
              ws.cursor = idx;
              return;
            }
          }
        }
        return;
      }
      case 'cancel-search':
        this.searchBuffer = '';
        return;

      case 'up':
      case 'down':
      case 'left':
      case 'right':
      case 'page-up':
      case 'page-down':
      case 'home':
      case 'end':
      case 'screen-page-up':
      case 'screen-page-down':
      case 'screen-home':
      case 'screen-end': {
        const showCmd = Boolean(this.cmdline.focused || this.cmdline.hasContent);
        const prompt = ws.location?.scheme === 'sftp' ? 'sftp$ ' : '$ ';
        const cmdBarHeight = showCmd ? this.cmdline.visibleHeight(Math.min(3, Math.max(1, this.renderer.height - 8)), { width: this.renderer.width, prompt }) : 0;
        const layout = computeMainLayout(this.renderer.width, this.renderer.height, { cmdBarHeight });
        const baseLayout = cmdBarHeight > 0 ? computeMainLayout(this.renderer.width, this.renderer.height, { cmdBarHeight: 0 }) : layout;
        const grid = fileGrid(entries.length, this.renderer.width, layout.gridHeight, this.getCurrentColumnMode(), {
          verticalDivider: true,
          autoRows: baseLayout.gridHeight,
        });
        const keyMap = {
          up: 'upArrow', down: 'downArrow', left: 'leftArrow', right: 'rightArrow',
          'page-up': 'pageUp', 'page-down': 'pageDown', home: 'home', end: 'end',
          'screen-page-up': 'screenPageUp', 'screen-page-down': 'screenPageDown',
          'screen-home': 'screenHome', 'screen-end': 'screenEnd',
        };
        ws.cursor = moveInGrid({ [keyMap[action.type]]: true }, ws.cursor, entries.length, grid);
        return;
      }

      case 'open':
        await this.openCurrentEntry();
        return;

      case 'parent':
        await this.goParent();
        return;

      case 'history-back':
        if ((ws.navIndex ?? -1) > 0) {
          ws.navIndex -= 1;
          await this.loadLocation(ws.navHistory[ws.navIndex], { recordNav: false, restoreSavedCursor: true });
        } else {
          this.setStatus('이전 폴더 기록이 없습니다.');
        }
        return;

      case 'history-forward':
        if ((ws.navIndex ?? -1) >= 0 && ws.navIndex < (ws.navHistory?.length ?? 0) - 1) {
          ws.navIndex += 1;
          await this.loadLocation(ws.navHistory[ws.navIndex], { recordNav: false, restoreSavedCursor: true });
        } else {
          this.setStatus('다음 폴더 기록이 없습니다.');
        }
        return;

      case 'start-dir':
        await this.loadLocation(localLocation(this.startPath, this.platform), { recordHistory: true });
        return;

      case 'root':
        if (ws.location?.scheme === 'local') {
          await this.loadLocation(localLocation(ws.location.rootId, this.platform), { recordHistory: true });
        } else if (ws.location) {
          await this.loadLocation({ ...ws.location, path: '/' }, { recordHistory: true });
        }
        return;

      case 'workspace-slot':
        await this.handleWorkspaceSlot(action.slot);
        return;

      case 'toggle-selection':
        if (selectable(cur)) {
          if (!ws.selection.delete(cur.path)) ws.selection.add(cur.path);
          ws.cursor = Math.min(entries.length - 1, ws.cursor + 1);
        }
        return;

      case 'toggle-all': {
        const all = entries.filter(selectable).map(e => e.path);
        if (ws.selection.size === all.length && all.length > 0) ws.selection.clear();
        else ws.selection = new Set(all);
        return;
      }

      case 'invert-selection': {
        for (const e of entries) {
          if (!selectable(e)) continue;
          if (!ws.selection.delete(e.path)) ws.selection.add(e.path);
        }
        return;
      }

      case 'select-same-ext': {
        if (!cur || cur.kind !== 'file') return;
        const ext = path.extname(cur.name).toLowerCase();
        for (const e of entries) {
          if (e.kind === 'file' && path.extname(e.name).toLowerCase() === ext) ws.selection.add(e.path);
        }
        this.setStatus(`${ext || '확장자 없음'} 파일 선택 완료`);
        return;
      }

      case 'select-pattern':
      case 'deselect-pattern':
        this.openInputModal({
          title: action.type === 'select-pattern' ? '패턴으로 선택 (+)' : '패턴으로 해제 (-)',
          prompt: '와일드카드 패턴 입력 (예: *.js, *.log)',
          initialValue: '*',
          onConfirm: pattern => {
            const match = compileFileSpec(pattern, { caseSensitive: this.platform !== 'win32', dos: false });
            for (const e of entries) {
              if (!selectable(e) || !match(e.name)) continue;
              if (action.type === 'select-pattern') ws.selection.add(e.path);
              else ws.selection.delete(e.path);
            }
          },
        });
        return;

      case 'clipboard-copy':
      case 'clipboard-cut': {
        const items = this.getTargetEntries();
        if (!items.length) return;
        const mode = action.type === 'clipboard-cut' ? 'cut' : 'copy';
        this.workspaces.setClipboard(mode, this.workspaces.activeSlot, ws.location, items);
        this.setStatus(`${items.length}개 항목 ${mode === 'cut' ? '잘라내기' : '복사'} 클립보드에 등록`);
        return;
      }

      case 'clipboard-paste':
        await this.pasteFromClipboard();
        return;

      case 'copy':
      case 'move': {
        const items = this.getTargetEntries();
        if (!items.length) return;
        const isMove = action.type === 'move';
        this.openDirPicker({
          mode: isMove ? 'move' : 'copy',
          title: `${isMove ? '이동' : '복사'} 대상 경로 (${items.length}개)`,
          initialPath: this.formatDisplayPath(ws.location),
          onConfirm: async destStr => {
            if (!destStr) return;
            await this.runTransfer(items, destStr, { move: isMove });
          },
        });
        return;
      }

      case 'drive-menu':
        await this.openDriveMenu();
        return;

      case 'delete': {
        const items = this.getTargetEntries();
        if (!items.length) return;
        // Spec 2 D7: destructive confirm defaults focus to Cancel (index 1)
        this.modal = {
          type: 'confirm',
          title: '삭제 확인',
          lines: [
            `선택한 ${items.length}개 항목을 삭제할까요?`,
            items.slice(0, 3).map(i => `• ${i.name}`).join('  ') + (items.length > 3 ? ' ...' : ''),
          ],
          buttons: ['삭제', '취소'],
          focus: 1,
          onSelect: async idx => {
            if (idx !== 0) return;
            await this.deleteEntries(items);
          },
        };
        return;
      }

      case 'rename': {
        if (!selectable(cur)) return;
        this.openInputModal({
          title: '이름 변경',
          prompt: `새 이름 (${cur.name}):`,
          initialValue: cur.name,
          onConfirm: async newName => {
            if (!newName || newName === cur.name) return;
            try {
              const provider = this.registry.get(ws.location.scheme);
              const from = provider.join(ws.location, cur.name);
              const to = provider.join(ws.location, newName);
              await provider.rename(from, to);
              await this.loadLocation(ws.location, { selectPath: to.path });
              this.setStatus(`이름 변경 완료: ${newName}`);
            } catch (err) {
              this.setStatus(`이름 변경 실패: ${err.message}`);
            }
          },
        });
        return;
      }

      case 'mkdir':
        this.openInputModal({
          title: '새 폴더 만들기',
          prompt: '폴더 이름:',
          initialValue: '',
          onConfirm: async dirName => {
            if (!dirName) return;
            try {
              const provider = this.registry.get(ws.location.scheme);
              const target = provider.join(ws.location, dirName);
              await provider.mkdir(target);
              await this.loadLocation(ws.location, { selectPath: target.path });
              this.setStatus(`폴더 생성 완료: ${dirName}`);
            } catch (err) {
              this.setStatus(`폴더 생성 실패: ${err.message}`);
            }
          },
        });
        return;

      case 'attributes': {
        if (!selectable(cur)) return;
        this.modal = {
          type: 'menu',
          title: `속성/정보 · ${cur.name}`,
          items: [
            { label: `경로: ${cur.path}` },
            { label: `유형: ${cur.kind} · 크기: ${cur.size} bytes` },
            { label: `읽기 전용 토글 (현재: ${cur.isReadOnly ? '예' : '아니오'})`, action: 'toggle-ro' },
          ],
          cursor: 2,
          onSelect: async item => {
            if (item.action === 'toggle-ro') {
              try {
                const provider = this.registry.get(ws.location.scheme);
                await provider.setAttributes({ ...ws.location, path: cur.path }, { readOnly: !cur.isReadOnly });
                await this.loadLocation(ws.location);
                this.setStatus('읽기 전용 속성을 변경했습니다.');
              } catch (err) {
                this.setStatus(`속성 변경 실패: ${err.message}`);
              }
            }
          },
        };
        return;
      }

      case 'view':
        if (cur && cur.kind === 'file') await this.openBuiltInViewer(cur);
        return;

      case 'edit':
        if (cur && cur.kind === 'file') await this.openEditorForEntry(cur);
        return;

      case 'archive-menu':
        this.openArchiveMenu();
        return;

      case 'pulldown-menu':
        this.openPulldownMenu();
        return;

      case 'mcd':
        await this.openMcd({ caller: 'main' });
        return;

      case 'dir-picker':
      case 'history':
        this.openDirPicker({
          mode: 'navigate',
          title: action.type === 'history' ? '경로 이동 · 이중 히스토리' : '경로 이동',
          initialPath: this.formatDisplayPath(ws.location),
          onConfirm: async target => {
            if (target) await this.navigateToUriOrPath(target);
          },
        });
        return;

      case 'bookmarks':
        this.openBookmarksMenu({ caller: 'main' });
        return;

      case 'sftp':
        await this.openSftpConnectModal();
        return;

      case 'sort-menu':
        this.openSortMenu();
        return;

      case 'columns-cycle': {
        const currentCols = this.getRenderedColumnCount();
        const nextCols = currentCols >= 6 ? 1 : currentCols + 1;
        this.dirColumnModes.set(this.locationColumnKey(), {
          columns: nextCols,
          width: this.renderer.width,
        });
        this.setStatus(`목록 단수: ${nextCols}단 (현재 폴더 고정)`);
        return;
      }

      case 'toggle-hidden':
        this.store.setConfig({ ...this.config, showHidden: !this.config.showHidden });
        this.rebuildVisibleEntries();
        this.setStatus(`숨김 파일: ${this.config.showHidden ? '표시' : '숨김'}`);
        return;

      case 'toggle-cmdline':
        this.cmdline.toggleFocus();
        return;

      case 'insert-filename': {
        const items = this.getTargetEntries();
        if (!items.length) return;
        const dialect = ws.location?.scheme === 'sftp' ? 'posix' : this.shell.dialect;
        this.cmdline.insertFilenames(items.map(i => i.name), dialect);
        this.setStatus(`명령어에 ${items.length}개 파일명 삽입`);
        return;
      }

      case 'job-menu':
        this.openJobMenu();
        return;

      case 'my-menu':
        this.openMyMenu();
        return;

      case 'setup':
        this.setupCtrl = new SetupController({ config: this.config, envInfo: this.envInfo });
        this.screen = 'setup';
        return;

      case 'find':
        this.openInputModal({
          title: '파일 찾기 (Any+F / /)',
          prompt: '현재 폴더에서 찾을 파일명 패턴:',
          initialValue: this.lastFindPattern || '*',
          onConfirm: pattern => {
            this.lastFindPattern = pattern;
            const match = compileFileSpec(pattern, { caseSensitive: false, dos: false });
            const hits = entries.filter(e => selectable(e) && match(e.name));
            if (!hits.length) {
              this.setStatus('일치하는 파일이 없습니다.');
              return;
            }
            this.modal = {
              type: 'menu',
              title: `검색 결과 (${hits.length}건)`,
              items: hits.map(h => ({ label: h.name, detail: h.kind === 'directory' ? '<DIR>' : `${h.size}B`, entry: h })),
              cursor: 0,
              onSelect: item => {
                const idx = this.visibleEntries.findIndex(e => e.path === item.entry.path);
                if (idx >= 0) this.ws.cursor = idx;
              },
            };
          },
        });
        return;

      case 'help':
        this.modal = {
          type: 'menu',
          title: 'MDIR 단축키 도움말 (F1 / ?)',
          readOnly: true,
          items: [
            { label: 'Any+C / X / V : 복사 / 잘라내기 / 붙여넣기 (클립보드)' },
            { label: 'F5 / Any+M(F6) / F8(Del) / Any+R(F2) / Any+K(F7) : 복사/이동/삭제/이름변경/폴더생성 · Any+D 드라이브' },
            { label: 'Any+P(F3) 보기 · Any+E(F4) 편집 · Any+A 압축  F9 풀다운 메뉴 · Any+I 속성' },
            { label: 'Any+T(F10) MCD 공간지도 · Any+G 경로입력 · Any+H 히스토리 · Any+B(F11) 북마크' },
            { label: '~ 홈 · Any+1~7 북마크 작업공간 · Any+9 압축전용 · Any+0 SFTP전용 · Any+N SFTP연결' },
            { label: 'Tab 명령어모드 왕복 · , 파일명삽입 · Any+J Job · Any+Y mY menu · Any+O 상세셋업' },
            { label: 'Any+S 정렬 · Any+W 단수(auto/1~6) · Any+Z 숨김토글 · Space/*/+/-/=/U 선택 · F12/Any+Q 종료' },
            { label: 'Any+L 링크 만들기 / 수정 · [ / { 이전 검색 일치 · ] / } 다음 검색 일치' },
          ],
          cursor: 0,
        };
        return;

      case 'escape':
        if (ws.selection.size > 0) {
          ws.selection.clear();
          this.setStatus('선택을 해제했습니다.');
        } else if (this.workspaces.clipboard) {
          this.workspaces.clearClipboard();
          this.setStatus('클립보드를 비웠습니다.');
        }
        return;

      case 'quit':
        await this.shutdown();
        return;
    }
  }

  getTargetEntries() {
    const ws = this.ws;
    if (ws.selection.size > 0) {
      return this.visibleEntries.filter(e => selectable(e) && ws.selection.has(e.path));
    }
    const cur = this.visibleEntries[ws.cursor];
    return selectable(cur) ? [cur] : [];
  }

  async openCurrentEntry() {
    const ws = this.ws;
    const cur = this.visibleEntries[ws.cursor];
    if (!cur) return;

    if (cur.kind === 'parent') {
      await this.goParent();
      return;
    }

    if (cur.kind === 'drive') {
      if (!cur.ready) {
        this.setStatus(`${cur.letter}: 드라이브가 준비되지 않았습니다.`);
        return;
      }
      const lastPath = this.store.getDriveLastPath(cur.letter);
      let target = cur.path;
      if (lastPath) {
        try {
          const st = await fs.stat(lastPath);
          if (st.isDirectory()) target = lastPath;
        } catch {
          target = cur.path;
        }
      }
      await this.loadLocation(localLocation(target, this.platform), { recordHistory: true });
      return;
    }

    if (cur.kind === 'directory') {
      const nextLoc = { ...ws.location, path: cur.path };
      await this.loadLocation(nextLoc, { recordHistory: true });
      return;
    }

    // Archive file -> open in dedicated slot 9 ([9:ARC]) (Spec 9 D1)
    if (cur.archiveFormat && ws.location.scheme === 'local') {
      await this.openArchiveInSlot9(cur);
      return;
    }

    // Executable file -> prefill command line for parameter input (Spec 6 R8 / D8)
    if (cur.isExecutable) {
      const dialect = ws.location.scheme === 'sftp' ? 'posix' : this.shell.dialect;
      const prefill = formatExecutablePrefill(cur.name, { platform: this.platform, dialect });
      this.cmdline.prefill(prefill, null, { focus: true });
      return;
    }

    // Check file associations (1 runner -> immediate, 2+ runners -> selection menu)
    const ext = path.extname(cur.name).toLowerCase();
    const assoc = this.config.associations[ext] ?? this.envInfo?.defaultAssociations?.[ext] ?? [];
    if (assoc.length === 1) {
      await this.runAssociation(assoc[0], cur);
      return;
    }
    if (assoc.length > 1) {
      this.modal = {
        type: 'menu',
        title: `열기 방법 선택 · ${cur.name}`,
        items: assoc.map((r, i) => ({ hotkey: String(i + 1), label: r.name, detail: `[${r.mode}]`, runner: r })),
        cursor: 0,
        onSelect: async item => { await this.runAssociation(item.runner, cur); },
      };
      return;
    }

    // Default: open built-in viewer
    await this.openBuiltInViewer(cur);
  }

  async runAssociation(runner, entry) {
    if (runner.mode === 'internal') {
      await this.openBuiltInViewer(entry);
      return;
    }
    if (runner.mode === 'gui' && this.ws.location.scheme === 'local') {
      const res = await openWithDefaultApp(entry.path, { platform: this.platform });
      if (!res.ok) this.setStatus(`외부 앱 실행 실패: ${res.error?.message}`);
      return;
    }
    const { command } = expandCommandTemplate(runner.command, {
      file: entry.name,
      dialect: this.shell.dialect,
    });
    this.openCommandConfirm(command);
  }

  async goParent() {
    const ws = this.ws;
    if (ws.location?.scheme === 'archive' && ws.location.path === '/') {
      const hostFilePath = ws.archiveSession?.hostFilePath ?? null;
      const callerWs = this.workspaces.leaveArchiveToCaller();
      await this.loadLocation(callerWs.location, {
        selectPath: hostFilePath,
        restoreSavedCursor: true,
      });
      this.setStatus('압축 작업공간 [9:ARC]에서 복귀했습니다.');
      return;
    }
    const parentLoc = this.registry.parent(ws.location);
    if (!parentLoc) return;
    const prevPath = ws.location.path;
    await this.loadLocation(parentLoc, {
      selectPath: prevPath,
      recordHistory: true,
      restoreSavedCursor: true,
    });
  }

  async openArchiveInSlot9(entry) {
    const sourceLoc = localLocation(entry.path, this.platform);
    try {
      const mount = await this.archiveVfs.mount(sourceLoc);
      this.workspaces.openArchiveInSlot9(mount.root, {
        rootId: mount.root.rootId,
        format: mount.format,
        hostFilePath: entry.path,
        hostLocation: this.ws.location,
        writable: mount.writable,
      });
      await this.loadLocation(mount.root);
      this.setStatus(`[9:ARC] ${entry.name} 열림 (원래 작업공간과 1키 왕복 가능)`);
    } catch (err) {
      this.setStatus(`압축 열기 실패: ${err.message}`);
    }
  }

  async handleWorkspaceSlot(slot) {
    const res = this.workspaces.activateSlot(slot);
    if (res.action === 'empty-archive') {
      this.setStatus('[9:ARC] 열려 있는 압축 파일이 없습니다.');
      return;
    }
    if (res.action === 'needs-sftp-connect') {
      await this.openSftpConnectModal('0');
      return;
    }
    if (res.action === 'needs-register') {
      this.modal = {
        type: 'confirm',
        title: `${slot}번 북마크 등록`,
        lines: [`${slot}번 북마크가 비어 있습니다. 현재 폴더를 등록할까요?`, this.formatDisplayPath(this.ws.location)],
        buttons: ['등록', '취소'],
        focus: 0,
        onSelect: async idx => {
          if (idx !== 0) return;
          const loc = this.ws.location;
          const slotPath = loc.scheme === 'sftp' ? `sftp://${loc.rootId}${loc.path}` : loc.path;
          const name = path.basename(loc.path) || loc.path;
          this.store.setConfig(setQcdSlot(this.config, Number(slot), { name, path: slotPath }));
          this.workspaces.registerSlot(slot, { location: loc, homeLocation: loc, label: name, kind: loc.scheme, activate: true });
          await this.loadLocation(loc);
          this.setStatus(`${slot}번 작업공간에 등록했습니다.`);
        },
      };
      return;
    }
    if (res.location) {
      await this.loadLocation(res.location, { recordHistory: true });
    }
  }

  // ==================== TRANSFER & FILE OPS ====================

  sameLocationDir(a, b) {
    if (!a || !b || a.scheme !== b.scheme) return false;
    if (a.scheme !== 'local' && a.rootId !== b.rootId) return false;
    const norm = p => {
      let s = String(p ?? '');
      if (a.scheme === 'local' && (this.platform === 'win32' || /^(?:[a-z]:|\\\\)/i.test(s))) {
        s = s.replace(/\//g, '\\').replace(/\\+$/, '');
        if (/^[a-z]:$/i.test(s)) s += '\\';
        return s.toLowerCase();
      }
      return s.length > 1 ? s.replace(/\/+$/, '') : s;
    };
    return norm(a.path) === norm(b.path);
  }

  suggestCopyName(name, attempt = 1) {
    const dot = name.lastIndexOf('.');
    const hasExt = dot > 0;
    const base = hasExt ? name.slice(0, dot) : name;
    const ext = hasExt ? name.slice(dot) : '';
    const suffix = attempt <= 1 ? '_copy' : `_copy${attempt}`;
    return `${base}${suffix}${ext}`;
  }

  async resolveUniqueTarget(provider, destLoc, name) {
    for (let attempt = 1; attempt <= 999; attempt++) {
      const candidate = provider.join(destLoc, this.suggestCopyName(name, attempt));
      try {
        await provider.stat(candidate);
      } catch (err) {
        if (err?.code === 'ENOENT') return candidate;
        return candidate;
      }
    }
    return provider.join(destLoc, `${name}_${Date.now()}`);
  }

  async promptTransferConflict(info, progressModal) {
    const name = info.source?.name || path.basename(info.item?.target?.path || '');
    const resolutions = info.resolutions ?? ['skip', 'cancel'];
    const labels = {
      overwrite: { label: '덮어쓰기 (O)', hotkey: 'o', resolution: 'overwrite' },
      overwrite_all: { label: '모두 덮어쓰기 (A)', hotkey: 'a', resolution: 'overwrite_all' },
      rename: { label: '이름 변경 (R)', hotkey: 'r', resolution: 'rename' },
      newer: { label: '최신 파일만 덮어쓰기 (N)', hotkey: 'n', resolution: 'newer' },
      skip: { label: '건너뛰기 (S)', hotkey: 's', resolution: 'skip' },
      skip_all: { label: '모두 건너뛰기 (K)', hotkey: 'k', resolution: 'skip_all' },
      cancel: { label: '전송 취소 (C)', hotkey: 'c', resolution: 'cancel' },
    };
    const menuItems = resolutions.filter(r => labels[r]).map(r => labels[r]);

    const picked = await new Promise(resolve => {
      this.modal = {
        type: 'menu',
        title: `파일 충돌: ${name}`,
        items: menuItems,
        cursor: 0,
        onSelect: item => resolve(item?.resolution ?? 'skip'),
        onCancel: () => resolve('cancel'),
      };
      this.requestRender({ immediate: true });
    });

    if (picked === 'rename') {
      const newName = await new Promise(resolve => {
        this.openInputModal({
          title: '새 이름 입력',
          prompt: `충돌 대상: ${name}`,
          initialValue: this.suggestCopyName(name, 1),
          onConfirm: val => resolve(val),
          onCancel: () => resolve(null),
        });
        this.requestRender({ immediate: true });
      });
      this.modal = progressModal;
      this.requestRender({ immediate: true });
      if (!newName) return { resolution: 'skip' };
      return { resolution: 'rename', name: newName };
    }

    this.modal = progressModal;
    this.requestRender({ immediate: true });
    return { resolution: picked };
  }

  async pasteFromClipboard() {
    const clip = this.workspaces.clipboard;
    if (!clip?.items?.length) {
      this.setStatus('클립보드가 비어 있습니다.');
      return null;
    }
    if (clip.mode === 'cut' && this.sameLocationDir(clip.sourceLocation, this.ws.location)) {
      this.setStatus('원본과 대상 폴더가 같습니다.');
      return null;
    }
    const result = await this.runTransfer(clip.items, this.formatDisplayPath(this.ws.location), {
      move: clip.mode === 'cut',
      sourceLocation: clip.sourceLocation,
    });
    if (clip.mode === 'cut' && result && result.status !== 'cancelled' && result.failed.length === 0 && result.completed.length > 0) {
      this.workspaces.clearClipboard();
    }
    return result;
  }

  async runTransfer(items, destStr, { move = false, sourceLocation = this.ws.location } = {}) {
    let destLoc;
    try {
      destLoc = destStr.startsWith('sftp://') || destStr.startsWith('file://') || destStr.startsWith('archive://')
        ? parseVfsUri(destStr, { platform: this.platform })
        : localLocation(destStr, this.platform);
    } catch {
      this.setStatus(`잘못된 대상 경로: ${destStr}`);
      return null;
    }

    const targetProvider = this.registry.get(destLoc.scheme);
    this.store.recordOperationPath(destStr);
    const ac = new AbortController();
    const progressModal = {
      type: 'progress',
      title: move ? '이동 중' : '복사 중',
      item: items[0]?.name || '',
      done: 0,
      total: items.reduce((s, i) => s + Math.max(0, i.size || 0), 0),
      abortController: ac,
    };
    this.modal = progressModal;
    this.requestRender({ immediate: true });

    const verb = move ? '이동' : '복사';
    try {
      const transferList = [];
      for (const entry of items) {
        const source = { ...sourceLocation, path: entry.path };
        let target = targetProvider.join(destLoc, entry.name);
        if (!move && entry.kind === 'directory' && this.sameLocationDir(source, target)) {
          target = await this.resolveUniqueTarget(targetProvider, destLoc, entry.name);
        }
        transferList.push({ entry, source, target });
      }
      const result = await runVfsTransfer(this.registry, {
        operation: move ? 'move' : 'copy',
        items: transferList,
        signal: ac.signal,
        onProgress: p => {
          if (this.modal?.type === 'progress') {
            this.modal.item = p.currentFile || this.modal.item;
            this.modal.done = p.bytesDone ?? this.modal.done;
            this.modal.total = p.bytesTotal ?? this.modal.total;
            this.requestRender();
          }
        },
        onConflict: info => this.promptTransferConflict(info, progressModal),
        onConfirm: () => Promise.resolve(true),
      });
      this.modal = null;
      this.ws.selection.clear();
      await this.loadLocation(this.ws.location);

      const completed = result.completed.length;
      const skipped = result.skipped.length;
      const failed = result.failed.length;
      if (result.status === 'cancelled') {
        this.setStatus(`${verb} 취소됨${completed > 0 ? ` (완료 ${completed}건)` : ''}`);
      } else if (failed > 0) {
        const firstErr = result.failed[0]?.error?.message || '알 수 없는 오류';
        this.setStatus(completed > 0
          ? `${verb} 일부 실패 (완료 ${completed}건, 실패 ${failed}건): ${firstErr}`
          : `${verb} 실패(${failed}건): ${firstErr}`);
      } else if (completed === 0 && skipped > 0) {
        this.setStatus(`${skipped}개 항목 건너뜀`);
      } else {
        this.setStatus(`${completed}개 항목 ${verb} 완료${skipped > 0 ? ` (${skipped}개 건너뜀)` : ''}`);
      }
      return result;
    } catch (err) {
      this.modal = null;
      this.setStatus(`${verb} 중단/실패: ${err.message}`);
      return null;
    }
  }

  async deleteEntries(items) {
    const provider = this.registry.get(this.ws.location.scheme);
    let ok = 0;
    for (const item of items) {
      try {
        await provider.remove({ ...this.ws.location, path: item.path }, { recursive: item.kind === 'directory' });
        ok++;
      } catch (err) {
        this.setStatus(`삭제 실패(${item.name}): ${err.message}`);
      }
    }
    this.ws.selection.clear();
    await this.loadLocation(this.ws.location);
    if (ok > 0) this.setStatus(`${ok}개 항목 삭제 완료`);
  }

  // ==================== VIEWER & EDITOR ====================

  async openBuiltInViewer(entry) {
    const loc = this.ws.location;

    // Spec 10 D5: Dynamic 1-second SFTP download confirmation
    if (loc.scheme === 'sftp') {
      const est = this.sftpVfs.estimateDownloadSeconds(loc.rootId, entry.size);
      if (est > 1.0) {
        const mb = (entry.size / (1024 * 1024)).toFixed(2);
        this.modal = {
          type: 'confirm',
          title: '원격 파일 다운로드 확인',
          lines: [`파일 크기 ${mb} MB, 현재 회선 기준 약 ${Math.ceil(est)}초 예상`, '내려받아 열까요?'],
          buttons: ['내려받기 (Y)', '취소 (N)'],
          focus: 0,
          onSelect: async idx => {
            if (idx === 0) await this.downloadAndOpenViewer(entry, loc);
          },
        };
        return;
      }
      await this.downloadAndOpenViewer(entry, loc);
      return;
    }

    // Archive internal file -> temp extract & view, delete temp on close
    if (loc.scheme === 'archive') {
      await this.downloadAndOpenViewer(entry, loc);
      return;
    }

    await this.launchViewerOnLocalFile(entry.path, entry.name, { tempFile: null });
  }

  async downloadAndOpenViewer(entry, loc) {
    const tempFile = path.join(this.sessionTempDir, `view-${Date.now()}-${entry.name.replace(/[^\w.-]/g, '_')}`);
    const provider = this.registry.get(loc.scheme);
    try {
      const readStream = await provider.openReadStream({ ...loc, path: entry.path });
      await pipeline(readStream, createWriteStream(tempFile));
      await this.launchViewerOnLocalFile(tempFile, entry.name, { tempFile, remoteLoc: loc.scheme === 'sftp' ? { ...loc, path: entry.path } : null });
    } catch (err) {
      await fs.rm(tempFile, { force: true }).catch(() => {});
      this.setStatus(`보기 준비 실패: ${err.message}`);
    }
  }

  async launchViewerOnLocalFile(filePath, name, { tempFile = null, remoteLoc = null } = {}) {
    if (isImageFile(name)) {
      const imagePreview = await buildImagePreview(filePath, {
        width: this.renderer.width,
        height: this.renderer.height,
        envInfo: this.envInfo,
        cacheDir: this.configPaths.cache,
        platform: this.platform,
      });
      this.viewerState = { kind: 'image', name, filePath, tempFile, imagePreview, graphicRenderedKey: null };
      this.screen = 'viewer';
      return;
    }

    if (isPdfFile(name)) {
      const pdf = await loadPdfPage(filePath, 1, this.envInfo);
      this.viewerState = { kind: 'pdf', name, filePath, tempFile, pdf, scrollTop: 0 };
      this.screen = 'viewer';
      return;
    }

    const session = await openViewer(this.registry, localLocation(filePath, this.platform));
    const page = await session.readPage({
      offset: 0,
      width: Math.max(20, this.renderer.width),
      height: Math.max(5, this.renderer.height - 3),
      mode: 'text',
    });
    this.viewerState = {
      kind: 'text',
      name,
      filePath,
      tempFile,
      remoteLoc,
      session,
      encodingIdx: 0,
      encoding: page.encoding,
      wrap: false,
      offset: page.offset,
      nextOffset: page.nextOffset,
      size: page.size,
      rows: page.rows,
      searchPrompt: false,
      searchInput: '',
      lastSearch: '',
      statusMessage: '',
    };
    this.screen = 'viewer';
  }

  async handleViewerKey(ev) {
    const v = this.viewerState;
    if (!v) return;

    if (v.searchPrompt) {
      if (ev.key === 'escape') { v.searchPrompt = false; return; }
      if (ev.key === 'enter') {
        v.searchPrompt = false;
        v.lastSearch = v.searchInput;
        if (v.session && v.lastSearch) {
          const hit = await v.session.find({ keyword: v.lastSearch, from: v.offset });
          if (hit) {
            await this.reloadViewerPage(hit.offset);
            v.statusMessage = `일치 항목 찾음 (오프셋 ${hit.offset})`;
          } else {
            v.statusMessage = '일치 항목 없음';
          }
        }
        return;
      }
      if (ev.key === 'backspace') v.searchInput = v.searchInput.slice(0, -1);
      else if (ev.text && !ev.ctrl && !ev.alt) v.searchInput += ev.text;
      return;
    }

    const vCmd = resolveCommandLetter(ev, { allowAllCtrl: true });
    if (ev.key === 'escape' || ev.key === 'q' || vCmd === 'q' || ev.key === 'f12') {
      const hadGraphic = Boolean(v.kind === 'image' && v.imagePreview?.graphicSequence);
      const clearSeq = v.imagePreview?.clearSequence;
      await v.session?.close?.().catch(() => {});
      if (v.tempFile) await fs.rm(v.tempFile, { force: true }).catch(() => {});
      this.viewerState = null;
      this.screen = 'files';
      if (hadGraphic) {
        if (clearSeq && this.stdout?.isTTY) this.stdout.write(clearSeq);
        this.renderer?.invalidate();
      }
      return;
    }

    if (v.kind === 'pdf') {
      if (ev.key === 'right' || ev.key === 'pagedown') {
        v.pdf = await loadPdfPage(v.filePath, v.pdf.page + 1, this.envInfo);
        v.scrollTop = 0;
      } else if (ev.key === 'left' || ev.key === 'pageup') {
        v.pdf = await loadPdfPage(v.filePath, Math.max(1, v.pdf.page - 1), this.envInfo);
        v.scrollTop = 0;
      } else if (ev.key === 'down') v.scrollTop++;
      else if (ev.key === 'up') v.scrollTop = Math.max(0, v.scrollTop - 1);
      return;
    }

    if (!v.session) return;

    if (ev.key === 'f8' || vCmd === 'x') {
      v.kind = v.kind === 'hex' ? 'text' : 'hex';
      await this.reloadViewerPage(v.offset);
      return;
    }
    if (ev.key === 'f9' || vCmd === 'c') {
      v.encodingIdx = (v.encodingIdx + 1) % ENCODING_CYCLE.length;
      await v.session.setEncoding(ENCODING_CYCLE[v.encodingIdx]);
      await this.reloadViewerPage(v.offset);
      return;
    }
    if ((ev.key === 'w' && !ev.ctrl && !ev.alt) || vCmd === 'w') {
      v.wrap = !v.wrap;
      await this.reloadViewerPage(v.offset);
      return;
    }
    if (ev.key === '/' || vCmd === 'f') {
      v.searchPrompt = true;
      v.searchInput = v.lastSearch;
      return;
    }
    if (ev.key === 'n' && v.lastSearch) {
      const hit = await v.session.find({
        keyword: v.lastSearch,
        from: ev.shift ? Math.max(0, v.offset - 1) : v.offset + 1,
        direction: ev.shift ? 'backward' : 'forward',
      });
      if (hit) await this.reloadViewerPage(hit.offset);
      return;
    }
    if (ev.key === 'f4' || vCmd === 'e') {
      if (v.size > this.config.viewerEditLimitBytes) {
        v.statusMessage = '10MB 초과 대용량 파일은 읽기 전용 뷰어에서만 볼 수 있습니다.';
        return;
      }
      const { filePath, name, tempFile, remoteLoc } = v;
      await v.session.close().catch(() => {});
      this.viewerState = null;
      await this.launchBuiltInEditor(filePath, name, { tempFile, remoteLoc });
      return;
    }
    if (ev.key === 'down' || ev.key === 'pagedown') {
      await this.reloadViewerPage(v.nextOffset);
    } else if (ev.key === 'up' || ev.key === 'pageup') {
      await this.reloadViewerPage(v.offset, 'backward');
    } else if (ev.key === 'home') {
      await this.reloadViewerPage(0);
    } else if (ev.key === 'end') {
      await this.reloadViewerPage(v.size, 'backward');
    }
  }

  async reloadViewerPage(offset, direction = 'forward') {
    const v = this.viewerState;
    if (!v?.session) return;
    const page = await v.session.readPage({
      offset,
      direction,
      width: Math.max(20, this.renderer.width),
      height: Math.max(5, this.renderer.height - 3),
      wrap: v.wrap,
      mode: v.kind === 'hex' ? 'hex' : 'text',
    });
    v.offset = page.offset;
    v.nextOffset = page.nextOffset;
    v.rows = page.rows;
    v.encoding = page.encoding;
  }

  async openEditorForEntry(entry) {
    if (entry.size > this.config.viewerEditLimitBytes) {
      this.setStatus('10MB 초과 파일은 메모리 보호를 위해 읽기 전용 뷰어로 엽니다.');
      await this.openBuiltInViewer(entry);
      return;
    }
    const loc = this.ws.location;
    if (loc.scheme === 'archive') {
      this.setStatus('압축 내부 파일은 보기(Any+P)로 열람할 수 있습니다.');
      return;
    }
    if (loc.scheme === 'sftp') {
      const tempFile = path.join(this.sessionTempDir, `edit-${Date.now()}-${entry.name.replace(/[^\w.-]/g, '_')}`);
      try {
        const readStream = await this.sftpVfs.openReadStream({ ...loc, path: entry.path });
        await pipeline(readStream, createWriteStream(tempFile));
        await this.launchBuiltInEditor(tempFile, entry.name, { tempFile, remoteLoc: { ...loc, path: entry.path } });
      } catch (err) {
        await fs.rm(tempFile, { force: true }).catch(() => {});
        this.setStatus(`원격 파일 열기 실패: ${err.message}`);
      }
      return;
    }
    await this.launchBuiltInEditor(entry.path, entry.name);
  }

  async launchBuiltInEditor(filePath, name, { tempFile = null, remoteLoc = null } = {}) {
    const content = await fs.readFile(filePath, 'utf8');
    this.editorCtrl = new EditorController({
      filePath,
      name,
      content,
      onSave: async text => {
        await fs.writeFile(filePath, text, 'utf8');
        if (remoteLoc) {
          const writeStream = await this.sftpVfs.openWriteStream(remoteLoc);
          await new Promise((resolve, reject) => {
            writeStream.once('error', reject);
            writeStream.once('close', resolve);
            writeStream.end(text, 'utf8');
          });
        }
      },
    });
    this.editorTempFile = tempFile;
    this.screen = 'editor';
  }

  async closeEditor() {
    if (this.editorTempFile) {
      await fs.rm(this.editorTempFile, { force: true }).catch(() => {});
      this.editorTempFile = null;
    }
    this.editorCtrl = null;
    this.screen = 'files';
    await this.loadLocation(this.ws.location);
  }

  // ==================== MCD SPATIAL MAP & MILLER COLUMNS ====================

  async openMcd({ caller = 'main', onSelect = null, startPath = null } = {}) {
    const loc = this.ws.location;
    this.screen = 'mcd';

    // Spec 10 D3: SFTP MCD goes straight to lazy Miller Columns
    if (loc.scheme === 'sftp') {
      const miller = new MillerColumnsState({
        basePath: loc.path,
        listDirs: async dirPath => {
          const listing = await this.sftpVfs.list({ ...loc, path: dirPath });
          return listing.entries.filter(e => e.kind === 'directory').map(e => ({ name: e.name, path: e.path }));
        },
      });
      await miller.init(loc.path);
      this.mcdState = {
        caller,
        onSelect,
        scheme: 'sftp',
        stage: 'miller',
        maxDepth: this.config.mcdDepth,
        rows: [],
        cursor: 0,
        miller,
        searchBuffer: '',
      };
      this.requestRender();
      return;
    }

    const currentPath = startPath || (loc.scheme === 'local' ? loc.path : this.startPath);
    const rootPath = localLocation(currentPath, this.platform).rootId;
    const maxDepth = this.config.mcdDepth;
    const memKey = `${rootPath.toLowerCase()}|${maxDepth}`;
    const ascii = this.renderer.asciiBorders;

    // 1. Instant hit from in-memory session cache (never flashes "scanning...")
    let cached = this.mcdMemoryCache.get(memKey);
    if (!cached) {
      // 2. Check split disk cache BEFORE setting scanning=true so cached drives open directly
      const diskMap = await loadMcdCache(this.configPaths.cache, rootPath, maxDepth);
      if (diskMap) {
        cached = {
          mapData: diskMap,
          rows: diskMap.rows ?? flattenSpatialMap(diskMap.tree, { ascii }),
          ascii,
        };
        this.mcdMemoryCache.set(memKey, cached);
      }
    } else if (cached.ascii !== ascii) {
      cached = {
        ...cached,
        rows: flattenSpatialMap(cached.mapData.tree, { ascii }),
        ascii,
      };
      this.mcdMemoryCache.set(memKey, cached);
    }

    let mapData;
    let allRows;
    if (cached) {
      mapData = cached.mapData;
      allRows = cached.rows;
    } else {
      // 3. Disk cache miss: show scanning indicator only when actually scanning
      this.mcdState = {
        caller,
        onSelect,
        scheme: 'local',
        stage: 'map',
        rootPath,
        maxDepth,
        rows: [],
        allRows: [],
        showHidden: Boolean(this.config.showHidden),
        cursor: 0,
        scrollTop: 0,
        scanning: true,
        scanCount: 0,
        deepSourcePath: null,
        miller: null,
        searchBuffer: '',
      };
      this.requestRender({ immediate: true });

      mapData = await scanSpatialMap(rootPath, {
        maxDepth,
        exclude: this.config.mcdExclude,
        platform: this.platform,
        selectionCounts: this.store.frecency.entries,
        onProgress: count => {
          if (this.mcdState) {
            this.mcdState.scanCount = count;
            this.requestRender();
          }
        },
      });
      await saveMcdCache(this.configPaths.cache, mapData).catch(() => {});
      if (!this.mcdState) return;
      allRows = flattenSpatialMap(mapData.tree, { ascii });
      this.mcdMemoryCache.set(memKey, { mapData, rows: allRows, ascii });
    }

    const showHidden = Boolean(this.config.showHidden);
    const rows = filterSpatialRows(allRows, {
      showHidden,
      collapsedPaths: this.config.mcdCollapsedPaths,
      platform: this.platform,
    });
    const best = findBestNodeForPath(rows, currentPath, this.platform);
    this.mcdState = {
      caller,
      onSelect,
      scheme: 'local',
      stage: 'map',
      rootPath,
      maxDepth,
      mapData,
      allRows,
      rows,
      showHidden,
      cursor: best.index,
      scrollTop: 0,
      scrollX: 0,
      scanning: false,
      scanCount: 0,
      deepSourcePath: best.isDeeper ? currentPath : null,
      miller: null,
      searchBuffer: '',
    };
    this.requestRender();
  }

  async handleMcdKey(ev) {
    const mcd = this.mcdState;
    if (!mcd) return;

    // Shift+Q or F12 immediately quits the entire program from MCD
    if (resolveCommandLetter(ev) === 'q' || ev.key === 'f12') {
      if (this.mcdOnly) this.mcdCancelled = true;
      await this.shutdown();
      return;
    }

    const commonCmdLetter = resolveCommandLetter(ev);
    const getActiveMcdPath = () => (mcd.stage === 'miller'
      ? mcd.miller?.selectedPath ?? null
      : (mcd.rows[mcd.cursor]?.node?.kind === 'ellipsis' ? null : mcd.rows[mcd.cursor]?.node?.path ?? null));

    const refreshMcdTreeInPlace = focusPath => {
      if (!mcd.mapData) return;
      saveMcdCache(this.configPaths.cache, mcd.mapData).catch(() => {});
      const ascii = this.renderer.asciiBorders;
      mcd.allRows = flattenSpatialMap(mcd.mapData.tree, { ascii });
      mcd.rows = filterSpatialRows(mcd.allRows, {
        showHidden: mcd.showHidden,
        collapsedPaths: this.config.mcdCollapsedPaths,
        platform: this.platform,
      });
      this.mcdMemoryCache.set(`${mcd.rootPath.toLowerCase()}|${mcd.maxDepth}`, {
        mapData: mcd.mapData,
        rows: mcd.allRows,
        ascii,
      });
      if (focusPath) {
        const best = findBestNodeForPath(mcd.rows, focusPath, this.platform);
        mcd.cursor = best.index;
      }
    };

    // F1: MCD Help
    if (ev.key === 'f1') {
      this.modal = {
        type: 'menu',
        title: 'MCD 단축키 도움말 (F1)',
        readOnly: true,
        items: [
          { label: 'F1 : 도움말 · F2 : 폴더 이름 변경' },
          { label: 'F3 : 현재 폴더 크기 · Any+F3 : 하위 포함 전체 크기' },
          { label: 'F4 / +/- : 하위 폴더 열기/접기 토글' },
          { label: 'F5 : 폴더 복사 · F6 : 폴더 이동' },
          { label: 'F7 / Ins / Any+K : 새 폴더 · F8 / Del : 폴더 삭제' },
          { label: 'F9 : 풀다운 메뉴 · F10 / Esc : 취소' },
          { label: 'F11 / Any+B : 북마크 · F12 / Any+Q : 종료' },
          { label: 'Any+R : 디스크 재스캔 · Any+Z : 숨김/시스템 폴더 토글' },
          { label: 'Any+D : 드라이브 선택 · Any+↑/→ : 대각선 이동 · Home/End/PgUp/PgDn' },
        ],
        cursor: 0,
      };
      return;
    }

    // F9: MCD Pulldown Menu (all MCD actions)
    if (ev.key === 'f9') {
      const curRow = mcd.stage === 'map' ? mcd.rows[mcd.cursor] : null;
      const curNode = curRow?.node;
      const activePath = getActiveMcdPath();
      const categories = buildMcdPulldownCategories({
        isRoot: !activePath || path.dirname(activePath) === activePath || curRow?.depth === 0,
        isEllipsis: curNode?.kind === 'ellipsis',
        isSftp: mcd.scheme === 'sftp',
        showHidden: Boolean(mcd.showHidden),
        isMiller: mcd.stage === 'miller',
      });
      const menuState = createPulldownMenuState(categories);
      this.modal = {
        ...menuState,
        onDisabled: reason => {
          mcd.statusMessage = reason || '현재 상태에서는 실행할 수 없습니다.';
        },
        onSelectAction: async action => {
          const actionKeyMap = {
            'mcd-open': { key: 'enter' },
            'mcd-help': { key: 'f1' },
            'mcd-rename': { key: 'f2' },
            'mcd-size': { key: 'f3' },
            'mcd-size-recursive': { key: 'f3', shift: true },
            'mcd-toggle-expand': { key: 'f4' },
            'mcd-expand': { key: '+' },
            'mcd-collapse': { key: '-' },
            'mcd-copy': { key: 'f5' },
            'mcd-move': { key: 'f6' },
            'mcd-mkdir': { key: 'f7' },
            'mcd-delete': { key: 'f8' },
            'mcd-cancel': { key: 'f10' },
            'mcd-bookmark': { key: 'f11' },
            'mcd-quit': { key: 'f12' },
            'mcd-rescan': { key: 'r', shift: true },
            'mcd-toggle-hidden': { key: 'z', shift: true },
            'mcd-drive': { key: 'd', shift: true },
            'mcd-home': { key: 'home' },
            'mcd-end': { key: 'end' },
            'mcd-pageup': { key: 'pageup' },
            'mcd-pagedown': { key: 'pagedown' },
            'mcd-diag-up': { key: 'up', shift: true },
            'mcd-diag-right': { key: 'right', shift: true },
          };
          const synth = actionKeyMap[action?.type];
          if (synth) await this.handleMcdKey(synth);
        },
      };
      return;
    }

    // Any+D: Drive selection menu (common with File List)
    if (commonCmdLetter === 'd') {
      await this.openMcdDriveMenu(mcd);
      return;
    }

    // F11 / Any+B: Bookmark menu inside MCD
    if (ev.key === 'f11' || commonCmdLetter === 'b') {
      this.openBookmarksMenu({
        caller: 'mcd',
        onSelect: async targetPath => {
          if (!targetPath) return;
          if (mcd.scheme === 'local') {
            const targetRoot = localLocation(targetPath, this.platform).rootId;
            if (targetRoot.toLowerCase() !== mcd.rootPath?.toLowerCase()) {
              await this.openMcd({ caller: mcd.caller, onSelect: mcd.onSelect, startPath: targetPath });
            } else {
              const best = findBestNodeForPath(mcd.rows, targetPath, this.platform);
              mcd.stage = 'map';
              mcd.cursor = best.index;
              mcd.deepSourcePath = best.isDeeper ? targetPath : null;
            }
          }
          this.requestRender();
        },
      });
      return;
    }

    // F3 (direct files size) / Any+F3 (recursive total size including subdirectories)
    if (ev.key === 'f3') {
      const targetPath = getActiveMcdPath();
      if (!targetPath) return;
      if (mcd.scheme === 'sftp') {
        mcd.statusMessage = 'SFTP 폴더 크기 계산은 지원되지 않습니다';
        return;
      }
      const recursive = Boolean(ev.shift || ev.ctrl || ev.alt);
      mcd.dirSizeText = recursive ? '전체 크기 계산 중...' : '크기 계산 중...';
      mcd.statusMessage = '';
      this.requestRender({ immediate: true });
      const { bytes, files, dirs } = await computeDirectorySize(targetPath, { recursive });
      mcd.dirSizeText = recursive
        ? `전체 ${formatByteSize(bytes)} (${formatInteger(files)}파일/${formatInteger(dirs)}폴더)`
        : `${formatByteSize(bytes)} (${formatInteger(files)}파일)`;
      this.requestRender();
      return;
    }

    // F2: Rename folder in MCD
    if (ev.key === 'f2') {
      const targetPath = getActiveMcdPath();
      if (!targetPath || path.dirname(targetPath) === targetPath) {
        mcd.statusMessage = '루트 폴더는 이름을 바꿀 수 없습니다';
        return;
      }
      if (mcd.scheme === 'sftp') {
        mcd.statusMessage = 'SFTP에서는 파일 목록에서 이름을 변경해 주세요';
        return;
      }
      const oldName = path.basename(targetPath);
      const parentDir = path.dirname(targetPath);
      this.openInputModal({
        title: 'MCD 폴더 이름 변경',
        prompt: `새 폴더 이름 (${oldName}):`,
        initialValue: oldName,
        onConfirm: async rawName => {
          const newName = rawName?.trim();
          if (!newName || newName === oldName) return;
          try {
            const newPath = path.join(parentDir, newName);
            await fs.rename(targetPath, newPath);
            if (mcd.stage === 'miller' && mcd.miller) {
              await mcd.miller.init(newPath);
            }
            renameDirectoryNode(mcd.mapData, targetPath, newName, { platform: this.platform });
            refreshMcdTreeInPlace(newPath);
            mcd.statusMessage = `이름 변경 완료: ${newName}`;
          } catch (err) {
            mcd.statusMessage = `이름 변경 실패: ${err.message}`;
          }
          this.requestRender();
        },
      });
      return;
    }

    // F5 (Copy) / F6 (Move) folder in MCD
    if (ev.key === 'f5' || ev.key === 'f6') {
      const isMove = ev.key === 'f6';
      const targetPath = getActiveMcdPath();
      if (!targetPath || path.dirname(targetPath) === targetPath) {
        mcd.statusMessage = isMove ? '루트 폴더는 이동할 수 없습니다' : '루트 폴더는 복사할 수 없습니다';
        return;
      }
      if (mcd.scheme === 'sftp') {
        mcd.statusMessage = `SFTP에서는 파일 목록에서 ${isMove ? '이동' : '복사'}해 주세요`;
        return;
      }
      const folderName = path.basename(targetPath);
      const parentDir = path.dirname(targetPath);
      this.openDirPicker({
        mode: isMove ? 'move' : 'copy',
        title: `MCD 폴더 ${isMove ? '이동' : '복사'} 대상 경로 (${folderName})`,
        initialPath: parentDir,
        onConfirm: async destStr => {
          if (!destStr) return;
          const result = await this.runTransfer(
            [{ kind: 'directory', name: folderName, path: targetPath }],
            destStr,
            { move: isMove, sourceLocation: localLocation(parentDir, this.platform) },
          );
          if (result?.status === 'completed' || result?.status === 'partial') {
            const destPath = path.resolve(destStr);
            const newPath = path.join(destPath, folderName);
            if (isMove) {
              removeDirectoryNode(mcd.mapData, targetPath, { platform: this.platform });
            }
            const destRoot = localLocation(destPath, this.platform).rootId;
            if (mcd.mapData && destRoot.toLowerCase() === mcd.rootPath?.toLowerCase()) {
              insertDirectoryNode(mcd.mapData, destPath, folderName, { platform: this.platform });
            }
            refreshMcdTreeInPlace(isMove ? (destRoot.toLowerCase() === mcd.rootPath?.toLowerCase() ? newPath : parentDir) : targetPath);
            if (mcd.stage === 'miller' && mcd.miller) {
              await mcd.miller.init(isMove ? parentDir : targetPath);
            }
            mcd.statusMessage = `폴더 ${isMove ? '이동' : '복사'} 완료: ${folderName}`;
          }
          this.requestRender();
        },
      });
      return;
    }

    // Workspace/bookmark jump INSIDE MCD without closing MCD (Spec 4 D8)
    const slot = resolveWorkspaceSlot(ev);
    if (slot !== null && mcd.scheme === 'local') {
      const targetLoc = this.workspaces.getPickerPathForSlot(slot);
      if (targetLoc?.scheme === 'local') {
        const targetRoot = localLocation(targetLoc.path, this.platform).rootId;
        if (targetRoot.toLowerCase() !== mcd.rootPath?.toLowerCase()) {
          await this.openMcd({ caller: mcd.caller, onSelect: mcd.onSelect, startPath: targetLoc.path });
        } else {
          const best = findBestNodeForPath(mcd.rows, targetLoc.path, this.platform);
          mcd.stage = 'map';
          mcd.cursor = best.index;
          mcd.deepSourcePath = best.isDeeper ? targetLoc.path : null;
        }
      }
      return;
    }

    // Stage 2: Miller Columns
    if (mcd.stage === 'miller' && mcd.miller) {
      if (ev.key === 'escape' || ev.key === 'f10') {
        if (this.mcdOnly && mcd.scheme === 'sftp') {
          this.mcdCancelled = true;
          await this.shutdown();
          return;
        }
        if (mcd.scheme === 'sftp') {
          this.mcdState = null;
          this.screen = 'files';
        } else {
          mcd.stage = 'map';
        }
        return;
      }
      if (ev.key === 'enter') {
        const chosen = mcd.miller.selectedPath;
        await this.finishMcdSelection(chosen);
        return;
      }
      if (ev.key === 'up') { mcd.miller.moveUp(); return; }
      if (ev.key === 'down') { mcd.miller.moveDown(); return; }
      if (ev.key === 'home') { mcd.miller.moveHome(); return; }
      if (ev.key === 'end') { mcd.miller.moveEnd(); return; }
      if (ev.key === 'pageup') {
        const bodyH = Math.max(1, this.renderer.height - 3);
        mcd.miller.movePageUp(bodyH);
        return;
      }
      if (ev.key === 'pagedown') {
        const bodyH = Math.max(1, this.renderer.height - 3);
        mcd.miller.movePageDown(bodyH);
        return;
      }
      if (ev.key === 'right') { await mcd.miller.enterChild(); return; }
      if (ev.key === 'left') {
        const res = mcd.miller.leaveParent();
        if (res.exitToMap && mcd.scheme === 'local') mcd.stage = 'map';
        return;
      }
      if (ev.key === 'f7' || ev.key === 'insert' || resolveCommandLetter(ev) === 'k') {
        const parentPath = mcd.miller.selectedPath;
        if (!parentPath) return;
        if (mcd.scheme === 'sftp') {
          mcd.statusMessage = 'SFTP에서는 파일 목록에서 생성해 주세요';
          return;
        }
        this.openInputModal({
          title: 'MCD 새 폴더 만들기',
          prompt: `${parentPath} 아래 폴더 이름:`,
          initialValue: '',
          onConfirm: async rawName => {
            const name = rawName?.trim();
            if (!name) return;
            try {
              const targetPath = path.join(parentPath, name);
              await fs.mkdir(targetPath);
              await mcd.miller.init(targetPath);
              mcd.statusMessage = `폴더 생성 완료: ${name}`;
            } catch (err) {
              mcd.statusMessage = `생성 실패: ${err.message}`;
            }
            this.requestRender();
          },
        });
        return;
      }
      if (ev.key === 'f8' || ev.key === 'delete') {
        const targetPath = mcd.miller.selectedPath;
        if (!targetPath || path.dirname(targetPath) === targetPath) {
          mcd.statusMessage = '루트 폴더는 삭제할 수 없습니다';
          return;
        }
        if (mcd.scheme === 'sftp') {
          mcd.statusMessage = 'SFTP에서는 파일 목록에서 삭제해 주세요';
          return;
        }
        const entries = await fs.readdir(targetPath).catch(() => null);
        const nonEmpty = Array.isArray(entries) && entries.length > 0;
        this.modal = {
          type: 'confirm',
          title: 'MCD 폴더 삭제 확인',
          lines: [
            targetPath,
            nonEmpty ? '하위 항목이 모두 영구 삭제됩니다. 삭제할까요?' : '빈 폴더를 삭제할까요?',
          ],
          buttons: ['삭제', '취소'],
          focus: 1,
          onSelect: async idx => {
            if (idx !== 0) return;
            try {
              await fs.rm(targetPath, { recursive: true, force: false });
              const parentDir = path.dirname(targetPath);
              await mcd.miller.init(parentDir);
              mcd.statusMessage = `폴더 삭제 완료: ${path.basename(targetPath)}`;
            } catch (err) {
              mcd.statusMessage = `삭제 실패: ${err.message}`;
            }
            this.requestRender();
          },
        };
        return;
      }
      if (isJumpSearchChar(ev, { searchActive: mcd.searchBuffer.length > 0 })) {
        mcd.miller.jumpSearch(ev.key);
        mcd.searchBuffer = mcd.miller.searchBuffer;
        return;
      }
      if (ev.key === 'backspace') {
        mcd.miller.backspaceSearch();
        mcd.searchBuffer = mcd.miller.searchBuffer;
      }
      return;
    }

    // Stage 1: Fixed Spatial Map
    if (ev.key === 'escape' || ev.key === 'f10') {
      if (ev.key === 'escape' && mcd.searchBuffer) {
        mcd.searchBuffer = '';
        if (Number.isInteger(mcd.searchOriginCursor) && mcd.searchOriginCursor >= 0 && mcd.searchOriginCursor < mcd.rows.length) {
          mcd.cursor = mcd.searchOriginCursor;
        }
        mcd.searchOriginCursor = null;
        return;
      }
      if (this.mcdOnly) {
        this.mcdCancelled = true;
        await this.shutdown();
        return;
      }
      this.mcdState = null;
      this.screen = 'files';
      return;
    }

    const openMillerAt = async (basePath, initialPath = basePath) => {
      const miller = new MillerColumnsState({
        basePath,
        listDirs: async dirPath => {
          const dirents = await fs.readdir(dirPath, { withFileTypes: true }).catch(() => []);
          return dirents.filter(d => d.isDirectory()).map(d => ({ name: d.name, path: path.join(dirPath, d.name) }));
        },
      });
      await miller.init(initialPath);
      mcd.miller = miller;
      mcd.stage = 'miller';
    };

    const expandInlineAt = async (parentPath, { isEllipsis = false } = {}) => {
      if (!mcd.mapData) return;
      mcd.statusMessage = '';
      const res = isEllipsis
        ? await expandEllipsisNode(mcd.mapData, parentPath, {
          exclude: this.config.mcdExclude,
          platform: this.platform,
        })
        : await expandDirectoryNode(mcd.mapData, parentPath, {
          exclude: this.config.mcdExclude,
          platform: this.platform,
        });
      const ascii = this.renderer.asciiBorders;
      mcd.allRows = flattenSpatialMap(mcd.mapData.tree, { ascii });
      mcd.rows = filterSpatialRows(mcd.allRows, {
        showHidden: mcd.showHidden,
        collapsedPaths: this.config.mcdCollapsedPaths,
        platform: this.platform,
      });
      this.mcdMemoryCache.set(`${mcd.rootPath.toLowerCase()}|${mcd.maxDepth}`, {
        mapData: mcd.mapData,
        rows: mcd.allRows,
        ascii,
      });
      if (res.expanded && res.firstNewPath) {
        const nextIdx = mcd.rows.findIndex(r => r.node.path === res.firstNewPath);
        if (nextIdx >= 0) mcd.cursor = nextIdx;
      } else if (res.errorCode === 'EACCES' || res.errorCode === 'EPERM') {
        mcd.statusMessage = '접근 권한 없음';
      } else if (!isEllipsis) {
        mcd.statusMessage = '하위 폴더 없음';
      }
      this.requestRender();
    };

    if (ev.key === 'enter') {
      const curNode = mcd.rows[mcd.cursor]?.node;
      if (!curNode) return;
      if (curNode.kind === 'ellipsis') {
        await expandInlineAt(curNode.path, { isEllipsis: true });
        return;
      }
      await this.finishMcdSelection(curNode.path);
      return;
    }

    const moveMcdCursorTo = async (nextCursor, { resetManualX = true } = {}) => {
      if (resetManualX) mcd.manualScrollX = false;
      const oldCursor = mcd.cursor;
      if (nextCursor === oldCursor) return;
      if (this.noAnimation || !this.stdout?.isTTY || !mcd.rows?.length || this.renderer.width < 50) {
        mcd.cursor = nextCursor;
        return;
      }
      const layout = buildNcdLayout(mcd.rows, this.renderer.width, mcd.maxDepth ?? 3);
      const compact = this.renderer.width < 50 || this.renderer.height < 15;
      const bodyHeight = Math.max(1, this.renderer.height - 1 - (compact ? 1 : 2));
      const oldY = layout.nodeY[oldCursor] >= 0 ? layout.nodeY[oldCursor] : 0;
      const newY = layout.nodeY[nextCursor] >= 0 ? layout.nodeY[nextCursor] : 0;
      const plan = computeMcdScrollPlan(oldY, newY, mcd.scrollTop ?? 0, bodyHeight, layout.totalRows);
      mcd.cursor = nextCursor;
      if (!plan.animate) {
        mcd.scrollTop = plan.targetTop;
        return;
      }
      const animId = (this._mcdScrollAnimId = (this._mcdScrollAnimId ?? 0) + 1);
      mcd.animatingScroll = true;
      try {
        for (const frameTop of plan.frames) {
          if (!this.running || this.mcdState !== mcd || this._mcdScrollAnimId !== animId) break;
          mcd.scrollTop = frameTop;
          this.renderNow();
          await new Promise(resolve => setTimeout(resolve, 18));
        }
      } finally {
        if (this._mcdScrollAnimId === animId) {
          mcd.animatingScroll = false;
          mcd.scrollTop = plan.targetTop;
        }
      }
    };

    const getMcdViewport = () => {
      const width = this.renderer.width;
      const height = this.renderer.height;
      const compact = width < 50 || height < 15;
      const bodyHeight = Math.max(1, height - 1 - (compact ? 1 : 2));
      const layout = buildNcdLayout(mcd.rows, width, mcd.maxDepth ?? 3);
      return {
        layout,
        viewport: {
          scrollTop: mcd.scrollTop ?? 0,
          height: bodyHeight,
          scrollX: mcd.scrollX ?? 0,
          width,
        },
      };
    };

    if (ev.key === 'home') {
      mcd.searchBuffer = '';
      mcd.searchOriginCursor = null;
      mcd.statusMessage = '';
      mcd.dirSizeText = '';
      await moveMcdCursorTo(0);
      return;
    }
    if (ev.key === 'end') {
      mcd.searchBuffer = '';
      mcd.searchOriginCursor = null;
      mcd.statusMessage = '';
      mcd.dirSizeText = '';
      await moveMcdCursorTo(Math.max(0, mcd.rows.length - 1));
      return;
    }
    if (ev.key === 'pageup' || ev.key === 'pagedown') {
      mcd.searchBuffer = '';
      mcd.searchOriginCursor = null;
      mcd.statusMessage = '';
      mcd.dirSizeText = '';
      const { layout, viewport } = getMcdViewport();
      const target = findMcdPageTarget(
        mcd.rows,
        mcd.cursor,
        layout,
        viewport.height,
        ev.key === 'pageup' ? -1 : 1,
      );
      await moveMcdCursorTo(target);
      return;
    }

    if (ev.key === 'up') {
      mcd.searchBuffer = '';
      mcd.searchOriginCursor = null;
      mcd.statusMessage = '';
      if (this.platform === 'win32' && mcd.scheme === 'local' && (mcd.rows[mcd.cursor]?.depth ?? -1) === 0) {
        await this.openMcdDriveMenu(mcd);
        return;
      }
      if (ev.shift || ev.ctrl || ev.alt) {
        const { layout, viewport } = getMcdViewport();
        const target = findMcdDiagonalTarget(mcd.rows, mcd.cursor, layout, viewport, 'up');
        await moveMcdCursorTo(target >= 0 ? target : moveSameDepth(mcd.rows, mcd.cursor, -1));
        return;
      }
      await moveMcdCursorTo(moveSameDepth(mcd.rows, mcd.cursor, -1));
      return;
    }
    if (ev.key === 'down') {
      mcd.searchBuffer = '';
      mcd.searchOriginCursor = null;
      mcd.statusMessage = '';
      await moveMcdCursorTo(moveSameDepth(mcd.rows, mcd.cursor, 1));
      return;
    }
    if (ev.key === 'left') {
      mcd.searchBuffer = '';
      mcd.searchOriginCursor = null;
      mcd.statusMessage = '';
      if (mcd.manualScrollX && (mcd.scrollX ?? 0) > 0) {
        const layout = buildNcdLayout(mcd.rows, this.renderer.width, mcd.maxDepth ?? 3);
        const curDepth = mcd.rows[mcd.cursor]?.depth ?? 0;
        const step = (layout.colW[Math.min(layout.depthCount, curDepth + 1)] ?? 18) + (layout.gapW ?? 2);
        const nextScrollX = Math.max(0, (mcd.scrollX ?? 0) - step);
        const cx0 = layout.colX[curDepth] ?? 1;
        const cx1 = cx0 + (layout.colW[curDepth] ?? 0);
        mcd.scrollX = nextScrollX;
        if (nextScrollX === 0 || (cx0 - nextScrollX >= 1 && cx1 - nextScrollX <= this.renderer.width - 1)) {
          mcd.manualScrollX = false;
        }
        return;
      }
      if (this.platform === 'win32' && mcd.scheme === 'local' && (mcd.rows[mcd.cursor]?.depth ?? -1) === 0) {
        await this.openMcdDriveMenu(mcd);
        return;
      }
      await moveMcdCursorTo(moveParent(mcd.rows, mcd.cursor));
      return;
    }
    if (ev.key === 'right') {
      mcd.searchBuffer = '';
      mcd.searchOriginCursor = null;
      const hasMod = Boolean(ev.shift || ev.ctrl || ev.alt);
      const res = moveFirstChild(mcd.rows, mcd.cursor, mcd.maxDepth);
      if (res.enterMiller && res.node) {
        mcd.manualScrollX = false;
        await expandInlineAt(res.node.path, { isEllipsis: res.node.kind === 'ellipsis' });
      } else if (res.index !== mcd.cursor) {
        await moveMcdCursorTo(res.index);
      } else {
        const { layout, viewport } = getMcdViewport();
        if (hasMod) {
          const target = findMcdDiagonalTarget(mcd.rows, mcd.cursor, layout, viewport, 'right');
          if (target >= 0) {
            await moveMcdCursorTo(target);
            return;
          }
        }
        // Current branch ended: if the spatial map extends further right, pan viewport right keeping cursor fixed.
        const maxScrollX = Math.max(0, (layout.totalWidth ?? this.renderer.width) - this.renderer.width);
        const curScrollX = Math.max(0, Math.min(mcd.scrollX ?? 0, maxScrollX));
        if (curScrollX < maxScrollX) {
          const curDepth = mcd.rows[mcd.cursor]?.depth ?? 0;
          const step = (layout.colW[Math.min(layout.depthCount, curDepth + 1)] ?? 18) + (layout.gapW ?? 2);
          mcd.manualScrollX = true;
          mcd.scrollX = Math.min(maxScrollX, curScrollX + step);
        }
      }
      return;
    }

    const collapseCurrentDir = () => {
      const curRow = mcd.rows[mcd.cursor];
      const curNode = curRow?.node;
      if (!curNode || curNode.kind === 'ellipsis') return;
      const hasAnyKids = Boolean(curNode.hasSubdirs || (curNode.children?.length > 0) || curRow.hasHiddenDeeper);
      if (!hasAnyKids) {
        mcd.statusMessage = '하위 폴더 없음';
        return;
      }
      const norm = p => (this.platform === 'win32'
        ? p.toLowerCase().replace(/\\+$/, '') || p.toLowerCase()
        : p.replace(/\/+$/, '') || '/');
      const curKey = norm(curNode.path);
      const prev = Array.isArray(this.config.mcdCollapsedPaths) ? this.config.mcdCollapsedPaths : [];
      if (!prev.some(p => norm(p) === curKey)) {
        const nextCollapsed = [...prev, curNode.path];
        this.store.setConfig({ ...this.config, mcdCollapsedPaths: nextCollapsed });
      }
      mcd.rows = filterSpatialRows(mcd.allRows ?? mcd.rows, {
        showHidden: mcd.showHidden,
        collapsedPaths: this.config.mcdCollapsedPaths,
        platform: this.platform,
      });
      const best = findBestNodeForPath(mcd.rows, curNode.path, this.platform);
      mcd.cursor = best.index;
      mcd.statusMessage = '하위 폴더 접음';
    };

    const expandCurrentDir = async () => {
      const curRow = mcd.rows[mcd.cursor];
      const curNode = curRow?.node;
      if (!curNode) return;
      if (curNode.kind === 'ellipsis') {
        await expandInlineAt(curNode.path, { isEllipsis: true });
        return;
      }
      const norm = p => (this.platform === 'win32'
        ? p.toLowerCase().replace(/\\+$/, '') || p.toLowerCase()
        : p.replace(/\/+$/, '') || '/');
      const curKey = norm(curNode.path);
      const prev = Array.isArray(this.config.mcdCollapsedPaths) ? this.config.mcdCollapsedPaths : [];
      const wasCollapsed = prev.some(p => norm(p) === curKey);
      if (wasCollapsed) {
        const nextCollapsed = prev.filter(p => norm(p) !== curKey);
        this.store.setConfig({ ...this.config, mcdCollapsedPaths: nextCollapsed });
      }
      const baseRows = mcd.allRows ?? mcd.rows;
      mcd.rows = filterSpatialRows(baseRows, {
        showHidden: mcd.showHidden,
        collapsedPaths: this.config.mcdCollapsedPaths,
        platform: this.platform,
      });
      const best = findBestNodeForPath(mcd.rows, curNode.path, this.platform);
      mcd.cursor = best.index;
      const expandedRow = mcd.rows[mcd.cursor];
      const hasVisibleChild = mcd.rows.some(r => r.parentIndex === mcd.cursor);
      if (!hasVisibleChild && (expandedRow?.node?.hasSubdirs || expandedRow?.hasHiddenDeeper || !wasCollapsed)) {
        await expandInlineAt(curNode.path, { isEllipsis: false });
      } else {
        mcd.statusMessage = '하위 폴더 펼침';
      }
    };

    if (ev.key === 'f4') {
      const curRow = mcd.rows[mcd.cursor];
      const curNode = curRow?.node;
      if (!curNode) return;
      if (curNode.kind === 'ellipsis') {
        await expandInlineAt(curNode.path, { isEllipsis: true });
        return;
      }
      const hasVisibleChild = mcd.rows.some(r => r.parentIndex === mcd.cursor);
      if (hasVisibleChild) {
        collapseCurrentDir();
      } else {
        await expandCurrentDir();
      }
      return;
    }

    if (ev.key === '-' && !mcd.searchBuffer) {
      collapseCurrentDir();
      return;
    }

    if (ev.key === '+' && !mcd.searchBuffer) {
      await expandCurrentDir();
      return;
    }

    const cmdLetter = resolveCommandLetter(ev);
    if (cmdLetter === 'z') {
      // Toggle hidden/system folders instantly without rescanning disk (same shortcut as main screen).
      const prevPath = mcd.rows[mcd.cursor]?.node.path ?? mcd.rootPath;
      mcd.showHidden = !mcd.showHidden;
      this.store.setConfig({ ...this.config, showHidden: mcd.showHidden });
      const baseRows = mcd.allRows ?? mcd.rows;
      mcd.rows = filterSpatialRows(baseRows, {
        showHidden: mcd.showHidden,
        collapsedPaths: this.config.mcdCollapsedPaths,
        platform: this.platform,
      });
      const best = findBestNodeForPath(mcd.rows, prevPath, this.platform);
      mcd.cursor = best.index;
      mcd.statusMessage = mcd.showHidden ? '숨김/시스템 폴더 표시' : '숨김/시스템 폴더 숨김';
      return;
    }
    if (cmdLetter === 'r') {
      // Manual rescan
      mcd.scanning = true;
      this.requestRender({ immediate: true });
      const fresh = await scanSpatialMap(mcd.rootPath, {
        maxDepth: mcd.maxDepth,
        exclude: this.config.mcdExclude,
        platform: this.platform,
        selectionCounts: this.store.frecency.entries,
      });
      await saveMcdCache(this.configPaths.cache, fresh).catch(() => {});
      mcd.mapData = fresh;
      mcd.allRows = flattenSpatialMap(fresh.tree, { ascii: this.renderer.asciiBorders });
      mcd.rows = filterSpatialRows(mcd.allRows, {
        showHidden: mcd.showHidden,
        collapsedPaths: this.config.mcdCollapsedPaths,
        platform: this.platform,
      });
      this.mcdMemoryCache.set(`${mcd.rootPath.toLowerCase()}|${mcd.maxDepth}`, {
        mapData: fresh,
        rows: mcd.allRows,
        ascii: this.renderer.asciiBorders,
      });
      mcd.cursor = Math.min(mcd.cursor, Math.max(0, mcd.rows.length - 1));
      mcd.scanning = false;
      return;
    }
    if (cmdLetter === 'l' && mcd.searchBuffer) {
      const idx = jumpSearchMap(mcd.rows, mcd.searchBuffer, mcd.cursor);
      if (idx >= 0) await moveMcdCursorTo(idx);
      return;
    }
    if (ev.key === 'f8' || ev.key === 'delete') {
      const curRow = mcd.rows[mcd.cursor];
      const curNode = curRow?.node;
      if (!curNode || curNode.kind === 'ellipsis') return;
      const targetPath = curNode.path;
      if (curRow.depth === 0 || path.dirname(targetPath) === targetPath) {
        mcd.statusMessage = '루트 폴더는 삭제할 수 없습니다';
        return;
      }
      const entries = await fs.readdir(targetPath).catch(() => null);
      const nonEmpty = Array.isArray(entries) && entries.length > 0;
      const prevCursor = mcd.cursor;
      const siblingRow = mcd.rows.find((r, i) => i > prevCursor && r.parentIndex === curRow.parentIndex && r.node.kind !== 'ellipsis')
        ?? [...mcd.rows.slice(0, prevCursor)].reverse().find(r => r.parentIndex === curRow.parentIndex && r.node.kind !== 'ellipsis');
      const fallbackPath = siblingRow?.node.path ?? mcd.rows[curRow.parentIndex]?.node.path ?? mcd.rootPath;

      this.modal = {
        type: 'confirm',
        title: 'MCD 폴더 삭제 확인',
        lines: [
          targetPath,
          nonEmpty ? '하위 항목이 모두 영구 삭제됩니다. 삭제할까요?' : '빈 폴더를 삭제할까요?',
        ],
        buttons: ['삭제', '취소'],
        focus: 1,
        onSelect: async idx => {
          if (idx !== 0) return;
          try {
            await fs.rm(targetPath, { recursive: true, force: false });
            if (mcd.mapData) {
              removeDirectoryNode(mcd.mapData, targetPath, { platform: this.platform });
              saveMcdCache(this.configPaths.cache, mcd.mapData).catch(() => {});
              const ascii = this.renderer.asciiBorders;
              mcd.allRows = flattenSpatialMap(mcd.mapData.tree, { ascii });
              mcd.rows = filterSpatialRows(mcd.allRows, {
                showHidden: mcd.showHidden,
                collapsedPaths: this.config.mcdCollapsedPaths,
                platform: this.platform,
              });
              this.mcdMemoryCache.set(`${mcd.rootPath.toLowerCase()}|${mcd.maxDepth}`, {
                mapData: mcd.mapData,
                rows: mcd.allRows,
                ascii,
              });
              const best = findBestNodeForPath(mcd.rows, fallbackPath, this.platform);
              mcd.cursor = best.index;
            }
            mcd.statusMessage = `폴더 삭제 완료: ${curNode.name}`;
          } catch (err) {
            mcd.statusMessage = `삭제 실패: ${err.message}`;
          }
          this.requestRender();
        },
      };
      return;
    }
    if (cmdLetter === 'k' || ev.key === 'f7' || ev.key === 'insert') {
      const curNode = mcd.rows[mcd.cursor]?.node;
      if (!curNode || curNode.kind === 'ellipsis') return;
      const parentPath = curNode.path;
      this.openInputModal({
        title: 'MCD 새 폴더 만들기',
        prompt: `${parentPath} 아래 폴더 이름:`,
        initialValue: '',
        onConfirm: async rawName => {
          const name = rawName?.trim();
          if (!name) return;
          try {
            const targetPath = path.join(parentPath, name);
            await fs.mkdir(targetPath);
            if (mcd.mapData) {
              insertDirectoryNode(mcd.mapData, parentPath, name, { platform: this.platform });
              saveMcdCache(this.configPaths.cache, mcd.mapData).catch(() => {});
              const ascii = this.renderer.asciiBorders;
              mcd.allRows = flattenSpatialMap(mcd.mapData.tree, { ascii });
              mcd.rows = filterSpatialRows(mcd.allRows, {
                showHidden: mcd.showHidden,
                collapsedPaths: this.config.mcdCollapsedPaths,
                platform: this.platform,
              });
              this.mcdMemoryCache.set(`${mcd.rootPath.toLowerCase()}|${mcd.maxDepth}`, {
                mapData: mcd.mapData,
                rows: mcd.allRows,
                ascii,
              });
              const best = findBestNodeForPath(mcd.rows, targetPath, this.platform);
              mcd.cursor = best.index;
            }
            mcd.statusMessage = `폴더 생성 완료: ${name}`;
          } catch (err) {
            mcd.statusMessage = `생성 실패: ${err.message}`;
          }
          this.requestRender();
        },
      });
      return;
    }

    if (isJumpSearchChar(ev, { searchActive: true })) {
      if (!mcd.searchBuffer) {
        mcd.searchOriginCursor = mcd.cursor;
      }
      mcd.searchBuffer += ev.key;
      const idx = jumpSearchMap(mcd.rows, mcd.searchBuffer, -1);
      if (idx >= 0) await moveMcdCursorTo(idx);
      return;
    }
    if (ev.key === 'backspace' && mcd.searchBuffer) {
      mcd.searchBuffer = Array.from(mcd.searchBuffer).slice(0, -1).join('');
      if (!mcd.searchBuffer) mcd.searchOriginCursor = null;
    }
  }

  async openDriveMenu({ title = '드라이브 선택 (Any+D)', currentLetter = '', onSelectDrive = null } = {}) {
    let drives = this.driveCache.cached.filter(d => d.ready !== false);
    if (!drives.length && this.platform === 'win32') {
      await this.driveCache.refresh().catch(() => {});
      drives = this.driveCache.cached.filter(d => d.ready !== false);
    }
    if (!drives.length) {
      if (this.screen === 'mcd' && this.mcdState) {
        this.mcdState.statusMessage = '선택할 수 있는 드라이브가 없습니다';
      } else {
        this.setStatus('선택할 수 있는 드라이브가 없습니다');
      }
      return;
    }
    const cur = (currentLetter || (this.ws.location.scheme === 'local' ? this.ws.location.path?.[0] : '') || '').toUpperCase();
    const initialCursor = Math.max(0, drives.findIndex(d => d.letter.toUpperCase() === cur));
    this.modal = {
      type: 'menu',
      title,
      items: drives.map(drv => ({
        hotkey: drv.letter.toUpperCase(),
        label: drv.label ? `${drv.letter}:\\  [${drv.label}]` : `${drv.letter}:\\`,
        detail: drv.totalBytes > 0
          ? `${formatByteSize(drv.freeBytes)} free / ${formatByteSize(drv.totalBytes)}`
          : '',
        drive: drv,
      })),
      cursor: initialCursor,
      onSelect: async item => {
        const drv = item?.drive;
        if (!drv) return;
        const lastPath = this.store.getDriveLastPath(drv.letter);
        const startPath = (lastPath && lastPath[0]?.toUpperCase() === drv.letter.toUpperCase())
          ? lastPath
          : drv.path;
        if (onSelectDrive) {
          await onSelectDrive(drv, startPath, cur);
          return;
        }
        await this.loadLocation(localLocation(startPath, this.platform));
      },
    };
    this.requestRender();
  }

  async openMcdDriveMenu(mcd) {
    const curLetter = (mcd.rootPath?.[0] || '').toUpperCase();
    await this.openDriveMenu({
      title: '드라이브 선택 (MCD)',
      currentLetter: curLetter,
      onSelectDrive: async (drv, startPath, cur) => {
        if (drv.letter.toUpperCase() === cur) return;
        await this.openMcd({ caller: mcd.caller, onSelect: mcd.onSelect, startPath });
      },
    });
  }

  async finishMcdSelection(chosenPath) {
    const mcd = this.mcdState;
    this.mcdState = null;
    this.screen = 'files';
    if (mcd?.scheme !== 'sftp' && chosenPath) {
      this.store.recordSelectionCount(chosenPath);
      const parentDir = path.dirname(chosenPath);
      if (mcd?.mapData && parentDir && parentDir !== chosenPath) {
        const updated = await refreshDepthFourChildren(mcd.mapData, parentDir, {
          exclude: this.config.mcdExclude,
          platform: this.platform,
          selectionCounts: this.store.frecency.entries,
        }).catch(() => false);
        if (updated) {
          await saveMcdCache(this.configPaths.cache, mcd.mapData).catch(() => {});
          const memKey = `${mcd.rootPath.toLowerCase()}|${mcd.maxDepth}`;
          const ascii = this.renderer.asciiBorders;
          this.mcdMemoryCache.set(memKey, {
            mapData: mcd.mapData,
            rows: flattenSpatialMap(mcd.mapData.tree, { ascii }),
            ascii,
          });
        }
      }
    }
    if (mcd?.onSelect) {
      mcd.onSelect(chosenPath);
      return;
    }
    if (this.mcdOnly) {
      this.mcdSelectedPath = chosenPath;
      await this.shutdown();
      return;
    }
    if (mcd?.scheme === 'sftp') {
      await this.loadLocation({ ...this.ws.location, path: chosenPath }, { recordHistory: true });
    } else {
      await this.loadLocation(localLocation(chosenPath, this.platform), { recordHistory: true });
    }
  }

  // ==================== MODALS ====================

  openDirPicker({ mode, title, initialPath, onConfirm }) {
    const ctrl = new DirPickerController({
      mode,
      title,
      initialPath,
      visitedHistory: this.store.dualHistory.visited,
      operationHistory: this.store.dualHistory.operation,
      onResolveWorkspaceSlot: (slot, opts) => {
        const loc = this.workspaces.getPickerPathForSlot(slot, opts);
        return loc ? this.formatDisplayPath(loc) : null;
      },
      onDeleteVisited: p => this.store.removeVisitedPath(p),
      onDeleteOperation: p => this.store.removeOperationPath(p),
    });
    this.modal = { type: 'dir-picker', ctrl, onConfirm };
  }

  openInputModal({ title, prompt, initialValue = '', onConfirm, onCancel }) {
    this.modal = {
      type: 'input',
      title,
      prompt,
      editor: new TextEditorBuffer(initialValue, { multiline: false }),
      onConfirm,
      onCancel,
    };
  }

  openLinkMenu() {
    const { location, cursor } = this.ws;
    if (location?.scheme === 'archive') {
      this.setStatus('압축 파일 내부에서는 링크를 만들 수 없습니다.');
      return;
    }
    if (location?.scheme === 'sftp') {
      this.setStatus('SFTP 원격 경로에서는 아직 링크 기능을 지원하지 않습니다.');
      return;
    }

    const cur = this.visibleEntries[cursor];
    const currentDir = location.path;
    const platform = this.platform;
    const windows = platform === 'win32';
    const paths = windows ? path.win32 : path.posix;
    const items = [];
    const add = (label, run) => items.push({ hotkey: String(items.length + 1), label, run });
    const fail = err => this.setStatus(`링크 작업 실패: ${err.message}`);
    const localPath = value => {
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
        throw new Error('로컬 파일시스템 경로를 입력해야 합니다.');
      }
      return paths.resolve(currentDir, value);
    };
    const askName = ({ type, directory, targetPath, initialValue }) => {
      this.openInputModal({
        title: '새 링크 만들기',
        prompt: '링크 이름:',
        initialValue,
        onConfirm: async name => {
          if (!name) return;
          try {
            if (name === '.' || name === '..' || paths.basename(name) !== name || name.includes('\0')
                || (windows && (/[<>:"|?*]/.test(name) || /[. ]$/.test(name)))) {
              throw new Error('링크 이름에 사용할 수 없는 경로 또는 문자가 포함되어 있습니다.');
            }
            const linkPath = paths.join(directory, name);
            if (type === 'junction' && !(await fs.stat(targetPath)).isDirectory()) {
              throw new Error('정션의 대상은 폴더여야 합니다.');
            }
            await createLink({ type, linkPath, targetPath, platform });
            if (this.#sameEntryPath(directory, currentDir)) {
              await this.loadLocation(location, { selectPath: linkPath });
            }
            this.setStatus(`링크 생성 완료: ${linkPath}`);
          } catch (err) {
            fail(err);
          }
        },
      });
    };
    const pickFolder = (title, onConfirm) => this.openDirPicker({
      title,
      initialPath: currentDir,
      onConfirm: value => {
        if (!value) return;
        try {
          onConfirm(localPath(value));
        } catch (err) {
          fail(err);
        }
      },
    });
    const linkToCursor = type => pickFolder('링크 생성 위치 선택', directory => {
      askName({
        type, directory, targetPath: cur.path,
        initialValue: this.#sameEntryPath(directory, currentDir) ? `${cur.name}.link` : cur.name,
      });
    });
    const linkToPath = (type, prompt) => this.openInputModal({
      title: '링크 대상 입력',
      prompt,
      onConfirm: value => {
        if (!value) return;
        try {
          const resolved = localPath(value);
          askName({
            type, directory: currentDir, targetPath: type === 'hardlink' ? resolved : value,
            initialValue: paths.basename(value),
          });
        } catch (err) {
          fail(err);
        }
      },
    });

    if (cur?.kind === 'symlink') {
      add(`링크 대상 수정 (현재: ${cur.linkTarget ?? '알 수 없음'})`, () => this.openInputModal({
        title: '링크 대상 수정',
        prompt: '새 대상 경로:',
        initialValue: cur.linkTarget ?? '',
        onConfirm: async newTarget => {
          if (!newTarget || newTarget === cur.linkTarget) return;
          try {
            await updateSymlinkTarget({ linkPath: cur.path, newTarget, platform });
            await this.loadLocation(location, { selectPath: cur.path });
            this.setStatus(`링크 대상 수정 완료: ${cur.path}`);
          } catch (err) {
            fail(err);
          }
        },
      }));
    }
    if (selectable(cur)) {
      add('현재 항목의 심볼릭 링크 만들기 (위치 선택...)', () => linkToCursor('symlink'));
      if (windows && (cur.kind === 'directory' || cur.linkTargetKind === 'directory')) {
        add('현재 폴더의 정션(Junction) 만들기 (위치 선택...)', () => linkToCursor('junction'));
      }
      if (cur.kind === 'file') {
        add('현재 파일의 하드링크 만들기 (위치 선택...)', () => linkToCursor('hardlink'));
      }
    }
    add('현재 폴더에 새 심볼릭 링크 만들기', () => linkToPath('symlink', '대상 경로:'));
    if (windows) {
      add('현재 폴더에 새 정션(Junction) 만들기', () => pickFolder('정션 대상 폴더 선택', targetPath => {
        askName({ type: 'junction', directory: currentDir, targetPath, initialValue: paths.basename(targetPath) });
      }));
    }
    add('현재 폴더에 새 하드링크 만들기', () => linkToPath('hardlink', '대상 파일 경로:'));
    this.modal = { type: 'menu', title: '링크 메뉴 (Any+L)', items, cursor: 0, onSelect: item => item.run() };
  }

  openSortMenu() {
    const modes = [
      { hotkey: '1', label: '이름순 (name)', mode: 'name' },
      { hotkey: '2', label: '확장자순 (ext)', mode: 'ext' },
      { hotkey: '3', label: '크기순 (size)', mode: 'size' },
      { hotkey: '4', label: '수정시간순 (time)', mode: 'time' },
      { hotkey: '5', label: '정렬 없음 (order)', mode: 'order' },
      { hotkey: 'R', label: `오름/내림차순 반전 (현재: ${this.ws.sort.descending ? '내림' : '오름'})`, toggleDesc: true },
    ];
    this.modal = {
      type: 'menu',
      title: '정렬 기준 선택 (Any+S)',
      items: modes,
      cursor: 0,
      onSelect: item => {
        if (item.toggleDesc) this.ws.sort = { ...this.ws.sort, descending: !this.ws.sort.descending };
        else this.ws.sort = { ...this.ws.sort, mode: item.mode };
        this.rebuildVisibleEntries();
      },
    };
  }

  locationColumnKey(loc = this.ws?.location) {
    if (!loc) return '';
    const normPath = (loc.scheme === 'local' && this.platform === 'win32')
      ? (loc.path || '').toLowerCase().replace(/\\+$/, '') || (loc.path || '').toLowerCase()
      : (loc.path || '').replace(/\/+$/, '') || '/';
    return `${loc.scheme}|${loc.rootId || ''}|${normPath}`;
  }

  getCurrentColumnMode() {
    const entry = this.dirColumnModes?.get(this.locationColumnKey());
    if (!entry) return 'auto';
    if (Math.abs(entry.width - (this.renderer?.width ?? 0)) > 2) {
      return 'auto';
    }
    return entry.columns;
  }

  getRenderedColumnCount() {
    const mode = this.getCurrentColumnMode();
    if (typeof mode === 'number' && mode >= 1 && mode <= 6) return mode;
    const baseLayout = computeMainLayout(this.renderer.width, this.renderer.height, { cmdBarHeight: 0 });
    const grid = fileGrid(this.visibleEntries.length, this.renderer.width, baseLayout.gridHeight, 'auto', { verticalDivider: true });
    return grid.columns;
  }

  openPulldownMenu() {
    const ws = this.ws;
    const cursorEntry = this.visibleEntries[ws.cursor];
    const colMode = this.getCurrentColumnMode();
    const categories = buildPulldownCategories({
      hasTarget: this.getTargetEntries().length > 0,
      hasSelectableCursor: Boolean(selectable(cursorEntry)),
      isFileCursor: cursorEntry?.kind === 'file',
      hasClipboard: Boolean(this.workspaces.clipboard?.items?.length),
      hasSearchBuffer: Boolean(this.searchBuffer),
      showHidden: this.config.showHidden,
      columns: colMode === 'auto' ? 0 : colMode,
      scheme: ws.location.scheme,
    });
    this.modal = createPulldownMenuState(categories);
  }

  openArchiveMenu() {
    const cur = this.visibleEntries[this.ws.cursor];
    const items = [];
    if (cur?.archiveFormat && this.ws.location.scheme === 'local') {
      items.push({ hotkey: '1', label: '압축 내부 열기 ([9:ARC])', action: 'open-arc' });
      items.push({ hotkey: '2', label: '현재 폴더에 전체 해제', action: 'extract-here' });
      items.push({ hotkey: '3', label: '지정 경로에 전체 해제 (경로 선택)', action: 'extract-to' });
    }
    items.push({ hotkey: '4', label: '선택 항목을 새 .zip 으로 압축', action: 'create-zip' });
    items.push({ hotkey: '5', label: '선택 항목을 새 .tar.gz 으로 압축', action: 'create-targz' });

    this.modal = {
      type: 'menu',
      title: '압축 / 해제 메뉴 (Any+A)',
      items,
      cursor: 0,
      onSelect: async item => {
        if (item.action === 'open-arc') await this.openArchiveInSlot9(cur);
        else if (item.action === 'extract-here') await this.extractArchive(cur, this.ws.location);
        else if (item.action === 'extract-to') {
          this.openDirPicker({
            mode: 'extract',
            title: '압축 해제 대상 경로',
            initialPath: this.ws.location.path,
            onConfirm: async dest => {
              if (dest) await this.extractArchive(cur, localLocation(dest, this.platform));
            },
          });
        } else if (item.action === 'create-zip' || item.action === 'create-targz') {
          const targets = this.getTargetEntries();
          if (!targets.length) return;
          const fmt = item.action === 'create-zip' ? 'zip' : 'tar.gz';
          const defaultName = `${targets[0].name}.${fmt}`;
          this.openInputModal({
            title: `새 ${fmt.toUpperCase()} 압축 생성`,
            prompt: '생성할 압축 파일 이름:',
            initialValue: defaultName,
            onConfirm: async archiveName => {
              if (!archiveName) return;
              try {
                const archiveLoc = localLocation(path.join(this.ws.location.path, archiveName), this.platform);
                await runArchiveOperation(this.registry, {
                  operation: 'archive-add',
                  archive: archiveLoc,
                  format: fmt,
                  items: targets.map(entry => ({ entry, source: localLocation(entry.path, this.platform) })),
                  onConflict: () => Promise.resolve('overwrite'),
                  onConfirm: () => Promise.resolve(true),
                });
                await this.loadLocation(this.ws.location, { selectPath: archiveLoc.path });
                this.setStatus(`압축 생성 완료: ${archiveName}`);
              } catch (err) {
                this.setStatus(`압축 생성 실패: ${err.message}`);
              }
            },
          });
        }
      },
    };
  }

  async extractArchive(entry, destLoc) {
    try {
      const mount = await this.archiveVfs.mount(localLocation(entry.path, this.platform));
      await runArchiveOperation(this.registry, {
        operation: 'archive-extract',
        archive: mount.root,
        destination: destLoc,
        all: true,
        items: [],
        onConflict: () => Promise.resolve('overwrite'),
        onConfirm: () => Promise.resolve(true),
      });
      await this.loadLocation(this.ws.location);
      this.setStatus(`압축 해제 완료: ${entry.name}`);
    } catch (err) {
      this.setStatus(`압축 해제 실패: ${err.message}`);
    }
  }

  openBookmarksMenu({ caller = 'main', onSelect = null } = {}) {
    const items = buildBookmarkMenuItems({
      workspaces: this.workspaces,
      qcd: this.config.qcd,
      formatDisplayPath: loc => this.formatDisplayPath(loc),
    });
    this.modal = {
      type: 'menu',
      title: '북마크 작업공간 (Any+B / F11)',
      items,
      cursor: 0,
      onSelect: async item => {
        if (onSelect) {
          if (item.path) onSelect(item.path);
          return;
        }
        await this.handleWorkspaceSlot(String(item.slotIndex));
      },
    };
  }

  openJobMenu() {
    const selected = this.visibleEntries.filter(e => selectable(e) && this.ws.selection.has(e.path));
    const cur = this.visibleEntries[this.ws.cursor];
    const { target, items: targetItems } = detectJobTarget(selected, selectable(cur) ? cur : null);
    const jobs = filterJobsForTarget(this.config.jobs, target);
    if (!jobs.length) {
      this.setStatus('현재 선택 대상에 맞는 Job이 없습니다.');
      return;
    }
    const dialect = this.ws.location.scheme === 'sftp' ? 'posix' : this.shell.dialect;
    this.modal = {
      type: 'menu',
      title: `Job 메뉴 (${target}) · Any+J`,
      items: jobs.map((j, i) => ({ hotkey: String(i + 1), label: j.name, detail: j.template, job: j })),
      cursor: 0,
      onSelect: item => {
        const expanded = expandCommandTemplate(item.job.template, {
          file: targetItems[0]?.name || '',
          files: targetItems.map(t => t.name),
          dir: targetItems[0]?.name || '.',
          dialect,
        });
        if (item.job.mode === 'confirm') {
          this.openCommandConfirm(expanded.command);
        } else {
          this.cmdline.prefill(expanded.command, expanded.cursorOffset, { focus: true });
        }
      },
    };
  }

  openMyMenu() {
    const entries = this.config.myMenu ?? [];
    if (!entries.length) {
      this.setStatus('등록된 mY menu 항목이 없습니다.');
      return;
    }
    this.modal = {
      type: 'menu',
      title: 'mY menu · 전역 명령 템플릿 (Any+Y)',
      items: entries.map((m, i) => ({ hotkey: String(i + 1), label: m.name, detail: m.template, entry: m })),
      cursor: 0,
      onSelect: item => {
        const expanded = expandCommandTemplate(item.entry.template, {
          dialect: this.ws.location.scheme === 'sftp' ? 'posix' : this.shell.dialect,
        });
        if (item.entry.mode === 'confirm') {
          this.openCommandConfirm(expanded.command);
        } else {
          this.cmdline.prefill(expanded.command, expanded.cursorOffset, { focus: true });
        }
      },
    };
  }

  async openSftpConnectModal(defaultSlot = '0') {
    const sshHosts = await loadSshConfigHosts();
    const ctrl = new SftpConnectController({
      sshHosts,
      savedProfiles: this.config.sftpProfiles,
      defaultSlot,
    });
    this.modal = { type: 'sftp-connect', ctrl };
  }

  openCommandConfirm(command) {
    const loc = this.ws.location;
    let cwd = this.startPath;
    let cwdLabel = cwd;
    if (loc.scheme === 'local') {
      cwd = loc.path;
      cwdLabel = loc.path;
    } else if (loc.scheme === 'archive') {
      cwd = path.dirname(this.ws.archiveSession?.hostFilePath || this.startPath);
      cwdLabel = `[압축 호스트 폴더] ${cwd}`;
    } else if (loc.scheme === 'sftp') {
      cwd = loc.path;
      cwdLabel = `[원격 SSH] sftp://${loc.rootId}${loc.path}`;
    }
    this.modal = { type: 'cmd-confirm', command, cwd, cwdLabel, focus: 0 };
  }

  async executeCommandDirect(command, cwd) {
    this.store.recordCommand(command);
    this.cmdline.setHistory(this.store.commandHistory.entries);
    this.cmdline.clear();
    this.cmdline.blur();

    if (this.ws.location.scheme === 'sftp') {
      await this.executeCommandPopup(command, cwd);
      return;
    }

    // Suspend alt screen & raw input for full native terminal experience (Spec 6 R6 / D6)
    await this.input?.suspend();
    this.renderer.leaveAltScreen();
    try {
      await runShellCommand({
        command,
        cwd,
        shell: this.shell,
        capture: false,
        pauseAfter: this.config.pauseAfterCommand,
        stdin: this.stdin,
        stdout: this.stdout,
        stderr: process.stderr,
      });
    } finally {
      this.renderer.enterAltScreen();
      this.input?.resume();
      await this.loadLocation(this.ws.location);
      this.renderNow({ forceFull: true });
    }
  }

  async executeCommandPopup(command, cwd) {
    this.store.recordCommand(command);
    this.cmdline.setHistory(this.store.commandHistory.entries);
    this.cmdline.clear();
    this.cmdline.blur();

    const ac = new AbortController();
    const outModal = {
      type: 'output',
      running: true,
      exitCode: null,
      lines: [`$ ${command}`, ''],
      scrollTop: 0,
      abortController: ac,
    };
    this.modal = outModal;
    this.requestRender({ immediate: true });

    const append = chunk => {
      const text = String(chunk).replace(/\r\n/g, '\n');
      const parts = text.split('\n');
      outModal.lines[outModal.lines.length - 1] += parts[0];
      for (let i = 1; i < parts.length; i++) outModal.lines.push(parts[i]);
      outModal.scrollTop = Math.max(0, outModal.lines.length - 1);
      this.requestRender();
    };

    if (this.ws.location.scheme === 'sftp') {
      try {
        const res = await this.sftpVfs.execCommand(this.ws.location.rootId, cwd, command, {
          onStdout: append,
          onStderr: append,
          signal: ac.signal,
        });
        outModal.exitCode = res.exitCode;
      } catch (err) {
        append(`\n[오류] ${err.message}`);
        outModal.exitCode = 1;
      } finally {
        outModal.running = false;
        await this.loadLocation(this.ws.location);
        this.requestRender();
      }
      return;
    }

    const args = this.shell.commandArgs(command);
    const child = spawn(this.shell.executable, args, { cwd, env: this.env, stdio: ['ignore', 'pipe', 'pipe'] });
    ac.signal.addEventListener('abort', () => { try { child.kill('SIGINT'); } catch {} }, { once: true });
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    child.on('close', async code => {
      outModal.exitCode = code ?? 0;
      outModal.running = false;
      await this.loadLocation(this.ws.location);
      this.requestRender();
    });
    child.on('error', err => {
      append(`\n[실행 오류] ${err.message}`);
      outModal.exitCode = 1;
      outModal.running = false;
      this.requestRender();
    });
  }

  async handleModalKey(ev) {
    const m = this.modal;
    if (!m) return;

    if (m.type === 'pulldown') {
      const res = handlePulldownMenuKey(m, ev);
      if (res.type === 'close' || res.type === 'select') this.modal = null;
      if (res.type === 'select') {
        if (res.item.disabled) {
          if (m.onDisabled) m.onDisabled(res.item.disabledReason);
          else this.setStatus(res.item.disabledReason || '현재 상태에서는 실행할 수 없습니다.');
          return;
        }
        if (m.onSelectAction) await m.onSelectAction(res.item.action);
        else await this.executeFileListAction(res.item.action);
      }
      return;
    }

    if (m.type === 'dir-picker') {
      const res = m.ctrl.handleKey(ev);
      if (res.status) this.setStatus(res.status);
      if (res.action === 'cancel') { this.modal = null; return; }
      if (res.action === 'confirm') {
        this.modal = null;
        await m.onConfirm?.(res.path);
        return;
      }
      if (res.action === 'open-mcd') {
        const savedModal = m;
        this.modal = null;
        await this.openMcd({
          caller: 'dir-picker',
          startPath: res.path || undefined,
          onSelect: chosen => {
            savedModal.ctrl.setPath(chosen);
            this.modal = savedModal;
          },
        });
        return;
      }
      if (res.action === 'open-bookmarks') {
        const savedModal = m;
        this.openBookmarksMenu({
          caller: 'dir-picker',
          onSelect: chosen => {
            savedModal.ctrl.setPath(chosen);
            this.modal = savedModal;
          },
        });
      }
      return;
    }

    if (m.type === 'sftp-connect') {
      const res = m.ctrl.handleKey(ev);
      if (res.action === 'cancel') { this.modal = null; return; }
      if (res.action === 'connect') {
        this.modal = null;
        await this.connectSftpProfile(res.profile, res.slot, { password: res.password });
      }
      return;
    }

    if (m.type === 'confirm') {
      if (ev.key === 'escape' || ev.key === 'n') {
        const cb = m.onCancel;
        this.modal = null;
        await cb?.();
        return;
      }
      if (ev.key === 'left') { m.focus = (m.focus - 1 + m.buttons.length) % m.buttons.length; return; }
      if (ev.key === 'right' || ev.key === 'tab') { m.focus = (m.focus + 1) % m.buttons.length; return; }
      if (ev.key === 'y') {
        const cb = m.onSelect;
        this.modal = null;
        await cb?.(0);
        return;
      }
      if (ev.key === 'enter') {
        const idx = m.focus;
        const cb = m.onSelect;
        this.modal = null;
        await cb?.(idx);
      }
      return;
    }

    if (m.type === 'cmd-confirm') {
      if (ev.key === 'escape' || ev.key === 'n') {
        this.modal = null;
        this.cmdline.focus();
        return;
      }
      if (ev.key === 'left') { m.focus = (m.focus + 2) % 3; return; }
      if (ev.key === 'right' || ev.key === 'tab') { m.focus = (m.focus + 1) % 3; return; }
      if (ev.key === 'y' || (ev.key === 'enter' && m.focus === 0)) {
        const { command, cwd } = m;
        this.modal = null;
        await this.executeCommandDirect(command, cwd);
        return;
      }
      if (ev.key === 'p' || (ev.key === 'enter' && m.focus === 1)) {
        const { command, cwd } = m;
        this.modal = null;
        await this.executeCommandPopup(command, cwd);
        return;
      }
      if (ev.key === 'enter' && m.focus === 2) {
        this.modal = null;
        this.cmdline.focus();
      }
      return;
    }

    if (m.type === 'input') {
      if (ev.key === 'escape') {
        const cb = m.onCancel;
        this.modal = null;
        await cb?.();
        return;
      }
      if (ev.key === 'enter') {
        const val = m.editor.getText().trim();
        const cb = m.onConfirm;
        this.modal = null;
        await cb?.(val);
        return;
      }
      m.editor.handleKey(ev);
      return;
    }

    if (m.type === 'menu') {
      if (ev.key === 'escape') {
        const cb = m.onCancel;
        this.modal = null;
        await cb?.();
        return;
      }
      if (ev.key === 'up') { m.cursor = (m.cursor - 1 + m.items.length) % Math.max(1, m.items.length); return; }
      if (ev.key === 'down') { m.cursor = (m.cursor + 1) % Math.max(1, m.items.length); return; }
      const hot = m.items.find(i => i.hotkey && i.hotkey.toLowerCase() === ev.key.toLowerCase());
      if (hot && !m.readOnly) {
        const cb = m.onSelect;
        this.modal = null;
        await cb?.(hot);
        return;
      }
      if (ev.key === 'enter') {
        const selected = m.items[m.cursor];
        const cb = m.onSelect;
        this.modal = null;
        if (!m.readOnly && selected) await cb?.(selected);
      }
      return;
    }

    if (m.type === 'progress') {
      if (ev.key === 'escape') {
        m.abortController?.abort();
      }
      return;
    }

    if (m.type === 'output') {
      const outCmd = resolveCommandLetter(ev, { allowAllCtrl: true });
      if ((outCmd === 'c' || ev.key === 'escape') && m.running) {
        m.abortController?.abort();
        return;
      }
      if ((ev.key === 'escape' || ev.key === 'q' || outCmd === 'q' || ev.key === 'f12') && !m.running) {
        this.modal = null;
        return;
      }
      const page = Math.max(5, this.renderer.height - 6);
      if (ev.key === 'up') m.scrollTop = Math.max(0, m.scrollTop - 1);
      else if (ev.key === 'down') m.scrollTop++;
      else if (ev.key === 'pageup') m.scrollTop = Math.max(0, m.scrollTop - page);
      else if (ev.key === 'pagedown') m.scrollTop += page;
      else if (ev.key === 'home') m.scrollTop = 0;
      else if (ev.key === 'end') m.scrollTop = m.lines.length;
    }
  }

  async connectSftpProfile(profile, slot = '0', { password } = {}) {
    this.setStatus(`SFTP 연결 중: ${profile.host}:${profile.port || 22}...`, 0);
    try {
      const { location } = await this.sftpVfs.connect(profile, {
        password,
        onHostKeyVerify: info => new Promise(resolve => {
          this.modal = {
            type: 'confirm',
            title: info.status === 'mismatch' ? '경고: 호스트 키 불일치' : '최초 접속 호스트 키 확인',
            lines: [
              `호스트: ${info.host}:${info.port}`,
              `지문: ${info.fingerprint}`,
              '이 서버를 신뢰하고 접속할까요?',
            ],
            buttons: ['신뢰·접속', '취소'],
            focus: 1,
            onSelect: idx => resolve(idx === 0),
          };
          this.requestRender({ immediate: true });
        }),
        onDisconnect: (rootId, prof) => {
          if (!this.running) return;
          this.modal = {
            type: 'confirm',
            title: 'SFTP 연결 끊김',
            lines: [`${prof.host} 연결이 끊어졌습니다. 현재 경로로 재연결할까요?`],
            buttons: ['재연결', '닫기'],
            focus: 0,
            onSelect: async idx => {
              if (idx === 0) await this.connectSftpProfile(prof, slot);
              else this.workspaces.disconnectSftpSlot(slot);
            },
          };
          this.requestRender();
        },
      });

      const bound = this.workspaces.bindSftpSlot(slot, location, profile);
      if (bound && slot !== '0') {
        const uri = `sftp://${location.rootId}${location.path}`;
        this.store.setConfig(setQcdSlot(this.config, Number(slot), {
          name: profile.name || profile.host,
          path: uri,
          sftpProfile: profile.name || profile.host,
        }));
      }
      await this.loadLocation(location, { recordHistory: true });
      this.setStatus(`[${slot}:SFTP] ${profile.host} 연결 완료`);
    } catch (err) {
      if (/authentication/i.test(err.message) && !password) {
        const ctrl = new SftpConnectController({ savedProfiles: this.config.sftpProfiles, defaultSlot: slot });
        ctrl.requestPassword(profile);
        this.modal = { type: 'sftp-connect', ctrl };
        this.setStatus('비밀번호 인증이 필요합니다.');
      } else {
        this.setStatus(`SFTP 연결 실패: ${err.message}`);
      }
    }
  }

  async navigateToUriOrPath(target) {
    try {
      const loc = target.startsWith('sftp://') || target.startsWith('file://') || target.startsWith('archive://')
        ? parseVfsUri(target, { platform: this.platform })
        : localLocation(target, this.platform);
      await this.loadLocation(loc, { recordHistory: true });
    } catch (err) {
      this.setStatus(`경로 이동 실패: ${err.message}`);
    }
  }
}

export async function start(startPath, startInMcd = false, options = {}) {
  const app = new MdirApp({
    startPath,
    startInMcd,
    mcdOnly: Boolean(options.mcdOnly),
    themeOverride: options.theme ?? null,
    colorModeOverride: options.colorMode ?? null,
    noAnimation: Boolean(options.noAnimation),
    printCwdFile: options.printCwdFile ?? null,
  });
  await app.start();
}
