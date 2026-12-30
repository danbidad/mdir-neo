import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTextDecoder, detectEncoding, isBinarySample } from '../../src/core/encoding.js';

function decodeChunks(encoding, ...chunks) {
  const decoder = createTextDecoder(encoding);
  return chunks.map((chunk) => decoder.write(chunk)).join('') + decoder.end();
}

test('detects UTF-8 with and without a BOM and defaults ASCII to UTF-8', () => {
  for (const [value, bomBytes] of [['\ufeff한글', 3], ['한글 😀', 0], ['ASCII\r\n', 0], ['', 0]]) {
    assert.deepEqual(detectEncoding(Buffer.from(value)), {
      encoding: 'utf8', confidence: 'high', bomBytes, binary: false, ambiguous: false,
    });
  }
});

test('removes a split UTF-8 BOM and preserves split multibyte text', () => {
  const bytes = Buffer.from('\ufeff한😀\ufeff');
  const chunks = Array.from(bytes, (byte) => Buffer.from([byte]));
  assert.equal(decodeChunks('utf8', Buffer.alloc(0), ...chunks), '한😀\ufeff');
  assert.equal(decodeChunks('utf8', Buffer.from('한글')), '한글');
});

test('detects CP949 extensions and marks the shared EUC-KR range as ambiguous', () => {
  const extension = Buffer.from('8141', 'hex'); // 갂
  assert.deepEqual(detectEncoding(extension), {
    encoding: 'cp949', confidence: 'high', bomBytes: 0, binary: false, ambiguous: false,
  });
  const shared = Buffer.from('b0a1b3aa', 'hex'); // 가나
  assert.deepEqual(detectEncoding(shared), {
    encoding: 'euc-kr', confidence: 'medium', bomBytes: 0, binary: false, ambiguous: true,
  });
  assert.equal(decodeChunks('cp949', extension.subarray(0, 1), extension.subarray(1)), '갂');
  assert.equal(decodeChunks('cp949', shared), '가나');
  assert.equal(decodeChunks('euc-kr', shared.subarray(0, 1), shared.subarray(1, 3), shared.subarray(3)), '가나');
  assert.equal(decodeChunks('euc-kr', extension), '\ufffdA');
});

test('accepts partial sample tails and flushes an incomplete final character at end of stream', () => {
  const utf8 = Buffer.from('한');
  const cp949 = Buffer.from('814181', 'hex');
  const eucKr = Buffer.from('b0a1b3', 'hex');
  for (const [encoding, bytes, ambiguous] of [
    ['utf8', utf8.subarray(0, 2), false],
    ['cp949', cp949, false],
    ['euc-kr', eucKr, true],
  ]) {
    assert.deepEqual(detectEncoding(bytes), {
      encoding, confidence: 'low', bomBytes: 0, binary: false, ambiguous,
    });
  }
  assert.equal(decodeChunks('utf8', utf8.subarray(0, 2)), '\ufffd');
  assert.equal(decodeChunks('cp949', cp949), '갂\ufffd');
  assert.equal(decodeChunks('euc-kr', eucKr), '가\ufffd');
});

test('checks Korean mappings when strict UTF-8 validation fails', () => {
  for (const hex of ['c0af', 'eab020']) {
    assert.deepEqual(detectEncoding(Buffer.from(hex, 'hex')), {
      encoding: 'euc-kr', confidence: 'medium', bomBytes: 0, binary: false, ambiguous: true,
    }, hex);
  }
  for (const hex of ['c0af80', 'eda080', 'f4908080', 'e0a020', 'a2e8', 'ff']) {
    assert.deepEqual(detectEncoding(Buffer.from(hex, 'hex')), {
      encoding: 'utf8', confidence: 'low', bomBytes: 0, binary: false, ambiguous: false,
    }, hex);
  }
  assert.equal(decodeChunks('utf8', Buffer.from([0xff, 0x61])), '\ufffda');
  const unmappedThenValid = Buffer.from('a2e8b0a1', 'hex');
  assert.equal(decodeChunks('euc-kr', unmappedThenValid), '\ufffd가');
  assert.equal(decodeChunks('euc-kr', unmappedThenValid.subarray(0, 1), unmappedThenValid.subarray(1)), '\ufffd가');
});

test('flags samples with NUL or a high control-byte ratio and accepts text whitespace', () => {
  for (const bytes of [Buffer.from('text\0'), Buffer.from([1, 2, 3, 0x7f]), Buffer.from('\ufeff\0')]) {
    assert.equal(isBinarySample(bytes), true);
    assert.equal(detectEncoding(bytes).binary, true);
  }
  for (const bytes of [Buffer.from('text\t\r\n\f'), Buffer.from('longer text\x1b')]) {
    assert.equal(isBinarySample(bytes), false);
    assert.equal(detectEncoding(bytes).binary, false);
  }
});

test('limits both detection entry points to the first 64 KiB', () => {
  const sample = Buffer.alloc(64 * 1024 + 3, 0x61);
  Buffer.from([0xea, 0xb0, 0x20, 0]).copy(sample, 64 * 1024 - 1);
  assert.equal(isBinarySample(sample), false);
  assert.deepEqual(detectEncoding(sample), {
    encoding: 'utf8', confidence: 'low', bomBytes: 0, binary: false, ambiguous: false,
  });
});
