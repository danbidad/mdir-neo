/**
 * OS / shell-dialect safe argument escaping for powershell, cmd, and posix shells.
 */

export function escapeShellArg(value, dialect = 'posix') {
  const str = String(value ?? '');
  if (!str) return dialect === 'cmd' ? '""' : "''";

  if (dialect === 'powershell') {
    if (/^[a-zA-Z0-9._\\/:+-]+$/.test(str)) return str;
    return `'${str.replace(/'/g, "''")}'`;
  }

  if (dialect === 'cmd') {
    if (/^[a-zA-Z0-9._\\/:+-]+$/.test(str)) return str;
    return `"${str.replace(/"/g, '""')}"`;
  }

  // POSIX (bash/zsh/sh/ssh)
  if (/^[a-zA-Z0-9._/:+-]+$/.test(str)) return str;
  return `'${str.replace(/'/g, `'\\''`)}'`;
}

/**
 * Format an executable filename for prefilling command-line argument mode (Spec 6 D8).
 */
export function formatExecutablePrefill(name, { platform = process.platform, dialect = 'posix' } = {}) {
  const isWin = platform === 'win32' && dialect !== 'posix';
  if (isWin) {
    const prefixed = name.includes('\\') || name.includes('/') ? name : `.\\${name}`;
    const escaped = escapeShellArg(prefixed, dialect);
    return dialect === 'powershell' && escaped.startsWith("'") ? `& ${escaped} ` : `${escaped} `;
  }
  const prefixed = name.includes('/') ? name : `./${name}`;
  return `${escapeShellArg(prefixed, 'posix')} `;
}
