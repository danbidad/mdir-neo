import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const PROBE_TOOLS = [
  'pdftotext', 'pdfinfo', 'pdftoppm', 'mutool',
  'chafa', 'viu', 'ffmpeg', 'ffprobe', 'magick',
  '7z', 'tar', 'xz', 'bzip2', 'unrar',
  'vim', 'nvim', 'nano', 'less', 'mpv', 'ffplay',
];

async function defaultWhich(tool, platform = process.platform) {
  const cmd = platform === 'win32' ? 'where.exe' : 'which';
  try {
    const { stdout } = await execFileAsync(cmd, [tool], {
      windowsHide: true,
      timeout: 600,
    });
    const first = stdout.split(/\r?\n/).map(s => s.trim()).find(Boolean);
    return first || null;
  } catch {
    return null;
  }
}

export function detectGraphicsProtocol(env = process.env) {
  if (env.KITTY_WINDOW_ID || env.TERM === 'xterm-kitty') return 'kitty';
  if (env.TERM_PROGRAM === 'iTerm.app' || env.TERM_PROGRAM === 'WezTerm' || env.LC_TERMINAL === 'iTerm2') return 'iterm2';
  if (env.WT_SESSION || /sixel|mlterm|foot|mintty|yaft/i.test(env.TERM || '')) return 'sixel';
  return 'ansi-block';
}

export function detectHasGui({ platform = process.platform, env = process.env } = {}) {
  if (platform === 'win32' || platform === 'darwin') return true;
  if (env.SSH_CONNECTION && !env.DISPLAY && !env.WAYLAND_DISPLAY) return false;
  return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
}

export async function detectHasSound({ platform = process.platform, env = process.env, checkAccess = access } = {}) {
  if (platform === 'win32' || platform === 'darwin') return true;
  if (env.PULSE_SERVER || env.PIPEWIRE_RUNTIME_DIR) return true;
  try {
    await checkAccess('/dev/snd');
    return true;
  } catch {
    return false;
  }
}

export function buildInstallHint(tool, platform = process.platform) {
  const winHints = {
    pdftotext: 'winget install oschwartz10612.Poppler',
    pdftoppm: 'winget install oschwartz10612.Poppler',
    mutool: 'winget install ArtifexSoftware.MuPDF',
    chafa: 'scoop install chafa',
    ffmpeg: 'winget install Gyan.FFmpeg',
    '7z': 'winget install 7zip.7zip',
    unrar: 'winget install RARLab.WinRAR',
  };
  const macHints = {
    pdftotext: 'brew install poppler',
    pdftoppm: 'brew install poppler',
    mutool: 'brew install mupdf-tools',
    chafa: 'brew install chafa',
    ffmpeg: 'brew install ffmpeg',
    '7z': 'brew install p7zip',
    unrar: 'brew install rar',
  };
  const linuxHints = {
    pdftotext: 'sudo apt install poppler-utils',
    pdftoppm: 'sudo apt install poppler-utils',
    mutool: 'sudo apt install mupdf-tools',
    chafa: 'sudo apt install chafa',
    ffmpeg: 'sudo apt install ffmpeg',
    '7z': 'sudo apt install p7zip-full',
    unrar: 'sudo apt install unrar',
  };
  const map = platform === 'win32' ? winHints : platform === 'darwin' ? macHints : linuxHints;
  return map[tool] ?? `시스템 패키지 관리자로 ${tool} 설치`;
}

/**
 * Silent, non-blocking startup environment probe.
 * Builds safe default file associations excluding GUI/audio apps where unsupported.
 */
export async function detectEnvironment({
  platform = process.platform,
  env = process.env,
  whichImpl = defaultWhich,
  checkAccess = access,
} = {}) {
  const hasGui = detectHasGui({ platform, env });
  const hasSound = await detectHasSound({ platform, env, checkAccess });
  const graphicsProtocol = detectGraphicsProtocol(env);

  const toolEntries = await Promise.all(
    PROBE_TOOLS.map(async name => [name, await whichImpl(name, platform)]),
  );
  const tools = Object.fromEntries(toolEntries);

  // Build safe default associations based on detected environment
  const defaultAssociations = {};
  const imageExts = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'];
  for (const ext of imageExts) {
    const runners = [{ name: '내장 이미지 뷰어', command: 'internal:image', mode: 'internal' }];
    if (hasGui) runners.push({ name: 'OS 기본 앱으로 열기', command: 'gui:open', mode: 'gui' });
    defaultAssociations[ext] = runners;
  }

  defaultAssociations['.pdf'] = [{ name: '내장 PDF 뷰어', command: 'internal:pdf', mode: 'internal' }];
  if (hasGui) {
    defaultAssociations['.pdf'].push({ name: 'OS 기본 앱으로 열기', command: 'gui:open', mode: 'gui' });
  }

  const videoExts = ['.mp4', '.mkv', '.avi', '.mov', '.webm', '.wmv', '.flv', '.m4v', '.ts'];
  for (const ext of videoExts) {
    const runners = [];
    if (hasGui) runners.push({ name: 'OS 기본 앱으로 열기', command: 'gui:open', mode: 'gui' });
    if (tools.mpv) runners.push({ name: 'mpv 재생', command: 'mpv {{file}}', mode: 'terminal' });
    else if (tools.ffplay) runners.push({ name: 'ffplay 재생', command: 'ffplay -autoexit {{file}}', mode: 'terminal' });
    runners.push({ name: '내장 동영상 미리보기', command: 'internal:video', mode: 'internal' });
    defaultAssociations[ext] = runners;
  }

  if (hasSound) {
    const audioExts = ['.mp3', '.wav', '.flac', '.ogg', '.m4a'];
    for (const ext of audioExts) {
      const runners = [];
      if (tools.mpv) runners.push({ name: 'mpv 재생', command: 'mpv --no-video {{file}}', mode: 'terminal' });
      else if (tools.ffplay) runners.push({ name: 'ffplay 재생', command: 'ffplay -nodisp -autoexit {{file}}', mode: 'terminal' });
      if (hasGui) runners.push({ name: 'OS 기본 앱으로 열기', command: 'gui:open', mode: 'gui' });
      if (runners.length) defaultAssociations[ext] = runners;
    }
  }

  const recommendedTools = ['pdftotext', 'pdftoppm', 'mutool', 'chafa', '7z', 'unrar'].map(name => ({
    name,
    installed: Boolean(tools[name]),
    path: tools[name] || null,
    purpose: {
      pdftotext: 'PDF 텍스트 추출 보기',
      pdftoppm: 'PDF 페이지 이미지 변환',
      mutool: 'PDF 고성능 렌더링/텍스트 추출',
      chafa: '고품질 터미널 이미지 미리보기',
      '7z': '.7z / .tar.xz / .tar.bz2 압축 지원',
      unrar: '.rar 압축 읽기 지원',
    }[name],
    installHint: buildInstallHint(name, platform),
  }));

  return {
    platform,
    hasGui,
    hasSound,
    graphicsProtocol,
    tools,
    defaultAssociations,
    recommendedTools,
  };
}
