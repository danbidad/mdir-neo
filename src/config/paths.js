import path from 'node:path';
import os from 'node:os';

export function getConfigPaths({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  const windows = platform === 'win32';
  const p = windows ? path.win32 : path.posix;
  const absolute = (value, fallback) => value && p.isAbsolute(value) ? value : fallback;
  const config = windows ? absolute(env.APPDATA, p.join(home, 'AppData', 'Roaming')) : absolute(env.XDG_CONFIG_HOME, p.join(home, '.config'));
  const cache = windows ? absolute(env.LOCALAPPDATA, p.join(home, 'AppData', 'Local')) : absolute(env.XDG_CACHE_HOME, p.join(home, '.cache'));
  const state = windows ? cache : absolute(env.XDG_STATE_HOME, p.join(home, '.local', 'state'));
  return { config: p.join(config, 'mdir'), cache: p.join(cache, 'mdir'), state: p.join(state, 'mdir') };
}
