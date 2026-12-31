import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

function requirePaths(linkPath, targetPath) {
  if (!linkPath || !targetPath) throw new Error('링크 경로와 대상 경로를 입력해야 합니다.');
}

async function targetInfo(linkPath, targetPath) {
  try {
    return await fs.stat(path.resolve(path.dirname(linkPath), targetPath));
  } catch (err) {
    if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err;
    return null;
  }
}

function nameConflict(cause) {
  return new Error('이미 같은 이름의 항목이 존재합니다', { cause });
}

function windowsSymlinkPermission(cause) {
  return new Error('심볼릭 링크를 만들려면 Windows 개발자 모드 또는 관리자 권한이 필요합니다. 폴더에는 정션, 파일에는 하드링크를 사용할 수 있습니다.', { cause });
}

function createWindowsLink(linkPath, targetPath, type) {
  const target = type === 'junction'
    ? path.resolve(path.dirname(linkPath), targetPath)
    : targetPath;
  return fs.symlink(target, linkPath, type);
}

export async function createLink({ linkPath, targetPath, type = 'symlink', platform = process.platform }) {
  requirePaths(linkPath, targetPath);
  try {
    await fs.lstat(linkPath);
    throw nameConflict();
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  try {
    switch (type) {
      case 'hardlink':
        if (!(await fs.lstat(targetPath)).isFile()) {
          throw new Error('하드링크의 대상은 일반 파일이어야 합니다.');
        }
        await fs.link(targetPath, linkPath);
        break;
      case 'junction':
        if (platform !== 'win32') throw new Error('정션은 Windows에서만 지원합니다.');
        await createWindowsLink(linkPath, targetPath, 'junction');
        break;
      case 'symlink':
        if (platform === 'win32') {
          const info = await targetInfo(linkPath, targetPath);
          await createWindowsLink(linkPath, targetPath, info?.isDirectory() ? 'dir' : 'file');
        } else {
          await fs.symlink(targetPath, linkPath);
        }
        break;
      default:
        throw new Error(`지원하지 않는 링크 종류입니다: ${type}`);
    }
  } catch (err) {
    if (err.code === 'EEXIST') throw nameConflict(err);
    if (type === 'symlink' && platform === 'win32' && err.code === 'EPERM') {
      throw windowsSymlinkPermission(err);
    }
    throw err;
  }
}

async function windowsLinkType(linkPath) {
  // Node exposes both junctions and symlinks as symbolic links. The directory
  // attribute also identifies directory symlinks whose target no longer exists.
  const { stdout } = await execFileAsync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    "$item = Get-Item -Force -LiteralPath $env:MDIR_LINK_PATH -ErrorAction Stop; $item.LinkType; [bool]($item.Attributes -band [IO.FileAttributes]::Directory)",
  ], {
    env: { ...process.env, MDIR_LINK_PATH: path.resolve(linkPath) },
    windowsHide: true,
    timeout: 5000,
  });
  const [kind, directory] = stdout.trim().split(/\s+/);
  if (kind === 'Junction') return 'junction';
  if (kind === 'SymbolicLink') return directory === 'True' ? 'dir' : 'file';
  throw new Error('기존 Windows 링크의 종류를 확인할 수 없습니다.');
}

async function verifyOriginalLink(linkPath, original) {
  const current = await fs.lstat(linkPath, { bigint: true });
  if (!current.isSymbolicLink() || current.dev !== original.dev || current.ino !== original.ino) {
    throw new Error('기존 링크가 작업 중 변경되었습니다.');
  }
}

export async function updateSymlinkTarget({ linkPath, newTarget, platform = process.platform }) {
  requirePaths(linkPath, newTarget);
  const original = await fs.lstat(linkPath, { bigint: true });
  if (!original.isSymbolicLink()) throw new Error('심볼릭 링크 또는 정션만 대상을 수정할 수 있습니다.');
  const oldTarget = await fs.readlink(linkPath);

  if (platform !== 'win32') {
    const tmpPath = path.join(path.dirname(linkPath), `.mdir-link-${randomUUID()}`);
    await fs.symlink(newTarget, tmpPath);
    try {
      await verifyOriginalLink(linkPath, original);
      await fs.rename(tmpPath, linkPath);
    } catch (err) {
      await fs.unlink(tmpPath);
      throw err;
    }
    return;
  }

  const oldType = await windowsLinkType(linkPath);
  const info = await targetInfo(linkPath, newTarget);
  if (oldType === 'junction' && info && !info.isDirectory()) {
    throw new Error('정션의 대상은 폴더여야 합니다.');
  }
  const newType = oldType === 'junction' ? 'junction'
    : info ? (info.isDirectory() ? 'dir' : 'file') : oldType;
  await verifyOriginalLink(linkPath, original);
  try {
    await fs.unlink(linkPath);
  } catch (err) {
    if (oldType === 'file' || !['EPERM', 'EISDIR'].includes(err.code)) throw err;
    await verifyOriginalLink(linkPath, original);
    await fs.rmdir(linkPath);
  }

  try {
    try {
      await createWindowsLink(linkPath, newTarget, newType);
    } catch (err) {
      if (newType !== 'dir' || oldType === 'file' || err.code !== 'EPERM') throw err;
      await createWindowsLink(linkPath, newTarget, 'junction');
    }
  } catch (err) {
    try {
      await createWindowsLink(linkPath, oldTarget, oldType);
    } catch (restoreErr) {
      throw new AggregateError([err, restoreErr], `대상 변경 실패: ${err.message}. 기존 링크 복구 실패: ${restoreErr.message}`);
    }
    if (err.code === 'EPERM' && newType !== 'junction') throw windowsSymlinkPermission(err);
    throw err;
  }
}
