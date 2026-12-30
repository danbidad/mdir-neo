import {VfsError} from './types.js';

export class VfsRegistry {
  /** @type {Map<import('./types.js').VfsScheme, import('./types.js').VfsProvider>} */
  #providers = new Map();

  /** @param {import('./types.js').VfsProvider} provider */
  register(provider) {
    this.#providers.set(provider.scheme, provider);
    return this;
  }

  /** @param {import('./types.js').VfsScheme} scheme */
  get(scheme) {
    const provider = this.#providers.get(scheme);
    if (!provider) throw new VfsError('ENOTSUP', `No VFS provider registered for ${scheme}`);
    return provider;
  }

  /** @param {import('./types.js').VfsLocation} location */
  parent(location) {
    if (location.scheme === 'archive' && location.path === '/') {
      return leaveArchive(location);
    }
    const parent = this.get(location.scheme).parent(location);
    if (parent && location.scheme === 'archive') {
      return {...parent, parentLocation: location.parentLocation};
    }
    return parent;
  }
}

/**
 * @param {string} rootId
 * @param {import('./types.js').VfsLocation} parentLocation
 * @returns {import('./types.js').VfsLocation}
 */
export function enterArchive(rootId, parentLocation) {
  return {scheme: 'archive', rootId, path: '/', parentLocation};
}

/** @param {import('./types.js').VfsLocation} location */
export function leaveArchive(location) {
  return location.scheme === 'archive' ? location.parentLocation ?? null : null;
}
