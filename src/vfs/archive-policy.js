import path from 'node:path';
import {DEFAULT_ARCHIVE_LIMITS} from './archive-types.js';
import {VfsError} from './types.js';

/** @typedef {Partial<import('./archive-types.js').ArchiveLimits>} Limits */
/** @typedef {import('./archive-types.js').ArchiveMember} ArchiveMember */
/** @typedef {import('./archive-types.js').ArchiveFormat} ArchiveFormat */
/** @typedef {{kind?: ArchiveMember['kind'], limits?: Limits}} PathOptions */
/** @typedef {{caseSensitive?: boolean, normalization?: 'NFC'|'NFD'|false}} CollisionOptions */
/** @typedef {{name: string, kind?: ArchiveMember['kind'], children?: Map<string, PathNode>}} PathNode */
/** @typedef {{entryCount: number, totalBytes: number, paths: PathNode, collisionOptions: CollisionOptions}} ValidationState */
/** @typedef {Omit<ArchiveMember, 'name'|'kind'> & {kind: string, linkTarget?: string, sparse?: boolean, encrypted?: boolean}} RawMember */

const unsafeCharacters = /[\\:<>"|?*\p{Cc}\p{Bidi_Control}]/u;
const reservedDevice = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³]) *(?:\.|$)/iu;
/** @type {ReadonlyArray<readonly [string, ArchiveFormat]>} */
const extensions = [
  ['.zip', 'zip'], ['.tar', 'tar'], ['.tar.gz', 'tar.gz'], ['.tgz', 'tar.gz'],
  ['.tar.bz2', 'tar.bz2'], ['.tar.xz', 'tar.xz'],
];
const zipSignatures = new Set([0x504b0304, 0x504b0506]);
const xzSignature = Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]);

function invalidPath() {
  return new VfsError('EINVAL', '안전하지 않은 아카이브 내부 경로입니다.');
}

/**
 * Validate a decoded, archive-relative name and return a canonical relative
 * POSIX path. Adapters must decode filenames without lossy replacement.
 * @param {string} rawName
 * @param {PathOptions} [options]
 */
export function validateArchivePath(rawName, {kind, limits = {}} = {}) {
  if (typeof rawName !== 'string' || !rawName.isWellFormed() || unsafeCharacters.test(rawName)) {
    throw invalidPath();
  }

  let start = 0;
  while (rawName.startsWith('./', start)) start += 2;
  const directory = kind === 'directory' || (kind === undefined && rawName.endsWith('/'));
  const end = directory && rawName.endsWith('/') ? rawName.length - 1 : rawName.length;
  const relativePath = rawName.slice(start, end);
  if (!relativePath) throw invalidPath();
  if (Buffer.byteLength(relativePath) > (limits.maxPathBytes ?? DEFAULT_ARCHIVE_LIMITS.maxPathBytes)) {
    throw new VfsError('ENAMETOOLONG', '아카이브 경로의 UTF-8 길이가 제한을 초과했습니다.');
  }

  const segments = relativePath.split('/');
  for (const segment of segments) {
    if (!segment || /[ .]$/.test(segment) || reservedDevice.test(segment)) throw invalidPath();
  }
  const depth = directory ? segments.length : segments.length - 1;
  if (depth > (limits.maxDepth ?? DEFAULT_ARCHIVE_LIMITS.maxDepth)) {
    throw new VfsError('ENAMETOOLONG', '아카이브 디렉터리 깊이가 제한을 초과했습니다.');
  }
  return relativePath;
}

/**
 * Return a collision key for a validated relative path or segment. Set the
 * options to match the destination filesystem when it differs from the host default.
 * @param {string} relativePath
 * @param {CollisionOptions} [options]
 */
export function archivePathCollisionKey(relativePath, {
  caseSensitive = process.platform !== 'win32' && process.platform !== 'darwin',
  normalization = process.platform === 'darwin' ? 'NFC' : false,
} = {}) {
  const key = caseSensitive ? relativePath : relativePath.toUpperCase();
  return normalization ? key.normalize(normalization) : key;
}

/**
 * Create one state per entry sequence. Read entryCount and totalBytes after validation.
 * @param {CollisionOptions} [collisionOptions]
 * @returns {ValidationState}
 */
export function createArchiveValidationState(collisionOptions = {}) {
  return {entryCount: 0, totalBytes: 0, paths: {name: ''}, collisionOptions: {...collisionOptions}};
}

/** @param {ValidationState} state @param {string[]} segments @param {ArchiveMember['kind']} kind */
function registerPath(state, segments, kind) {
  let node = state.paths;
  for (const name of segments) {
    if (node.kind === 'file') {
      throw new VfsError('EEXIST', '아카이브에서 파일과 디렉터리 경로가 충돌합니다.');
    }
    const key = archivePathCollisionKey(name, state.collisionOptions);
    node.children ??= new Map();
    let child = node.children.get(key);
    if (child && name !== child.name) {
      throw new VfsError('EEXIST', '아카이브에 대상 파일시스템에서 동일한 경로가 있습니다.');
    }
    if (!child) {
      child = {name};
      node.children.set(key, child);
    }
    node = child;
  }
  if (node.kind || (node.children?.size && kind === 'file')) {
    throw new VfsError('EEXIST', '아카이브에 중복되거나 충돌하는 경로가 있습니다.');
  }
  node.kind = kind;
}

function validateSize(size) {
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new VfsError('EINVAL', '아카이브에 잘못된 크기 값이 있습니다.');
  }
}

/**
 * Validate a raw member before deriving its name and absolute VFS path.
 * Reuse state for duplicate, file/directory, entry-count and total-size checks.
 * @param {RawMember} member
 * @param {Limits} [limits]
 * @param {ValidationState} [state]
 * @returns {ArchiveMember}
 */
export function validateArchiveMember(member, limits = {}, state) {
  const {kind, size, mode, implicit, ordinal, crc32, compressedSize, mtimeMs} = member;
  if ((kind !== 'file' && kind !== 'directory') || member.linkTarget != null
      || member.sparse || member.encrypted) {
    throw new VfsError('ENOTSUP', '아카이브에 링크, 특수 파일 또는 지원하지 않는 항목이 있습니다.');
  }
  if (mode !== undefined) {
    if (!Number.isInteger(mode) || mode < 0 || mode > 0xffff) {
      throw new VfsError('EINVAL', '아카이브에 잘못된 파일 모드가 있습니다.');
    }
    const fileType = mode & 0o170000;
    const expectedType = kind === 'file' ? 0o100000 : 0o040000;
    if (fileType && fileType !== expectedType) {
      throw new VfsError('ENOTSUP', '아카이브 항목의 파일 종류를 지원하지 않습니다.');
    }
  }
  const relativePath = validateArchivePath(member.path, {kind, limits});

  validateSize(size);
  if (kind === 'directory' && size !== 0) {
    throw new VfsError('EINVAL', '아카이브 디렉터리의 데이터 크기는 0이어야 합니다.');
  }
  const {
    maxEntries = DEFAULT_ARCHIVE_LIMITS.maxEntries,
    maxEntryBytes = DEFAULT_ARCHIVE_LIMITS.maxEntryBytes,
    maxTotalBytes = DEFAULT_ARCHIVE_LIMITS.maxTotalBytes,
    maxCompressionRatio = DEFAULT_ARCHIVE_LIMITS.maxCompressionRatio,
    compressionRatioMinBytes = DEFAULT_ARCHIVE_LIMITS.compressionRatioMinBytes,
  } = limits;
  if ((state?.entryCount ?? 0) >= maxEntries) {
    throw new VfsError('EFBIG', '아카이브 항목 수가 제한을 초과했습니다.');
  }
  if (size > maxEntryBytes || size > maxTotalBytes - (state?.totalBytes ?? 0)) {
    throw new VfsError('EFBIG', '아카이브 해제 크기가 제한을 초과했습니다.');
  }
  if (compressedSize !== undefined) {
    validateSize(compressedSize);
    if (size > compressionRatioMinBytes && size / compressedSize > maxCompressionRatio) {
      throw new VfsError('EFBIG', '아카이브 항목의 압축률이 제한을 초과했습니다.');
    }
  }

  const segments = relativePath.split('/');
  if (state) {
    registerPath(state, segments, kind);
    state.entryCount++;
    state.totalBytes += size;
  }
  return {
    path: '/' + relativePath,
    name: segments.at(-1),
    kind, size, mtimeMs, ordinal,
    ...(mode !== undefined && {mode}),
    ...(implicit !== undefined && {implicit}),
    ...(crc32 !== undefined && {crc32}),
    ...(compressedSize !== undefined && {compressedSize}),
  };
}

/**
 * Validate metadata length before reading or allocating it. Returns the new
 * cumulative byte count. Pass the previous return value for the next record.
 * @param {number} size
 * @param {number} [totalBytes]
 * @param {Limits} [limits]
 */
export function validateArchiveMetadata(size, totalBytes = 0, {
  maxMetadataBytes = DEFAULT_ARCHIVE_LIMITS.maxMetadataBytes,
  maxTotalMetadataBytes = DEFAULT_ARCHIVE_LIMITS.maxTotalMetadataBytes,
} = {}) {
  validateSize(size);
  validateSize(totalBytes);
  if (size > maxMetadataBytes || size > maxTotalMetadataBytes - totalBytes) {
    throw new VfsError('EFBIG', '아카이브 메타데이터 크기가 제한을 초과했습니다.');
  }
  return totalBytes + size;
}

/**
 * Resolve a relative archive name under an absolute local root. Extraction
 * callers must separately verify the actual root and parents on disk.
 * @param {string} root
 * @param {string} memberPath
 * @param {PathOptions & {platform?: NodeJS.Platform}} [options]
 */
export function resolveExtractionTarget(root, memberPath, {platform = process.platform, ...options} = {}) {
  const relativePath = validateArchivePath(memberPath, options);
  const paths = platform === 'win32' ? path.win32 : path.posix;
  if (typeof root !== 'string' || !paths.isAbsolute(root)) {
    throw new VfsError('EINVAL', '압축 해제 목적지는 절대 경로여야 합니다.');
  }
  const target = paths.resolve(root, relativePath);
  const relative = paths.relative(root, target);
  if (!relative || paths.isAbsolute(relative) || relative.split(paths.sep, 1)[0] === '..') {
    throw invalidPath();
  }
  return target;
}

/** @param {Buffer} sample */
function hasTarHeader(sample) {
  if (sample.length < 512) return false;
  if (sample[0] === 0) {
    return sample.length >= 1024 && sample.subarray(0, 1024).every(byte => byte === 0);
  }
  const field = sample.toString('latin1', 148, 156);
  const digits = /^ *([0-7]+)[\0 ]*$/.exec(field)?.[1];
  if (!digits) return false;
  let checksum = 8 * 0x20;
  for (let offset = 0; offset < 148; offset++) checksum += sample[offset];
  for (let offset = 156; offset < 512; offset++) checksum += sample[offset];
  return checksum === Number.parseInt(digits, 8);
}

/** @param {Buffer} sample @returns {ArchiveFormat|null} */
function sniffFormat(sample) {
  if (sample.length >= 4 && zipSignatures.has(sample.readUInt32BE(0))) return 'zip';
  if (sample[0] === 0x1f && sample[1] === 0x8b && sample[2] === 8) return 'tar.gz';
  if (sample.toString('latin1', 0, 3) === 'BZh' && sample[3] >= 0x31 && sample[3] <= 0x39) return 'tar.bz2';
  if (sample.subarray(0, xzSignature.length).equals(xzSignature)) return 'tar.xz';
  return hasTarHeader(sample) ? 'tar' : null;
}

/**
 * Return a format candidate and extension hint. If supplied, sample bytes
 * take precedence. Readers confirm full structure, including TAR inside gzip.
 * Read up to 1024 leading bytes to also detect a standard empty TAR.
 * @param {string} name
 * @param {Uint8Array} [sample]
 * @returns {{
 *   format: ArchiveFormat|null, extensionFormat: ArchiveFormat|null,
 *   supported: boolean, mismatch: boolean, code?: 'EBADMSG'|'ENOTSUP', message?: string
 * }}
 */
export function detectArchiveFormat(name, sample) {
  const lowerName = name.toLowerCase();
  const extensionFormat = extensions.find(([extension]) => lowerName.endsWith(extension))?.[1] ?? null;
  const format = sample === undefined
    ? extensionFormat
    : sniffFormat(Buffer.from(sample.buffer, sample.byteOffset, sample.byteLength));
  const mismatch = format !== null && extensionFormat !== null && format !== extensionFormat;
  const result = {format, extensionFormat, mismatch};
  if (format === 'tar.bz2' || format === 'tar.xz') {
    return {...result, supported: false, code: 'ENOTSUP', message: format + ' 형식은 아직 지원하지 않습니다.'};
  }
  if (!format && extensionFormat) {
    return {...result, supported: false, code: 'EBADMSG', message: '아카이브 형식을 확인할 수 없습니다.'};
  }
  return {...result, supported: format !== null};
}
