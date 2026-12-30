const escapeRegex = /[.*+?^${}()|[\]\\]/g;

/** Compiles semicolon-delimited DOS file specs into a filename predicate. */
export function compileFileSpec(spec = '', {caseSensitive = process.platform !== 'win32', dos = true} = {}) {
  const patterns = spec.split(';').map(pattern => pattern.trim()).filter(Boolean);
  if (!patterns.length) return () => true;

  const expressions = patterns.map(pattern => {
    if (dos) {
      if (pattern.startsWith('.') && pattern.length > 1) pattern = '*' + pattern;
      if (!/[.*?]/.test(pattern)) pattern += '*';
      if (pattern.endsWith('*.*')) pattern = pattern.slice(0, -2);
    }
    return [...pattern.replace(/\*+/g, '*')].map(character => {
      if (character === '*') return '[\\s\\S]*';
      if (character === '?') return '[\\s\\S]';
      return character.replace(escapeRegex, '\\$&');
    }).join('');
  });

  const expression = new RegExp('^(?:' + expressions.join('|') + ')(?![\\s\\S])', caseSensitive ? 'u' : 'iu');
  return name => expression.test(name);
}

/** @param {readonly import('../vfs/types.js').VfsEntry[]} entries */
export function filterEntries(entries, {spec = '', showHidden = false, executablesOnly = false, caseSensitive} = {}) {
  const matches = compileFileSpec(spec, {caseSensitive});
  return entries.filter(entry => {
    if (['drive', 'exit', 'parent', 'bookmark'].includes(entry.kind)) return true;
    if (entry.isHidden && !showHidden) return false;
    if (entry.kind === 'directory') return true;
    return (!executablesOnly || entry.isExecutable) && matches(entry.name);
  });
}

/** Starts strictly after afterIndex, wraps once, and returns -1 for no match. */
export function findNextMatch(entries, query, afterIndex = -1, {mode = 'prefix', caseSensitive = false} = {}) {
  if (!query || !entries.length) return -1;

  const normalize = value => {
    const normalized = value.normalize('NFC');
    return caseSensitive ? normalized : normalized.toLowerCase();
  };
  const needle = normalize(query);
  const substring = mode === 'substring' || mode === 'contains';
  for (let offset = 1; offset <= entries.length; offset++) {
    const index = (afterIndex + offset) % entries.length;
    const entry = entries[index];
    if (['drive', 'exit', 'parent', 'bookmark'].includes(entry.kind)) continue;
    const name = normalize(entry.name);
    if (substring ? name.includes(needle) : name.startsWith(needle)) return index;
  }
  return -1;
}

/** Starts strictly before beforeIndex, wraps once backwards, and returns -1 for no match. */
export function findPrevMatch(entries, query, beforeIndex = 0, {mode = 'prefix', caseSensitive = false} = {}) {
  if (!query || !entries.length) return -1;

  const normalize = value => {
    const normalized = value.normalize('NFC');
    return caseSensitive ? normalized : normalized.toLowerCase();
  };
  const needle = normalize(query);
  const substring = mode === 'substring' || mode === 'contains';
  const start = beforeIndex < 0 ? 0 : beforeIndex;
  for (let offset = 1; offset <= entries.length; offset++) {
    const index = (start - offset + entries.length) % entries.length;
    const entry = entries[index];
    if (['drive', 'exit', 'parent', 'bookmark'].includes(entry.kind)) continue;
    const name = normalize(entry.name);
    if (substring ? name.includes(needle) : name.startsWith(needle)) return index;
  }
  return -1;
}
