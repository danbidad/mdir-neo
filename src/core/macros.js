import path from 'node:path';

const defaultShell = platform => platform === 'win32' ? 'powershell' : 'posix';

function quoteKind(char, shell) {
  if (shell === 'powershell') {
    if (/['\u2018\u2019\u201a\u201b]/u.test(char)) return "'";
    if (/["\u201c\u201d\u201e]/u.test(char)) return '"';
  }
  if (char === '"' || (char === "'" && shell !== 'cmd')) return char;
  return '';
}

function scanMacros(template, shell) {
  const {value, literalRanges = []} = typeof template === 'string' ? {value: template} : template;
  const macro = /!\\!\.!|!\.!|!,|,!|!\\|!:|%[FASWDP0-9%]/iy;
  // Allow spaces within a cmd variable name, keeping a following standalone
  // macro separate when its opening percent is preceded by whitespace.
  const environment = /%[^\s%":=^&|<>]+(?:[ \t]+[^\s%":=^&|<>]+)*(?::[^%\r\n"]*)?%/y;
  const found = [];
  const nesting = [];
  let quote = '';
  let wordStart = 0;
  let firstMacro = 0;
  let multiline = false;

  function finishWord(end, nextStart = end + 1) {
    for (; firstMacro < found.length; firstMacro++) {
      const token = found[firstMacro];
      token.wordStart = wordStart;
      token.wordEnd = end;
      token.wholeWord = !token.quote && token.start === wordStart && token.end === end;
      token.quotedWord = Boolean(token.quote) && token.start === wordStart + 1 &&
        token.end === end - 1 && quoteKind(value[wordStart], shell) === token.quote &&
        quoteKind(value[token.end], shell) === token.quote && !quote;
    }
    wordStart = nextStart;
  }

  for (let index = 0; index < value.length;) {
    const char = value[index];
    const next = value[index + 1];
    if (shell === 'cmd' && char === '%') {
      environment.lastIndex = index;
      if (environment.test(value)) {
        index = environment.lastIndex;
        continue;
      }
    }

    macro.lastIndex = index;
    const match = macro.exec(value);
    if (match && !literalRanges.some(([start, end]) => start < macro.lastIndex && index < end)) {
      found.push({
        text: match[0].toUpperCase(), start: index, end: macro.lastIndex,
        quote, nested: multiline || nesting.length > 0,
      });
      index = macro.lastIndex;
      continue;
    }

    const kind = quoteKind(char, shell);
    const escaped = next !== undefined && (
      (shell === 'posix' && char === '\\' && (!quote || (quote === '"' && /["\\$`\n]/u.test(next)))) ||
      (shell === 'powershell' && (
        (char === '`' && quote !== "'") || (quote && kind === quote && quoteKind(next, shell) === quote)
      )) ||
      (shell === 'cmd' && char === '^' && !quote)
    );
    if (escaped) {
      // A continued line cannot provide a standalone argument boundary.
      if (next === '\r' || next === '\n') multiline = true;
      index += 2;
      if (next === '\r' && value[index] === '\n') index++;
      continue;
    }

    if ((!quote && shell === 'posix' && char === '<' && next === '<') ||
        (!quote && shell === 'powershell' && char === '@' && next && quoteKind(next, shell))) {
      multiline = true;
    }

    const group = nesting.at(-1);
    if (!quote && char === group?.close) {
      finishWord(index, group.wordStart);
      quote = nesting.pop().quote;
    } else if (shell !== 'cmd' && quote !== "'" && char === '$' &&
               (next === '(' || next === '{')) {
      nesting.push({close: next === '(' ? ')' : '}', quote, wordStart});
      finishWord(index + 2, index + 2);
      quote = '';
      index++;
    } else if (shell === 'posix' && quote !== "'" && char === '`') {
      nesting.push({close: char, quote, wordStart});
      finishWord(index + 1, index + 1);
      quote = '';
    } else if (!quote && (char === '(' || (char === '{' && (
      shell === 'powershell' || (shell === 'posix' && index === wordStart)
    )))) {
      nesting.push({close: char === '(' ? ')' : '}', quote, wordStart});
      finishWord(index + 1, index + 1);
    } else if (kind && (!quote || kind === quote)) {
      quote = quote ? '' : kind;
    } else if (!quote && (/[ \t\r\n|&<>]/u.test(char) || (char === ';' && shell !== 'cmd'))) {
      finishWord(index);
    }
    index++;
  }
  finishWord(value.length);
  return {value, found};
}

export function quoteForShell(value, shell = 'posix', {force = false} = {}) {
  value = String(value);
  if (value.includes('\0')) throw new Error('명령 인수에 NUL 문자를 사용할 수 없습니다.');
  if (shell === 'posix' || shell === 'powershell') {
    if (!force && /^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value;
    const escaped = shell === 'posix'
      ? value.replaceAll("'", "'\\''")
      : value.replace(/['\u2018\u2019\u201a\u201b]/gu, '$&$&');
    return "'" + escaped + "'";
  }
  if (shell === 'cmd') {
    // cmd still expands percent variables with delayed expansion disabled.
    if (/[%!"\r\n]/.test(value)) {
      throw new Error('cmd 명령 인수에 %, !, 큰따옴표 또는 줄바꿈을 사용할 수 없습니다.');
    }
    if (!force && /^[A-Za-z0-9_./:@+=,-]+$/.test(value)) return value;
    return `"${value.replace(/(\\+)$/g, '$1$1')}"`;
  }
  throw new Error(`Unknown shell: ${shell}`);
}

function getDirectives(found) {
  return {
    needsDirectoryPicker: found.some(({text}) => text === '%D'),
    promptBeforeRun: found.some(({text}) => text === '%P'),
    pauseAfterRun: found.some(({text}) => text === '%%'),
  };
}

export function detectMacroDirectives(template, {platform = process.platform, shell = defaultShell(platform)} = {}) {
  return getDirectives(scanMacros(template, shell).found);
}

function validateMacro(token) {
  const {text, nested, wholeWord, quotedWord} = token;
  if (nested || (!wholeWord && !quotedWord)) {
    throw new Error(`${text} 매크로는 복합·중첩 구문에서 사용할 수 없습니다. 독립된 인수로 입력하세요.`);
  }
  if (quotedWord && ['%S', '%P', '%%'].includes(text)) {
    throw new Error(`${text} 매크로는 따옴표로 감쌀 수 없습니다.`);
  }
}

export function expandMacros(template, context) {
  const {
    cwd, entry, selectedEntries = [], workDir, qcd = [], pickedDir,
    platform = process.platform, shell = defaultShell(platform), quote = true,
  } = context;
  const {value: source, found} = scanMacros(template, shell);
  const p = platform === 'win32' ? path.win32 : path.posix;
  const name = entry?.name ?? '';
  const ext = p.extname(name);
  const directives = getDirectives(found);
  const result = {
    command: '', ...directives, needsDirectoryPicker: directives.needsDirectoryPicker && pickedDir == null,
    warnings: [],
  };
  let offset = 0;
  for (const token of found) {
    validateMacro(token);
    const {text, quotedWord} = token;
    const force = quote && quotedWord;
    const start = force ? token.wordStart : token.start;
    const end = force ? token.wordEnd : token.end;
    const format = value => quote && (value !== '' || force) ? quoteForShell(value, shell, {force}) : value;
    let value = '';
    switch (text) {
      case '!\\!.!': value = name ? p.join(cwd, name) : ''; break;
      case '!.!':
      case '%F': value = name; break;
      case '!,': value = ext ? name.slice(0, -ext.length) : name; break;
      case ',!': value = ext.slice(1); break;
      case '!\\': value = cwd.endsWith(p.sep) ? cwd : cwd + p.sep; break;
      case '!:': {
        const root = p.parse(cwd).root;
        value = platform === 'win32' && /^[a-z]:/i.test(root) ? root.slice(0, 2) : root;
        break;
      }
      case '%A': {
        const base = p.basename(cwd) || p.parse(cwd).root;
        const extension = p.extname(base);
        value = extension ? base.slice(0, -extension.length) : base;
        break;
      }
      case '%S': {
        const items = selectedEntries.length ? selectedEntries : entry ? [entry] : [];
        result.command += source.slice(offset, start) + items.map(item => format(item.name)).join(' ');
        offset = end;
        continue;
      }
      case '%W':
        value = workDir ?? '';
        if (!workDir) result.warnings.push('Work directory is not set');
        break;
      case '%D': value = pickedDir ?? ''; break;
      default:
        if (/^%[0-9]$/.test(text)) value = qcd[text[1] === '0' ? 9 : Number(text[1]) - 1]?.path ?? '';
    }
    result.command += source.slice(offset, start) + format(value);
    offset = end;
  }
  result.command += source.slice(offset);
  return result;
}
