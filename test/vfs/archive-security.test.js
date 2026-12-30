import assert from 'node:assert/strict';
import fs, {mkdir, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {text} from 'node:stream/consumers';
import test from 'node:test';
import {gzipSync} from 'node:zlib';
import {extractArchive} from '../../src/vfs/archive-extract.js';
import {
  createArchiveValidationState, resolveExtractionTarget, validateArchiveMember,
} from '../../src/vfs/archive-policy.js';
import {rewriteArchive} from '../../src/vfs/archive-rewrite.js';
import {ArchiveVfs} from '../../src/vfs/archive-vfs.js';
import {LocalVfs} from '../../src/vfs/local-vfs.js';
import {VfsRegistry} from '../../src/vfs/registry.js';
import {localLocation} from '../../src/vfs/uri.js';
import {tarEnd, tarRecord} from '../helpers/archive-tar-fixtures.js';
import {makeZip} from '../helpers/archive-zip-fixtures.js';

async function fixture(t, limits) {
  const root = await mkdtemp(join(tmpdir(), 'mdir-p5-security-'));
  const cache = join(root, 'cache');
  const local = new LocalVfs();
  const registry = new VfsRegistry().register(local);
  const archives = new ArchiveVfs(registry, {tempRoot: cache, limits});
  registry.register(archives);
  t.after(async () => {
    try {
      assert.deepEqual(await archives.close(), {cleanupErrors: []});
      assert.deepEqual(await readdir(cache), []);
      assert.ok((await readdir(root)).every(name => !name.startsWith('.mdir-')));
    } finally {
      await rm(root, {recursive: true, force: true});
    }
  });
  await mkdir(cache);
  const location = name => localLocation(join(root, name));
  return {
    local, registry, archives, location,
    async file(name, bytes) {
      const file = location(name);
      await writeFile(file.path, bytes);
      return file;
    },
  };
}

const entry = (path, fields = {}) => ({path, kind: 'file', size: 0, ordinal: 0, mtimeMs: 0, ...fields});

test('ordinary member paths resolve under Windows and POSIX roots', () => {
  assert.equal(resolveExtractionTarget('C:\\output', './docs/report.txt', {platform: 'win32'}),
    'C:\\output\\docs\\report.txt');
  assert.equal(resolveExtractionTarget('/output', './docs/report.txt', {platform: 'linux'}),
    '/output/docs/report.txt');
});

test('member policy rejects unsupported types without registering them', () => {
  const state = createArchiveValidationState();
  for (const fields of [
    {kind: 'symlink'}, {kind: 'hardlink'}, {kind: 'character-device'}, {kind: 'block-device'},
    {mode: 0o120777}, {mode: 0o020600}, {mode: 0o060600},
  ]) {
    assert.throws(() => validateArchiveMember(entry('sample', fields), {}, state), {code: 'ENOTSUP'});
  }
  assert.equal(state.entryCount, 0);
  assert.equal(validateArchiveMember(entry('sample'), {}, state).path, '/sample');
});

test('normalized names collide without consuming the second entry quota', () => {
  const state = createArchiveValidationState({normalization: 'NFC', caseSensitive: false});
  const limits = {maxEntries: 2, maxTotalBytes: 4};
  validateArchiveMember(entry('Résumé.txt', {size: 2}), limits, state);
  assert.throws(() => validateArchiveMember(entry('re\u0301sume\u0301.txt', {size: 2}), limits, state),
    {code: 'EEXIST'});
  validateArchiveMember(entry('notes.txt', {size: 2}), limits, state);
  assert.deepEqual([state.entryCount, state.totalBytes], [2, 4]);
});

for (const [label, limits, code] of [
  ['member count', {maxEntries: 1}, 'EFBIG'],
  ['path depth', {maxDepth: 1}, 'ENAMETOOLONG'],
  ['member size', {maxEntryBytes: 64}, 'EFBIG'],
  ['total size', {maxTotalBytes: 500}, 'EFBIG'],
  ['compression ratio', {maxCompressionRatio: 2, compressionRatioMinBytes: 32}, 'EFBIG'],
]) {
  test(`mount enforces a reduced ${label} limit on a small ZIP`, async t => {
    const {archives, file} = await fixture(t, limits);
    const source = await file('notes.zip', await makeZip([
      {path: 'docs/drafts/report.txt', data: Buffer.alloc(400, 65)},
      {path: 'readme.txt', data: Buffer.alloc(150, 66)},
    ]));
    await assert.rejects(archives.mount(source), {code});
  });
}

test('CRC mismatch preserves the previous destination and cleans temporary files', async t => {
  const {registry, archives, location, file} = await fixture(t);
  const payload = Buffer.from('ordinary report contents');
  const bytes = await makeZip([{path: 'report.txt', data: payload, compress: false}]);
  const offset = bytes.indexOf(payload);
  assert.ok(offset >= 0);
  bytes[offset] ^= 1;
  const source = await file('report.zip', bytes);
  const destination = location('output');
  await mkdir(destination.path);
  const previous = await file('output/report.txt', 'previous report');
  const neighbor = await file('untouched.txt', 'outside destination');
  const {root} = await archives.mount(source);
  const result = await extractArchive(registry, {
    items: [{source: archives.join(root, 'report.txt')}],
    destination,
    onConflict: () => ({resolution: 'overwrite'}),
  });
  assert.equal(result.status, 'failed');
  assert.deepEqual(result.failed.map(({error}) => error.code), ['EBADMSG']);
  assert.deepEqual(await readdir(destination.path), ['report.txt']);
  assert.equal(await readFile(previous.path, 'utf8'), 'previous report');
  assert.equal(await readFile(neighbor.path, 'utf8'), 'outside destination');
});

test('destination guard refuses a directory reported as a link before opening a writer', async t => {
  const {local, registry, archives, location, file} = await fixture(t);
  const source = await file('report.zip', await makeZip([{path: 'report.txt', data: Buffer.from('report')}]));
  const destination = location('output');
  await mkdir(destination.path);
  const neighbor = await file('untouched.txt', 'outside destination');
  const {root} = await archives.mount(source);
  const writer = t.mock.method(local, 'openWriteStream');
  const lstat = fs.lstat;
  const simulated = t.mock.method(fs, 'lstat', async (path, options) => {
    const info = await lstat(path, options);
    if (path === destination.path && options?.bigint) info.isSymbolicLink = () => true;
    return info;
  });
  syncBuiltinESMExports();
  let result;
  try {
    result = await extractArchive(registry, {
      operation: 'archive-extract', archive: root, items: [{source: archives.join(root, 'report.txt')}],
      destination,
    });
  } finally {
    simulated.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(result.status, 'failed');
  assert.deepEqual(result.failed.map(({error}) => error.code), ['ELOOP']);
  assert.equal(writer.mock.callCount(), 0);
  assert.deepEqual(await readdir(destination.path), []);
  assert.equal(await readFile(neighbor.path, 'utf8'), 'outside destination');
});

test('an interrupted gzip stream is rejected and leaves no cache entries', async t => {
  const {archives, file, location} = await fixture(t);
  const bytes = gzipSync(Buffer.concat([tarRecord('report.txt', {data: 'normal contents'}), tarEnd]));
  const source = await file('report.tar.gz', bytes.subarray(0, -4));
  await assert.rejects(archives.mount(source), {code: 'EBADMSG'});
  assert.deepEqual(await readdir(location('cache').path), []);
});

test('a short archive read against provider-reported size discards cached members', async t => {
  const {local, archives, file, location} = await fixture(t);
  const source = await file('report.tar', Buffer.concat([tarRecord('report.txt', {data: 'report'}), tarEnd]));
  const stat = local.stat.bind(local);
  const advertised = t.mock.method(local, 'stat', async (target, options) => {
    const info = await stat(target, options);
    return target.path === source.path ? {...info, size: info.size + 1} : info;
  });
  await assert.rejects(archives.mount(source), {code: 'ESTALE'});
  assert.deepEqual(await readdir(location('cache').path), []);
  advertised.mock.restore();

  const {root} = await archives.mount(source);
  assert.equal(await text(await archives.openReadStream(archives.join(root, 'report.txt'))), 'report');
});

for (const variant of ['source changes', 'publish fails', 'cancel transfer', 'delete fails']) {
  test(`move with failure injection: ${variant}`, async t => {
    const {local, registry, archives, file, location} = await fixture(t);
    const before = await makeZip([{path: 'existing.txt', data: Buffer.from('existing')}]);
    const archive = await file('report.zip', before);
    const input = await file('report.txt', 'report');
    const controller = new AbortController();
    const code = variant === 'source changes' ? 'ESTALE' : 'EIO';
    const failure = new Error('injected I/O error');
    failure.code = code;
    if (variant === 'source changes') {
      const open = local.openReadStream.bind(local);
      t.mock.method(local, 'openReadStream', async (target, options) => {
        if (target.path === input.path) await writeFile(input.path, 'updated report');
        return open(target, options);
      });
    }
    const publish = t.mock.method(local, 'publishFile', variant === 'publish fails'
      ? async () => { throw failure; }
      : local.publishFile);
    const remove = local.remove.bind(local);
    const deletions = [];
    t.mock.method(local, 'remove', (target, options) => {
      if (target.path === input.path) {
        deletions.push(target.path);
        if (variant === 'delete fails') throw failure;
      }
      return remove(target, options);
    });
    const confirm = t.mock.fn(() => true);
    const result = await rewriteArchive(registry, {
      operation: 'archive-move', archive, items: [{source: input}], signal: controller.signal,
      onConfirm: confirm,
      onProgress: ({phase}) => {
        if (variant === 'cancel transfer' && phase === 'transfer') controller.abort();
      },
    });

    const deleteFailed = variant === 'delete fails';
    assert.equal(result.published, deleteFailed);
    assert.equal(publish.mock.callCount(), Number(deleteFailed || variant === 'publish fails'));
    assert.equal(confirm.mock.callCount(), Number(deleteFailed));
    assert.deepEqual(deletions, deleteFailed ? [input.path] : []);
    assert.equal(await readFile(input.path, 'utf8'), variant === 'source changes' ? 'updated report' : 'report');
    if (deleteFailed) {
      assert.equal(result.status, 'partial');
      assert.deepEqual(result.sourceCleanupFailed.map(({error}) => error.code), ['EIO']);
      const {root} = await archives.mount(archive);
      assert.equal(await text(await archives.openReadStream(archives.join(root, 'report.txt'))), 'report');
      assert.equal(await text(await archives.openReadStream(archives.join(root, 'existing.txt'))), 'existing');
    } else {
      assert.equal(result.status, variant === 'cancel transfer' ? 'cancelled' : 'failed');
      if (variant !== 'cancel transfer') assert.deepEqual(result.failed.map(({error}) => error.code), [code]);
      assert.deepEqual(await readFile(archive.path), before);
    }
    assert.deepEqual((await readdir(location('.').path)).sort(), ['cache', 'report.txt', 'report.zip']);
  });
}
