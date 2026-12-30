import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export async function loadJson(file, defaults = {}) {
  try { return { value: JSON.parse(await readFile(file, 'utf8')), warning: null }; }
  catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    return { value: structuredClone(defaults), warning: { code: error.code === 'ENOENT' ? 'missing' : 'invalid_json', message: error.message } };
  }
}
export async function saveJson(file, value, { pretty = true } = {}) {
  const data = pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value);
  if (data === undefined) throw new TypeError('Value is not JSON serializable');
  await mkdir(path.dirname(file), { recursive: true });
  const temp = path.join(path.dirname(file), '.' + path.basename(file) + '.' + randomUUID() + '.tmp');
  try { await writeFile(temp, data + '\n', { flag: 'wx', mode: 0o600 }); await rename(temp, file); }
  finally { await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}
