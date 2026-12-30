import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { getConfigPaths } from '../config/paths.js';
import { charCellWidth, ScreenBuffer } from './screen-buffer.js';

const runFile = promisify(execFile);
const COMMON_LVB_LEADING_BYTE = 0x0100;
const COMMON_LVB_TRAILING_BYTE = 0x0200;
const COMPILERS = [
  'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
  'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe',
];

export const WIN_COLORS = Object.freeze([
  'black', 'blue', 'green', 'cyan', 'red', 'magenta', 'yellow', 'white',
  'blackBright', 'blueBright', 'greenBright', 'cyanBright',
  'redBright', 'magentaBright', 'yellowBright', 'whiteBright',
]);

export function winAttrToStyle(attr) {
  return {
    fg: WIN_COLORS[attr & 0x0f],
    bg: WIN_COLORS[(attr >> 4) & 0x0f],
    bold: false,
    inverse: (attr & 0x4000) !== 0,
    underline: (attr & 0x8000) !== 0,
  };
}

export function parseCapturedConsole(rawJson, { targetWidth, targetHeight } = {}) {
  try {
    const { width, height, cells } = JSON.parse(rawJson);
    if (!Number.isSafeInteger(width) || width < 1 || !Number.isSafeInteger(height) || height < 1
      || (targetWidth !== undefined && width !== targetWidth)
      || (targetHeight !== undefined && height !== targetHeight)
      || !Array.isArray(cells) || cells.length !== width * height
      || cells.some(cell => typeof cell?.c !== 'string' || !Number.isInteger(cell.a))) return null;

    const buffer = new ScreenBuffer(width, height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const index = y * width + x;
        const { c, a } = cells[index];
        if (a & COMMON_LVB_TRAILING_BYTE) continue;
        let char = c;
        if (/^[\ud800-\udbff]$/u.test(char) && x + 1 < width
          && /^[\udc00-\udfff]$/u.test(cells[index + 1].c)) char += cells[index + 1].c;
        let cellWidth = /[\x00-\x1f\x7f-\x9f]|[\ud800-\udfff]/u.test(char) ? 0 : charCellWidth(char);
        if (cellWidth === 0) {
          char = ' ';
          cellWidth = 1;
        } else if (a & COMMON_LVB_LEADING_BYTE) {
          cellWidth = 2;
        }
        buffer.setCell(x, y, char, cellWidth, winAttrToStyle(a));
        if (cellWidth === 2) x++;
      }
    }
    return buffer;
  } catch {
    return null;
  }
}

const HELPER_SOURCE = String.raw`
using System;
using System.Runtime.InteropServices;
using System.Text;

internal static class ConsoleCapture
{
    [StructLayout(LayoutKind.Sequential)]
    private struct Coord { public short X, Y; }

    [StructLayout(LayoutKind.Sequential)]
    private struct Rect { public short Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    private struct BufferInfo
    {
        public Coord Size, CursorPosition;
        public ushort Attributes;
        public Rect Window;
        public Coord MaximumWindowSize;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct CharInfo { public ushort Character, Attributes; }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern IntPtr CreateFileW(string name, uint access, uint share,
        IntPtr security, uint disposition, uint flags, IntPtr template);

    [DllImport("kernel32.dll")]
    private static extern bool GetConsoleScreenBufferInfo(IntPtr output, out BufferInfo info);

    [DllImport("kernel32.dll", ExactSpelling = true)]
    private static extern bool ReadConsoleOutputW(IntPtr output, [Out] CharInfo[] cells,
        Coord size, Coord origin, ref Rect region);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    private static bool ReadRegion(IntPtr output, CharInfo[] cells, short width, short height, Rect region)
    {
        Rect actual = region;
        return ReadConsoleOutputW(output, cells, new Coord { X = width, Y = height }, new Coord(), ref actual)
            && actual.Left == region.Left && actual.Top == region.Top
            && actual.Right == region.Right && actual.Bottom == region.Bottom;
    }

    private static int Main()
    {
        IntPtr output = CreateFileW("CONOUT$", 0x80000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
        if (output == new IntPtr(-1)) return 2;
        try
        {
            BufferInfo info;
            if (!GetConsoleScreenBufferInfo(output, out info)) return 3;
            Rect region = info.Window;
            short width = (short)(region.Right - region.Left + 1);
            short height = (short)(region.Bottom - region.Top + 1);
            if (width <= 0 || height <= 0) return 3;

            CharInfo[] cells = new CharInfo[width * height];
            if (!ReadRegion(output, cells, width, height, region))
            {
                CharInfo[] row = new CharInfo[width];
                for (int y = 0; y < height; y++)
                {
                    Rect line = region;
                    line.Top = line.Bottom = (short)(region.Top + y);
                    if (!ReadRegion(output, row, width, 1, line)) return 3;
                    Array.Copy(row, 0, cells, y * width, width);
                }
            }

            Console.OutputEncoding = new UTF8Encoding(false);
            StringBuilder json = new StringBuilder();
            json.Append("{\"width\":").Append(width).Append(",\"height\":").Append(height).Append(",\"cells\":[");
            for (int i = 0; i < cells.Length; i++)
            {
                if (i > 0) json.Append(',');
                json.Append("{\"c\":\"");
                char character = (char)cells[i].Character;
                if (character == '\0') json.Append(' ');
                else if (character == '"' || character == '\\') json.Append('\\').Append(character);
                else if (char.IsControl(character) || char.IsSurrogate(character))
                    json.Append("\\u").Append(((int)character).ToString("x4"));
                else json.Append(character);
                json.Append("\",\"a\":").Append(cells[i].Attributes).Append('}');
            }
            Console.Write(json.Append("]}").ToString());
            return 0;
        }
        finally
        {
            CloseHandle(output);
        }
    }
}
`;

async function exists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function ensureCaptureHelper({
  cacheDir = getConfigPaths().cache,
  compilerPath,
  timeoutMs = 4000,
} = {}) {
  let tempDir;
  try {
    const hash = createHash('sha256').update(HELPER_SOURCE).digest('hex').slice(0, 12);
    const binDir = path.join(cacheDir, 'bin');
    const outPath = path.join(binDir, 'mdir-concap-' + hash + '.exe');
    if (await exists(outPath)) return outPath;

    if (compilerPath === undefined) {
      for (const candidate of COMPILERS) {
        if (await exists(candidate)) {
          compilerPath = candidate;
          break;
        }
      }
    }
    if (!compilerPath) return null;

    await mkdir(binDir, { recursive: true });
    tempDir = await mkdtemp(path.join(binDir, 'concap-'));
    const source = path.join(tempDir, 'ConsoleCapture.cs');
    const executable = path.join(tempDir, 'ConsoleCapture.exe');
    await writeFile(source, HELPER_SOURCE, 'utf8');
    await runFile(compilerPath, [
      '/nologo', '/target:exe', '/optimize+', '/platform:anycpu', '/out:' + executable, source,
    ], { timeout: timeoutMs, windowsHide: true });
    try {
      await rename(executable, outPath);
    } catch (error) {
      if (!(await exists(outPath))) throw error;
    }
    return outPath;
  } catch {
    return null;
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function captureShellScreen({
  platform = process.platform,
  env = process.env,
  width,
  height,
  cacheDir,
  compileTimeoutMs = 4000,
  captureTimeoutMs = 800,
} = {}) {
  if (platform !== 'win32' || env?.TERM === 'dumb' || !process.stdout.isTTY) return null;
  try {
    const helper = await ensureCaptureHelper({
      cacheDir: cacheDir ?? getConfigPaths({ platform, env }).cache,
      timeoutMs: compileTimeoutMs,
    });
    if (!helper) return null;
    const { stdout } = await runFile(helper, [], {
      timeout: captureTimeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      encoding: 'utf8',
      // Keep the child attached to the parent console so CONOUT$ stays readable (windowsHide sets CREATE_NO_WINDOW).
      windowsHide: false,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return parseCapturedConsole(stdout, { targetWidth: width, targetHeight: height });
  } catch {
    return null;
  }
}
