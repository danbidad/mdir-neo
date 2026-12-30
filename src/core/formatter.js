/**
 * Document Pretty-Printer for JSON, XML, and HTML with line/column error reporting.
 * Never mutates the original document on syntax error.
 */

const VOID_HTML_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

function offsetToLineCol(text, offset) {
  let line = 1;
  let col = 1;
  const limit = Math.max(0, Math.min(offset, text.length));
  for (let i = 0; i < limit; i++) {
    if (text[i] === '\n') { line++; col = 1; }
    else col++;
  }
  return { line, col };
}

export function formatJson(text) {
  try {
    const parsed = JSON.parse(text);
    return { ok: true, formatted: JSON.stringify(parsed, null, 2) + '\n' };
  } catch (err) {
    const msg = err.message || 'JSON 구문 오류';
    const posMatch = /position\s+(\d+)/i.exec(msg);
    const lineColMatch = /line\s+(\d+)\s+column\s+(\d+)/i.exec(msg);
    let line = 1;
    let col = 1;
    if (lineColMatch) {
      line = Number(lineColMatch[1]);
      col = Number(lineColMatch[2]);
    } else if (posMatch) {
      ({ line, col } = offsetToLineCol(text, Number(posMatch[1])));
    }
    return { ok: false, error: msg, line, col };
  }
}

export function formatMarkup(text, { isHtml = false } = {}) {
  const tokens = [];
  const regex = /(<!--[\s\S]*?-->)|(<!\[CDATA\[[\s\S]*?\]\]>)|(<\?[\s\S]*?\?>)|(<!DOCTYPE[^>]*>)|(<\/?[^>]+>)|([^<]+)/gi;
  let match;
  let pos = 0;
  while ((match = regex.exec(text)) !== null) {
    if (match.index !== pos) {
      const { line, col } = offsetToLineCol(text, pos);
      return { ok: false, error: '구문 분석 실패', line, col };
    }
    pos = regex.lastIndex;
    const raw = match[0];
    if (match[6] !== undefined) {
      const trimmed = raw.trim();
      if (trimmed) tokens.push({ kind: 'text', raw: trimmed, offset: match.index });
    } else if (match[5] !== undefined) {
      if (!raw.endsWith('>')) {
        const { line, col } = offsetToLineCol(text, match.index);
        return { ok: false, error: '닫히지 않은 태그', line, col };
      }
      const isClose = raw.startsWith('</');
      const isSelf = raw.endsWith('/>');
      const nameMatch = /^<\/?\s*([A-Za-z_][\w:.-]*)/.exec(raw);
      const tagName = nameMatch ? nameMatch[1] : '';
      if (!tagName) {
        const { line, col } = offsetToLineCol(text, match.index);
        return { ok: false, error: '잘못된 태그 이름', line, col };
      }
      const isVoid = isSelf || (isHtml && VOID_HTML_TAGS.has(tagName.toLowerCase()));
      tokens.push({
        kind: isClose ? 'close' : isVoid ? 'void' : 'open',
        tagName,
        raw: raw.replace(/\s+/g, ' '),
        offset: match.index,
      });
    } else {
      tokens.push({ kind: 'special', raw: raw.trim(), offset: match.index });
    }
  }

  const stack = [];
  const out = [];
  let indent = 0;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.kind === 'open') {
      // Inline leaf: <tag>text</tag> on one line
      const next = tokens[i + 1];
      const after = tokens[i + 2];
      if (next?.kind === 'text' && after?.kind === 'close' &&
          after.tagName.toLowerCase() === tok.tagName.toLowerCase()) {
        out.push('  '.repeat(indent) + tok.raw + next.raw + after.raw);
        i += 2;
        continue;
      }
      out.push('  '.repeat(indent) + tok.raw);
      stack.push(tok);
      indent++;
    } else if (tok.kind === 'close') {
      const expected = stack.pop();
      if (!expected || (!isHtml && expected.tagName !== tok.tagName) ||
          (isHtml && expected.tagName.toLowerCase() !== tok.tagName.toLowerCase())) {
        const { line, col } = offsetToLineCol(text, tok.offset);
        return {
          ok: false,
          error: `닫는 태그 불일치: </${tok.tagName}>${expected ? ` (예상: </${expected.tagName}>)` : ''}`,
          line,
          col,
        };
      }
      indent = Math.max(0, indent - 1);
      out.push('  '.repeat(indent) + tok.raw);
    } else {
      out.push('  '.repeat(indent) + tok.raw);
    }
  }

  if (!isHtml && stack.length > 0) {
    const unclosed = stack.at(-1);
    const { line, col } = offsetToLineCol(text, unclosed.offset);
    return { ok: false, error: `닫히지 않은 태그: <${unclosed.tagName}>`, line, col };
  }

  return { ok: true, formatted: out.join('\n') + '\n' };
}

export function formatDocument(text, lang) {
  if (lang === 'json') return formatJson(text);
  if (lang === 'xml') return formatMarkup(text, { isHtml: false });
  if (lang === 'html') return formatMarkup(text, { isHtml: true });
  return { ok: false, error: `포맷팅 미지원 형식: ${lang}`, line: 1, col: 1 };
}
