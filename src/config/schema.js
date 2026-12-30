import path from 'node:path';
import { createHash } from 'node:crypto';
import { DEFAULT_THEME, isAnsi16Color, normalizeThemeName } from './themes/index.js';
import { normalizeColorMode } from '../renderer/ansi.js';

export const DEFAULT_MCD_EXCLUDE = Object.freeze([
  'node_modules', '.git', 'dist', 'build', 'target', '__pycache__', '.venv',
  '$Recycle.Bin', 'System Volume Information', 'proc', 'sys', 'dev',
  'WinSxS', 'Installer', 'assembly', 'Package Cache',
]);

export const DEFAULT_JOBS = Object.freeze([
  Object.freeze({
    id: 'job-grep',
    name: '파일 내 문자열 검색 (grep)',
    target: 'single-file',
    template: 'grep -n "{{cursor}}" {{file}}',
    mode: 'edit',
  }),
  Object.freeze({
    id: 'job-sed',
    name: '치환 미리보기 (sed)',
    target: 'single-file',
    template: 'sed -n "{{cursor}}" {{file}}',
    mode: 'edit',
  }),
  Object.freeze({
    id: 'job-wc',
    name: '줄·단어·바이트 수 세기 (wc)',
    target: 'multi-file',
    template: 'wc -l {{files}}',
    mode: 'confirm',
  }),
  Object.freeze({
    id: 'job-du',
    name: '폴더 용량 확인 (du)',
    target: 'directory',
    template: 'du -sh {{dir}}',
    mode: 'confirm',
  }),
]);

export const DEFAULT_MY_MENU = Object.freeze([
  Object.freeze({
    id: 'my-find-name',
    name: '하위 파일명 검색 (find)',
    template: 'find . -name "*{{cursor}}*"',
    mode: 'edit',
  }),
  Object.freeze({
    id: 'my-git-status',
    name: 'Git 상태 확인 (git status)',
    template: 'git status -sb',
    mode: 'confirm',
  }),
  Object.freeze({
    id: 'my-git-log',
    name: '최근 Git 로그 (git log)',
    template: 'git log --oneline -n 20',
    mode: 'confirm',
  }),
]);

const DEFAULT_INTERACTIVE = Object.freeze([
  'vim', 'nvim', 'vi', 'nano', 'less', 'more', 'man', 'top', 'htop', 'ssh', 'fzf',
]);

export const DEFAULT_CONFIG = Object.freeze({
  theme: DEFAULT_THEME,
  themeOverrides: Object.freeze({}),
  colorMode: 'auto',
  vscodeHighContrast: true,
  openCloseAnimation: true,
  asciiBorders: false,
  columns: 0,
  showHidden: false,
  mcdDepth: 3,
  mcdExclude: DEFAULT_MCD_EXCLUDE,
  mcdCollapsedPaths: Object.freeze([]),
  editor: 'internal',
  viewerEditLimitBytes: 10 * 1024 * 1024,
  alwaysShowCommandLine: false,
  pauseAfterCommand: true,
  associations: Object.freeze({}),
  interactiveCommands: DEFAULT_INTERACTIVE,
  bookmarks: Object.freeze([]),
  qcd: Object.freeze(Array(10).fill(null)),
  jobs: DEFAULT_JOBS,
  myMenu: DEFAULT_MY_MENU,
  sftpProfiles: Object.freeze([]),
});

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const labelOf = p => path.basename(String(p).replaceAll('\\', '/')) || String(p);

const normalizeSlot = item => {
  if (typeof item === 'string' && item) return { name: labelOf(item), path: item };
  if (isObject(item) && typeof item.path === 'string' && item.path) {
    return {
      name: typeof item.name === 'string' && item.name ? item.name : labelOf(item.path),
      path: item.path,
      ...(typeof item.sftpProfile === 'string' ? { sftpProfile: item.sftpProfile } : {}),
    };
  }
  return null;
};

const normalizeBookmark = (item, index) => {
  if (typeof item === 'string' && item) {
    return {
      id: createHash('sha256').update(`${index}:${item}`).digest('hex'),
      name: labelOf(item),
      path: item,
      createdAt: 0,
    };
  }
  if (!isObject(item) || typeof item.id !== 'string' || typeof item.name !== 'string' ||
      typeof item.path !== 'string' || typeof item.createdAt !== 'number') return null;
  return {
    id: item.id,
    name: item.name,
    path: item.path,
    createdAt: item.createdAt,
    ...(typeof item.lastUsedAt === 'number' ? { lastUsedAt: item.lastUsedAt } : {}),
  };
};

const normalizeAssociationEntry = item => {
  if (typeof item === 'string' && item.trim()) {
    return { name: item.trim(), command: item.trim(), mode: 'terminal' };
  }
  if (!isObject(item) || typeof item.command !== 'string' || !item.command.trim()) return null;
  const mode = ['internal', 'terminal', 'gui'].includes(item.mode) ? item.mode : 'terminal';
  return {
    name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : item.command.trim(),
    command: item.command.trim(),
    mode,
  };
};

const normalizeAssociations = raw => {
  if (!isObject(raw)) return {};
  const result = {};
  for (const [key, value] of Object.entries(raw)) {
    const ext = key.trim().replace(/^\.+/, '').toLowerCase();
    if (!ext) continue;
    const list = Array.isArray(value)
      ? value.map(normalizeAssociationEntry).filter(Boolean)
      : [normalizeAssociationEntry(value)].filter(Boolean);
    if (list.length) result[`.${ext}`] = list;
  }
  return result;
};

const normalizeJob = (item, index) => {
  if (!isObject(item) || typeof item.name !== 'string' || !item.name.trim() ||
      typeof item.template !== 'string' || !item.template.trim()) return null;
  const target = ['single-file', 'multi-file', 'directory', 'any'].includes(item.target) ? item.target : 'any';
  const mode = item.mode === 'confirm' ? 'confirm' : 'edit';
  return {
    id: typeof item.id === 'string' && item.id ? item.id : `job-${index}`,
    name: item.name.trim(),
    target,
    template: item.template,
    mode,
  };
};

const normalizeMyMenu = (item, index) => {
  if (!isObject(item) || typeof item.name !== 'string' || !item.name.trim() ||
      typeof item.template !== 'string' || !item.template.trim()) return null;
  const mode = item.mode === 'confirm' ? 'confirm' : 'edit';
  return {
    id: typeof item.id === 'string' && item.id ? item.id : `my-${index}`,
    name: item.name.trim(),
    template: item.template,
    mode,
  };
};

export function normalizeSftpProfile(value) {
  if (!isObject(value) || typeof value.host !== 'string' || !value.host.trim()) return null;
  const port = Number.isInteger(value.port) && value.port > 0 && value.port <= 65535 ? value.port : 22;
  const defaultSlot = Number.isInteger(value.defaultSlot) && value.defaultSlot >= 0 && value.defaultSlot <= 7
    ? value.defaultSlot
    : undefined;
  // Passwords are NEVER persisted on disk.
  return {
    name: typeof value.name === 'string' ? value.name : '',
    host: value.host.trim(),
    port,
    username: typeof value.username === 'string' ? value.username : '',
    privateKey: typeof value.privateKey === 'string' ? value.privateKey : '',
    ...(typeof value.initialPath === 'string' && value.initialPath ? { initialPath: value.initialPath } : {}),
    ...(defaultSlot !== undefined ? { defaultSlot } : {}),
  };
}

export function normalizeConfig(value) {
  const v = isObject(value) ? value : {};
  const theme = normalizeThemeName(v.theme);
  const themeOverrides = isObject(v.themeOverrides)
    ? Object.fromEntries(Object.entries(v.themeOverrides).filter(([, color]) => isAnsi16Color(color)))
    : {};
  const mcdDepth = Number.isInteger(v.mcdDepth) && v.mcdDepth >= 2 && v.mcdDepth <= 5 ? v.mcdDepth : 3;
  const mcdExclude = Array.isArray(v.mcdExclude)
    ? v.mcdExclude.filter(item => typeof item === 'string' && item.trim()).map(s => s.trim())
    : [...DEFAULT_MCD_EXCLUDE];
  const mcdCollapsedPaths = Array.isArray(v.mcdCollapsedPaths)
    ? [...new Set(v.mcdCollapsedPaths.filter(item => typeof item === 'string' && item.trim()))]
    : [];
  const viewerEditLimitBytes = Number.isSafeInteger(v.viewerEditLimitBytes) && v.viewerEditLimitBytes > 0
    ? v.viewerEditLimitBytes
    : DEFAULT_CONFIG.viewerEditLimitBytes;
  return {
    theme,
    themeOverrides,
    colorMode: normalizeColorMode(v.colorMode),
    vscodeHighContrast: typeof v.vscodeHighContrast === 'boolean' ? v.vscodeHighContrast : true,
    openCloseAnimation: typeof v.openCloseAnimation === 'boolean' ? v.openCloseAnimation : true,
    asciiBorders: typeof v.asciiBorders === 'boolean' ? v.asciiBorders : false,
    columns: Number.isInteger(v.columns) && v.columns >= 0 && v.columns <= 6 ? v.columns : 0,
    showHidden: typeof v.showHidden === 'boolean' ? v.showHidden : false,
    mcdDepth,
    mcdExclude,
    mcdCollapsedPaths,
    editor: typeof v.editor === 'string' && v.editor.trim() ? v.editor.trim() : 'internal',
    viewerEditLimitBytes,
    alwaysShowCommandLine: typeof v.alwaysShowCommandLine === 'boolean' ? v.alwaysShowCommandLine : false,
    pauseAfterCommand: typeof v.pauseAfterCommand === 'boolean' ? v.pauseAfterCommand : true,
    associations: normalizeAssociations(v.associations),
    interactiveCommands: Array.isArray(v.interactiveCommands)
      ? v.interactiveCommands.filter(item => typeof item === 'string' && item.trim())
      : [...DEFAULT_INTERACTIVE],
    bookmarks: Array.isArray(v.bookmarks) ? v.bookmarks.map(normalizeBookmark).filter(Boolean) : [],
    qcd: Array.from({ length: 10 }, (_, i) => normalizeSlot(Array.isArray(v.qcd) ? v.qcd[i] : null)),
    jobs: Array.isArray(v.jobs) ? v.jobs.map(normalizeJob).filter(Boolean) : [...DEFAULT_JOBS],
    myMenu: Array.isArray(v.myMenu) ? v.myMenu.map(normalizeMyMenu).filter(Boolean) : [...DEFAULT_MY_MENU],
    sftpProfiles: Array.isArray(v.sftpProfiles) ? v.sftpProfiles.map(normalizeSftpProfile).filter(Boolean) : [],
  };
}

export const validateConfig = value => JSON.stringify(normalizeConfig(value)) === JSON.stringify(value);
