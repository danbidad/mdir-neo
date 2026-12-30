import { setTimeout as delay } from 'node:timers/promises';
import { CURSOR_HIDE, moveTo, sgrTransition, SGR_RESET, SYNC_END, SYNC_START } from './ansi.js';
import { ScreenBuffer } from './screen-buffer.js';

export function easeInOpen(t) {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  return 0.15 * t + 0.85 * t * t * t;
}

function curtainBounds(width, openFraction) {
  const center = Math.floor(width / 2);
  const halfSpan = openFraction <= 0 ? 0 : Math.ceil((width / 2) * openFraction);
  return {
    center,
    left: Math.max(0, center - halfSpan),
    right: Math.min(width - 1, center + halfSpan),
  };
}

function copyBackdropRow(frame, backdrop, y, start, end, offset) {
  for (let x = start; x < end; x++) {
    const cell = backdrop.getCell(x + offset, y);
    if (!cell) continue;
    if (cell.width === 0 && x > start && frame.getCell(x - 1, y).width === 2) continue;
    if (cell.width === 0 || (cell.width === 2 && x + 1 >= end)) {
      frame.setCell(x, y, ' ', 1, cell);
    } else {
      frame.setCell(x, y, cell.char, cell.width, cell);
    }
  }
}

async function runOpening(stdin, durationMs, frames, drawFrame, drawInitial, easing = easeInOpen, holdMs = 120) {
  let skippedChunk = null;
  const abort = new AbortController();
  const onData = chunk => {
    skippedChunk = chunk;
    abort.abort();
  };
  const setRaw = stdin?.isTTY && !stdin.isRaw && typeof stdin.setRawMode === 'function';
  const wasFlowing = stdin?.readableFlowing;
  const sleep = async ms => {
    if (ms <= 0 || abort.signal.aborted) return;
    try {
      await delay(ms, undefined, { signal: abort.signal });
    } catch (error) {
      if (error.name !== 'AbortError') throw error;
    }
  };
  try {
    if (setRaw) stdin.setRawMode(true);
    stdin?.once('data', onData);
    if (wasFlowing === false) stdin.resume?.();
    drawInitial?.();
    if (Number.isInteger(frames) && frames > 0) {
      // Explicit frame count mode (used by deterministic tests and custom callers).
      const stepMs = Math.max(8, Math.floor(durationMs / frames));
      for (let i = 1; i <= frames && !abort.signal.aborted; i++) {
        drawFrame(easing(i / frames));
        if (i < frames && !abort.signal.aborted) await sleep(stepMs);
      }
    } else {
      // Time-based ~60fps mode: hold the intact shell screen briefly so it reads clearly before splitting.
      if (holdMs > 0) await sleep(holdMs);
      const frameMs = 1000 / 60;
      const start = performance.now();
      let tick = 1;
      while (!abort.signal.aborted) {
        const elapsed = performance.now() - start;
        const t = Math.min(1, elapsed / durationMs);
        drawFrame(easing(t));
        if (t >= 1) break;
        const nextAt = start + tick * frameMs;
        tick++;
        const waitMs = Math.max(1, Math.floor(nextAt - performance.now()));
        await sleep(Math.min(waitMs, Math.ceil(durationMs - elapsed)));
      }
    }
  } finally {
    stdin?.off('data', onData);
    if (stdin?.readableFlowing && !wasFlowing) stdin.pause?.();
    if (setRaw) stdin.setRawMode(false);
  }
  return skippedChunk;
}

export function shouldAnimate({
  stdout = process.stdout,
  width = stdout?.columns ?? 80,
  height = stdout?.rows ?? 24,
  env = process.env,
  enabled = true,
} = {}) {
  if (!enabled) return false;
  if (!stdout?.isTTY) return false;
  if (env?.TERM === 'dumb') return false;
  if (width < 50 || height < 15) return false;
  return true;
}

/**
 * Render one curtain frame revealing [left, right] columns of `source`.
 */
export function buildCurtainFrame(source, openFraction, {
  bg = 'black',
  edgeFg = 'cyanBright',
  ascii = false,
  backdrop = null,
  splitBackdrop = true,
  revealSource = true,
  showEdge = false,
} = {}) {
  const { width, height } = source;
  // Keep the screen completely intact before splitting starts (openFraction <= 0).
  if (openFraction <= 0 && backdrop) {
    return backdrop.clone();
  }
  const frame = new ScreenBuffer(width, height, { fg: 'white', bg });
  const { center, left, right } = curtainBounds(width, openFraction);

  for (let y = 0; y < height; y++) {
    if (backdrop) {
      copyBackdropRow(frame, backdrop, y, 0, left, splitBackdrop ? center - left : 0);
      copyBackdropRow(frame, backdrop, y, right + 1, width, splitBackdrop ? center - right - 1 : 0);
    }
    if (revealSource) {
      for (let x = left; x <= right; x++) {
        const cell = source.getCell(x, y);
        if (!cell || cell.width === 0) continue;
        if (cell.width === 2 && x + 1 > right) continue;
        frame.setCell(x, y, cell.char, cell.width, cell);
      }
    }
    if (showEdge && openFraction < 1) {
      const bar = ascii ? '|' : '│';
      if (left > 0) frame.setCell(left, y, bar, 1, { fg: edgeFg, bg, bold: true });
      if (right < width - 1) frame.setCell(right, y, bar, 1, { fg: edgeFg, bg, bold: true });
    }
  }
  return frame;
}

/**
 * 'Iyagi'-style center-out curtain open (~620ms, time-based ~60fps, ease-in acceleration).
 * Keeps the opened center blank while splitting the backdrop, then shows targetBuffer.
 * Aborts immediately on any key input and returns the skipped key chunk.
 */
export async function playOpenCurtain(renderer, targetBuffer, {
  stdin = null,
  durationMs = 620,
  frames = null,
  bg = 'black',
  edgeFg = 'cyanBright',
  ascii = false,
  backdrop = null,
  splitBackdrop = true,
  revealSource = false,
  showEdge = false,
  flushFinal = true,
  easing = easeInOpen,
} = {}) {
  let lastKey = backdrop ? 'intact' : '';
  const skippedChunk = await runOpening(stdin, durationMs, frames, fraction => {
    if (fraction <= 0 && backdrop) return;
    const { left, right } = curtainBounds(targetBuffer.width, fraction);
    const key = `${left}:${right}:${fraction >= 1 ? 1 : 0}`;
    if (key === lastKey) return;
    lastKey = key;
    const frame = buildCurtainFrame(targetBuffer, fraction, {
      bg, edgeFg, ascii, backdrop, splitBackdrop, revealSource, showEdge,
    });
    renderer.loadBuffer(frame);
    renderer.flush();
  }, () => {
    if (backdrop) {
      renderer.loadBuffer(backdrop);
      renderer.flush();
    }
  }, easing);
  if (flushFinal && targetBuffer) {
    renderer.loadBuffer(targetBuffer);
    renderer.flush();
  }
  return skippedChunk;
}

/** Draw only the opening blank strip on the main screen without updating renderer state. */
export async function playOpenCurtainOverlay(renderer, targetBuffer, {
  stdout = process.stdout,
  stdin = null,
  durationMs = 620,
  frames = null,
  bg = targetBuffer.defaultStyle?.bg ?? 'black',
  edgeFg = 'cyanBright',
  ascii = false,
  revealSource = false,
  showEdge = false,
  easing = easeInOpen,
} = {}) {
  const { width, height } = targetBuffer;
  const bar = ascii ? '|' : '\u2502';
  const blankStyle = { ...targetBuffer.defaultStyle, bg };
  const edgeStyle = { ...targetBuffer.defaultStyle, fg: edgeFg, bg, bold: true };
  let lastKey = '';
  return runOpening(stdin, durationMs, frames, fraction => {
    // Keep the intact main-screen shell untouched until opening actually begins.
    if (fraction <= 0) return;
    const { left, right } = curtainBounds(width, fraction);
    const key = `${left}:${right}:${fraction >= 1 ? 1 : 0}`;
    if (key === lastKey) return;
    lastKey = key;
    const leftBar = showEdge && fraction < 1 && left > 0;
    const rightBar = showEdge && fraction < 1 && right < width - 1;
    let output = SYNC_START + CURSOR_HIDE;
    let style = null;
    for (let y = 0; y < height; y++) {
      output += moveTo(y + 1, left + 1);
      if (!revealSource) {
        const innerCount = right - left + 1 - Number(leftBar) - Number(rightBar);
        if (leftBar) {
          output += sgrTransition(style, edgeStyle, renderer.noColor, renderer.truecolor) + bar;
          style = edgeStyle;
        }
        if (innerCount > 0) {
          output += sgrTransition(style, blankStyle, renderer.noColor, renderer.truecolor) + ' '.repeat(innerCount);
          style = blankStyle;
        }
        if (rightBar) {
          output += sgrTransition(style, edgeStyle, renderer.noColor, renderer.truecolor) + bar;
          style = edgeStyle;
        }
        continue;
      }
      for (let x = left; x <= right; x++) {
        const cell = targetBuffer.getCell(x, y);
        if ((x === left && leftBar) || (x === right && rightBar)) {
          output += sgrTransition(style, edgeStyle, renderer.noColor, renderer.truecolor) + bar;
          style = edgeStyle;
          continue;
        }
        output += sgrTransition(style, cell, renderer.noColor, renderer.truecolor);
        style = cell;
        if (cell.width === 0 || (cell.width === 2 && x + 1 > right - Number(rightBar))) {
          output += ' ';
        } else {
          output += cell.char;
          if (cell.width === 2) x++;
        }
      }
    }
    stdout.write(output + SGR_RESET + SYNC_END);
  }, undefined, easing);
}

/**
 * 'Iyagi'-style outer-to-center curtain close (~120ms, 6 frames).
 */
export async function playCloseCurtain(renderer, currentBuffer, {
  durationMs = 120,
  frames = 6,
  bg = 'black',
  edgeFg = 'cyanBright',
  ascii = false,
  backdrop = null,
  splitBackdrop = true,
  showEdge = false,
} = {}) {
  const stepMs = Math.max(8, Math.floor(durationMs / frames));
  const fittedBackdrop = backdrop?.width === currentBuffer.width && backdrop.height === currentBuffer.height
    ? backdrop
    : null;
  for (let i = frames - 1; i >= 0; i--) {
    const frac = i / frames;
    const frame = i === 0 && fittedBackdrop
      ? fittedBackdrop
      : buildCurtainFrame(currentBuffer, frac, { bg, edgeFg, ascii, backdrop: fittedBackdrop, splitBackdrop, showEdge });
    renderer.loadBuffer(frame);
    renderer.flush();
    if (i > 0) await delay(stepMs);
  }
}
