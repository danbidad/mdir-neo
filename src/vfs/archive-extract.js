import * as fs from 'node:fs/promises';
import path from 'node:path';
import {
  archivePathCollisionKey, detectArchiveFormat, resolveExtractionTarget, validateArchivePath,
} from './archive-policy.js';
import {runTransfer} from './transfer.js';
import {toVfsError, VfsError} from './types.js';
import {localLocation, normalizeLocalPath, parseVfsUri} from './uri.js';

const isWindows = process.platform === 'win32';
const nativePath = isWindows ? path.win32 : path.posix;
const SAFE_FILE_MODE = 0o600;
const SAFE_DIR_MODE = 0o700;
const controlChars = /[\p{Cc}\p{Bidi_Control}]/gu;

function sanitizeText(value) {
  return typeof value === 'string' ? value.replace(controlChars, '') : '';
}

function statIdentity(info) {
  return info?.ino ? `${info.dev}:${info.ino}` : undefined;
}

function isSameLocalPath(a, b) {
  const rel = nativePath.relative(a, b);
  if (rel === '') return true;
  if (isWindows) return nativePath.relative(a.toLowerCase(), b.toLowerCase()) === '';
  return false;
}

function relativeInside(root, candidate) {
  const rel = nativePath.relative(root, candidate);
  if (rel === '') return '';
  if (nativePath.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + nativePath.sep)) return null;
  return rel;
}

function isStrictlyInside(root, candidate) {
  const rel = relativeInside(root, candidate);
  return rel !== null && rel !== '';
}

function isExactChildSegment(expected, actualStep) {
  if (!actualStep || nativePath.isAbsolute(actualStep) || actualStep.includes(nativePath.sep) || actualStep === '..') {
    return false;
  }
  if (isWindows) return actualStep.toLowerCase() === expected.toLowerCase();
  if (process.platform === 'darwin') {
    return actualStep.normalize('NFC').toLowerCase() === expected.normalize('NFC').toLowerCase();
  }
  return actualStep === expected;
}

function isDirectChildStep(step) {
  return Boolean(step) && !nativePath.isAbsolute(step) && !step.includes(nativePath.sep) && step !== '..';
}

function itemKey(item) {
  const {scheme, rootId, path: itemPath} = item.source;
  if (scheme === 'local') return JSON.stringify([scheme, normalizeLocalPath(itemPath)]);
  return JSON.stringify([scheme, rootId, itemPath]);
}

function parentPathOf(source) {
  return (source.scheme === 'local' ? nativePath.dirname : path.posix.dirname)(source.path);
}

/** Remove duplicate items and any descendants covered by a selected parent directory. */
function deduplicateTopLevel(items) {
  const directories = new Set(items.filter(item => item.entry?.kind === 'directory').map(itemKey));
  const seen = new Set();
  return items.filter(item => {
    const key = itemKey(item);
    if (seen.has(key)) return false;
    seen.add(key);
    const {source} = item;
    let current = source.path;
    for (;;) {
      const parent = parentPathOf({scheme: source.scheme, path: current});
      if (parent === current) return true;
      if (directories.has(itemKey({source: {...source, path: parent}}))) return false;
      current = parent;
    }
  });
}

function resolveLocalDestination(base, input) {
  if (input === undefined || input === null) {
    if (base?.scheme === 'local' && typeof base.path === 'string' && nativePath.isAbsolute(base.path)) {
      return localLocation(base.path);
    }
    throw new VfsError('EINVAL', '압축 해제 로컬 목적지를 결정할 수 없습니다.');
  }
  if (typeof input === 'object') {
    if (input.scheme !== 'local' || typeof input.path !== 'string' || !nativePath.isAbsolute(input.path)) {
      throw new VfsError('EINVAL', '압축 해제 목적지는 로컬 절대 경로여야 합니다.', {path: input.path});
    }
    if (input.path.includes('\0') || (isWindows && /^\\\\[?.]\\/.test(input.path))) {
      throw new VfsError('EINVAL', '안전하지 않은 로컬 목적지 경로입니다.', {path: input.path});
    }
    return localLocation(input.path);
  }
  if (typeof input !== 'string' || !input.trim() || input.includes('\0')) {
    throw new VfsError('EINVAL', '유효한 압축 해제 목적지 경로가 필요합니다.');
  }
  if (isWindows && /^\\\\[?.]\\/.test(input)) {
    throw new VfsError('EINVAL', '안전하지 않은 로컬 목적지 경로입니다.', {path: input});
  }
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(input)) {
    const parsed = parseVfsUri(input);
    if (parsed.scheme !== 'local') {
      throw new VfsError('EINVAL', '압축 해제 목적지는 로컬 경로여야 합니다.', {path: input});
    }
    return localLocation(parsed.path);
  }
  if (nativePath.isAbsolute(input)) return localLocation(input);
  if (base?.scheme !== 'local' || typeof base.path !== 'string' || !nativePath.isAbsolute(base.path)) {
    throw new VfsError('EINVAL', '상대 목적지 계산을 위한 로컬 기준 디렉터리가 필요합니다.');
  }
  return localLocation(nativePath.resolve(base.path, input));
}

function validateInternalBase(internalPath) {
  if (internalPath === undefined || internalPath === null || internalPath === '/') return '/';
  if (typeof internalPath !== 'string' || !internalPath.startsWith('/')) {
    throw new VfsError('EINVAL', '아카이브 내부 경로는 절대 POSIX 경로여야 합니다.', {path: internalPath});
  }
  const canonical = '/' + validateArchivePath(internalPath.slice(1), {kind: 'directory'});
  if (canonical !== internalPath) {
    throw new VfsError('EINVAL', '정규화되지 않은 아카이브 내부 경로입니다.', {path: internalPath});
  }
  return canonical;
}

/**
 * Create a destination protection guard for safe local extraction:
 * - Inspects every existing ancestor/parent without following links (lstat + realpath step verification).
 * - Rejects symlinks, junctions, and dangerous reparse points.
 * - Verifies containment using relative path calculation (never string prefix checks).
 * - Creates missing directories step-by-step with mode 0o700 and re-verifies each step.
 * - Rejects any existing link target regardless of overwrite choice.
 * - Re-verifies parents before temp file creation and before publishFile.
 * - Enforces safe restricted permissions (0o600 files, 0o700 directories).
 */
function createDestinationGuard(destLocation, {fileMode = SAFE_FILE_MODE, dirMode = SAFE_DIR_MODE} = {}) {
  const destRoot = normalizeLocalPath(destLocation.path);
  if (!nativePath.isAbsolute(destRoot) || destRoot.includes('\0') ||
      (isWindows && /^\\\\[?.]\\/.test(destRoot))) {
    throw new VfsError('EINVAL', '안전하지 않은 압축 해제 목적지입니다.', {path: destRoot});
  }
  const parsedRoot = nativePath.parse(destRoot);
  const rootSegments = destRoot.slice(parsedRoot.root.length).split(nativePath.sep).filter(Boolean);

  let realRoot = null;
  let rootIdentity = null;
  let rootExists = false;

  async function inspectLstat(targetPath, signal) {
    signal?.throwIfAborted();
    try {
      const info = await fs.lstat(targetPath, {bigint: true});
      signal?.throwIfAborted();
      return info;
    } catch (cause) {
      if (signal?.aborted) throw signal.reason;
      if (cause?.code === 'ENOENT') return null;
      throw toVfsError(cause, targetPath);
    }
  }

  async function resolveReal(targetPath, signal) {
    signal?.throwIfAborted();
    try {
      const resolved = await fs.realpath(targetPath);
      signal?.throwIfAborted();
      return normalizeLocalPath(resolved);
    } catch (cause) {
      if (signal?.aborted) throw signal.reason;
      throw toVfsError(cause, targetPath);
    }
  }

  async function verifyRootComponents({createMissing = false, signal} = {}) {
    let current = parsedRoot.root;
    let prevReal = await resolveReal(parsedRoot.root, signal);
    let missingIndex = -1;

    for (let i = 0; i < rootSegments.length; i++) {
      const seg = rootSegments[i];
      current = nativePath.join(current, seg);
      const info = await inspectLstat(current, signal);
      if (!info) {
        missingIndex = i;
        break;
      }
      if (info.isSymbolicLink()) {
        // On macOS, /tmp, /var, /etc are system root symlinks above user directories.
        // Never allow symlinks at the destination root itself or any user directory.
        const darwinSystemRoot = process.platform === 'darwin' && i === 0 &&
          i < rootSegments.length - 1 && ['tmp', 'var', 'etc'].includes(seg);
        if (!darwinSystemRoot) {
          throw new VfsError('ELOOP', '목적지 경로에 심볼릭링크 또는 정션이 포함되어 있습니다.', {path: current});
        }
        prevReal = await resolveReal(current, signal);
        continue;
      }
      if (!info.isDirectory()) {
        throw new VfsError('ENOTDIR', '목적지 경로의 부모가 디렉터리가 아닙니다.', {path: current});
      }
      const realCurrent = await resolveReal(current, signal);
      const step = nativePath.relative(prevReal, realCurrent);
      if (!isDirectChildStep(step)) {
        throw new VfsError('ELOOP', '목적지 경로에 허용되지 않는 재분석 지점이 포함되어 있습니다.', {path: current});
      }
      prevReal = realCurrent;
    }

    if (missingIndex !== -1) {
      if (!createMissing) {
        rootExists = false;
        return;
      }
      current = nativePath.join(parsedRoot.root, ...rootSegments.slice(0, missingIndex));
      for (let i = missingIndex; i < rootSegments.length; i++) {
        const seg = rootSegments[i];
        current = nativePath.join(current, seg);
        signal?.throwIfAborted();
        try {
          await fs.mkdir(current, {mode: dirMode});
        } catch (cause) {
          if (cause?.code !== 'EEXIST') throw toVfsError(cause, current);
        }
        const info = await inspectLstat(current, signal);
        if (!info || info.isSymbolicLink()) {
          throw new VfsError('ELOOP', '목적지 디렉터리 생성 후 링크가 감지되었습니다.', {path: current});
        }
        if (!info.isDirectory()) {
          throw new VfsError('ENOTDIR', '목적지 경로가 디렉터리가 아닙니다.', {path: current});
        }
        const realCurrent = await resolveReal(current, signal);
        const step = nativePath.relative(prevReal, realCurrent);
        if (!isExactChildSegment(seg, step)) {
          throw new VfsError('ELOOP', '목적지 디렉터리 경로가 재분석 지점으로 변경되었습니다.', {path: current});
        }
        if (!isWindows && (Number(info.mode) & 0o7777) !== dirMode) {
          await fs.chmod(current, dirMode);
        }
        prevReal = realCurrent;
      }
    }

    const rootInfo = await inspectLstat(destRoot, signal);
    if (!rootInfo || rootInfo.isSymbolicLink()) {
      throw new VfsError('ELOOP', '목적지 루트에 심볼릭링크 또는 정션이 있습니다.', {path: destRoot});
    }
    if (!rootInfo.isDirectory()) {
      throw new VfsError('ENOTDIR', '목적지 루트가 디렉터리가 아닙니다.', {path: destRoot});
    }
    const resolvedRoot = await resolveReal(destRoot, signal);
    if (!isSameLocalPath(prevReal, resolvedRoot)) {
      throw new VfsError('ELOOP', '목적지 루트의 실제 경로가 일치하지 않습니다.', {path: destRoot});
    }
    realRoot = resolvedRoot;
    rootIdentity = statIdentity(rootInfo);
    rootExists = true;
  }

  async function verifyRootActive(signal) {
    if (!rootExists || !realRoot) {
      await verifyRootComponents({createMissing: false, signal});
      if (!rootExists) return false;
    }
    const rootInfo = await inspectLstat(destRoot, signal);
    if (!rootInfo) {
      throw new VfsError('ENOENT', '목적지 루트 디렉터리가 사라졌습니다.', {path: destRoot});
    }
    if (rootInfo.isSymbolicLink()) {
      throw new VfsError('ELOOP', '목적지 루트가 링크로 변경되었습니다.', {path: destRoot});
    }
    if (!rootInfo.isDirectory()) {
      throw new VfsError('ENOTDIR', '목적지 루트가 디렉터리가 아닙니다.', {path: destRoot});
    }
    const currentId = statIdentity(rootInfo);
    if (rootIdentity && currentId && currentId !== rootIdentity) {
      throw new VfsError('ESTALE', '목적지 루트가 작업 중 변경되었습니다.', {path: destRoot});
    }
    const currentReal = await resolveReal(destRoot, signal);
    if (!isSameLocalPath(realRoot, currentReal)) {
      throw new VfsError('ELOOP', '목적지 루트의 실제 경로가 변경되었습니다.', {path: destRoot});
    }
    return true;
  }

  function extractTargetRelative(targetLocation) {
    if (targetLocation?.scheme !== 'local' || typeof targetLocation.path !== 'string') {
      throw new VfsError('EINVAL', '압축 해제 대상은 로컬 위치여야 합니다.', {path: targetLocation?.path});
    }
    const targetPath = normalizeLocalPath(targetLocation.path);
    const rel = relativeInside(destRoot, targetPath);
    if (rel === null || rel === '') {
      throw new VfsError('EINVAL', '압축 해제 경로가 목적지 루트를 벗어납니다.', {path: targetPath});
    }
    const segments = rel.split(nativePath.sep).filter(Boolean);
    if (!segments.length) {
      throw new VfsError('EINVAL', '압축 해제 경로가 올바르지 않습니다.', {path: targetPath});
    }
    return {targetPath, rel, segments};
  }

  async function walkParents(targetLocation, {mode, signal} = {}) {
    const {targetPath, segments} = extractTargetRelative(targetLocation);
    const parentSegments = segments.slice(0, -1);
    const targetName = segments.at(-1);

    if (mode === 'ensure') {
      if (!rootExists) await verifyRootComponents({createMissing: true, signal});
      else await verifyRootActive(signal);
    } else {
      const exists = await verifyRootActive(signal);
      if (!exists) {
        if (mode === 'verifyExistingOnly') {
          return {targetPath, targetName, parentReal: null, exists: false};
        }
        throw new VfsError('ENOENT', '목적지 루트 디렉터리가 존재하지 않습니다.', {path: destRoot});
      }
    }

    let current = destRoot;
    let prevReal = realRoot;

    for (const seg of parentSegments) {
      current = nativePath.join(current, seg);
      let info = await inspectLstat(current, signal);
      if (!info) {
        if (mode === 'verifyExistingOnly') {
          return {targetPath, targetName, parentReal: prevReal, exists: false};
        }
        if (mode === 'requireExisting') {
          throw new VfsError('ENOENT', '압축 해제 부모 디렉터리가 존재하지 않습니다.', {path: current});
        }
        signal?.throwIfAborted();
        try {
          await fs.mkdir(current, {mode: dirMode});
        } catch (cause) {
          if (cause?.code !== 'EEXIST') throw toVfsError(cause, current);
        }
        info = await inspectLstat(current, signal);
        if (!info) {
          throw new VfsError('ENOENT', '생성한 디렉터리를 확인할 수 없습니다.', {path: current});
        }
        if (!isWindows && info.isDirectory() && !info.isSymbolicLink() &&
            (Number(info.mode) & 0o7777) !== dirMode) {
          await fs.chmod(current, dirMode);
        }
      }
      if (info.isSymbolicLink()) {
        throw new VfsError('ELOOP', '목적지 부모 경로에 심볼릭링크 또는 정션이 있습니다.', {path: current});
      }
      if (!info.isDirectory()) {
        throw new VfsError('ENOTDIR', '목적지 부모 경로가 디렉터리가 아닙니다.', {path: current});
      }
      const realCurrent = await resolveReal(current, signal);
      if (!isStrictlyInside(realRoot, realCurrent)) {
        throw new VfsError('ELOOP', '목적지 부모 경로가 목적지 루트를 벗어납니다.', {path: current});
      }
      const step = nativePath.relative(prevReal, realCurrent);
      if (!isExactChildSegment(seg, step)) {
        throw new VfsError('ELOOP', '목적지 부모 경로에 허용되지 않는 재분석 지점이 있습니다.', {path: current});
      }
      prevReal = realCurrent;
    }

    return {targetPath, targetName, parentReal: prevReal, exists: true};
  }

  async function verifyTarget(targetLocation, existing, {signal} = {}) {
    const {targetPath, targetName, parentReal, exists} = await walkParents(targetLocation, {
      mode: 'verifyExistingOnly', signal,
    });
    if (existing?.kind === 'symlink') {
      throw new VfsError('ELOOP', '기존 대상이 링크이므로 덮어쓸 수 없습니다.', {path: targetPath});
    }
    if (!exists) {
      if (existing) {
        throw new VfsError('ESTALE', '대상 부모 경로가 변경되었습니다.', {path: targetPath});
      }
      return;
    }
    const info = await inspectLstat(targetPath, signal);
    if (!info) {
      if (existing) {
        throw new VfsError('ESTALE', '기존 대상이 작업 중 사라졌습니다.', {path: targetPath});
      }
      return;
    }
    if (info.isSymbolicLink()) {
      throw new VfsError('ELOOP', '기존 대상이 링크이므로 덮어쓸 수 없습니다.', {path: targetPath});
    }
    if (!info.isFile() && !info.isDirectory()) {
      throw new VfsError('ENOTSUP', '기존 대상이 특수 파일이므로 덮어쓸 수 없습니다.', {path: targetPath});
    }
    if (info.isDirectory()) {
      const realTarget = await resolveReal(targetPath, signal);
      if (!isStrictlyInside(realRoot, realTarget) ||
          !isExactChildSegment(targetName, nativePath.relative(parentReal, realTarget))) {
        throw new VfsError('ELOOP', '기존 대상 디렉터리가 재분석 지점이거나 목적지 루트를 벗어납니다.', {
          path: targetPath,
        });
      }
    }
  }

  return {
    fileMode,
    dirMode,
    destRoot,
    verifyExistingRoot({signal} = {}) {
      return verifyRootComponents({createMissing: false, signal});
    },
    ensureRoot({signal} = {}) {
      return verifyRootComponents({createMissing: true, signal});
    },
    async prepareTarget(targetLocation, {signal} = {}) {
      const {targetPath} = await walkParents(targetLocation, {mode: 'verifyExistingOnly', signal});
      return localLocation(targetPath);
    },
    async verifyParent(targetLocation, {signal} = {}) {
      await walkParents(targetLocation, {mode: 'requireExisting', signal});
    },
    async ensureParent(targetLocation, {signal} = {}) {
      await walkParents(targetLocation, {mode: 'ensure', signal});
    },
    verifyTarget,
    async verifyBeforePublish(tempLocation, targetLocation, existing, {signal} = {}) {
      const {targetPath} = await walkParents(targetLocation, {mode: 'requireExisting', signal});
      const {targetPath: tempPath} = extractTargetRelative(tempLocation);
      if (!isSameLocalPath(nativePath.dirname(tempPath), nativePath.dirname(targetPath))) {
        throw new VfsError('EINVAL', '임시 파일과 대상 파일의 부모 디렉터리가 다릅니다.', {path: tempPath});
      }
      const tempInfo = await inspectLstat(tempPath, signal);
      if (!tempInfo || tempInfo.isSymbolicLink() || !tempInfo.isFile()) {
        throw new VfsError('ELOOP', '임시 파일이 안전하지 않은 상태로 변경되었습니다.', {path: tempPath});
      }
      await verifyTarget(targetLocation, existing, {signal});
    },
    async createDirectory(targetLocation, {signal} = {}) {
      const {targetPath, targetName, parentReal} = await walkParents(targetLocation, {
        mode: 'requireExisting', signal,
      });
      const before = await inspectLstat(targetPath, signal);
      if (before) {
        if (before.isSymbolicLink()) {
          throw new VfsError('ELOOP', '기존 대상이 링크이므로 디렉터리를 생성할 수 없습니다.', {path: targetPath});
        }
        throw new VfsError('EEXIST', '대상 경로가 이미 존재합니다.', {path: targetPath});
      }
      signal?.throwIfAborted();
      try {
        await fs.mkdir(targetPath, {mode: dirMode});
      } catch (cause) {
        throw toVfsError(cause, targetPath);
      }
      const after = await inspectLstat(targetPath, signal);
      if (!after || after.isSymbolicLink() || !after.isDirectory()) {
        throw new VfsError('ELOOP', '생성한 디렉터리가 유효하지 않거나 링크입니다.', {path: targetPath});
      }
      const realTarget = await resolveReal(targetPath, signal);
      if (!isStrictlyInside(realRoot, realTarget) ||
          !isExactChildSegment(targetName, nativePath.relative(parentReal, realTarget))) {
        throw new VfsError('ELOOP', '생성한 디렉터리가 목적지 루트를 벗어납니다.', {path: targetPath});
      }
      if (!isWindows && (Number(after.mode) & 0o7777) !== dirMode) {
        await fs.chmod(targetPath, dirMode);
      }
    },
  };
}

function createSharedConflictHandler(onConflict) {
  let policy = null;
  if (!onConflict) return undefined;
  return async conflict => {
    if (policy === 'skip_all') return {resolution: 'skip_all'};
    if (policy && conflict.resolutions.includes(policy)) return {resolution: policy};
    const answer = await onConflict(conflict);
    const resolution = answer?.resolution;
    if (['overwrite_all', 'skip_all', 'newer'].includes(resolution) &&
        conflict.resolutions.includes(resolution)) {
      policy = resolution;
    }
    return answer;
  };
}

function createProgressAggregator(onProgress) {
  const started = performance.now();
  let completedFiles = 0;
  let completedBytes = 0;
  let totalFiles = 0;
  let totalBytes = 0;
  let totalKnown = true;
  let skippedCount = 0;
  let failedCount = 0;

  return {
    addTotals({files = 0, bytes = 0, known = true}) {
      totalFiles += files;
      totalBytes += bytes;
      totalKnown = totalKnown && known;
    },
    setCounts({skipped = 0, failed = 0}) {
      skippedCount = skipped;
      failedCount = failed;
    },
    commitBatch(batchFiles, batchBytes) {
      completedFiles += batchFiles;
      completedBytes += batchBytes;
    },
    batchHandler() {
      if (!onProgress) return undefined;
      return snapshot => {
        if (snapshot.phase === 'cleanup') return;
        const elapsedMs = performance.now() - started;
        const bytesDone = completedBytes + snapshot.bytesDone;
        onProgress({
          ...snapshot,
          operation: 'archive-extract',
          filesDone: completedFiles + snapshot.filesDone,
          filesTotal: Math.max(totalFiles, completedFiles + snapshot.filesTotal),
          bytesDone,
          bytesTotal: Math.max(totalBytes, completedBytes + snapshot.bytesTotal),
          bytesPerSec: elapsedMs ? bytesDone * 1000 / elapsedMs : 0,
          skipped: skippedCount + snapshot.skipped,
          failed: failedCount + snapshot.failed,
          totalKnown: totalKnown && snapshot.totalKnown,
          elapsedMs,
        });
      };
    },
    emitFinal(phase = 'cleanup', currentFile = '') {
      if (!onProgress) return;
      const elapsedMs = performance.now() - started;
      onProgress({
        operation: 'archive-extract',
        phase,
        currentFile,
        filesDone: completedFiles,
        filesTotal: totalFiles,
        bytesDone: completedBytes,
        bytesTotal: totalBytes,
        bytesPerSec: elapsedMs ? completedBytes * 1000 / elapsedMs : 0,
        skipped: skippedCount,
        failed: failedCount,
        currentBytes: 0,
        currentSize: undefined,
        totalKnown,
        elapsedMs,
      });
    },
  };
}

function computeRelativeMemberPath(memberPath, kind, baseInternalPath) {
  if (typeof memberPath !== 'string' || !memberPath.startsWith('/') || memberPath === '/') {
    throw new VfsError('EINVAL', '안전하지 않은 아카이브 내부 경로입니다.', {path: memberPath});
  }
  const fullRelative = validateArchivePath(memberPath.slice(1), {kind});
  if ('/' + fullRelative !== memberPath) {
    throw new VfsError('EINVAL', '정규화되지 않은 아카이브 내부 경로입니다.', {path: memberPath});
  }
  if (baseInternalPath === '/') return fullRelative;
  const prefix = baseInternalPath + '/';
  if (memberPath.startsWith(prefix)) {
    return validateArchivePath(memberPath.slice(prefix.length), {kind});
  }
  return fullRelative;
}

/**
 * Recursively scan and validate a mounted archive directory subtree before extraction.
 * Validates all descendant kinds, paths, target containment, and destination collision keys.
 */
async function scanAndValidateSubtree(archiveProvider, archiveRoot, rootEntry, baseInternalPath, destRoot, {
  preservePaths, signal, seenCollisionKeys, collectedFiles, totals,
}) {
  signal?.throwIfAborted();
  const ancestors = new Set();

  async function walk(location, entry) {
    signal?.throwIfAborted();
    if (entry.kind === 'exit') return;
    if (entry.kind !== 'file' && entry.kind !== 'directory') {
      throw new VfsError('ENOTSUP', '아카이브에 링크 또는 지원하지 않는 특수 항목이 있습니다.', {path: location.path});
    }
    const relForValidation = computeRelativeMemberPath(location.path, entry.kind, baseInternalPath);
    if (preservePaths) {
      resolveExtractionTarget(destRoot, relForValidation, {kind: entry.kind});
      const collisionKey = archivePathCollisionKey(relForValidation);
      if (seenCollisionKeys.has(collisionKey)) {
        throw new VfsError('EEXIST', '대상 파일시스템에서 충돌하는 아카이브 경로가 있습니다.', {path: location.path});
      }
      seenCollisionKeys.add(collisionKey);
    }
    if (entry.kind === 'file') {
      totals.files++;
      if (Number.isSafeInteger(entry.size) && entry.size >= 0) totals.bytes += entry.size;
      else totals.known = false;
      if (!preservePaths) {
        const fileName = validateArchivePath(entry.name, {kind: 'file'});
        if (fileName.includes('/')) {
          throw new VfsError('EINVAL', '안전하지 않은 파일명입니다.', {path: location.path});
        }
        const targetPath = resolveExtractionTarget(destRoot, fileName, {kind: 'file'});
        collectedFiles.push({
          source: {...location},
          entry: {...entry},
          target: localLocation(targetPath),
          collisionKey: archivePathCollisionKey(fileName),
        });
      }
      return;
    }

    const identity = entry.identity ?? location.path;
    if (ancestors.has(identity)) {
      throw new VfsError('ELOOP', '아카이브 디렉터리 순환이 감지되었습니다.', {path: location.path});
    }
    ancestors.add(identity);
    try {
      const listing = await archiveProvider.list(location, {signal});
      if (listing.error) throw listing.error;
      for (const child of listing.entries) {
        if (child.error) throw child.error;
        if (child.kind === 'exit') continue;
        if (child.kind !== 'file' && child.kind !== 'directory') {
          throw new VfsError('ENOTSUP', '아카이브에 링크 또는 지원하지 않는 특수 항목이 있습니다.', {
            path: child.path,
          });
        }
        const childPath = child.path;
        if (typeof childPath !== 'string' || !childPath.startsWith('/')) {
          throw new VfsError('EINVAL', '안전하지 않은 아카이브 항목 경로입니다.', {path: childPath});
        }
        const childLocation = {...archiveRoot, path: childPath};
        await walk(childLocation, child);
      }
    } finally {
      ancestors.delete(identity);
    }
  }

  await walk({...archiveRoot, path: rootEntry.path}, rootEntry);
}

/**
 * Group tasks into sequential waves so no two tasks in the same wave collide
 * or overlap in destination paths (preventing transfer.js pre-check overlap rejection).
 */
function buildSequentialWaves(tasks) {
  const waves = [];
  let currentWave = [];
  let usedKeys = new Set();
  let currentTargets = [];

  function targetOverlapsWave(targetPath) {
    for (const existing of currentTargets) {
      if (relativeInside(existing, targetPath) !== null || relativeInside(targetPath, existing) !== null) {
        return true;
      }
    }
    return false;
  }

  for (const task of tasks) {
    const targetPath = normalizeLocalPath(task.transferItem.target.path);
    if (usedKeys.has(task.collisionKey) || targetOverlapsWave(targetPath)) {
      waves.push(currentWave);
      currentWave = [];
      usedKeys = new Set();
      currentTargets = [];
    }
    currentWave.push(task);
    usedKeys.add(task.collisionKey);
    currentTargets.push(targetPath);
  }
  if (currentWave.length) waves.push(currentWave);
  return waves;
}

/**
 * Extract already-mounted archive items into a verified local destination.
 */
async function extractMountedItems(registry, {
  archiveProvider, archiveRoot, topItems, baseInternalPath, destLocation, preservePaths,
  signal, onConfirm, sharedOnConflict, progress,
}) {
  const completed = [];
  const skipped = [];
  const failed = [];
  const remaining = [];
  const cleanupErrors = [];
  const skipReasons = [];
  let bytesWritten = 0;

  if (!topItems.length) {
    const guard = createDestinationGuard(destLocation);
    await guard.verifyExistingRoot({signal});
    return {status: 'completed', completed, skipped, failed, remaining, bytesWritten, cleanupErrors, skipReasons};
  }

  const guard = createDestinationGuard(destLocation);
  try {
    await guard.verifyExistingRoot({signal});
  } catch (cause) {
    if (signal?.aborted) {
      return {
        status: 'cancelled', completed, skipped, failed, remaining: [...topItems],
        bytesWritten, cleanupErrors, skipReasons,
      };
    }
    const err = toVfsError(cause, destLocation.path);
    for (const item of topItems) failed.push({item, error: err});
    return {status: 'failed', completed, skipped, failed, remaining, bytesWritten, cleanupErrors, skipReasons};
  }

  // Per top-level item planning state
  const states = topItems.map((topItem, index) => ({
    index,
    topItem,
    preError: null,
    tasks: [],
    completedCount: 0,
    skippedCount: 0,
    failedError: null,
    remainingCount: 0,
  }));

  const allTasks = [];
  const totals = {files: 0, bytes: 0, known: true};

  for (const state of states) {
    if (signal?.aborted) {
      return {
        status: 'cancelled', completed, skipped, failed, remaining: [...topItems],
        bytesWritten, cleanupErrors, skipReasons,
      };
    }
    const {topItem} = state;
    try {
      if (topItem.source.scheme !== 'archive' || topItem.source.rootId !== archiveRoot.rootId) {
        throw new VfsError('EINVAL', '현재 마운트된 아카이브 항목이 아닙니다.', {path: topItem.source.path});
      }
      if (topItem.entry.kind !== 'file' && topItem.entry.kind !== 'directory') {
        throw new VfsError('ENOTSUP', '지원하지 않는 아카이브 항목 종류입니다.', {path: topItem.source.path});
      }

      if (preservePaths) {
        const seenCollisionKeys = new Set();
        const rel = computeRelativeMemberPath(topItem.source.path, topItem.entry.kind, baseInternalPath);
        const targetPath = resolveExtractionTarget(destLocation.path, rel, {kind: topItem.entry.kind});
        await scanAndValidateSubtree(
          archiveProvider, archiveRoot, topItem.entry, baseInternalPath, destLocation.path,
          {preservePaths: true, signal, seenCollisionKeys, collectedFiles: [], totals},
        );
        const task = {
          state,
          collisionKey: archivePathCollisionKey(rel),
          transferItem: {
            source: {...topItem.source},
            entry: {...topItem.entry},
            target: localLocation(targetPath),
          },
        };
        state.tasks.push(task);
        allTasks.push(task);
      } else {
        const collectedFiles = [];
        await scanAndValidateSubtree(
          archiveProvider, archiveRoot, topItem.entry, baseInternalPath, destLocation.path,
          {preservePaths: false, signal, seenCollisionKeys: new Set(), collectedFiles, totals},
        );
        for (const fileTask of collectedFiles) {
          const task = {
            state,
            collisionKey: fileTask.collisionKey,
            transferItem: {
              source: fileTask.source,
              entry: fileTask.entry,
              target: fileTask.target,
            },
          };
          state.tasks.push(task);
          allTasks.push(task);
        }
      }
    } catch (cause) {
      if (signal?.aborted) {
        return {
          status: 'cancelled', completed, skipped, failed, remaining: [...topItems],
          bytesWritten, cleanupErrors, skipReasons,
        };
      }
      state.preError = toVfsError(cause, topItem.source.path);
    }
  }

  progress.addTotals(totals);

  const waves = buildSequentialWaves(allTasks);
  if (waves.length) {
    try {
      await guard.ensureRoot({signal});
    } catch (cause) {
      if (signal?.aborted) {
        return {
          status: 'cancelled', completed, skipped, failed, remaining: [...topItems],
          bytesWritten, cleanupErrors, skipReasons,
        };
      }
      const err = toVfsError(cause, destLocation.path);
      for (const state of states) {
        if (state.preError) failed.push({item: state.topItem, error: state.preError});
        else failed.push({item: state.topItem, error: err});
      }
      return {status: 'failed', completed, skipped, failed, remaining, bytesWritten, cleanupErrors, skipReasons};
    }
  }

  let wasCancelled = false;
  for (let waveIndex = 0; waveIndex < waves.length; waveIndex++) {
    const wave = waves[waveIndex];
    if (signal?.aborted || wasCancelled) {
      wasCancelled = true;
      for (const task of wave) task.state.remainingCount++;
      continue;
    }

    const taskBySource = new Map();
    for (const task of wave) {
      taskBySource.set(task.transferItem, task);
    }
    const waveItems = wave.map(task => task.transferItem);
    const waveResult = await runTransfer(registry, {
      operation: 'copy',
      items: waveItems,
      destinationGuard: guard,
      signal,
      onConfirm,
      onConflict: sharedOnConflict,
      onProgress: progress.batchHandler(),
    });

    bytesWritten += waveResult.bytesWritten;
    cleanupErrors.push(...waveResult.cleanupErrors);
    if (waveResult.skipReasons?.length) skipReasons.push(...waveResult.skipReasons);

    // Map transfer outcomes back to tasks by source+target identity
    const sourceLookup = new Map(wave.map(task => [task.transferItem.source.path, task]));
    const completedInWave = new Set();
    let batchCompletedFiles = 0;

    for (const done of waveResult.completed) {
      const task = sourceLookup.get(done.source.path);
      if (task) {
        task.state.completedCount++;
        completedInWave.add(task);
        if (task.transferItem.entry.kind === 'file') batchCompletedFiles++;
      }
    }
    for (const skip of waveResult.skipped) {
      const task = sourceLookup.get(skip.source.path);
      if (task) {
        task.state.skippedCount++;
        completedInWave.add(task);
      }
    }
    for (const fail of waveResult.failed) {
      const task = sourceLookup.get(fail.item.source.path);
      if (task) {
        task.state.failedError ??= fail.error;
        completedInWave.add(task);
      }
    }
    for (const rem of waveResult.remaining) {
      const task = sourceLookup.get(rem.source.path);
      if (task) {
        task.state.remainingCount++;
        completedInWave.add(task);
      }
    }
    for (const task of wave) {
      if (!completedInWave.has(task)) task.state.remainingCount++;
    }

    progress.commitBatch(batchCompletedFiles, waveResult.bytesWritten);
    if (waveResult.status === 'cancelled') {
      wasCancelled = true;
    }
  }

  // Classify each top-level item strictly so only fully completed top-level items can be deselected.
  for (const state of states) {
    if (state.preError) {
      failed.push({item: state.topItem, error: state.preError});
    } else if (state.remainingCount > 0) {
      remaining.push(state.topItem);
    } else if (state.failedError) {
      failed.push({item: state.topItem, error: state.failedError});
    } else if (state.skippedCount > 0) {
      skipped.push(state.topItem);
    } else if (wasCancelled && state.tasks.length === 0) {
      remaining.push(state.topItem);
    } else {
      completed.push(state.topItem);
    }
  }

  let status = 'completed';
  if (wasCancelled || (signal?.aborted && remaining.length)) status = 'cancelled';
  else if (failed.length) status = completed.length ? 'partial' : 'failed';
  else if (skipped.length || cleanupErrors.length) status = 'partial';

  return {status, completed, skipped, failed, remaining, bytesWritten, cleanupErrors, skipReasons};
}

/**
 * Safely extract selected or all entries from a mounted archive or one or more local archive files.
 *
 * @param {import('./registry.js').VfsRegistry} registry
 * @param {import('./archive-types.js').ArchiveRequest & {
 *   flat?: boolean,
 *   workLocation?: import('./types.js').VfsLocation,
 * }} request
 */
export async function extractArchive(registry, request = {}) {
  if (request.operation !== undefined && request.operation !== 'archive-extract') {
    throw new VfsError('EINVAL', '압축 해제 작업 요청이 아닙니다.');
  }

  const {signal, onConfirm, onConflict, onProgress} = request;
  const rawItems = Array.isArray(request.items) ? request.items : [];
  const preservePaths = request.preservePaths !== false;
  const archiveProvider = registry.get('archive');

  const mountedRef = request.archive?.scheme === 'archive'
    ? request.archive
    : rawItems.find(item => item?.source?.scheme === 'archive')?.source;

  if (signal?.aborted) {
    return {
      status: 'cancelled',
      completed: [],
      skipped: [],
      failed: [],
      remaining: rawItems.filter(item => item?.entry?.kind !== 'exit'),
      bytesWritten: 0,
      cleanupErrors: [],
      archive: mountedRef ? {...mountedRef, path: '/'} : request.archive,
      published: false,
      sourceCleanupFailed: [],
      warnings: [],
    };
  }

  const sharedOnConflict = createSharedConflictHandler(onConflict);
  const progress = createProgressAggregator(onProgress);

  // Mode A: Extraction from an already-mounted archive
  if (mountedRef) {
    const mount = archiveProvider.getMount?.(mountedRef);
    const archiveRoot = mount?.root ? {...mount.root} : {...mountedRef, path: '/'};
    const hostParent = mount?.root?.parentLocation ?? archiveRoot.parentLocation ??
      (mount?.source?.scheme === 'local' ? localLocation(nativePath.dirname(mount.source.path)) : undefined);
    const localBase = request.workLocation?.scheme === 'local'
      ? request.workLocation
      : (hostParent?.scheme === 'local' ? hostParent : undefined);
    const destLocation = resolveLocalDestination(localBase, request.destination);
    const baseInternalPath = (request.all || request.flat) ? '/' : validateInternalBase(request.internalPath);

    let topItems;
    try {
      if (request.all) {
        const listing = await archiveProvider.list(archiveRoot, {signal});
        if (listing.error) throw listing.error;
        topItems = listing.entries
          .filter(entry => entry.kind !== 'exit')
          .map(entry => ({source: {...archiveRoot, path: entry.path}, entry: {...entry}}));
      } else {
        const resolved = [];
        for (const item of rawItems) {
          signal?.throwIfAborted();
          if (!item?.source || item.entry?.kind === 'exit') continue;
          if (item.source.scheme !== 'archive' || item.source.rootId !== archiveRoot.rootId || item.source.path === '/') {
            throw new VfsError('EINVAL', '현재 마운트된 아카이브의 유효한 항목이 아닙니다.', {path: item.source.path});
          }
          const snapshot = item.entry ?? await archiveProvider.stat(item.source, {signal, includeDosHidden: false});
          if (snapshot.error) throw snapshot.error;
          if (snapshot.kind === 'exit') continue;
          resolved.push({source: {...archiveRoot, path: item.source.path}, entry: {...snapshot}});
        }
        topItems = deduplicateTopLevel(resolved);
        if (!topItems.length) {
          throw new VfsError('EINVAL', '압축 해제할 아카이브 항목이 없습니다.');
        }
      }
    } catch (cause) {
      if (signal?.aborted) {
        progress.emitFinal('cleanup');
        return {
          status: 'cancelled',
          completed: [],
          skipped: [],
          failed: [],
          remaining: rawItems.filter(item => item?.entry?.kind !== 'exit'),
          bytesWritten: 0,
          cleanupErrors: [],
          archive: archiveRoot,
          published: false,
          sourceCleanupFailed: [],
          warnings: [],
        };
      }
      throw cause;
    }

    const outcome = await extractMountedItems(registry, {
      archiveProvider,
      archiveRoot,
      topItems,
      baseInternalPath,
      destLocation,
      preservePaths,
      signal,
      onConfirm,
      sharedOnConflict,
      progress,
    });
    progress.setCounts({skipped: outcome.skipped.length, failed: outcome.failed.length});
    progress.emitFinal('cleanup');

    return {
      status: outcome.status,
      completed: outcome.completed,
      skipped: outcome.skipped,
      failed: outcome.failed,
      remaining: outcome.remaining,
      bytesWritten: outcome.bytesWritten,
      cleanupErrors: outcome.cleanupErrors,
      archive: archiveRoot,
      published: false,
      sourceCleanupFailed: [],
      warnings: [],
      ...(outcome.skipReasons.length ? {skipReasons: outcome.skipReasons} : {}),
    };
  }

  // Mode B: Whole extraction of one or more local/host archive files
  const sourceItems = rawItems.length
    ? rawItems.filter(item => item?.source && item.entry?.kind !== 'exit')
    : (request.archive ? [{source: request.archive}] : []);
  const archiveItems = deduplicateTopLevel(sourceItems);
  if (!archiveItems.length) {
    throw new VfsError('EINVAL', '압축 해제할 압축파일이 없습니다.');
  }

  const explicitBase = request.workLocation?.scheme === 'local'
    ? request.workLocation
    : (archiveItems[0].source.scheme === 'local'
      ? localLocation(nativePath.dirname(archiveItems[0].source.path))
      : undefined);

  const sharedDestination = request.destination !== undefined
    ? resolveLocalDestination(explicitBase, request.destination)
    : (request.workLocation?.scheme === 'local' ? localLocation(request.workLocation.path) : undefined);

  const completed = [];
  const skipped = [];
  const failed = [];
  const remaining = [];
  const cleanupErrors = [];
  const warnings = [];
  const skipReasons = [];
  let bytesWritten = 0;
  let wasCancelled = false;

  if (sharedDestination) {
    try {
      await createDestinationGuard(sharedDestination).verifyExistingRoot({signal});
    } catch (cause) {
      if (signal?.aborted) {
        return {
          status: 'cancelled',
          completed, skipped, failed, remaining: [...archiveItems],
          bytesWritten, cleanupErrors,
          archive: request.archive ?? (archiveItems.length === 1 ? archiveItems[0].source : undefined),
          published: false, sourceCleanupFailed: [], warnings,
        };
      }
      const err = toVfsError(cause, sharedDestination.path);
      for (const item of archiveItems) failed.push({item, error: err});
      progress.setCounts({skipped: 0, failed: failed.length});
      progress.emitFinal('cleanup');
      return {
        status: 'failed',
        completed, skipped, failed, remaining,
        bytesWritten, cleanupErrors,
        archive: request.archive ?? (archiveItems.length === 1 ? archiveItems[0].source : undefined),
        published: false, sourceCleanupFailed: [], warnings,
      };
    }
  }

  for (let i = 0; i < archiveItems.length; i++) {
    const archiveItem = archiveItems[i];
    if (signal?.aborted || wasCancelled) {
      wasCancelled = true;
      remaining.push(...archiveItems.slice(i));
      break;
    }

    let destLocation;
    try {
      destLocation = sharedDestination ?? resolveLocalDestination(
        archiveItem.source.scheme === 'local' ? localLocation(nativePath.dirname(archiveItem.source.path)) : undefined,
        undefined,
      );
      if (!sharedDestination) {
        await createDestinationGuard(destLocation).verifyExistingRoot({signal});
      }
    } catch (cause) {
      if (signal?.aborted) {
        wasCancelled = true;
        remaining.push(...archiveItems.slice(i));
        break;
      }
      failed.push({item: archiveItem, error: toVfsError(cause, archiveItem.source.path)});
      continue;
    }

    let mount;
    try {
      const hostProvider = registry.get(archiveItem.source.scheme);
      const parentLocation = hostProvider.parent(archiveItem.source);
      mount = await archiveProvider.mount(archiveItem.source, {parentLocation, signal});
    } catch (cause) {
      if (signal?.aborted) {
        wasCancelled = true;
        remaining.push(...archiveItems.slice(i));
        break;
      }
      const err = toVfsError(cause, archiveItem.source.path);
      if (cause?.cleanupErrors?.length) cleanupErrors.push(...cause.cleanupErrors);
      failed.push({item: archiveItem, error: err});
      continue;
    }

    try {
      const extHint = detectArchiveFormat(archiveItem.source.path).extensionFormat;
      if (extHint && mount.format && extHint !== mount.format) {
        warnings.push(`${sanitizeText(archiveItem.source.path)}: 확장자(${extHint})와 실제 형식(${mount.format})이 다릅니다.`);
      }

      const listing = await archiveProvider.list(mount.root, {signal});
      if (listing.error) throw listing.error;
      const rootChildren = listing.entries
        .filter(entry => entry.kind !== 'exit')
        .map(entry => ({source: {...mount.root, path: entry.path}, entry: {...entry}}));

      const subResult = await extractMountedItems(registry, {
        archiveProvider,
        archiveRoot: mount.root,
        topItems: rootChildren,
        baseInternalPath: '/',
        destLocation,
        preservePaths,
        signal,
        onConfirm,
        sharedOnConflict,
        progress,
      });

      bytesWritten += subResult.bytesWritten;
      cleanupErrors.push(...subResult.cleanupErrors);
      if (subResult.skipReasons?.length) skipReasons.push(...subResult.skipReasons);

      if (subResult.status === 'cancelled') {
        wasCancelled = true;
        remaining.push(...archiveItems.slice(i));
        break;
      }
      if (subResult.failed.length) {
        failed.push({item: archiveItem, error: subResult.failed[0].error});
      } else if (subResult.skipped.length) {
        skipped.push(archiveItem);
      } else {
        completed.push(archiveItem);
      }
    } catch (cause) {
      if (signal?.aborted) {
        wasCancelled = true;
        remaining.push(...archiveItems.slice(i));
        break;
      }
      failed.push({item: archiveItem, error: toVfsError(cause, archiveItem.source.path)});
    } finally {
      const unmountResult = await archiveProvider.unmount(mount.root);
      if (unmountResult?.cleanupErrors?.length) cleanupErrors.push(...unmountResult.cleanupErrors);
    }
  }

  progress.setCounts({skipped: skipped.length, failed: failed.length});
  progress.emitFinal('cleanup');

  let status = 'completed';
  if (wasCancelled || (signal?.aborted && remaining.length)) status = 'cancelled';
  else if (failed.length) status = completed.length ? 'partial' : 'failed';
  else if (skipped.length || cleanupErrors.length) status = 'partial';

  return {
    status,
    completed,
    skipped,
    failed,
    remaining,
    bytesWritten,
    cleanupErrors,
    archive: request.archive ?? (archiveItems.length === 1 ? archiveItems[0].source : undefined),
    published: false,
    sourceCleanupFailed: [],
    warnings,
    ...(skipReasons.length ? {skipReasons} : {}),
  };
}
