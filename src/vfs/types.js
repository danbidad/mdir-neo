/**
 * @typedef {'local' | 'archive' | 'sftp'} VfsScheme
 * @typedef {{
 *   scheme: VfsScheme,
 *   rootId: string,
 *   path: string,
 *   parentLocation?: VfsLocation
 * }} VfsLocation
 * Local paths use native separators. Archive and SFTP paths are absolute POSIX paths.
 *
 * @typedef {{
 *   size: number,
 *   mtimeMs: number,
 *   ctimeMs?: number,
 *   mode?: number,
 *   nlink?: number,
 *   identity?: string,
 *   isHidden: boolean,
 *   isExecutable: boolean,
 *   isReadOnly: boolean
 * }} VfsStat
 * A size of -1 means unknown. Identity is an opaque provider-local value for
 * comparing entries on the same provider.
 *
 * @typedef {VfsStat & {
 *   name: string,
 *   path: string,
 *   kind: 'file' | 'directory' | 'symlink' | 'drive' | 'exit',
 *   linkTarget?: string,
 *   linkTargetKind?: 'file' | 'directory',
 *   archiveFormat?: string,
 *   error?: VfsError
 * }} VfsEntry
 *
 * @typedef {{total: number, free: number}} VfsDiskSpace
 * @typedef {{signal?: AbortSignal, includeDosHidden?: boolean}} VfsStatOptions
 * @typedef {VfsStatOptions & {flat?: boolean}} VfsListOptions
 * @typedef {{start?: number, endExclusive?: number, signal?: AbortSignal}} VfsReadOptions
 * @typedef {{mode?: number, exclusive?: boolean, signal?: AbortSignal}} VfsWriteOptions
 * @typedef {{
 *   mode?: number,
 *   readOnly?: boolean,
 *   hidden?: boolean,
 *   archive?: boolean,
 *   system?: boolean
 * }} AttributePatch
 *
 * @typedef {{
 *   replace?: boolean,
 *   expectedTarget?: VfsEntry | null,
 *   signal?: AbortSignal
 * }} VfsPublishOptions
 * Only replace a file when replace is true and expectedTarget is its stat
 * snapshot. An omitted or null snapshot uses exclusive publication. A stale
 * snapshot yields ESTALE, and an occupied exclusive name yields EEXIST.
 *
 * @typedef {{cleanupError: VfsError}} VfsPublishResult
 * A cleanupError means publication succeeded and the temporary name remains.
 * @typedef {{
 *   entries: VfsEntry[],
 *   volumeLabel?: string,
 *   diskSpace?: VfsDiskSpace,
 *   error?: VfsError
 * }} VfsListing
 *
 * @typedef {{
 *   read: boolean, write: boolean, mkdir: boolean, rename: boolean,
 *   chmod: boolean, watch: boolean, shell: boolean,
 *   rangeRead?: boolean,
 *   exclusiveCreate?: boolean,
 *   attributeKeys?: readonly (keyof AttributePatch)[],
 *   safePublish?: boolean
 * }} VfsCapabilities
 *
 * @typedef {{
 *   scheme: VfsScheme,
 *   capabilities: VfsCapabilities,
 *   list(loc: VfsLocation, opts?: VfsListOptions): Promise<VfsListing>,
 *   stat(loc: VfsLocation, opts?: VfsStatOptions): Promise<VfsEntry>,
 *   openReadStream(loc: VfsLocation, opts?: VfsReadOptions): Promise<import('node:stream').Readable>,
 *   openWriteStream(loc: VfsLocation, opts?: VfsWriteOptions): Promise<import('node:stream').Writable>,
 *   mkdir(loc: VfsLocation): Promise<void>,
 *   remove(loc: VfsLocation, opts?: {recursive?: boolean}): Promise<void>,
 *   rename(from: VfsLocation, to: VfsLocation): Promise<void>,
 *   setAttributes?(loc: VfsLocation, attrs: AttributePatch): Promise<void>,
 *   realPath?(loc: VfsLocation): Promise<VfsLocation>,
 *   publishFile?(temp: VfsLocation, target: VfsLocation, opts?: VfsPublishOptions): Promise<void | VfsPublishResult>,
 *   parent(loc: VfsLocation): VfsLocation | null,
 *   join(loc: VfsLocation, segment: string): VfsLocation
 * }} VfsProvider
 *
 * @typedef {'overwrite' | 'overwrite_all' | 'skip' | 'skip_all' | 'rename' | 'newer' | 'cancel'} ConflictResolution
 * @typedef {{
 *   phase: 'scan' | 'transfer' | 'cleanup',
 *   currentFile: string,
 *   filesDone: number,
 *   filesTotal: number,
 *   bytesDone: number,
 *   bytesTotal: number,
 *   bytesPerSec: number
 * }} TransferProgress
 *
 * @typedef {'copy'|'move'|'delete'|'rename'|'mkdir'|'attributes'} Operation
 * @typedef {{source: VfsLocation, target?: VfsLocation, entry?: VfsEntry}} TransferItem
 *
 * @typedef {{
 *   source: VfsEntry,
 *   target: VfsEntry,
 *   item: TransferItem,
 *   resolutions: readonly ConflictResolution[]
 * }} FileConflict
 * @typedef {{resolution: ConflictResolution, name?: string}} ConflictAnswer
 *
 * @typedef {{
 *   kind: 'delete' | 'recursiveDelete' | 'protected' | 'merge',
 *   items: readonly TransferItem[],
 *   files?: number,
 *   directories?: number,
 *   bytes?: number
 * }} ConfirmRequest
 *
 * @typedef {{
 *   operation: Operation,
 *   items: readonly TransferItem[],
 *   attributes?: AttributePatch,
 *   signal?: AbortSignal,
 *   onProgress?: (progress: TransferProgress) => void,
 *   onConflict?: (conflict: FileConflict) => Promise<ConflictAnswer>,
 *   onConfirm?: (request: ConfirmRequest) => Promise<boolean>
 * }} TransferRequest
 *
 * @typedef {{
 *   status: 'completed'|'partial'|'cancelled'|'failed',
 *   completed: TransferItem[],
 *   skipped: TransferItem[],
 *   failed: Array<{item: TransferItem, error: VfsError}>,
 *   remaining: TransferItem[],
 *   bytesWritten: number,
 *   cleanupErrors: VfsError[]
 * }} TransferResult
 */

export class VfsError extends Error {
  constructor(code, message, {path, cause} = {}) {
    super(message, {cause});
    this.name = 'VfsError';
    this.code = code;
    this.path = path;
  }
}

export function toVfsError(error, path) {
  if (error instanceof VfsError) return error;
  const code = error?.code ?? 'EIO';
  return new VfsError(code, error?.message ?? String(error), {
    path: error?.path ?? path,
    cause: error,
  });
}
