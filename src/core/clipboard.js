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
export function writeClipboard(text, { platform = process.platform } = {}) {
  const value = String(text ?? '');
  internalClipboard = value;
  try {
    if (platform === 'win32') {
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Set-Clipboard -Value ([Console]::In.ReadToEnd())'], {
        input: value,
        windowsHide: true,
        timeout: 800,
        stdio: ['pipe', 'ignore', 'ignore'],
      });
    } else if (platform === 'darwin') {
      execFileSync('pbcopy', [], { input: value, timeout: 800, stdio: ['pipe', 'ignore', 'ignore'] });
    } else {
      try {
        execFileSync('wl-copy', [], { input: value, timeout: 800, stdio: ['pipe', 'ignore', 'ignore'] });
      } catch {
        execFileSync('xclip', ['-selection', 'clipboard'], { input: value, timeout: 800, stdio: ['pipe', 'ignore', 'ignore'] });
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
export function readClipboard({ platform = process.platform } = {}) {
  try {
    let out = '';
    if (platform === 'win32') {
      out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-Clipboard -Raw'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 800,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } else if (platform === 'darwin') {
      out = execFileSync('pbpaste', [], { encoding: 'utf8', timeout: 800, stdio: ['ignore', 'pipe', 'ignore'] });
    } else {
      try {
        out = execFileSync('wl-paste', ['-n'], { encoding: 'utf8', timeout: 800, stdio: ['ignore', 'pipe', 'ignore'] });
      } catch {
        out = execFileSync('xclip', ['-selection', 'clipboard', '-o'], { encoding: 'utf8', timeout: 800, stdio: ['ignore', 'pipe', 'ignore'] });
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
