import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { deflateSync } from 'node:zlib';
import CRC32 from 'crc-32';
import { detectGraphicsProtocol } from '../../src/core/env-detect.js';
import {
  buildImagePreview,
  buildVideoTimestamps,
  decodePngPureJs,
  encodeITerm2,
  encodeKittyPng,
  encodeSixel,
  formatVideoDuration,
  isVideoFile,
  rgbToHalfBlockCells,
} from '../../src/core/media-preview.js';
import { sgrTransition } from '../../src/renderer/ansi.js';
import { ScreenBuffer } from '../../src/renderer/screen-buffer.js';
import MDIR_THEME from '../../src/config/themes/mdir.js';
import { renderViewerView } from '../../src/ui/views/ViewerView.js';

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeInt32BE(CRC32.buf(body), 0);
  return Buffer.concat([lenBuf, body, crcBuf]);
}

function makeTestPng(width, height, pixelFn) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const rowOff = y * (1 + width * 3);
    raw[rowOff] = 0; // filter None
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixelFn(x, y);
      raw[rowOff + 1 + x * 3] = r;
      raw[rowOff + 1 + x * 3 + 1] = g;
      raw[rowOff + 1 + x * 3 + 2] = b;
    }
  }
  const idat = deflateSync(raw);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

test('pure-JS PNG decoder, TrueColor half-block cells, and Sixel/Kitty/iTerm2 encoders', () => {
  // Top half pure red (#ff0000), bottom half pure blue (#0000ff)
  const png = makeTestPng(4, 4, (_x, y) => (y < 2 ? [255, 0, 0] : [0, 0, 255]));
  const decoded = decodePngPureJs(png);
  assert.ok(decoded);
  assert.equal(decoded.width, 4);
  assert.equal(decoded.height, 4);

  const cells = rgbToHalfBlockCells(decoded.rgb, 4, 2);
  assert.equal(cells.length, 2);
  assert.deepEqual(cells[0][0], { fg: '#ff0000', bg: '#ff0000' });
  assert.deepEqual(cells[1][0], { fg: '#0000ff', bg: '#0000ff' });

  const sixel = encodeSixel(decoded.rgb, 4, 4);
  assert.ok(sixel.startsWith('\x1bP0;1;0q"1;1;4;4'));
  assert.ok(sixel.endsWith('\x1b\\'));

  const kitty = encodeKittyPng(png, 4, 2);
  assert.ok(kitty.startsWith('\x1b_Ga=T,f=100,c=4,r=2,m='));
  assert.ok(kitty.endsWith('\x1b\\'));

  const iterm = encodeITerm2(png, 4, 2);
  assert.ok(iterm.startsWith('\x1b]1337;File=inline=1;width=4;height=2;preserveAspectRatio=1:'));
  assert.ok(iterm.endsWith('\x07'));

  assert.equal(detectGraphicsProtocol({ WT_SESSION: 'wt-1' }), 'sixel');
  assert.equal(detectGraphicsProtocol({ KITTY_WINDOW_ID: '1' }), 'kitty');
  assert.equal(detectGraphicsProtocol({ TERM_PROGRAM: 'iTerm.app' }), 'iterm2');
  assert.equal(detectGraphicsProtocol({ TERM_PROGRAM: 'vscode' }), 'ansi-block');

  const sgr = sgrTransition(null, { fg: '#ff0000', bg: '#0000ff', bold: false, inverse: false, underline: false });
  assert.equal(sgr, '\x1b[0;38;2;255;0;0;48;2;0;0;255m');
});

test('buildImagePreview decodes real PNG and ViewerView hides badge and bottom filename', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mdir-img-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'sample-photo.png');
  const png = makeTestPng(16, 16, (_x, y) => (y < 8 ? [240, 32, 32] : [32, 220, 64]));
  await writeFile(filePath, png);

  const preview = await buildImagePreview(filePath, {
    width: 60,
    height: 16,
    envInfo: { graphicsProtocol: 'sixel', tools: {} },
    cacheDir: dir,
  });

  assert.equal(preview.error, null);
  assert.equal(preview.meta.format, 'PNG');
  assert.equal(preview.meta.width, 16);
  assert.equal(preview.meta.height, 16);
  assert.ok(preview.cells && preview.cells.length >= 2);
  assert.ok(preview.graphicSequence?.startsWith('\x1bP0;1;0q'));

  // Top row of cells should be reddish, bottom row greenish (real decoded pixels, not checkerboard)
  const topCell = preview.cells[0][0];
  const botCell = preview.cells[preview.cells.length - 1][0];
  assert.ok(parseInt(topCell.fg.slice(1, 3), 16) > 180);
  assert.ok(parseInt(botCell.bg.slice(3, 5), 16) > 160);

  const buf = new ScreenBuffer(60, 16);
  const state = { kind: 'image', name: 'sample-photo.png', imagePreview: preview };
  renderViewerView(buf, state, MDIR_THEME);
  const lines = buf.toPlainLines();

  // Top bar shows filename and metadata, with NO [ANSI Block] or [Sixel] badge
  assert.ok(lines[0].includes('sample-photo.png'));
  assert.ok(lines[0].includes('PNG 16x16'));
  assert.ok(!lines[0].includes('[ANSI Block]'));
  assert.ok(!lines[0].includes('[Sixel]'));

  // Bottom bar has ONLY Esc/Q 닫기 and does NOT repeat the filename
  assert.ok(lines[15].includes('Esc/Q 닫기'));
  assert.ok(!lines[14].includes('sample-photo.png'));
  assert.ok(!lines[15].includes('sample-photo.png'));
  assert.ok(state.imageLayout);

  // When graphicSequence is active, ViewerView must NOT draw half-block '▀' mosaic underneath
  const bodyText = lines.slice(1, 15).join('\n');
  assert.ok(!bodyText.includes('▀'));

  // When graphicSequence is disabled (fallback/non-TTY), ViewerView draws half-block '▀' cells
  const fallbackBuf = new ScreenBuffer(60, 16);
  renderViewerView(fallbackBuf, state, MDIR_THEME, { useGraphic: false });
  const fallbackBody = fallbackBuf.toPlainLines().slice(1, 15).join('\n');
  assert.ok(fallbackBody.includes('▀'));
});

test('buildImagePreview uses cellSize for Sixel sizing and centering', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'mdir-img-cell-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'tall.png');
  const png = makeTestPng(120, 240, () => [200, 180, 160]);
  await writeFile(filePath, png);

  const preview = await buildImagePreview(filePath, {
    width: 80,
    height: 30,
    envInfo: { graphicsProtocol: 'sixel', tools: {} },
    cacheDir: dir,
    cellSize: { width: 12, height: 24 },
  });

  assert.equal(preview.error, null);
  assert.ok(preview.graphicSequence?.startsWith('\x1bP0;1;0q"1;1;120;240'));
  assert.equal(preview.graphicCols, 10);
  assert.equal(preview.graphicRows, 10);

  const buf = new ScreenBuffer(80, 30);
  const state = { kind: 'image', name: 'tall.png', imagePreview: preview };
  renderViewerView(buf, state, MDIR_THEME);
  assert.equal(state.imageLayout.cols, 10);
  assert.equal(state.imageLayout.cellRows, 10);
  assert.equal(state.imageLayout.startX, 35);
  assert.equal(state.imageLayout.startY, 10);
});

test('video helpers and ViewerView render animated image and video preview controls', () => {
  assert.equal(isVideoFile('clip.mp4'), true);
  assert.equal(isVideoFile('movie.MKV'), true);
  assert.equal(isVideoFile('photo.jpg'), false);

  assert.equal(formatVideoDuration(0), '0:00');
  assert.equal(formatVideoDuration(65), '1:05');
  assert.equal(formatVideoDuration(3661), '1:01:01');

  assert.deepEqual(buildVideoTimestamps(0), [0]);
  assert.deepEqual(buildVideoTimestamps(5), [0, 1, 2, 3, 4]);
  const steps = buildVideoTimestamps(100, 10);
  assert.equal(steps.length, 10);
  assert.equal(steps[0], 0);
  assert.equal(steps[9], 95);

  // Animated image view header/footer
  const animBuf = new ScreenBuffer(80, 16);
  const frame0 = { cells: [[{ fg: '#ff0000', bg: '#ff0000' }]], graphicSequence: '\x1bP0;1;0q\x1b\\', delayMs: 80 };
  const frame1 = { cells: [[{ fg: '#00ff00', bg: '#00ff00' }]], graphicSequence: '\x1bP0;1;0q\x1b\\', delayMs: 80 };
  const animState = {
    kind: 'image',
    name: 'dance.gif',
    frameIndex: 1,
    playing: false,
    imagePreview: {
      meta: { format: 'GIF', width: 320, height: 240, size: 12345 },
      cols: 10,
      cellRows: 5,
      graphicCols: 10,
      graphicRows: 5,
      animated: true,
      frames: [frame0, frame1],
    },
  };
  renderViewerView(animBuf, animState, MDIR_THEME);
  const animLines = animBuf.toPlainLines();
  assert.ok(animLines[0].includes('일시정지 2/2'));
  assert.ok(animLines[15].includes('Space 재생/일시정지'));
  assert.ok(animLines[15].includes('←→ 프레임 이동'));

  // Video preview view header/footer
  const vidBuf = new ScreenBuffer(90, 16);
  const vidState = {
    kind: 'video',
    name: 'sample.mp4',
    frameIndex: 2,
    playing: true,
    videoMeta: { format: 'MP4', codec: 'H264', width: 1920, height: 1080, duration: 120, size: 5000000 },
    timestamps: [0, 20, 40, 60],
    currentFrame: {
      cols: 20,
      cellRows: 10,
      graphicCols: 20,
      graphicRows: 10,
      cells: [[{ fg: '#112233', bg: '#445566' }]],
      graphicSequence: '\x1bP0;1;0q\x1b\\',
    },
  };
  renderViewerView(vidBuf, vidState, MDIR_THEME);
  const vidLines = vidBuf.toPlainLines();
  assert.ok(vidLines[0].includes('H264 1920x1080'));
  assert.ok(vidLines[0].includes('0:40/2:00'));
  assert.ok(vidLines[0].includes('3/4'));
  assert.ok(vidLines[15].includes('←→ 구간 탐색'));
  assert.ok(vidLines[15].includes('1초'));
  assert.ok(!vidLines.slice(1, 15).join('\n').includes('▀'));
});
