import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { inflateSync } from 'node:zlib';
import { getConfigPaths } from '../config/paths.js';

const execFileAsync = promisify(execFile);

export const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']);
export const PDF_EXTENSIONS = new Set(['.pdf']);

const IMG_HELPER_NAME = 'mdir-img-decode-v1';
const CSC_CANDIDATES = ['Framework64', 'Framework'].map(dir =>
  path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', dir, 'v4.0.30319', 'csc.exe'));

const IMG_HELPER_SOURCE = `using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;

internal static class ImgDecode {
    private static int Main(string[] args) {
        if (args.Length < 3) return 2;
        string filePath = args[0];
        int targetW, targetH;
        if (!int.TryParse(args[1], out targetW) || !int.TryParse(args[2], out targetH)) return 2;
        if (targetW < 1 || targetH < 1) return 2;
        try {
            using (var src = Image.FromFile(filePath))
            using (var dst = new Bitmap(targetW, targetH, PixelFormat.Format24bppRgb)) {
                using (var g = Graphics.FromImage(dst)) {
                    g.Clear(Color.Black);
                    g.CompositingQuality = CompositingQuality.HighQuality;
                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g.SmoothingMode = SmoothingMode.HighQuality;
                    g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    g.DrawImage(src, 0, 0, targetW, targetH);
                }
                var rect = new Rectangle(0, 0, targetW, targetH);
                var data = dst.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
                try {
                    int stride = Math.Abs(data.Stride);
                    byte[] rowBuf = new byte[stride];
                    byte[] rgb = new byte[targetW * targetH * 3];
                    int outPos = 0;
                    for (int y = 0; y < targetH; y++) {
                        IntPtr rowPtr = new IntPtr(data.Scan0.ToInt64() + (long)y * data.Stride);
                        Marshal.Copy(rowPtr, rowBuf, 0, stride);
                        for (int x = 0; x < targetW; x++) {
                            int i = x * 3;
                            rgb[outPos++] = rowBuf[i + 2]; // R
                            rgb[outPos++] = rowBuf[i + 1]; // G
                            rgb[outPos++] = rowBuf[i];     // B
                        }
                    }
                    using (var stdout = Console.OpenStandardOutput()) {
                        stdout.Write(rgb, 0, rgb.Length);
                        stdout.Flush();
                    }
                } finally {
                    dst.UnlockBits(data);
                }
            }
            return 0;
        } catch {
            return 1;
        }
    }
}
`;

export function isImageFile(name = '') {
  return IMAGE_EXTENSIONS.has(path.extname(String(name)).toLowerCase());
}

export function isPdfFile(name = '') {
  return PDF_EXTENSIONS.has(path.extname(String(name)).toLowerCase());
}

/**
 * Read lightweight image metadata (format, width, height, fileSize) directly from header bytes.
 */
export async function readImageMetadata(filePath) {
  const stat = await fs.stat(filePath);
  const handle = await fs.open(filePath, 'r');
  const buf = Buffer.alloc(Math.min(65536, stat.size));
  try {
    await handle.read(buf, 0, buf.length, 0);
  } finally {
    await handle.close();
  }

  // PNG
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { format: 'PNG', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), size: stat.size };
  }
  // GIF
  if (buf.length >= 10 && buf.toString('ascii', 0, 3) === 'GIF') {
    return { format: 'GIF', width: buf.readUInt16LE(6), height: buf.readUInt16LE(8), size: stat.size };
  }
  // BMP
  if (buf.length >= 26 && buf[0] === 0x42 && buf[1] === 0x4d) {
    return { format: 'BMP', width: Math.abs(buf.readInt32LE(18)), height: Math.abs(buf.readInt32LE(22)), size: stat.size };
  }
  // JPEG
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 8 < buf.length) {
      if (buf[offset] !== 0xff) { offset++; continue; }
      const marker = buf[offset + 1];
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { format: 'JPEG', height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7), size: stat.size };
      }
      const segLen = buf.readUInt16BE(offset + 2);
      if (segLen < 2) break;
      offset += 2 + segLen;
    }
    return { format: 'JPEG', width: 0, height: 0, size: stat.size };
  }
  // WebP
  if (buf.length >= 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = buf.toString('ascii', 12, 16);
    if (chunk === 'VP8X') {
      const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      return { format: 'WebP', width: w, height: h, size: stat.size };
    }
    if (chunk === 'VP8 ' && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      return { format: 'WebP', width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff, size: stat.size };
    }
    if (chunk === 'VP8L' && buf.length >= 25 && buf[20] === 0x2f) {
      const bits = buf.readUInt32LE(21);
      return { format: 'WebP', width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1, size: stat.size };
    }
    return { format: 'WebP', width: 0, height: 0, size: stat.size };
  }
  return { format: path.extname(filePath).slice(1).toUpperCase() || 'IMAGE', width: 0, height: 0, size: stat.size };
}

export async function ensureImageHelperBinary(cacheDir) {
  const binDir = path.join(cacheDir, 'bin');
  const exePath = path.join(binDir, `${IMG_HELPER_NAME}.exe`);
  if (existsSync(exePath)) return exePath;

  const csc = CSC_CANDIDATES.find(candidate => existsSync(candidate));
  if (!csc) return null;

  await fs.mkdir(binDir, { recursive: true });
  const buildDir = await fs.mkdtemp(path.join(binDir, 'img-build-'));
  try {
    const srcPath = path.join(buildDir, `${IMG_HELPER_NAME}.cs`);
    const output = path.join(buildDir, `${IMG_HELPER_NAME}.exe`);
    await fs.writeFile(srcPath, IMG_HELPER_SOURCE, 'utf8');
    await runCsc(csc, ['/nologo', '/optimize+', '/target:exe', '/r:System.Drawing.dll', `/out:${output}`, srcPath]);
    try {
      await fs.rename(output, exePath);
    } catch (error) {
      if (!existsSync(exePath)) throw error;
    }
    return exePath;
  } finally {
    await fs.rm(buildDir, { recursive: true, force: true });
  }
}

async function runCsc(csc, args) {
  await execFileAsync(csc, args, { timeout: 15000, windowsHide: true });
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Pure-JS PNG decoder (8-bit non-interlaced RGB/RGBA/Grayscale/Palette) -> RGB24 buffer.
 */
export function decodePngPureJs(buf) {
  if (buf.length < 33 || buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) {
    return null;
  }
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette = null;
  let trns = null;
  const idatParts = [];

  let offset = 8;
  while (offset + 12 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (dataEnd > buf.length) break;
    if (type === 'IHDR' && len >= 13) {
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
      interlace = buf[dataStart + 12];
    } else if (type === 'PLTE') {
      palette = buf.subarray(dataStart, dataEnd);
    } else if (type === 'tRNS') {
      trns = buf.subarray(dataStart, dataEnd);
    } else if (type === 'IDAT') {
      idatParts.push(buf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  if (!width || !height || bitDepth !== 8 || interlace !== 0 || !idatParts.length) return null;
  const bppMap = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const bpp = bppMap[colorType];
  if (!bpp) return null;

  const raw = inflateSync(Buffer.concat(idatParts));
  const stride = width * bpp;
  if (raw.length < height * (stride + 1)) return null;

  const prev = new Uint8Array(stride);
  const curr = new Uint8Array(stride);
  const rgb = new Uint8Array(width * height * 3);
  let out = 0;

  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    for (let i = 0; i < stride; i++) {
      const x = raw[rowStart + 1 + i];
      const a = i >= bpp ? curr[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let val;
      if (filter === 0) val = x;
      else if (filter === 1) val = (x + a) & 0xff;
      else if (filter === 2) val = (x + b) & 0xff;
      else if (filter === 3) val = (x + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (x + paethPredictor(a, b, c)) & 0xff;
      else return null;
      curr[i] = val;
    }
    for (let x = 0; x < width; x++) {
      const p = x * bpp;
      if (colorType === 2) {
        rgb[out++] = curr[p];
        rgb[out++] = curr[p + 1];
        rgb[out++] = curr[p + 2];
      } else if (colorType === 6) {
        const alpha = curr[p + 3];
        rgb[out++] = (curr[p] * alpha) >> 8;
        rgb[out++] = (curr[p + 1] * alpha) >> 8;
        rgb[out++] = (curr[p + 2] * alpha) >> 8;
      } else if (colorType === 0) {
        const g = curr[p];
        rgb[out++] = g;
        rgb[out++] = g;
        rgb[out++] = g;
      } else if (colorType === 4) {
        const g = (curr[p] * curr[p + 1]) >> 8;
        rgb[out++] = g;
        rgb[out++] = g;
        rgb[out++] = g;
      } else if (colorType === 3 && palette) {
        const idx = curr[p];
        const alpha = trns && idx < trns.length ? trns[idx] : 255;
        rgb[out++] = ((palette[idx * 3] ?? 0) * alpha) >> 8;
        rgb[out++] = ((palette[idx * 3 + 1] ?? 0) * alpha) >> 8;
        rgb[out++] = ((palette[idx * 3 + 2] ?? 0) * alpha) >> 8;
      }
    }
    prev.set(curr);
  }
  return { width, height, rgb };
}

/**
 * Pure-JS uncompressed 24/32-bit BMP decoder -> RGB24 buffer.
 */
function decodeBmpPureJs(buf) {
  if (buf.length < 54 || buf[0] !== 0x42 || buf[1] !== 0x4d) return null;
  const pixelOffset = buf.readUInt32LE(10);
  const width = buf.readInt32LE(18);
  const rawHeight = buf.readInt32LE(22);
  const bpp = buf.readUInt16LE(28);
  const compression = buf.readUInt32LE(30);
  if (width <= 0 || rawHeight === 0 || (bpp !== 24 && bpp !== 32) || compression !== 0) return null;

  const height = Math.abs(rawHeight);
  const topDown = rawHeight < 0;
  const bytesPerPixel = bpp / 8;
  const rowSize = Math.ceil((width * bytesPerPixel) / 4) * 4;
  if (pixelOffset + rowSize * height > buf.length) return null;

  const rgb = new Uint8Array(width * height * 3);
  let out = 0;
  for (let y = 0; y < height; y++) {
    const srcY = topDown ? y : (height - 1 - y);
    const rowStart = pixelOffset + srcY * rowSize;
    for (let x = 0; x < width; x++) {
      const p = rowStart + x * bytesPerPixel;
      rgb[out++] = buf[p + 2];
      rgb[out++] = buf[p + 1];
      rgb[out++] = buf[p];
    }
  }
  return { width, height, rgb };
}

/**
 * Area-average / bilinear RGB24 resizer for pure-JS fallback.
 */
export function resizeRgb(srcRgb, srcW, srcH, dstW, dstH) {
  if (srcW === dstW && srcH === dstH) return srcRgb;
  const dst = new Uint8Array(dstW * dstH * 3);
  const scaleX = srcW / dstW;
  const scaleY = srcH / dstH;
  let out = 0;
  for (let y = 0; y < dstH; y++) {
    const y0 = Math.floor(y * scaleY);
    const y1 = Math.min(srcH, Math.max(y0 + 1, Math.ceil((y + 1) * scaleY)));
    for (let x = 0; x < dstW; x++) {
      const x0 = Math.floor(x * scaleX);
      const x1 = Math.min(srcW, Math.max(x0 + 1, Math.ceil((x + 1) * scaleX)));
      let r = 0;
      let g = 0;
      let b = 0;
      let count = 0;
      for (let sy = y0; sy < y1; sy++) {
        const rowOff = sy * srcW * 3;
        for (let sx = x0; sx < x1; sx++) {
          const p = rowOff + sx * 3;
          r += srcRgb[p];
          g += srcRgb[p + 1];
          b += srcRgb[p + 2];
          count++;
        }
      }
      dst[out++] = Math.round(r / count);
      dst[out++] = Math.round(g / count);
      dst[out++] = Math.round(b / count);
    }
  }
  return dst;
}

async function decodeImageRgb(filePath, targetW, targetH, { platform = process.platform, envInfo = null, cacheDir = null } = {}) {
  const expectedBytes = targetW * targetH * 3;

  // 1. Windows built-in .NET System.Drawing helper (zero external dependencies)
  if (platform === 'win32') {
    try {
      const resolvedCache = cacheDir ?? getConfigPaths({ platform }).cache;
      const helper = await ensureImageHelperBinary(resolvedCache);
      if (helper) {
        const { stdout } = await execFileAsync(helper, [filePath, String(targetW), String(targetH)], {
          encoding: 'buffer',
          maxBuffer: Math.max(4 * 1024 * 1024, expectedBytes + 1024),
          timeout: 5000,
          windowsHide: true,
        });
        if (stdout && stdout.length >= expectedBytes) {
          return new Uint8Array(stdout.buffer, stdout.byteOffset, expectedBytes);
        }
      }
    } catch {
      // Fall through to external tools / pure-JS decoder
    }
  }

  // 2. ffmpeg (cross-platform, handles WebP/JPEG/PNG/GIF/BMP)
  if (envInfo?.tools?.ffmpeg) {
    try {
      const { stdout } = await execFileAsync(envInfo.tools.ffmpeg, [
        '-v', 'error', '-i', filePath,
        '-vf', `scale=${targetW}:${targetH}:flags=bicubic`,
        '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
      ], {
        encoding: 'buffer',
        maxBuffer: Math.max(4 * 1024 * 1024, expectedBytes + 1024),
        timeout: 5000,
        windowsHide: true,
      });
      if (stdout && stdout.length >= expectedBytes) {
        return new Uint8Array(stdout.buffer, stdout.byteOffset, expectedBytes);
      }
    } catch {
      // Fall through
    }
  }

  // 3. ImageMagick (magick)
  if (envInfo?.tools?.magick) {
    try {
      const { stdout } = await execFileAsync(envInfo.tools.magick, [
        `${filePath}[0]`, '-background', 'black', '-alpha', 'remove',
        '-resize', `${targetW}x${targetH}!`, '-depth', '8', 'rgb:-',
      ], {
        encoding: 'buffer',
        maxBuffer: Math.max(4 * 1024 * 1024, expectedBytes + 1024),
        timeout: 5000,
        windowsHide: true,
      });
      if (stdout && stdout.length >= expectedBytes) {
        return new Uint8Array(stdout.buffer, stdout.byteOffset, expectedBytes);
      }
    } catch {
      // Fall through
    }
  }

  // 4. Built-in pure-JS PNG / BMP fallback (works even on bare Linux/SSH servers)
  try {
    const fileBuf = await fs.readFile(filePath);
    const decoded = decodePngPureJs(fileBuf) ?? decodeBmpPureJs(fileBuf);
    if (decoded) {
      return resizeRgb(decoded.rgb, decoded.width, decoded.height, targetW, targetH);
    }
  } catch {
    // Ignore
  }

  return null;
}

function toHexColor(r, g, b) {
  return '#'
    + r.toString(16).padStart(2, '0')
    + g.toString(16).padStart(2, '0')
    + b.toString(16).padStart(2, '0');
}

/**
 * Convert an RGB24 buffer of dimensions (cols x (cellRows * 2)) into a 2D array of
 * TrueColor half-block ('▀') cells where `fg` is the top pixel and `bg` is the bottom pixel.
 */
export function rgbToHalfBlockCells(rgb, cols, cellRows) {
  const rows = new Array(cellRows);
  for (let r = 0; r < cellRows; r++) {
    const topOff = (r * 2) * cols * 3;
    const botOff = (r * 2 + 1) * cols * 3;
    const row = new Array(cols);
    for (let c = 0; c < cols; c++) {
      const t = topOff + c * 3;
      const b = botOff + c * 3;
      row[c] = {
        fg: toHexColor(rgb[t], rgb[t + 1], rgb[t + 2]),
        bg: toHexColor(rgb[b], rgb[b + 1], rgb[b + 2]),
      };
    }
    rows[r] = row;
  }
  return rows;
}

/**
 * Fast 252-color (6x7x6 uniform RGB cube) Sixel encoder with RLE compression.
 */
export function encodeSixel(rgb, width, height) {
  const R_LEVELS = 6;
  const G_LEVELS = 7;
  const B_LEVELS = 6;
  const indexed = new Uint8Array(width * height);
  const used = new Uint8Array(R_LEVELS * G_LEVELS * B_LEVELS);

  for (let i = 0, p = 0; i < width * height; i++, p += 3) {
    const ri = Math.round((rgb[p] * (R_LEVELS - 1)) / 255);
    const gi = Math.round((rgb[p + 1] * (G_LEVELS - 1)) / 255);
    const bi = Math.round((rgb[p + 2] * (B_LEVELS - 1)) / 255);
    const idx = ri * (G_LEVELS * B_LEVELS) + gi * B_LEVELS + bi;
    indexed[i] = idx;
    used[idx] = 1;
  }

  const out = [`\x1bP0;1;0q"1;1;${width};${height}`];
  for (let idx = 0; idx < used.length; idx++) {
    if (!used[idx]) continue;
    const ri = Math.floor(idx / (G_LEVELS * B_LEVELS));
    const rem = idx % (G_LEVELS * B_LEVELS);
    const gi = Math.floor(rem / B_LEVELS);
    const bi = rem % B_LEVELS;
    const rp = Math.round((ri * 100) / (R_LEVELS - 1));
    const gp = Math.round((gi * 100) / (G_LEVELS - 1));
    const bp = Math.round((bi * 100) / (B_LEVELS - 1));
    out.push(`#${idx};2;${rp};${gp};${bp}`);
  }

  const bandColors = new Uint8Array(R_LEVELS * G_LEVELS * B_LEVELS);
  for (let y = 0; y < height; y += 6) {
    const bandH = Math.min(6, height - y);
    bandColors.fill(0);
    const activeColors = [];
    for (let dy = 0; dy < bandH; dy++) {
      const rowOff = (y + dy) * width;
      for (let x = 0; x < width; x++) {
        const c = indexed[rowOff + x];
        if (!bandColors[c]) {
          bandColors[c] = 1;
          activeColors.push(c);
        }
      }
    }

    for (let ci = 0; ci < activeColors.length; ci++) {
      const color = activeColors[ci];
      let line = `#${color}`;
      let runChar = '';
      let runLen = 0;
      const flushRun = () => {
        if (runLen === 0) return;
        if (runLen >= 4) line += `!${runLen}${runChar}`;
        else line += runChar.repeat(runLen);
        runLen = 0;
      };
      for (let x = 0; x < width; x++) {
        let bits = 0;
        for (let dy = 0; dy < bandH; dy++) {
          if (indexed[(y + dy) * width + x] === color) bits |= (1 << dy);
        }
        const ch = String.fromCharCode(63 + bits);
        if (ch === runChar) {
          runLen++;
        } else {
          flushRun();
          runChar = ch;
          runLen = 1;
        }
      }
      flushRun();
      out.push(line + (ci + 1 < activeColors.length ? '$' : '-'));
    }
  }

  out.push('\x1b\\');
  return out.join('');
}

export function encodeKittyPng(pngBuffer, cols, rows) {
  const b64 = pngBuffer.toString('base64');
  const CHUNK = 4096;
  const parts = [];
  for (let offset = 0; offset < b64.length; offset += CHUNK) {
    const slice = b64.slice(offset, offset + CHUNK);
    const more = offset + CHUNK < b64.length ? 1 : 0;
    if (offset === 0) {
      parts.push(`\x1b_Ga=T,f=100,c=${cols},r=${rows},m=${more};${slice}\x1b\\`);
    } else {
      parts.push(`\x1b_Gm=${more};${slice}\x1b\\`);
    }
  }
  return parts.join('');
}

export function encodeITerm2(fileBuffer, cols, rows) {
  const b64 = fileBuffer.toString('base64');
  return `\x1b]1337;File=inline=1;width=${cols};height=${rows};preserveAspectRatio=1:${b64}\x07`;
}

/**
 * Build a real terminal image preview:
 * - Always produces a TrueColor half-block ('▀') cell grid as the universal base layer.
 * - On Sixel / Kitty / iTerm2 terminals, also produces a high-resolution graphic overlay.
 */
export async function buildImagePreview(filePath, {
  width = 80,
  height = 24,
  envInfo = null,
  cacheDir = null,
  platform = process.platform,
} = {}) {
  const meta = await readImageMetadata(filePath);
  const protocol = envInfo?.graphicsProtocol ?? 'ansi-block';

  const maxCols = Math.max(8, width - 2);
  const maxRows = Math.max(4, height - 2);
  const ratio = meta.width > 0 && meta.height > 0 ? meta.width / meta.height : 1.5;

  let cols = Math.min(maxCols, Math.round(maxRows * 2 * ratio));
  let cellRows = Math.min(maxRows, Math.max(2, Math.round(cols / (2 * ratio))));
  cols = Math.max(4, Math.min(maxCols, cols));
  cellRows = Math.max(2, Math.min(maxRows, cellRows));

  const halfRgb = await decodeImageRgb(filePath, cols, cellRows * 2, { platform, envInfo, cacheDir });
  if (!halfRgb) {
    return {
      meta,
      protocol,
      cols,
      cellRows,
      cells: null,
      graphicSequence: null,
      clearSequence: null,
      error: `${meta.format} 이미지를 디코딩할 수 없습니다. (ffmpeg 또는 ImageMagick 설치 시 모든 형식을 지원합니다)`,
    };
  }

  const cells = rgbToHalfBlockCells(halfRgb, cols, cellRows);
  let graphicSequence = null;
  let clearSequence = null;

  if (protocol === 'sixel') {
    const maxPxW = Math.min(meta.width > 0 ? meta.width : 960, Math.min(cols * 8, 960));
    const maxPxH = Math.min(meta.height > 0 ? meta.height : 540, Math.min(cellRows * 16, 540));
    let pxW = Math.max(8, Math.round(Math.min(maxPxW, maxPxH * ratio)));
    let pxH = Math.max(6, Math.round(pxW / ratio));
    if (pxH > maxPxH) {
      pxH = Math.max(6, maxPxH);
      pxW = Math.max(8, Math.round(pxH * ratio));
    }
    const sixelRgb = await decodeImageRgb(filePath, pxW, pxH, { platform, envInfo, cacheDir });
    if (sixelRgb) {
      graphicSequence = encodeSixel(sixelRgb, pxW, pxH);
    }
  } else if (protocol === 'kitty' && meta.format === 'PNG' && meta.size <= 8 * 1024 * 1024) {
    try {
      const fileBuf = await fs.readFile(filePath);
      graphicSequence = encodeKittyPng(fileBuf, cols, cellRows);
      clearSequence = '\x1b_Ga=d,d=A\x1b\\';
    } catch {
      // Fall back to TrueColor half-block cells
    }
  } else if (protocol === 'iterm2' && meta.size <= 8 * 1024 * 1024) {
    try {
      const fileBuf = await fs.readFile(filePath);
      graphicSequence = encodeITerm2(fileBuf, cols, cellRows);
    } catch {
      // Fall back to TrueColor half-block cells
    }
  }

  return {
    meta,
    protocol,
    cols,
    cellRows,
    cells,
    graphicSequence,
    clearSequence,
    error: null,
  };
}

/**
 * Load PDF page count and extract text for a given 1-based page using pdftotext / pdfinfo / mutool.
 */
export async function loadPdfPage(filePath, page = 1, envInfo = {}) {
  let totalPages = 1;
  if (envInfo?.tools?.pdfinfo) {
    try {
      const { stdout } = await execFileAsync(envInfo.tools.pdfinfo, [filePath], { timeout: 2000, windowsHide: true });
      const m = /^Pages:\s+(\d+)/m.exec(stdout);
      if (m) totalPages = Math.max(1, Number(m[1]));
    } catch {
      // ignore
    }
  }

  const targetPage = Math.max(1, Math.min(page, totalPages));

  if (envInfo?.tools?.pdftotext) {
    try {
      const { stdout } = await execFileAsync(envInfo.tools.pdftotext, [
        '-f', String(targetPage), '-l', String(targetPage), '-layout', filePath, '-',
      ], { timeout: 3000, windowsHide: true });
      return {
        ok: true,
        page: targetPage,
        totalPages,
        modeLabel: 'Text',
        lines: stdout.replace(/\r\n/g, '\n').split('\n'),
      };
    } catch (error) {
      return { ok: false, page: targetPage, totalPages, modeLabel: 'Text', lines: [`PDF 텍스트 추출 오류: ${error.message}`] };
    }
  }

  if (envInfo?.tools?.mutool) {
    try {
      const { stdout } = await execFileAsync(envInfo.tools.mutool, [
        'draw', '-F', 'txt', filePath, String(targetPage),
      ], { timeout: 3000, windowsHide: true });
      return {
        ok: true,
        page: targetPage,
        totalPages,
        modeLabel: 'Text',
        lines: stdout.replace(/\r\n/g, '\n').split('\n'),
      };
    } catch (error) {
      return { ok: false, page: targetPage, totalPages, modeLabel: 'Text', lines: [`PDF 추출 오류: ${error.message}`] };
    }
  }

  return {
    ok: false,
    page: 1,
    totalPages: 1,
    modeLabel: 'Text',
    lines: [
      'PDF 미리보기 도구(pdftotext 또는 mutool)가 설치되어 있지 않습니다.',
      '',
      '상세 셋업(Shift+O) → [도구 감지·설치 안내]에서 OS별 설치 명령을 확인할 수 있습니다.',
      envInfo?.hasGui ? 'GUI 환경에서는 외부 기본 앱으로 열 수 있습니다.' : '',
    ].filter(Boolean),
  };
}
