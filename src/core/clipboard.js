import { execFileSync } from 'node:child_process';

let internalClipboard = '';

export function getInternalClipboard() {
  return internalClipboard;
}

export function setInternalClipboard(text) {
  internalClipboard = String(text ?? '');
}

/**
 * Best-effort OS clipboard write with internal fallback.
 */
export function writeClipboard(text, { platform = process.platform, execFileSyncImpl = execFileSync } = {}) {
  const value = String(text ?? '');
  internalClipboard = value;
  try {
    if (platform === 'win32') {
      execFileSyncImpl('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false); Set-Clipboard -Value ([Console]::In.ReadToEnd())',
      ], {
        input: value,
        windowsHide: true,
        timeout: 2000,
        stdio: ['pipe', 'ignore', 'ignore'],
      });
    } else if (platform === 'darwin') {
      execFileSyncImpl('pbcopy', [], { input: value, timeout: 800, stdio: ['pipe', 'ignore', 'ignore'] });
    } else {
      try {
        execFileSyncImpl('wl-copy', [], { input: value, timeout: 800, stdio: ['pipe', 'ignore', 'ignore'] });
      } catch {
        execFileSyncImpl('xclip', ['-selection', 'clipboard'], { input: value, timeout: 800, stdio: ['pipe', 'ignore', 'ignore'] });
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Best-effort OS clipboard read with internal fallback.
 */
export function readClipboard({ platform = process.platform, execFileSyncImpl = execFileSync } = {}) {
  try {
    let out = '';
    if (platform === 'win32') {
      out = execFileSyncImpl('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); $c = Get-Clipboard -Raw; if ($null -ne $c) { [Console]::Out.Write($c) }',
      ], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } else if (platform === 'darwin') {
      out = execFileSyncImpl('pbpaste', [], { encoding: 'utf8', timeout: 800, stdio: ['ignore', 'pipe', 'ignore'] });
    } else {
      try {
        out = execFileSyncImpl('wl-paste', ['-n'], { encoding: 'utf8', timeout: 800, stdio: ['ignore', 'pipe', 'ignore'] });
      } catch {
        out = execFileSyncImpl('xclip', ['-selection', 'clipboard', '-o'], { encoding: 'utf8', timeout: 800, stdio: ['ignore', 'pipe', 'ignore'] });
      }
    }
    if (typeof out === 'string' && out.length > 0) {
      const normalized = out.replace(/\r\n/g, '\n');
      internalClipboard = normalized;
      return normalized;
    }
  } catch {
    // Fallback to internal clipboard
  }
  return internalClipboard;
}
