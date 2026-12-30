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
  decodePngPureJs,
  encodeITerm2,
  encodeKittyPng,
  encodeSixel,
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
});
