import iconv from 'iconv-lite';

const SAMPLE_LIMIT = 64 * 1024;
const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

function utf8BomBytes(bytes) {
  return UTF8_BOM.every((byte, index) => bytes[index] === byte) ? UTF8_BOM.length : 0;
}

export function isBinarySample(sample) {
  const bytes = sample.subarray(utf8BomBytes(sample), SAMPLE_LIMIT);
  let controls = 0;
  for (const byte of bytes) {
    if (byte === 0) return true;
    if ((byte < 0x20 && ![0x09, 0x0a, 0x0c, 0x0d].includes(byte)) || byte === 0x7f) {
      controls++;
    }
  }
  return controls > bytes.length * 0.1;
}

function utf8Confidence(bytes) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  try {
    decoder.decode(bytes, { stream: true });
  } catch {
    return null;
  }
  try {
    decoder.decode();
    return 'high';
  } catch {
    return 'low'; // Streaming validation accepted a partial final character.
  }
}

function isEucKrByte(byte) {
  return byte >= 0xa1 && byte <= 0xfe;
}

function detectKorean(bytes) {
  let eucRange = true;
  let partial = false;
  for (let offset = 0; offset < bytes.length; offset++) {
    const lead = bytes[offset];
    if (lead < 0x80) continue;
    if (lead < 0x81 || lead > 0xfe) return null;
    eucRange &&= isEucKrByte(lead);
    if (++offset === bytes.length) {
      partial = true;
      break;
    }
    const trail = bytes[offset];
    eucRange &&= isEucKrByte(trail);
  }
  // Without flushing, the decoder checks mapped pairs and holds a final lead.
  if (iconv.getDecoder('cp949').write(bytes).includes('\ufffd')) return null;
  return {
    encoding: eucRange ? 'euc-kr' : 'cp949',
    confidence: partial ? 'low' : eucRange ? 'medium' : 'high',
    ambiguous: eucRange,
  };
}

export function detectEncoding(sample) {
  const bytes = sample.subarray(0, SAMPLE_LIMIT);
  const bomBytes = utf8BomBytes(bytes);
  const binary = isBinarySample(bytes);
  const fallback = { encoding: 'utf8', confidence: 'low', bomBytes, binary, ambiguous: false };
  if (binary) return fallback;
  if (bomBytes) return { ...fallback, confidence: 'high' };

  const confidence = utf8Confidence(bytes);
  if (confidence) return { ...fallback, confidence };
  return { ...fallback, ...detectKorean(bytes) };
}

function createEucKrDecoder() {
  // iconv-lite aliases EUC-KR to CP949. Check the EUC-KR byte range before
  // decoding so an explicit EUC-KR selection rejects CP949 extensions.
  let pending = Buffer.alloc(0);
  return {
    write(buffer) {
      const bytes = pending.length ? Buffer.concat([pending, buffer]) : buffer;
      pending = Buffer.alloc(0);
      let text = '';
      for (let offset = 0; offset < bytes.length; offset++) {
        const lead = bytes[offset];
        if (lead < 0x80) {
          text += String.fromCharCode(lead);
          continue;
        }
        if (isEucKrByte(lead)) {
          if (offset + 1 === bytes.length) {
            pending = Buffer.from(bytes.subarray(offset));
            break;
          }
          if (isEucKrByte(bytes[offset + 1])) {
            const pair = iconv.decode(bytes.subarray(offset, offset + 2), 'euc-kr');
            text += pair.includes('\ufffd') ? '\ufffd' : pair;
            offset++;
            continue;
          }
        }
        text += '\ufffd';
      }
      return text;
    },
    end() {
      const tail = pending.length ? '\ufffd' : '';
      pending = Buffer.alloc(0);
      return tail;
    },
  };
}

export function createTextDecoder(encoding) {
  if (encoding === 'euc-kr') return createEucKrDecoder();
  const decoder = iconv.getDecoder(encoding);
  return {
    write: (buffer) => decoder.write(buffer),
    end: () => decoder.end() ?? '',
  };
}
