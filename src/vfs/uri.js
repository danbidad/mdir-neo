import {posix, win32} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {VfsError} from './types.js';

export function normalizeLocalPath(value, platform = process.platform) {
  const paths = platform === 'win32' ? win32 : posix;
  const normalized = paths.resolve(value);
  return platform === 'win32'
    ? normalized.replace(/^[a-z]:/i, drive => drive.toUpperCase())
    : normalized;
}

export function normalizePosixPath(value) {
  return posix.resolve('/', value);
}

/** @returns {import('./types.js').VfsLocation} */
export function localLocation(value, platform = process.platform) {
  const path = normalizeLocalPath(value, platform);
  const paths = platform === 'win32' ? win32 : posix;
  return {scheme: 'local', rootId: paths.parse(path).root, path};
}

function encodePath(path) {
  return normalizePosixPath(path).split('/').map(encodeURIComponent).join('/');
}

/** @returns {import('./types.js').VfsLocation} */
export function parseVfsUri(uri, {platform = process.platform} = {}) {
  try {
    if (typeof uri !== 'string' || /[?#]/.test(uri)) {
      throw new TypeError('Expected a VFS URI with escaped path characters');
    }
    const match = /^(file|archive|sftp):\/\/([^/]*)(\/.*)?$/is.exec(uri);
    if (!match) throw new TypeError('Unsupported VFS URI');
    const [, scheme, authority, pathname = '/'] = match;
    switch (scheme.toLowerCase()) {
      case 'file': {
        const windows = platform === 'win32';
        return localLocation(fileURLToPath(new URL(uri), {windows}), platform);
      }
      case 'archive':
        if (!authority) throw new TypeError('Missing archive root');
        return {
          scheme: 'archive',
          rootId: decodeURIComponent(authority),
          path: normalizePosixPath(decodeURIComponent(pathname)),
        };
      case 'sftp': {
        const endpoint = new URL(`sftp://${authority}/`);
        if (!endpoint.hostname || endpoint.password) throw new TypeError('Invalid SFTP endpoint');
        const user = endpoint.username ? `${decodeURIComponent(endpoint.username)}@` : '';
        return {
          scheme: 'sftp',
          rootId: `${user}${endpoint.hostname.toLowerCase()}:${endpoint.port || '22'}`,
          path: normalizePosixPath(decodeURIComponent(pathname)),
        };
      }
    }
  } catch (cause) {
    throw new VfsError('EINVAL', 'Invalid VFS URI', {cause});
  }
}

/** @param {import('./types.js').VfsLocation} location */
export function formatVfsUri(location, {platform = process.platform} = {}) {
  switch (location.scheme) {
    case 'local':
      return pathToFileURL(normalizeLocalPath(location.path, platform), {
        windows: platform === 'win32',
      }).href;
    case 'archive':
      return `archive://${encodeURIComponent(location.rootId)}${encodePath(location.path)}`;
    case 'sftp': {
      const separator = location.rootId.lastIndexOf('@');
      const user = separator < 0 ? '' : `${encodeURIComponent(location.rootId.slice(0, separator))}@`;
      const host = location.rootId.slice(separator + 1);
      const uri = `sftp://${user}${host}${encodePath(location.path)}`;
      parseVfsUri(uri);
      return uri;
    }
    default:
      throw new VfsError('EINVAL', 'Unsupported VFS scheme');
  }
}
