import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveTheme, isAnsi16Color } from '../../src/config/themes/index.js';
import { sgrTransition, resolveColorMode, shouldUseVsCodeCyanBg, VGA_PALETTE, SYNC_START, SYNC_END } from '../../src/renderer/ansi.js';
import { ScreenBuffer } from '../../src/renderer/screen-buffer.js';
import { ScreenRenderer } from '../../src/renderer/screen-renderer.js';
import { buildCurtainFrame, playOpenCurtain, playCloseCurtain, shouldAnimate } from '../../src/renderer/curtain-animation.js';
import { entryPrefixSymbol, renderMainScreen } from '../../src/ui/views/MainScreenView.js';
import { renderMcdView } from '../../src/ui/views/McdSpatialView.js';
import { renderConfirmModal } from '../../src/ui/modals/CommonModals.js';
import { CommandLineController } from '../../src/core/cmdline-controller.js';

test('mdir and nc themes strictly use standard ANSI 16 colors and preserve cursor+selection overlap', () => {
  for (const name of ['mdir', 'nc']) {
    const theme = resolveTheme(name);
    for (const [key, val] of Object.entries(theme)) {
      if (key === 'name') continue;
      assert.ok(isAnsi16Color(val), `${name}.${key}=${val} must be ANSI 16 color`);
    }
    assert.equal(theme.cursorSelectedFg, 'yellowBright');
    assert.equal(theme.cursorSelectedBg, theme.cursorBg);
    for (const depthKey of ['mcdDepth1', 'mcdDepth2', 'mcdDepth3', 'mcdDepth4', 'mcdDepth5']) {
      const fg = theme[depthKey];
      assert.notEqual(fg, theme.mcdBg, `${name}.${depthKey} must not match mcdBg`);
      assert.notEqual(`${fg}Bright`, theme.mcdBg, `${name}.${depthKey} bold-bright must not match mcdBg`);
    }
  }
});

test('MainScreenView dims the file-list cursor while the command line is focused', () => {
  for (const themeName of ['mdir', 'nc']) {
    const theme = resolveTheme(themeName);
    for (const focused of [false, true]) {
      for (const selected of [false, true]) {
        const buf = new ScreenBuffer(80, 24);
        const cmdline = new CommandLineController();
        if (focused) cmdline.focus();
        renderMainScreen(buf, {
          location: { scheme: 'local', rootId: '/', path: '/tmp' },
          displayPath: '/tmp',
          visibleEntries: [{ kind: 'directory', name: 'focus-dir', path: '/tmp/focus-dir' }],
          cursor: 0,
          selection: selected ? new Set(['/tmp/focus-dir']) : new Set(),
          columnMode: 1,
          cmdline,
        }, theme);

        const row = buf.toPlainLines().findIndex(line => line.includes('focus-dir'));
        assert.ok(row >= 0, `${themeName} focus-dir should be visible`);
        const cursorCell = buf.getCell(0, row);
        const prefixCell = buf.getCell(1, row);
        const expectedFg = focused
          ? (selected ? theme.cursorInactiveSelectedFg : theme.cursorInactiveFg)
          : (selected ? theme.cursorSelectedFg : theme.cursorFg);
        const expectedBg = focused
          ? (selected ? theme.cursorInactiveSelectedBg : theme.cursorInactiveBg)
          : (selected ? theme.cursorSelectedBg : theme.cursorBg);

        assert.equal(cursorCell.fg, expectedFg, `${themeName} focused=${focused} selected=${selected} cursor fg`);
        assert.equal(cursorCell.bg, expectedBg, `${themeName} focused=${focused} selected=${selected} cursor bg`);
        assert.equal(prefixCell.char, '/');
        assert.equal(prefixCell.bg, expectedBg);
        if (focused && !selected) {
          assert.equal(prefixCell.fg, theme.cursorInactiveFg);
          assert.notEqual(prefixCell.fg, prefixCell.bg, 'inactive cursor prefix must remain visible');
        }
      }
    }
  }
});

test('sgrTransition emits explicit fg+bg and honors NO_COLOR without color codes', () => {
  const colored = sgrTransition(null, { fg: 'white', bg: 'blue', bold: true, inverse: false, underline: false }, false);
  assert.match(colored, /37/);
  assert.match(colored, /44/);
  const noColor = sgrTransition(null, { fg: 'yellowBright', bg: 'blue', bold: false, inverse: true, underline: true }, true);
  assert.doesNotMatch(noColor, /3[0-7]|4[0-7]|9[0-7]|10[0-7]/);
  assert.match(noColor, /7/);
  assert.match(noColor, /4/);
});

test('ScreenBuffer enforces 2-cell full-width Hangul boundary safety without corruption', () => {
  const buf = new ScreenBuffer(10, 2);
  buf.drawText(0, 0, '한글테스트', { fg: 'white', bg: 'black' });
  assert.equal(buf.getCell(0, 0).char, '한');
  assert.equal(buf.getCell(0, 0).width, 2);
  assert.equal(buf.getCell(1, 0).width, 0);

  // Overwriting the right half of '한' clears the left half to space
  buf.setCell(1, 0, 'X', 1, { fg: 'red', bg: 'black' });
  assert.equal(buf.getCell(0, 0).char, ' ');
  assert.equal(buf.getCell(0, 0).width, 1);
  assert.equal(buf.getCell(1, 0).char, 'X');

  // Overwriting the left half of '글' (col 2) clears its trailing half (col 3)
  buf.setCell(2, 0, 'Y', 1, { fg: 'red', bg: 'black' });
  assert.equal(buf.getCell(2, 0).char, 'Y');
  assert.equal(buf.getCell(3, 0).char, ' ');
  assert.equal(buf.getCell(3, 0).width, 1);

  // Wide char at rightmost column (col 9) does not overflow
  buf.setCell(9, 0, '가', 2, { fg: 'white', bg: 'black' });
  assert.equal(buf.getCell(9, 0).char, ' ');
  assert.equal(buf.getCell(9, 0).width, 1);
});

test('ScreenRenderer diff engine emits DEC 2026 sync output and minimal bytes on cursor move', () => {
  const chunks = [];
  const stdout = { isTTY: true, columns: 80, rows: 24, write: s => chunks.push(s) };
  const renderer = new ScreenRenderer({ stdout, env: {} });

  renderer.beginFrame({ fg: 'white', bg: 'black' });
  renderer.buffer.drawText(0, 0, 'Header Bar', { fg: 'black', bg: 'white' });
  renderer.buffer.drawText(0, 1, 'file-a.txt', { fg: 'black', bg: 'white', inverse: true });
  renderer.buffer.drawText(0, 2, 'file-b.txt', { fg: 'white', bg: 'black' });
  const fullBytes = renderer.flush();
  assert.ok(fullBytes > 0);
  assert.ok(chunks[0].startsWith(SYNC_START));
  assert.ok(chunks[0].endsWith(SYNC_END));

  // Move cursor from row 1 to row 2 — only 2 rows change!
  renderer.beginFrame({ fg: 'white', bg: 'black' });
  renderer.buffer.drawText(0, 0, 'Header Bar', { fg: 'black', bg: 'white' });
  renderer.buffer.drawText(0, 1, 'file-a.txt', { fg: 'white', bg: 'black' });
  renderer.buffer.drawText(0, 2, 'file-b.txt', { fg: 'black', bg: 'white', inverse: true });
  const diffBytes = renderer.flush();
  assert.ok(diffBytes < 400, `Expected minimal diff (<400B), got ${diffBytes}B`);

  // No-op frame writes 0 bytes
  assert.equal(renderer.flush(), 0);
});

test('Iyagi curtain animation checks environment gates and renders open/close frames', async () => {
  assert.equal(shouldAnimate({ stdout: { isTTY: true }, width: 80, height: 24, env: {}, enabled: true }), true);
  assert.equal(shouldAnimate({ stdout: { isTTY: false }, width: 80, height: 24, env: {}, enabled: true }), false);
  assert.equal(shouldAnimate({ stdout: { isTTY: true }, width: 49, height: 24, env: {}, enabled: true }), false);
  assert.equal(shouldAnimate({ stdout: { isTTY: true }, width: 80, height: 14, env: {}, enabled: true }), false);
  assert.equal(shouldAnimate({ stdout: { isTTY: true }, width: 80, height: 24, env: { TERM: 'dumb' }, enabled: true }), false);
  assert.equal(shouldAnimate({ stdout: { isTTY: true }, width: 80, height: 24, env: {}, enabled: false }), false);

  const src = new ScreenBuffer(60, 16);
  src.drawText(20, 5, 'MDIR CONTENT', { fg: 'white', bg: 'black' });
  const half = buildCurtainFrame(src, 0.5, { ascii: true });
  assert.ok(half.toPlainLines()[5].includes('MDIR CONTENT'));
  assert.ok(!half.toPlainLines()[5].includes('|'));

  const chunks = [];
  const stdout = { isTTY: true, columns: 60, rows: 16, write: s => chunks.push(s) };
  const renderer = new ScreenRenderer({ stdout, env: {} });
  const backdrop = new ScreenBuffer(60, 16);
  backdrop.drawText(5, 5, 'SHELL PROMPT...........................................', { fg: 'white', bg: 'black' });
  await playOpenCurtain(renderer, src, { durationMs: 30, frames: 3, backdrop });
  assert.ok(chunks.length >= 3);
  const afterOpen = chunks.length;
  await playCloseCurtain(renderer, src, { durationMs: 25, frames: 3, backdrop });
  assert.ok(chunks.length >= afterOpen + 3);
});

test('mdir theme matches reference screenshots and disables inverse double-flip in color mode', () => {
  const theme = resolveTheme('mdir');
  // Main screen: cursor bar redBright bg / black fg, dotfiles & .json/.cfg white,
  // drive yellow without bold (avoid bold-is-bright), status black on white, footer quick keys yellowBright
  const mainBuf = new ScreenBuffer(80, 24);
  renderMainScreen(mainBuf, {
    location: { scheme: 'local', rootId: 'C:', path: 'C:\\' },
    displayPath: 'C:\\*.*',
    visibleEntries: [
      { kind: 'directory', name: 'DOS', path: 'C:\\DOS' },
      { kind: 'file', name: 'TEST.TXT', path: 'C:\\TEST.TXT', size: 12 },
      { kind: 'file', name: '.claude.json', path: 'C:\\.claude.json', size: 100, isHidden: true },
      { kind: 'drive', name: 'C:', letter: 'C', label: 'Win11', ready: true, path: 'C:\\' },
    ],
    cursor: 1,
    selection: new Set(),
    columnMode: 1,
  }, theme, { noColor: false });
  assert.equal(mainBuf.getCell(0, 0).bg, 'cyan');
  assert.equal(mainBuf.getCell(0, 0).fg, 'yellowBright');
  assert.equal(mainBuf.getCell(0, 0).char, 'F');
  assert.equal(mainBuf.getCell(6, 1).bg, 'white');
  assert.equal(mainBuf.getCell(6, 1).fg, 'black');
  const dirCell = mainBuf.getCell(2, 3);
  assert.equal(dirCell.fg, 'redBright');
  assert.equal(dirCell.bold, false);
  const cursorCell = mainBuf.getCell(2, 4);
  assert.equal(cursorCell.bg, theme.document); // TEST.TXT cursor bar follows document (cyan) color
  assert.equal(cursorCell.fg, 'black');
  assert.equal(cursorCell.bold, false);
  assert.equal(cursorCell.inverse, false);
  const dotJsonCell = mainBuf.getCell(2, 5);
  assert.equal(dotJsonCell.fg, 'white');
  assert.equal(dotJsonCell.bg, 'black');
  const driveCell = mainBuf.getCell(1, 6);
  assert.equal(driveCell.fg, 'yellow');
  assert.equal(driveCell.bold, false);
  assert.equal(mainBuf.getCell(1, 22).bg, 'white');
  assert.equal(mainBuf.getCell(1, 22).fg, 'black');
  assert.equal(mainBuf.getCell(1, 23).bg, 'cyan');
  assert.equal(mainBuf.getCell(1, 23).fg, 'whiteBright');
  const footerLine = mainBuf.toPlainLines()[23];
  const f10Col = footerLine.indexOf('F10=MCD');
  assert.ok(f10Col > 0);
  assert.equal(mainBuf.getCell(f10Col, 23).fg, 'yellowBright');

  // MCD screen: blueBright bg, whiteBright tree/dirs, whiteBright header/footer with red highlights
  const mcdBuf = new ScreenBuffer(80, 24);
  renderMcdView(mcdBuf, {
    stage: 'map',
    scheme: 'local',
    maxDepth: 3,
    rootPath: 'C:\\',
    rows: [
      { depth: 0, parentIndex: -1, node: { name: 'C:\\', path: 'C:\\', kind: 'directory' } },
      { depth: 1, parentIndex: 0, node: { name: 'DOS', path: 'C:\\DOS', kind: 'directory' } },
    ],
    cursor: 1,
  }, theme, { noColor: false });
  assert.equal(mcdBuf.getCell(28, 0).bg, 'whiteBright');
  assert.equal(mcdBuf.getCell(28, 0).fg, 'red');
  assert.equal(mcdBuf.getCell(28, 0).char, 'M');
  assert.equal(mcdBuf.getCell(40, 10).bg, 'blueBright');
  assert.equal(mcdBuf.getCell(6, 1).bg, 'whiteBright');
  assert.equal(mcdBuf.getCell(6, 1).fg, 'black');
  assert.equal(mcdBuf.getCell(6, 1).inverse, false);
  assert.equal(theme.mcdTree, 'blue');
  assert.equal(mcdBuf.getCell(1, 23).bg, 'whiteBright');
  assert.equal(mcdBuf.getCell(1, 23).fg, 'red');

  // Popup modal: cyan bg, whiteBright border/title bg, black title fg, no inverse flip
  const modalBuf = new ScreenBuffer(80, 24);
  renderConfirmModal(modalBuf, {
    title: 'Mdir III',
    lines: ['Unregistered version'],
    buttons: ['OK', 'Cancel'],
    focus: 0,
  }, theme, { noColor: false });
  assert.equal(modalBuf.getCell(21, 10).bg, 'cyan');
  assert.equal(modalBuf.getCell(21, 10).fg, 'whiteBright');
  assert.equal(modalBuf.getCell(38, 8).bg, 'whiteBright');
  assert.equal(modalBuf.getCell(38, 8).fg, 'black');
  assert.equal(modalBuf.getCell(24, 14).bg, 'whiteBright');
  assert.equal(modalBuf.getCell(24, 14).fg, 'black');
  assert.equal(modalBuf.getCell(24, 14).inverse, false);
});

test('colorMode uses exact VGA RGB on Windows and modern terminals (including SSH xterm-256color) and falls back to ansi16', () => {
  assert.equal(resolveColorMode('auto', {}, 'linux'), 'ansi16');
  assert.equal(resolveColorMode('auto', {}, 'darwin'), 'ansi16');
  assert.equal(resolveColorMode('auto', { TERM: 'linux' }, 'linux'), 'ansi16');
  assert.equal(resolveColorMode('auto', { TERM: 'dumb' }, 'win32'), 'ansi16');
  assert.equal(resolveColorMode('auto', { TERM: 'xterm-256color' }, 'linux'), 'vga');
  assert.equal(resolveColorMode('auto', { COLORTERM: 'truecolor' }, 'linux'), 'vga');
  assert.equal(resolveColorMode('auto', {}, 'win32'), 'vga');
  assert.equal(resolveColorMode('ansi16', { TERM: 'xterm-256color' }, 'linux'), 'ansi16');
  assert.equal(resolveColorMode('ansi16', {}, 'win32'), 'ansi16');
  assert.equal(resolveColorMode('vga', {}, 'linux'), 'vga');

  // ANSI 16-color mode emits standard SGR 30..47/90..107
  const sgr16 = sgrTransition(null, { fg: 'whiteBright', bg: 'cyan', bold: false, inverse: false, underline: false }, false, false);
  assert.equal(sgr16, '\x1b[0;97;46m');

  // VGA mode emits exact IBM VGA 16-color RGB truecolor (cyan = #00aaaa, not Campbell sky blue)
  const sgrVga = sgrTransition(null, { fg: 'whiteBright', bg: 'cyan', bold: false, inverse: false, underline: false }, false, true);
  assert.equal(sgrVga, '\x1b[0;38;2;255;255;255;48;2;0;170;170m');

  // NO_COLOR suppresses both ANSI 16 and VGA RGB color codes
  const sgrNoColor = sgrTransition(null, { fg: 'yellowBright', bg: 'redBright', bold: false, inverse: true, underline: true }, true, true);
  assert.doesNotMatch(sgrNoColor, /38;2|48;2|3[0-7]|4[0-7]|9[0-7]|10[0-7]/);
  assert.deepEqual(VGA_PALETTE.yellow, [170, 85, 0]);
});

test('VS Code terminal darkens only cyan bg (#007d7d) so whiteBright and yellowBright stay bright without rewriting', () => {
  assert.equal(resolveColorMode('auto', { TERM_PROGRAM: 'vscode' }, 'linux'), 'vga');
  assert.equal(resolveColorMode('ansi16', { TERM_PROGRAM: 'vscode' }, 'linux'), 'ansi16');
  assert.equal(shouldUseVsCodeCyanBg({ TERM_PROGRAM: 'vscode' }, true), true);
  assert.equal(shouldUseVsCodeCyanBg({ TERM_PROGRAM: 'vscode' }, false), false);
  assert.equal(shouldUseVsCodeCyanBg({}, true), false);

  // Foreground colors stay authentic yellowBright / whiteBright
  const theme = resolveTheme('mdir');
  assert.equal(theme.functionKeyNumFg, 'yellowBright');
  assert.equal(theme.functionKeyLabelFg, 'whiteBright');

  // Inside VS Code: cyan background becomes #007d7d (contrast 4.97 whiteBright / 4.65 yellowBright)
  const sgrBg = sgrTransition(null, { fg: 'yellowBright', bg: 'cyan', bold: false, inverse: false, underline: false }, false, true, true);
  assert.equal(sgrBg, '\x1b[0;38;2;255;255;85;48;2;0;125;125m');

  // Foreground cyan (e.g. .doc files on black) keeps original #00aaaa
  const sgrFg = sgrTransition(null, { fg: 'cyan', bg: 'black', bold: false, inverse: false, underline: false }, false, true, true);
  assert.equal(sgrFg, '\x1b[0;38;2;0;170;170;48;2;0;0;0m');
});

test('MainScreenView displays [한] / [영] IME badge in status bar and hides it when null', () => {
  const theme = resolveTheme('mdir');
  const renderWithIme = imeMode => {
    const buf = new ScreenBuffer(80, 24);
    renderMainScreen(buf, {
      location: { scheme: 'local', rootId: 'C:', path: 'C:\\' },
      displayPath: 'C:\\*.*',
      visibleEntries: [{ kind: 'file', name: 'a.txt', path: 'C:\\a.txt', size: 1 }],
      cursor: 0,
      selection: new Set(),
      imeMode,
    }, theme, { noColor: false });
    return buf;
  };

  const koBuf = renderWithIme('ko');
  const koLine = koBuf.toPlainLines()[22];
  assert.ok(koLine.includes('[한]'));
  const koCol = koBuf.toPlainLines()[22].indexOf('[한]');
  // Account for zero-width trailing cells by locating cell directly
  let xKo = -1;
  for (let x = 0; x < 80; x++) {
    if (koBuf.getCell(x, 22).char === '한') { xKo = x; break; }
  }
  assert.ok(koCol > 0 && xKo > 0);
  assert.equal(koBuf.getCell(xKo, 22).fg, 'whiteBright');
  assert.equal(koBuf.getCell(xKo, 22).bg, 'red');

  const enBuf = renderWithIme('en');
  assert.ok(enBuf.toPlainLines()[22].includes('[영]'));

  const nullBuf = renderWithIme(null);
  assert.ok(!nullBuf.toPlainLines()[22].includes('[한]'));
  assert.ok(!nullBuf.toPlainLines()[22].includes('[영]'));
});

test('MainScreenView renders mc-style prefix symbols for directories, symlinks, hardlinks, and executables', () => {
  assert.equal(entryPrefixSymbol({ kind: 'parent', name: '..' }), '/');
  assert.equal(entryPrefixSymbol({ kind: 'directory', name: 'src' }), '/');
  assert.equal(entryPrefixSymbol({ kind: 'symlink', name: 'link-dir', linkTargetKind: 'directory' }), '~');
  assert.equal(entryPrefixSymbol({ kind: 'symlink', name: 'link-file' }), '@');
  assert.equal(entryPrefixSymbol({ kind: 'symlink', name: 'broken', error: new Error('ENOENT') }), '!');
  assert.equal(entryPrefixSymbol({ kind: 'file', name: 'hard.txt', nlink: 2 }), '&');
  assert.equal(entryPrefixSymbol({ kind: 'file', name: 'run.sh', isExecutable: true, nlink: 1 }), '*');
  assert.equal(entryPrefixSymbol({ kind: 'file', name: 'plain.txt', isExecutable: false, nlink: 1 }), ' ');
  assert.equal(entryPrefixSymbol({ kind: 'file', name: 'pipe', mode: 0o010644 }), '|');
  assert.equal(entryPrefixSymbol({ kind: 'file', name: 'sock', mode: 0o140755 }), '=');
  assert.equal(entryPrefixSymbol({ kind: 'drive', name: 'C:' }), '');

  const theme = resolveTheme('mdir');
  const buf = new ScreenBuffer(80, 20);
  renderMainScreen(buf, {
    location: { scheme: 'local', rootId: '/', path: '/tmp' },
    displayPath: '/tmp',
    columnMode: 1,
    visibleEntries: [
      { kind: 'directory', name: 'work', path: '/tmp/work', size: 0 },
      { kind: 'file', name: 'tool.py', path: '/tmp/tool.py', size: 100, isExecutable: true, nlink: 1 },
      { kind: 'file', name: 'linked.txt', path: '/tmp/linked.txt', size: 50, isExecutable: false, nlink: 2 },
      { kind: 'symlink', name: 'sym', path: '/tmp/sym', size: 4 },
      { kind: 'symlink', name: 'symdir', path: '/tmp/symdir', size: 4, linkTargetKind: 'directory' },
      { kind: 'symlink', name: 'dead', path: '/tmp/dead', size: 4, error: new Error('ENOENT') },
      { kind: 'file', name: 'note.txt', path: '/tmp/note.txt', size: 10, isExecutable: false, nlink: 1 },
    ],
    cursor: 0,
    selection: new Set(['/tmp/tool.py']),
  }, theme);

  const lines = buf.toPlainLines();
  assert.ok(lines[3].startsWith(' /work'));
  assert.ok(lines[4].startsWith('✓*tool.py'));
  assert.ok(lines[5].startsWith(' &linked.txt'));
  assert.ok(lines[6].startsWith(' @sym'));
  assert.ok(lines[7].startsWith(' ~symdir'));
  assert.ok(lines[8].startsWith(' !dead'));
  assert.ok(lines[9].startsWith('  note.txt'));

  // Unselected prefix symbols render in dark gray; selected rows include prefix in yellow + underline
  assert.equal(buf.getCell(1, 3).fg, 'blackBright');
  assert.equal(buf.getCell(2, 3).fg, theme.cursorFg);
  assert.equal(buf.getCell(0, 4).char, '✓');
  assert.equal(buf.getCell(0, 4).underline, false);
  assert.equal(buf.getCell(1, 4).fg, theme.selection);
  assert.equal(buf.getCell(1, 4).underline, true);
  assert.equal(buf.getCell(2, 4).fg, theme.selection);
  assert.equal(buf.getCell(2, 4).underline, true);
  assert.equal(buf.getCell(79, 4).underline, false); // right-side file metadata has no underline
  assert.equal(buf.getCell(1, 5).fg, 'blackBright');
  assert.equal(buf.getCell(2, 5).fg, theme.document);
  assert.equal(buf.getCell(1, 6).fg, 'blackBright');
  assert.equal(buf.getCell(2, 6).fg, theme.symlink);
});

test('mdir theme active cursor bar adopts each entry color while nc keeps fixed cursorBg', () => {
  const entries = [
    { kind: 'directory', name: 'dir', path: '/tmp/dir' },
    { kind: 'file', name: 'app.exe', path: '/tmp/app.exe', isExecutable: true },
    { kind: 'file', name: 'index.js', path: '/tmp/index.js' },
    { kind: 'file', name: 'readme.txt', path: '/tmp/readme.txt' },
    { kind: 'file', name: 'run.bat', path: '/tmp/run.bat' },
    { kind: 'file', name: 'plain.bin', path: '/tmp/plain.bin' },
  ];
  const mdir = resolveTheme('mdir');
  const expectedMdirBgs = [
    mdir.directory,
    mdir.executable,
    mdir.source,
    mdir.document,
    mdir.execBat,
    mdir.text,
  ];
  for (let i = 0; i < entries.length; i++) {
    const buf = new ScreenBuffer(80, 20);
    renderMainScreen(buf, {
      location: { scheme: 'local', rootId: '/', path: '/tmp' },
      displayPath: '/tmp',
      visibleEntries: entries,
      cursor: i,
      selection: new Set(),
      columnMode: 1,
    }, mdir);
    const cell = buf.getCell(2, 3 + i);
    assert.equal(cell.bg, expectedMdirBgs[i], `mdir cursor bg for ${entries[i].name}`);
    assert.equal(cell.fg, mdir.cursorFg, `mdir cursor fg for ${entries[i].name}`);
  }

  // Selected .bat file (yellowBright) must not render invisible yellowBright-on-yellowBright
  const batBuf = new ScreenBuffer(80, 20);
  renderMainScreen(batBuf, {
    location: { scheme: 'local', rootId: '/', path: '/tmp' },
    displayPath: '/tmp',
    visibleEntries: entries,
    cursor: 4,
    selection: new Set(['/tmp/run.bat']),
    columnMode: 1,
  }, mdir);
  assert.equal(batBuf.getCell(2, 7).bg, mdir.execBat);
  assert.equal(batBuf.getCell(2, 7).fg, mdir.cursorFg);

  // Hidden (blackBright) entry uses bright white bar with dim fg while focused, and dims cleanly on blur
  const hiddenEntry = [{ kind: 'file', name: 'hidden.sys', path: '/tmp/hidden.sys', isHidden: true }];
  const hidFocusedBuf = new ScreenBuffer(80, 20);
  renderMainScreen(hidFocusedBuf, {
    location: { scheme: 'local', rootId: '/', path: '/tmp' },
    displayPath: '/tmp',
    visibleEntries: hiddenEntry,
    cursor: 0,
    selection: new Set(),
    columnMode: 1,
  }, mdir);
  assert.equal(hidFocusedBuf.getCell(2, 3).bg, mdir.text);
  assert.equal(hidFocusedBuf.getCell(2, 3).fg, mdir.hidden);

  const hidBlurredBuf = new ScreenBuffer(80, 20);
  const focusedCmd = new CommandLineController();
  focusedCmd.focus();
  renderMainScreen(hidBlurredBuf, {
    location: { scheme: 'local', rootId: '/', path: '/tmp' },
    displayPath: '/tmp',
    visibleEntries: hiddenEntry,
    cursor: 0,
    selection: new Set(),
    columnMode: 1,
    cmdline: focusedCmd,
  }, mdir);
  assert.equal(hidBlurredBuf.getCell(2, 3).bg, mdir.cursorInactiveBg);
  assert.equal(hidBlurredBuf.getCell(2, 3).fg, mdir.cursorInactiveFg);

  // NC theme keeps fixed cursorBg regardless of entry type
  const nc = resolveTheme('nc');
  const ncBuf = new ScreenBuffer(80, 20);
  renderMainScreen(ncBuf, {
    location: { scheme: 'local', rootId: '/', path: '/tmp' },
    displayPath: '/tmp',
    visibleEntries: entries,
    cursor: 1,
    selection: new Set(),
    columnMode: 1,
  }, nc);
  assert.equal(ncBuf.getCell(2, 4).bg, nc.cursorBg);
  assert.equal(ncBuf.getCell(2, 4).fg, nc.cursorFg);
});

test('MainScreenView keeps auto column count unchanged when Tab opens or expands the command line', () => {
  const theme = resolveTheme('mdir');
  const width = 80;
  const height = 24;
  // Without cmdline, gridHeight is 18 (rows 3..20): 18 entries fit in exactly 1 column.
  const entries = Array.from({ length: 18 }, (_, i) => ({
    kind: 'file',
    name: `file-${String(i).padStart(2, '0')}.txt`,
    path: `/tmp/file-${i}.txt`,
    size: 100,
  }));

  const countVerticalDividers = buf => {
    const line = buf.toPlainLines()[3];
    return [...line].filter(ch => ch === '│').length;
  };

  const baseBuf = new ScreenBuffer(width, height);
  renderMainScreen(baseBuf, {
    location: { scheme: 'local', rootId: '/', path: '/tmp' },
    displayPath: '/tmp',
    visibleEntries: entries,
    cursor: 0,
    selection: new Set(),
    columnMode: 'auto',
  }, theme);
  assert.equal(countVerticalDividers(baseBuf), 0, 'baseline 18 entries should render in 1 column');

  const cmd = new CommandLineController();
  cmd.focus();
  cmd.prefill('a'.repeat(200)); // wraps to 3 lines
  const cmdBuf = new ScreenBuffer(width, height);
  renderMainScreen(cmdBuf, {
    location: { scheme: 'local', rootId: '/', path: '/tmp' },
    displayPath: '/tmp',
    visibleEntries: entries,
    cursor: 0,
    selection: new Set(),
    columnMode: 'auto',
    cmdline: cmd,
  }, theme);
  assert.equal(countVerticalDividers(cmdBuf), 0, 'opening 3-line cmdline must keep 1 column instead of jumping to 2');
});
