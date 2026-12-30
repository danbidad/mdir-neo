/**
 * @typedef {import('./types.js').VfsLocation} VfsLocation
 * @typedef {import('./types.js').VfsEntry} VfsEntry
 * @typedef {import('./types.js').TransferItem} TransferItem
 * @typedef {import('./types.js').TransferRequest} TransferRequest
 *
 * @typedef {'zip'|'tar'|'tar.gz'|'tar.bz2'|'tar.xz'} ArchiveFormat
 *
 * @typedef {{
 *   scheme: 'archive',
 *   rootId: string,
 *   path: string,
 *   parentLocation?: VfsLocation
 * }} ArchiveLocation
 *
 * @typedef {{
 *   source: VfsLocation,
 *   snapshot: VfsEntry,
 *   format: ArchiveFormat,
 *   root: ArchiveLocation,
 *   generation: number,
 *   writable: boolean,
 *   entryCount: number,
 *   totalBytes: number
 * }} ArchiveMount
 *
 * @typedef {{
 *   path: string,
 *   name: string,
 *   kind: 'file'|'directory',
 *   size: number,
 *   mtimeMs: number,
 *   mode?: number,
 *   implicit?: boolean,
 *   ordinal: number,
 *   crc32?: number,
 *   compressedSize?: number
 * }} ArchiveMember
 * Member paths in the VFS are absolute POSIX paths.
 *
 * @typedef {{
 *   format: ArchiveFormat,
 *   members: ArchiveMember[],
 *   openMember(path: string, options?: {signal?: AbortSignal}): Promise<import('node:stream').Readable>,
 *   close(): Promise<void>
 * }} ArchiveReader
 *
 * @typedef {{
 *   member: ArchiveMember,
 *   open?: (options?: {signal?: AbortSignal}) => Promise<import('node:stream').Readable>
 * }} ArchiveWriteEntry
 *
 * @typedef {'archive-extract'|'archive-add'|'archive-move'|'archive-delete'} ArchiveOperation
 * @typedef {{
 *   operation: ArchiveOperation,
 *   items: TransferItem[],
 *   archive?: VfsLocation,
 *   destination?: VfsLocation,
 *   internalPath?: string,
 *   format?: ArchiveFormat,
 *   all?: boolean,
 *   preservePaths?: boolean,
 *   signal?: AbortSignal,
 *   onConfirm?: TransferRequest['onConfirm'],
 *   onConflict?: TransferRequest['onConflict'],
 *   onProgress?: TransferRequest['onProgress']
 * }} ArchiveRequest
 *
 * @typedef {{
 *   maxEntries: number,
 *   maxEntryBytes: number,
 *   maxTotalBytes: number,
 *   maxCacheBytes: number,
 *   maxPathBytes: number,
 *   maxDepth: number,
 *   maxMetadataBytes: number,
 *   maxTotalMetadataBytes: number,
 *   maxCompressionRatio: number,
 *   compressionRatioMinBytes: number,
 *   maxConcurrentReads: number
 * }} ArchiveLimits
 */

/** @type {readonly ArchiveFormat[]} */
export const ARCHIVE_FORMATS = Object.freeze(['zip', 'tar', 'tar.gz', 'tar.bz2', 'tar.xz']);

/** @type {Readonly<ArchiveLimits>} */
export const DEFAULT_ARCHIVE_LIMITS = Object.freeze({
  maxEntries: 100_000,
  maxEntryBytes: 2 * 1024 ** 3,
  maxTotalBytes: 8 * 1024 ** 3,
  maxCacheBytes: 8 * 1024 ** 3,
  maxPathBytes: 4096,
  maxDepth: 128,
  maxMetadataBytes: 1024 ** 2,
  maxTotalMetadataBytes: 64 * 1024 ** 2,
  maxCompressionRatio: 1000,
  compressionRatioMinBytes: 16 * 1024 ** 2,
  maxConcurrentReads: 4,
});
