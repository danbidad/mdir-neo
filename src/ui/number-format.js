/**
 * Pure formatting helpers for byte sizes and grouped integers (zero ink/react).
 */

export function numberGroups(value) {
  const raw = String(value);
  if (!/^-?\d+$/.test(raw)) return [{ text: raw, fromRight: null }];
  const sign = raw.startsWith('-') ? '-' : '';
  const digits = sign ? raw.slice(1) : raw;
  const groups = [];
  if (sign) groups.push({ text: sign, fromRight: null });
  const head = digits.length % 3 || 3;
  for (let start = 0; start < digits.length; start += start === 0 ? head : 3) {
    const end = start === 0 ? head : start + 3;
    const fromRight = (digits.length - end) / 3;
    groups.push({ text: digits.slice(start, end), fromRight });
  }
  return groups;
}

export function formatInteger(value) {
  if (value == null || !Number.isFinite(Number(value))) return '—';
  return numberGroups(Math.trunc(Number(value))).map(g => g.text).join(',');
}

export function formatByteSize(bytes) {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let val = bytes / 1024;
  let u = 0;
  while (val >= 1024 && u < units.length - 1) {
    val /= 1024;
    u++;
  }
  const fixed = val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2);
  return `${fixed} ${units[u]}`;
}
