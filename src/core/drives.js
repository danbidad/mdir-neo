import * as fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';
import { getConfigPaths } from '../config/paths.js';
import { displayWidth, fitText } from '../ui/layout.js';

const execFileAsync = promisify(execFile);

const CSC_COMPILERS = [
  'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
  'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe',
];

const DRIVE_HELPER_SOURCE = String.raw`
using System;
using System.Runtime.InteropServices;
using System.Text;

internal static class DriveScanner
{
    [DllImport("kernel32.dll")]
    private static extern uint SetErrorMode(uint mode);

    [DllImport("kernel32.dll")]
    private static extern uint GetLogicalDrives();

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint GetDriveTypeW(string root);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern bool GetVolumeInformationW(
        string root, StringBuilder volumeName, int volumeNameSize,
        out uint serial, out uint maxComponent, out uint flags,
        StringBuilder fsName, int fsNameSize);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern bool GetDiskFreeSpaceExW(
        string root, out ulong freeBytesAvailable, out ulong totalBytes, out ulong totalFreeBytes);

    private static void AppendJsonString(StringBuilder sb, string value)
    {
        sb.Append('"');
        foreach (char c in value)
        {
            if (c == '"' || c == '\\') sb.Append('\\').Append(c);
            else if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4"));
            else sb.Append(c);
        }
        sb.Append('"');
    }

    private static int Main()
    {
        // Prevent "Insert a disk" modal dialogs on empty optical/removable drives.
        SetErrorMode(0x0001);
        uint mask = GetLogicalDrives();
        Console.OutputEncoding = new UTF8Encoding(false);
        StringBuilder sb = new StringBuilder();
        sb.Append('[');
        bool first = true;
        StringBuilder volName = new StringBuilder(261);
        for (int i = 0; i < 26; i++)
        {
            if ((mask & (1u << i)) == 0) continue;
            char letter = (char)('A' + i);
            string root = letter + ":\\";
            uint driveType = GetDriveTypeW(root);
            if (driveType == 1) continue; // DRIVE_NO_ROOT_DIR

            volName.Length = 0;
            uint serial, maxComp, flags;
            bool volOk = GetVolumeInformationW(root, volName, volName.Capacity, out serial, out maxComp, out flags, null, 0);
            ulong freeAvail = 0, total = 0, totalFree = 0;
            bool spaceOk = GetDiskFreeSpaceExW(root, out freeAvail, out total, out totalFree);
            if (!volOk && !spaceOk && driveType != 2 && driveType != 5) continue;

            if (!first) sb.Append(',');
            first = false;
            sb.Append("{\"letter\":\"").Append(letter).Append("\",\"label\":");
            AppendJsonString(sb, volOk ? volName.ToString() : "");
            sb.Append(",\"ready\":").Append(spaceOk ? "true" : "false");
            sb.Append(",\"totalBytes\":").Append(spaceOk ? total.ToString() : "-1");
            sb.Append(",\"freeBytes\":").Append(spaceOk ? freeAvail.ToString() : "-1");
            sb.Append('}');
        }
        sb.Append(']');
        Console.Write(sb.ToString());
        return 0;
    }
}
`;

async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function ensureDriveHelper({
  cacheDir = getConfigPaths().cache,
  compilerPath,
  timeoutMs = 4000,
} = {}) {
  let tempDir;
  try {
    const hash = createHash('sha256').update(DRIVE_HELPER_SOURCE).digest('hex').slice(0, 12);
    const binDir = path.join(cacheDir, 'bin');
    const outPath = path.join(binDir, `mdir-drives-${hash}.exe`);
    if (await fileExists(outPath)) return outPath;

    if (compilerPath === undefined) {
      for (const candidate of CSC_COMPILERS) {
        if (await fileExists(candidate)) {
          compilerPath = candidate;
          break;
        }
      }
    }
    if (!compilerPath) return null;

    await fs.mkdir(binDir, { recursive: true });
    tempDir = await fs.mkdtemp(path.join(binDir, 'drives-'));
    const source = path.join(tempDir, 'DriveScanner.cs');
    const executable = path.join(tempDir, 'DriveScanner.exe');
    await fs.writeFile(source, DRIVE_HELPER_SOURCE, 'utf8');
    await execFileAsync(compilerPath, [
      '/nologo', '/target:exe', '/optimize+', '/platform:anycpu', `/out:${executable}`, source,
    ], { timeout: timeoutMs, windowsHide: true });
    try {
      await fs.rename(executable, outPath);
    } catch (error) {
      if (!(await fileExists(outPath))) throw error;
    }
    return outPath;
  } catch {
    return null;
  } finally {
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

function normalizeDriveEntry(raw) {
  const letter = String(raw?.letter ?? '').trim().toUpperCase();
  if (!/^[A-Z]$/.test(letter)) return null;
  const totalBytes = Number.isFinite(raw?.totalBytes) ? raw.totalBytes : -1;
  const freeBytes = Number.isFinite(raw?.freeBytes) ? raw.freeBytes : -1;
  const ready = Boolean(raw?.ready) && totalBytes >= 0;
  return {
    kind: 'drive',
    letter,
    name: `${letter}:`,
    path: `${letter}:\\`,
    label: typeof raw?.label === 'string' ? raw.label : '',
    totalBytes: ready ? totalBytes : -1,
    freeBytes: ready ? freeBytes : -1,
    ready,
    size: ready ? totalBytes : 0,
    mtimeMs: 0,
  };
}

async function scanWindowsDrivesNative({ cacheDir, timeoutMs = 1500 } = {}) {
  try {
    const helper = await ensureDriveHelper({ cacheDir });
    if (!helper) return null;
    const { stdout } = await execFileAsync(helper, [], {
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
      encoding: 'utf8',
      windowsHide: true,
    });
    const parsed = JSON.parse(stdout);
    if (!Array.isArray(parsed)) return null;
    return parsed.map(normalizeDriveEntry).filter(Boolean);
  } catch {
    return null;
  }
}

export function formatShortCapacity(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  const units = ['B', 'K', 'M', 'G', 'T', 'P'];
  let value = bytes;
  let u = 0;
  while (value >= 1024 && u < units.length - 1) {
    value /= 1024;
    u++;
  }
  const num = value >= 100 || u === 0 ? Math.round(value) : Number(value.toFixed(1));
  return `${num}${units[u]}`;
}

export function formatCompactDriveSize(bytes) {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${Math.round(bytes)}B`;
  const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let val = bytes / 1024;
  let u = 0;
  while (val >= 1024 && u < units.length - 1) {
    val /= 1024;
    u++;
  }
  let decimals = val >= 100 ? 0 : val >= 10 ? 1 : 2;
  let rounded = Number(val.toFixed(decimals));
  if (rounded >= 100 && decimals > 0) {
    decimals = 0;
    rounded = Number(val.toFixed(0));
  } else if (rounded >= 10 && decimals > 1) {
    decimals = 1;
    rounded = Number(val.toFixed(1));
  }
  if (rounded >= 1024 && u < units.length - 1) {
    u++;
    rounded = 1;
  }
  return `${rounded}${units[u]}`;
}

export function formatDriveCellLabel(drive) {
  if (!drive.ready) return `[-${drive.letter}-] —`;
  return `[-${drive.letter}-] ${formatShortCapacity(drive.totalBytes)}`;
}

function formatDriveLeft(drive, budget) {
  const base = `[-${drive.letter}-]`;
  if (!drive.label) return displayWidth(base) <= budget ? base : fitText(base, budget).text;

  const full = `${base} ${drive.label}`;
  if (!Number.isFinite(budget) || displayWidth(full) <= budget) return full;

  const labelBudget = budget - displayWidth(base) - 1;
  if (labelBudget <= 0) return fitText(base, budget).text;

  const truncated = fitText(drive.label, labelBudget).text;
  if (truncated && truncated !== '…') {
    return `${base} ${truncated}`;
  }
  const firstChar = Array.from(drive.label)[0] ?? '';
  if (firstChar && displayWidth(firstChar) <= labelBudget) {
    return `${base} ${firstChar}`;
  }
  return fitText(base, budget).text;
}

function drivePartsForTier(drive, tier) {
  const base = `[-${drive.letter}-]`;
  const leftWithLabel = drive.label ? `${base} ${drive.label}` : base;
  if (tier >= 3) return { left: leftWithLabel, right: '' };

  if (!drive.ready) {
    return { left: leftWithLabel, right: tier === 0 ? '준비 안 됨' : '—' };
  }

  const freeText = formatCompactDriveSize(drive.freeBytes);
  const totalText = formatCompactDriveSize(drive.totalBytes);
  if (tier === 0) return { left: leftWithLabel, right: `여유 ${freeText} / 전체 ${totalText}` };
  if (tier === 1) return { left: leftWithLabel, right: `${freeText}/${totalText}` };
  return { left: leftWithLabel, right: totalText };
}

function fitsDriveTier(drive, tier, budget, { alignRight = true } = {}) {
  const { left, right } = drivePartsForTier(drive, tier);
  const leftW = displayWidth(left);
  if (!right) return true;
  const minSep = alignRight ? 1 : 2;
  return leftW + minSep + displayWidth(right) <= budget;
}

export function resolveDriveListTier(drives, maxWidth = Infinity, { alignRight = true } = {}) {
  if (!Number.isFinite(maxWidth) || !Array.isArray(drives) || drives.length === 0) return 0;
  const budget = Math.max(0, Math.floor(maxWidth));
  for (let tier = 0; tier <= 2; tier++) {
    if (drives.every(drive => fitsDriveTier(drive, tier, budget, { alignRight }))) {
      return tier;
    }
  }
  return 3;
}

export function formatDriveListLabel(drive, maxWidth = Infinity, { alignRight = true, tier = null } = {}) {
  const resolvedTier = Number.isInteger(tier)
    ? tier
    : resolveDriveListTier([drive], maxWidth, { alignRight });
  const { left, right } = drivePartsForTier(drive, resolvedTier);

  if (!Number.isFinite(maxWidth)) {
    return right ? `${left}  ${right}` : left;
  }

  const budget = Math.max(0, Math.floor(maxWidth));
  if (!right) {
    return formatDriveLeft(drive, budget);
  }

  const leftW = displayWidth(left);
  const rightW = displayWidth(right);
  const minSep = alignRight ? 1 : 2;
  if (leftW + minSep + rightW <= budget) {
    const gap = alignRight ? budget - leftW - rightW : 2;
    return `${left}${' '.repeat(gap)}${right}`;
  }
  return formatDriveLeft(drive, budget);
}

export function formatDriveFooterDetail(drive, maxWidth = Infinity) {
  return formatDriveListLabel(drive, maxWidth, { alignRight: false });
}

async function fetchWindowsVolumeLabels() {
  try {
    // Force UTF-8 output so Korean/Unicode volume labels are not mojibaked under CP949 PowerShell 5.1.
    const { stdout } = await execFileAsync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; [System.IO.DriveInfo]::GetDrives() | ForEach-Object { if ($_.IsReady) { "$($_.Name[0])|$($_.VolumeLabel)" } }',
    ], { windowsHide: true, timeout: 1500, encoding: 'utf8' });
    const map = new Map();
    for (const line of stdout.split(/\r?\n/)) {
      const [letter, ...rest] = line.split('|');
      if (letter && letter.trim()) {
        map.set(letter.trim().toUpperCase(), rest.join('|').trim());
      }
    }
    return map;
  } catch {
    return new Map();
  }
}

/**
 * Async cached Windows drive scanner (Spec 2 R6 / D1 / D2).
 * Uses a cached Win32 native helper for instant UTF-8 volume labels and capacities,
 * falling back to Node stat/statfs + UTF-8 PowerShell DriveInfo if unavailable.
 */
export class DriveCache {
  #drives = [];
  #lastRefresh = 0;
  #inflight = null;
  #fastInflight = null;
  #ttlMs;
  #platform;
  #cacheDir;

  constructor({ ttlMs = 15000, platform = process.platform, cacheDir } = {}) {
    this.#ttlMs = ttlMs;
    this.#platform = platform;
    this.#cacheDir = cacheDir;
  }

  get cached() {
    return this.#drives;
  }

  get fastReady() {
    return this.#fastInflight ?? Promise.resolve(this.#drives);
  }

  async refresh({ force = false } = {}) {
    if (this.#platform !== 'win32') return [];
    const now = Date.now();
    if (!force && this.#drives.length && now - this.#lastRefresh < this.#ttlMs) {
      return this.#drives;
    }
    if (this.#inflight) return this.#inflight;

    let resolveFast;
    this.#fastInflight = new Promise(resolve => { resolveFast = resolve; });

    this.#inflight = (async () => {
      const nativeDrives = await scanWindowsDrivesNative({
        cacheDir: this.#cacheDir ?? getConfigPaths({ platform: this.#platform }).cache,
      });
      if (nativeDrives) {
        this.#drives = nativeDrives;
        this.#lastRefresh = Date.now();
        resolveFast(nativeDrives);
        return nativeDrives;
      }

      const labelsPromise = fetchWindowsVolumeLabels();
      const letters = Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ');
      const results = await Promise.all(letters.map(async letter => {
        const root = `${letter}:\\`;
        try {
          const stat = await fs.stat(root);
          if (!stat.isDirectory()) return null;
          let totalBytes = -1;
          let freeBytes = -1;
          try {
            const sfs = await fs.statfs(root);
            totalBytes = sfs.bsize * sfs.blocks;
            freeBytes = sfs.bsize * sfs.bavail;
          } catch {
            // ready=false if statfs fails
          }
          return {
            kind: 'drive',
            letter,
            name: `${letter}:`,
            path: root,
            label: '',
            totalBytes,
            freeBytes,
            ready: totalBytes >= 0,
            size: totalBytes >= 0 ? totalBytes : 0,
            mtimeMs: 0,
          };
        } catch {
          return null;
        }
      }));
      // Publish drive entries immediately once stat/statfs finish so layout/column counts stay stable.
      const baseDrives = results.filter(Boolean);
      const prevLabels = new Map(this.#drives.map(d => [d.letter, d.label]));
      this.#drives = baseDrives.map(d => ({ ...d, label: prevLabels.get(d.letter) || '' }));
      resolveFast(this.#drives);

      const labels = await labelsPromise;
      const drives = baseDrives.map(d => ({
        ...d,
        label: labels.get(d.letter) || '',
      }));
      this.#drives = drives;
      this.#lastRefresh = Date.now();
      return drives;
    })().finally(() => {
      resolveFast?.(this.#drives);
      this.#inflight = null;
      this.#fastInflight = null;
    });

    return this.#inflight;
  }
}
