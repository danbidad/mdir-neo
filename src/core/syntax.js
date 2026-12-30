import path from 'node:path';

const EXT_TO_LANG = Object.freeze({
  '.json': 'json',
  '.jsonc': 'json',
  '.xml': 'xml',
  '.svg': 'xml',
  '.xhtml': 'xml',
  '.html': 'html',
  '.htm': 'html',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.ini': 'ini',
  '.cfg': 'ini',
  '.conf': 'ini',
  '.toml': 'toml',
  '.js': 'js',
  '.mjs': 'js',
  '.cjs': 'js',
  '.jsx': 'js',
  '.ts': 'ts',
  '.tsx': 'ts',
  '.sh': 'sh',
  '.bash': 'sh',
  '.zsh': 'sh',
  '.ps1': 'sh',
  '.md': 'md',
  '.markdown': 'md',
  '.log': 'log',
});

export function detectLanguage(filename = '') {
  const ext = path.extname(String(filename)).toLowerCase();
  return EXT_TO_LANG[ext] ?? 'plain';
}

const JS_KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default',
  'delete', 'do', 'else', 'export', 'extends', 'false', 'finally', 'for', 'from',
  'function', 'if', 'import', 'in', 'instanceof', 'interface', 'let', 'new', 'null',
  'of', 'return', 'static', 'super', 'switch', 'this', 'throw', 'true', 'try',
  'type', 'typeof', 'undefined', 'var', 'void', 'while', 'yield',
]);

const SH_KEYWORDS = new Set([
  'if', 'then', 'else', 'elif', 'fi', 'for', 'in', 'do', 'done', 'while', 'case',
  'esac', 'function', 'return', 'export', 'local', 'echo', 'exit', 'set', 'unset',
]);

/**
 * Tokenize one line into ANSI 16-color theme token spans:
 * Array<{ text: string, colorKey: string }>
 */
export function tokenizeLine(line, lang = 'plain') {
  if (!line) return [];
  if (lang === 'plain') return [{ text: line, colorKey: 'viewerFg' }];

  if (lang === 'log') {
    if (/\b(ERROR|FATAL|CRITICAL|FAIL|Exception)\b/i.test(line)) {
      return [{ text: line, colorKey: 'syntaxError' }];
    }
    if (/\b(WARN|WARNING)\b/i.test(line)) {
      return [{ text: line, colorKey: 'syntaxAttr' }];
    }
    if (/\b(DEBUG|TRACE)\b/i.test(line)) {
      return [{ text: line, colorKey: 'syntaxComment' }];
    }
    return [{ text: line, colorKey: 'viewerFg' }];
  }

  if (lang === 'md') {
    if (/^\s*#{1,6}\s/.test(line)) return [{ text: line, colorKey: 'syntaxKeyword' }];
    if (/^\s*```/.test(line)) return [{ text: line, colorKey: 'syntaxComment' }];
    if (/^\s*[-*+]\s/.test(line)) return [{ text: line, colorKey: 'syntaxAttr' }];
    return [{ text: line, colorKey: 'viewerFg' }];
  }

  if (lang === 'xml' || lang === 'html') {
    const tokens = [];
    const regex = /(<!--.*?-->)|(<\/?[\w:-]+)|(\/?>)|([\w:-]+)(=)("[^"]*"|'[^']*')/g;
    let last = 0;
    let m;
    while ((m = regex.exec(line)) !== null) {
      if (m.index > last) tokens.push({ text: line.slice(last, m.index), colorKey: 'viewerFg' });
      if (m[1]) tokens.push({ text: m[1], colorKey: 'syntaxComment' });
      else if (m[2]) tokens.push({ text: m[2], colorKey: 'syntaxTag' });
      else if (m[3]) tokens.push({ text: m[3], colorKey: 'syntaxTag' });
      else if (m[4]) {
        tokens.push({ text: m[4], colorKey: 'syntaxAttr' });
        tokens.push({ text: m[5], colorKey: 'syntaxPunct' });
        tokens.push({ text: m[6], colorKey: 'syntaxString' });
      }
      last = regex.lastIndex;
    }
    if (last < line.length) tokens.push({ text: line.slice(last), colorKey: 'viewerFg' });
    return tokens;
  }

  if (lang === 'yaml' || lang === 'ini' || lang === 'toml') {
    if (/^\s*[#;]/.test(line)) return [{ text: line, colorKey: 'syntaxComment' }];
    if (/^\s*\[[^\]]+\]\s*$/.test(line)) return [{ text: line, colorKey: 'syntaxTag' }];
    const kv = /^(\s*[\w.-]+\s*)([:=])(.*)$/.exec(line);
    if (kv) {
      return [
        { text: kv[1], colorKey: 'syntaxKeyword' },
        { text: kv[2], colorKey: 'syntaxPunct' },
        { text: kv[3], colorKey: /^\s*["']/.test(kv[3]) ? 'syntaxString' : /^\s*-?\d/.test(kv[3]) ? 'syntaxNumber' : 'viewerFg' },
      ];
    }
    return [{ text: line, colorKey: 'viewerFg' }];
  }

  if (lang === 'json') {
    const tokens = [];
    const regex = /("(?:\\.|[^"\\])*")(\s*:)?|(\b(?:true|false|null)\b)|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
    let last = 0;
    let m;
    while ((m = regex.exec(line)) !== null) {
      if (m.index > last) tokens.push({ text: line.slice(last, m.index), colorKey: 'viewerFg' });
      if (m[1]) {
        tokens.push({ text: m[1], colorKey: m[2] ? 'syntaxKeyword' : 'syntaxString' });
        if (m[2]) tokens.push({ text: m[2], colorKey: 'syntaxPunct' });
      } else if (m[3]) {
        tokens.push({ text: m[3], colorKey: 'syntaxAttr' });
      } else if (m[4]) {
        tokens.push({ text: m[4], colorKey: 'syntaxNumber' });
      }
      last = regex.lastIndex;
    }
    if (last < line.length) tokens.push({ text: line.slice(last), colorKey: 'viewerFg' });
    return tokens;
  }

  // js / ts / sh
  const keywords = lang === 'sh' ? SH_KEYWORDS : JS_KEYWORDS;
  const tokens = [];
  const regex = lang === 'sh'
    ? /(#.*$)|("(?:\\.|[^"\\])*"|'[^']*')|(\$\{?[\w@*#?]+\}?)|(\b[A-Za-z_][\w-]*\b)|(\b\d+\b)/g
    : /(\/\/.*$|\/\*.*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\b[A-Za-z_$][\w$]*\b)|(\b\d+(?:\.\d+)?\b)/g;
  let last = 0;
  let m;
  while ((m = regex.exec(line)) !== null) {
    if (m.index > last) tokens.push({ text: line.slice(last, m.index), colorKey: 'viewerFg' });
    if (m[1]) tokens.push({ text: m[1], colorKey: 'syntaxComment' });
    else if (m[2]) tokens.push({ text: m[2], colorKey: 'syntaxString' });
    else if (lang === 'sh' && m[3]) tokens.push({ text: m[3], colorKey: 'syntaxAttr' });
    else {
      const word = lang === 'sh' ? m[4] : m[3];
      const num = lang === 'sh' ? m[5] : m[4];
      if (word) tokens.push({ text: word, colorKey: keywords.has(word) ? 'syntaxKeyword' : 'viewerFg' });
      else if (num) tokens.push({ text: num, colorKey: 'syntaxNumber' });
    }
    last = regex.lastIndex;
  }
  if (last < line.length) tokens.push({ text: line.slice(last), colorKey: 'viewerFg' });
  return tokens;
}
