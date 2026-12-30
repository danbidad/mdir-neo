import assert from 'node:assert/strict';
import test from 'node:test';
import {gzipSync} from 'node:zlib';
import {
  archivePathCollisionKey,
  createArchiveValidationState,
  detectArchiveFormat,
  resolveExtractionTarget,
  validateArchiveMember,
  validateArchiveMetadata,
  validateArchivePath,
} from '../../src/vfs/archive-policy.js';
import {ARCHIVE_FORMATS, DEFAULT_ARCHIVE_LIMITS} from '../../src/vfs/archive-types.js';

function member(path, options = {}) {
  return {path, kind: 'file', size: 0, mtimeMs: 0, ordinal: 0, ...options};
}

function tarHeader() {
  const header = Buffer.alloc(512);
  header.write('document.txt');
  header.write('0000644', 100);
  header.write('00000000000', 124);
  header.fill(0x20, 148, 156);
  header[156] = 0x30;
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148);
  return header;
}

test('shared archive limits and format identifiers match Phase 5', () => {
  assert.deepEqual(ARCHIVE_FORMATS, ['zip', 'tar', 'tar.gz', 'tar.bz2', 'tar.xz']);
  const MiB = 1024 ** 2;
  assert.deepEqual(DEFAULT_ARCHIVE_LIMITS, {
    maxEntries: 100_000,
    maxEntryBytes: 2048 * MiB,
    maxTotalBytes: 8192 * MiB,
    maxCacheBytes: 8192 * MiB,
    maxPathBytes: 4096,
    maxDepth: 128,
    maxMetadataBytes: MiB,
    maxTotalMetadataBytes: 64 * MiB,
    maxCompressionRatio: 1000,
    compressionRatioMinBytes: 16 * MiB,
    maxConcurrentReads: 4,
  });
});

test('canonical paths preserve Korean, emoji and ordinary dots', () => {
  assert.equal(validateArchivePath('././문서/👩‍💻/.파일.txt'), '문서/👩‍💻/.파일.txt');
  assert.equal(validateArchivePath('./문서/', {kind: 'directory'}), '문서');
  assert.equal(validateArchivePath('..backup/file'), '..backup/file');
  assert.deepEqual(validateArchiveMember(member('./문서/📁/', {
    kind: 'directory', mode: 0o040755, ordinal: 8,
  })), {
    path: '/문서/📁', name: '📁', kind: 'directory', size: 0, mtimeMs: 0, ordinal: 8, mode: 0o040755,
  });
});

test('path checks reject unsafe components before normalization', () => {
  const invalid = [
    '', '.', './', '/', '/file', 'C:/file', 'C:file', '//server/share/file',
    '\\\\server\\share\\file', '\\\\?\\C:\\file', '\\\\.\\NUL', 'folder\\file',
    '../file', 'folder/../file', '././../file', './/file', 'folder/./file',
    'folder//file', 'folder//', 'folder/.. /file', 'file\0.txt', 'file\n.txt',
    'file\u0085.txt', 'file\u202E.txt', 'file\uD800.txt', 'file:stream',
    'folder/CON.txt', 'aux', 'CoM0.txt/Nul', 'COM¹.zip', 'LPT9.log',
    'NUL .txt', 'CONOUT$', 'folder./file', 'folder /file', 'file*',
  ];
  for (const name of invalid) {
    assert.throws(() => validateArchivePath(name), {code: 'EINVAL'}, JSON.stringify(name));
  }
  assert.throws(() => validateArchiveMember(member('file/')), {code: 'EINVAL'});
});

test('path limits count UTF-8 bytes and directory levels', () => {
  assert.equal(validateArchivePath('./📁/', {limits: {maxPathBytes: 4}}), '📁');
  assert.throws(() => validateArchivePath('📁', {limits: {maxPathBytes: 3}}), {code: 'ENAMETOOLONG'});
  assert.equal(validateArchivePath('a/b/file', {limits: {maxDepth: 2}}), 'a/b/file');
  assert.throws(() => validateArchivePath('a/b/c/', {limits: {maxDepth: 2}}), {code: 'ENAMETOOLONG'});
});

test('member checks reject links, special types and incompatible modes', () => {
  for (const kind of ['symlink', 'hardlink', 'character-device', 'block-device', 'fifo', 'socket', 'sparse']) {
    assert.throws(() => validateArchiveMember(member('file', {kind})), {code: 'ENOTSUP'});
  }
  for (const mode of [0o120777, 0o010644, 0o060644, 0o020644, 0o140644, 0o040755]) {
    assert.throws(() => validateArchiveMember(member('file', {mode})), {code: 'ENOTSUP'});
  }
  for (const options of [{linkTarget: 'other'}, {sparse: true}, {encrypted: true}]) {
    assert.throws(() => validateArchiveMember(member('file', options)), {code: 'ENOTSUP'});
  }
  assert.equal(validateArchiveMember(member('file', {mode: 0o100644})).mode, 0o100644);
  assert.equal(validateArchiveMember(member('file', {mode: 0o644})).mode, 0o644);
});

test('a shared state detects duplicate entries and both orders of file/directory collisions', () => {
  const state = createArchiveValidationState({caseSensitive: true, normalization: false});
  validateArchiveMember(member('folder/item', {size: 3}), {}, state);
  assert.throws(() => validateArchiveMember(member('./folder/item'), {}, state), {code: 'EEXIST'});
  assert.throws(() => validateArchiveMember(member('folder'), {}, state), {code: 'EEXIST'});
  assert.throws(() => validateArchiveMember(member('folder/item/child'), {}, state), {code: 'EEXIST'});
  const directory = member('./folder/', {kind: 'directory'});
  assert.equal(validateArchiveMember(directory, {}, state).path, '/folder');
  assert.throws(() => validateArchiveMember(directory, {}, state), {code: 'EEXIST'});
  assert.deepEqual({entryCount: state.entryCount, totalBytes: state.totalBytes}, {entryCount: 2, totalBytes: 3});
});

test('destination collision keys catch case and Unicode aliases in parent paths', () => {
  const options = {caseSensitive: false, normalization: 'NFC'};
  assert.equal(archivePathCollisionKey('cafe\u0301/file', options), 'CAFÉ/FILE');
  const state = createArchiveValidationState(options);
  validateArchiveMember(member('Café/first'), {}, state);
  assert.throws(() => validateArchiveMember(member('cafe\u0301/second'), {}, state), {code: 'EEXIST'});
  assert.throws(() => validateArchiveMember(member('Café/FIRST'), {}, state), {code: 'EEXIST'});
  validateArchiveMember(member('Café/second'), {}, state);
});

test('member totals, compression ratio, count and numeric validity are bounded', () => {
  const state = createArchiveValidationState();
  const limits = {maxEntries: 2, maxEntryBytes: 6, maxTotalBytes: 8, compressionRatioMinBytes: 4, maxCompressionRatio: 2};
  assert.throws(() => validateArchiveMember(member('size', {size: 7}), limits, state), {code: 'EFBIG'});
  assert.throws(() => validateArchiveMember(member('ratio', {size: 5, compressedSize: 2}), limits, state), {code: 'EFBIG'});
  assert.throws(() => validateArchiveMember(member('zero', {size: 5, compressedSize: 0}), limits, state), {code: 'EFBIG'});
  validateArchiveMember(member('first', {size: 4, compressedSize: 1}), limits, state);
  assert.throws(() => validateArchiveMember(member('second', {size: 5}), limits, state), {code: 'EFBIG'});
  validateArchiveMember(member('second', {size: 4}), limits, state);
  assert.throws(() => validateArchiveMember(member('third'), limits, state), {code: 'EFBIG'});
  assert.equal(state.totalBytes, 8);
  assert.equal(validateArchiveMember(member('exact', {size: 6, compressedSize: 3}), limits).size, 6);
  for (const size of [-1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => validateArchiveMember(member('file', {size})), {code: 'EINVAL'});
    assert.throws(() => validateArchiveMember(member('file', {compressedSize: size})), {code: 'EINVAL'});
  }
  assert.throws(() => validateArchiveMember(member('dir/', {kind: 'directory', size: 1})), {code: 'EINVAL'});
});

test('metadata checks account for individual and cumulative bytes', () => {
  const limits = {maxMetadataBytes: 4, maxTotalMetadataBytes: 7};
  const bytes = validateArchiveMetadata(4, 0, limits);
  assert.equal(validateArchiveMetadata(3, bytes, limits), 7);
  assert.throws(() => validateArchiveMetadata(5, 0, limits), {code: 'EFBIG'});
  assert.throws(() => validateArchiveMetadata(4, bytes, limits), {code: 'EFBIG'});
  assert.throws(() => validateArchiveMetadata(-1, bytes, limits), {code: 'EINVAL'});
});

test('extraction target stays below the destination for Windows and POSIX paths', () => {
  assert.equal(resolveExtractionTarget('C:\\out', './sub/문서', {platform: 'win32'}), 'C:\\out\\sub\\문서');
  assert.equal(resolveExtractionTarget('/out', '..backup/file', {platform: 'linux'}), '/out/..backup/file');
  for (const name of ['../outside/file', '../out-neighbor/file', '/absolute', 'C:file', './']) {
    assert.throws(() => resolveExtractionTarget('C:\\out', name, {platform: 'win32'}), {code: 'EINVAL'});
    assert.throws(() => resolveExtractionTarget('/out', name, {platform: 'linux'}), {code: 'EINVAL'});
  }
  assert.throws(() => resolveExtractionTarget('out', 'file', {platform: 'linux'}), {code: 'EINVAL'});
});

test('format candidates use signatures when present and report unsupported formats in Korean', () => {
  const emptyZip = Buffer.alloc(22);
  emptyZip.writeUInt32BE(0x504b0506);
  const header = tarHeader();
  assert.deepEqual(detectArchiveFormat('different.TGZ', emptyZip), {
    format: 'zip', extensionFormat: 'tar.gz', mismatch: true, supported: true,
  });
  assert.equal(detectArchiveFormat('sample', header).format, 'tar');
  assert.equal(detectArchiveFormat('sample.tar', Buffer.alloc(1024)).format, 'tar');
  assert.equal(detectArchiveFormat('sample.tgz', gzipSync(header)).format, 'tar.gz');
  assert.equal(detectArchiveFormat('sample.tgz').format, 'tar.gz');
  header[0]++;
  assert.equal(detectArchiveFormat('broken.tar', header).code, 'EBADMSG');
  assert.equal(detectArchiveFormat('spanned.zip', Buffer.from([0x50, 0x4b, 0x07, 0x08])).code, 'EBADMSG');
  assert.equal(detectArchiveFormat('sample.tar', Buffer.alloc(512)).format, null);
  assert.deepEqual(detectArchiveFormat('other.txt'), {
    format: null, extensionFormat: null, mismatch: false, supported: false,
  });
  for (const [format, bytes] of [
    ['tar.bz2', Buffer.from('BZh9')],
    ['tar.xz', Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00])],
  ]) {
    const result = detectArchiveFormat('sample', bytes);
    assert.equal(result.format, format);
    assert.equal(result.supported, false);
    assert.equal(result.code, 'ENOTSUP');
    assert.match(result.message, /지원하지 않습니다/);
  }
});
