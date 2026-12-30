import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {gzipSync} from 'node:zlib';
import test from 'node:test';
import {planArchiveOperation, snapshotArchiveSelection} from '../../src/core/archive-operations.js';
import {createFileOperations} from '../../src/core/file-operations.js';
import {extractArchive} from '../../src/vfs/archive-extract.js';
import {writeTar} from '../../src/vfs/archive-tar.js';
import {ArchiveVfs} from '../../src/vfs/archive-vfs.js';
import {LocalVfs} from '../../src/vfs/local-vfs.js';
import {VfsRegistry} from '../../src/vfs/registry.js';
import {localLocation} from '../../src/vfs/uri.js';
import {tarOutput, writeEntry} from '../helpers/archive-tar-fixtures.js';
import {makeZip} from '../helpers/archive-zip-fixtures.js';

async function buildTarBytes(entries, format = 'tar') {
  const {output, bytes} = tarOutput();
  await writeTar(entries, output, {format});
  return bytes();
}

async function setup(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'mdir-extract-test-'));
  const cacheRoot = path.join(root, 'cache');
  await fs.mkdir(cacheRoot);
  const local = new LocalVfs();
  const registry = new VfsRegistry().register(local);
  const archives = new ArchiveVfs(registry, {tempRoot: cacheRoot});
  registry.register(archives);

  t.after(async () => {
    try {
      assert.deepEqual(await archives.close(), {cleanupErrors: []});
      assert.deepEqual(await fs.readdir(cacheRoot), []);
    } finally {
      await fs.rm(root, {recursive: true, force: true});
    }
  });

  const loc = (...parts) => localLocation(path.join(root, ...parts));
  const writeFileAt = async (rel, data) => {
    const target = loc(rel);
    await fs.mkdir(path.dirname(target.path), {recursive: true});
    await fs.writeFile(target.path, data);
    return target;
  };
  const noTempFiles = async dir => {
    const entries = await fs.readdir(dir, {withFileTypes: true});
    for (const entry of entries) {
      assert.ok(!entry.name.startsWith('.mdir-'), `Unexpected temp file: ${entry.name}`);
      if (entry.isDirectory()) await noTempFiles(path.join(dir, entry.name));
    }
  };

  return {root, cacheRoot, local, registry, archives, loc, writeFileAt, noTempFiles};
}

test('extracts zip, tar, tar.gz and tgz archives with exact byte fidelity', async t => {
  const {registry, loc, writeFileAt, noTempFiles} = await setup(t);
  const binary = Buffer.from([0x00, 0x01, 0x7f, 0x80, 0xff, 0x10, 0x20]);
  const utf8 = Buffer.from('한글 내용과 이모지 🚀\nline 2', 'utf8');

  const zipBytes = await makeZip([
    {path: 'docs/한글.txt', data: utf8},
    {path: 'bin/data.bin', data: binary},
    {path: 'empty/', directory: true},
  ]);
  const tarEntries = [
    writeEntry('/docs/한글.txt', utf8),
    writeEntry('/bin/data.bin', binary),
    writeEntry('/empty'),
  ];
  const tarBytes = await buildTarBytes(tarEntries, 'tar');
  const tarGzBytes = await buildTarBytes(tarEntries, 'tar.gz');

  const cases = [
    ['sample.zip', zipBytes],
    ['sample.tar', tarBytes],
    ['sample.tar.gz', tarGzBytes],
    ['sample.tgz', tarGzBytes],
  ];

  for (const [name, data] of cases) {
    await t.test(name, async () => {
      const archiveLoc = await writeFileAt(path.join('src', name), data);
      const dest = loc('out', name.replace(/\./g, '_'));
      const result = await extractArchive(registry, {
        operation: 'archive-extract',
        items: [{source: archiveLoc}],
        destination: dest,
      });
      assert.equal(result.status, 'completed');
      assert.equal(result.completed.length, 1);
      assert.equal(result.completed[0].source.path, archiveLoc.path);
      assert.deepEqual(result.skipped, []);
      assert.deepEqual(result.failed, []);
      assert.deepEqual(result.remaining, []);
      assert.equal(result.bytesWritten, utf8.length + binary.length);
      assert.deepEqual(result.cleanupErrors, []);
      assert.equal(result.published, false);
      assert.deepEqual(result.sourceCleanupFailed, []);
      assert.deepEqual(await fs.readFile(path.join(dest.path, 'docs', '한글.txt')), utf8);
      assert.deepEqual(await fs.readFile(path.join(dest.path, 'bin', 'data.bin')), binary);
      assert.ok((await fs.lstat(path.join(dest.path, 'empty'))).isDirectory());
      await noTempFiles(dest.path);
    });
  }
});

test('multi-archive sequential extraction supports mixed formats and isolates failures', async t => {
  const {registry, loc, writeFileAt, noTempFiles} = await setup(t);
  const zipLoc = await writeFileAt('multi/one.zip', await makeZip([{path: 'from-zip.txt', data: Buffer.from('zip')}]));
  const badLoc = await writeFileAt('multi/broken.zip', Buffer.from('not a valid zip file'));
  const tgzLoc = await writeFileAt('multi/two.tgz', await buildTarBytes([writeEntry('/from-tgz.txt', 'tgz')], 'tar.gz'));
  const dest = loc('multi-out');

  const result = await extractArchive(registry, {
    operation: 'archive-extract',
    items: [{source: zipLoc}, {source: badLoc}, {source: tgzLoc}],
    destination: dest,
  });

  assert.equal(result.status, 'partial');
  assert.deepEqual(result.completed.map(item => item.source.path), [zipLoc.path, tgzLoc.path]);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].item.source.path, badLoc.path);
  assert.equal(result.failed[0].error.code, 'EBADMSG');
  assert.equal(await fs.readFile(path.join(dest.path, 'from-zip.txt'), 'utf8'), 'zip');
  assert.equal(await fs.readFile(path.join(dest.path, 'from-tgz.txt'), 'utf8'), 'tgz');
  await noTempFiles(dest.path);
});

test('mounted tree mode, flat mode, and all:true extraction preserve intended paths and exclude exit', async t => {
  const {archives, registry, loc, writeFileAt} = await setup(t);
  const archiveLoc = await writeFileAt('nested/sample.zip', await makeZip([
    {path: 'docs/sub/a.txt', data: Buffer.from('alpha')},
    {path: 'docs/b.txt', data: Buffer.from('beta')},
    {path: 'other/c.txt', data: Buffer.from('gamma')},
  ]));
  const mount = await archives.mount(archiveLoc, {parentLocation: loc('nested')});

  // Tree mode inside /docs: preserves path relative to /docs
  const treeDest = loc('tree-out');
  const treeResult = await extractArchive(registry, {
    operation: 'archive-extract',
    archive: mount.root,
    internalPath: '/docs',
    items: [
      {source: {...mount.root, path: '/docs/sub'}},
      {source: {...mount.root, path: '/docs/b.txt'}},
      {source: {...mount.root, path: '/exit'}, entry: {path: '/exit', name: '<EXIT>', kind: 'exit'}},
    ],
    destination: treeDest,
  });
  assert.equal(treeResult.status, 'completed');
  assert.deepEqual(treeResult.completed.map(i => i.source.path), ['/docs/sub', '/docs/b.txt']);
  assert.equal(await fs.readFile(path.join(treeDest.path, 'sub', 'a.txt'), 'utf8'), 'alpha');
  assert.equal(await fs.readFile(path.join(treeDest.path, 'b.txt'), 'utf8'), 'beta');
  await assert.rejects(fs.lstat(path.join(treeDest.path, 'other')), {code: 'ENOENT'});

  // Flat mode partial extraction: preserves archive-root relative path
  const flatDest = loc('flat-out');
  const flatResult = await extractArchive(registry, {
    operation: 'archive-extract',
    archive: mount.root,
    internalPath: '/docs',
    flat: true,
    items: [{source: {...mount.root, path: '/docs/sub/a.txt'}}],
    destination: flatDest,
  });
  assert.equal(flatResult.status, 'completed');
  assert.equal(await fs.readFile(path.join(flatDest.path, 'docs', 'sub', 'a.txt'), 'utf8'), 'alpha');

  // all: true extracts virtual root children even when invoked from nested internalPath
  const allDest = loc('all-out');
  const allResult = await extractArchive(registry, {
    operation: 'archive-extract',
    archive: mount.root,
    internalPath: '/docs',
    all: true,
    items: [{source: {...mount.root, path: '/exit'}, entry: {path: '/exit', name: '<EXIT>', kind: 'exit'}}],
    destination: allDest,
  });
  assert.equal(allResult.status, 'completed');
  assert.deepEqual(allResult.completed.map(i => i.source.path).sort(), ['/docs', '/other']);
  assert.equal(await fs.readFile(path.join(allDest.path, 'docs', 'sub', 'a.txt'), 'utf8'), 'alpha');
  assert.equal(await fs.readFile(path.join(allDest.path, 'other', 'c.txt'), 'utf8'), 'gamma');
});

test('deduplicates overlapping selected parent directory and child entries', async t => {
  const {archives, registry, loc, writeFileAt} = await setup(t);
  const archiveLoc = await writeFileAt('dup.zip', await makeZip([
    {path: 'dir/nested/file.txt', data: Buffer.from('content')},
    {path: 'dir/sibling.txt', data: Buffer.from('sibling')},
  ]));
  const mount = await archives.mount(archiveLoc);
  const dest = loc('dedup-out');

  const result = await extractArchive(registry, {
    operation: 'archive-extract',
    archive: mount.root,
    items: [
      {source: {...mount.root, path: '/dir'}},
      {source: {...mount.root, path: '/dir/nested'}},
      {source: {...mount.root, path: '/dir/nested/file.txt'}},
      {source: {...mount.root, path: '/dir'}},
    ],
    destination: dest,
  });

  assert.equal(result.status, 'completed');
  assert.deepEqual(result.completed.map(i => i.source.path), ['/dir']);
  assert.equal(await fs.readFile(path.join(dest.path, 'dir', 'nested', 'file.txt'), 'utf8'), 'content');
  assert.equal(await fs.readFile(path.join(dest.path, 'dir', 'sibling.txt'), 'utf8'), 'sibling');
});

test('default destination uses workLocation or host archive parent and resolves relative destinations', async t => {
  const {archives, registry, loc, writeFileAt} = await setup(t);
  const archiveLoc = await writeFileAt('hostdir/pkg.zip', await makeZip([
    {path: 'hello.txt', data: Buffer.from('world')},
  ]));
  const workDir = loc('workdir');
  await fs.mkdir(workDir.path);
  const mount = await archives.mount(archiveLoc, {parentLocation: loc('hostdir')});

  // Default to host archive parent when workLocation and destination are omitted
  const hostResult = await extractArchive(registry, {
    operation: 'archive-extract',
    archive: mount.root,
    all: true,
    items: [],
  });
  assert.equal(hostResult.status, 'completed');
  assert.equal(await fs.readFile(path.join(loc('hostdir').path, 'hello.txt'), 'utf8'), 'world');

  // Relative destination resolves against workLocation when provided
  const relResult = await extractArchive(registry, {
    operation: 'archive-extract',
    archive: mount.root,
    all: true,
    items: [],
    workLocation: workDir,
    destination: path.join('sub', 'target'),
  });
  assert.equal(relResult.status, 'completed');
  assert.equal(await fs.readFile(path.join(workDir.path, 'sub', 'target', 'hello.txt'), 'utf8'), 'world');
});

test('preservePaths:false pre-groups colliding names sequentially and respects conflict resolutions', async t => {
  const {archives, registry, loc, writeFileAt} = await setup(t);
  const archiveLoc = await writeFileAt('flat-collision.zip', await makeZip([
    {path: 'a/dup.txt', data: Buffer.from('first')},
    {path: 'b/dup.txt', data: Buffer.from('second')},
    {path: 'b/unique.txt', data: Buffer.from('unique')},
    {path: 'c/dup.txt', data: Buffer.from('third')},
    {path: 'empty/', directory: true},
  ]));
  const mount = await archives.mount(archiveLoc);

  // Default Skip: no overlap EINVAL error; first wins; only fully completed top-level items marked completed
  const skipDest = loc('omit-skip');
  const skipRes = await extractArchive(registry, {
    operation: 'archive-extract',
    archive: mount.root,
    all: true,
    preservePaths: false,
    items: [],
    destination: skipDest,
  });
  assert.equal(skipRes.status, 'partial');
  assert.deepEqual(skipRes.failed, []);
  assert.deepEqual(skipRes.completed.map(i => i.source.path).sort(), ['/a', '/empty']);
  assert.deepEqual(skipRes.skipped.map(i => i.source.path).sort(), ['/b', '/c']);
  assert.equal(await fs.readFile(path.join(skipDest.path, 'dup.txt'), 'utf8'), 'first');
  assert.equal(await fs.readFile(path.join(skipDest.path, 'unique.txt'), 'utf8'), 'unique');

  // overwrite_all persists across sequential waves (prompts only once)
  const owDest = loc('omit-overwrite');
  let prompts = 0;
  const owRes = await extractArchive(registry, {
    operation: 'archive-extract',
    archive: mount.root,
    all: true,
    preservePaths: false,
    items: [],
    destination: owDest,
    onConflict: async () => {
      prompts++;
      return {resolution: 'overwrite_all'};
    },
  });
  assert.equal(owRes.status, 'completed');
  assert.equal(prompts, 1);
  assert.equal(await fs.readFile(path.join(owDest.path, 'dup.txt'), 'utf8'), 'third');

  // rename keeps colliding files under separate names
  const renDest = loc('omit-rename');
  let renameCount = 0;
  const renRes = await extractArchive(registry, {
    operation: 'archive-extract',
    archive: mount.root,
    all: true,
    preservePaths: false,
    items: [],
    destination: renDest,
    onConflict: async () => ({resolution: 'rename', name: `dup-${++renameCount}.txt`}),
  });
  assert.equal(renRes.status, 'completed');
  assert.equal(await fs.readFile(path.join(renDest.path, 'dup.txt'), 'utf8'), 'first');
  assert.equal(await fs.readFile(path.join(renDest.path, 'dup-1.txt'), 'utf8'), 'second');
  assert.equal(await fs.readFile(path.join(renDest.path, 'dup-2.txt'), 'utf8'), 'third');
});

test('existing file collisions default to Skip, honor overwrite/cancel, and clean up temp files on abort or corruption', async t => {
  const {registry, loc, writeFileAt, noTempFiles} = await setup(t);
  const archiveLoc = await writeFileAt('conflict.zip', await makeZip([
    {path: 'one.txt', data: Buffer.from('new-one')},
    {path: 'two.txt', data: Buffer.from('new-two')},
  ]));
  const dest = loc('conflict-out');
  await writeFileAt('conflict-out/one.txt', 'original-one');

  // Default Skip preserves existing file while extracting non-colliding file
  const defaultRes = await extractArchive(registry, {
    operation: 'archive-extract',
    items: [{source: archiveLoc}],
    destination: dest,
  });
  assert.equal(defaultRes.status, 'partial');
  assert.equal(defaultRes.skipped.length, 1);
  assert.equal(await fs.readFile(path.join(dest.path, 'one.txt'), 'utf8'), 'original-one');
  assert.equal(await fs.readFile(path.join(dest.path, 'two.txt'), 'utf8'), 'new-two');

  // Conflict cancel leaves remaining items and preserves existing files
  const cancelRes = await extractArchive(registry, {
    operation: 'archive-extract',
    items: [{source: archiveLoc}],
    destination: dest,
    onConflict: async () => ({resolution: 'cancel'}),
  });
  assert.equal(cancelRes.status, 'cancelled');
  assert.equal(cancelRes.remaining.length, 1);
  assert.equal(await fs.readFile(path.join(dest.path, 'one.txt'), 'utf8'), 'original-one');

  // Mid-stream AbortSignal cancellation cleans up temp files and preserves existing file
  const bigData = Buffer.alloc(256 * 1024, 0x61);
  const bigZip = await writeFileAt('big.zip', await makeZip([{path: 'target.bin', data: bigData}]));
  const abortDest = loc('abort-out');
  await writeFileAt('abort-out/target.bin', 'must-stay-intact');
  const controller = new AbortController();
  const localProvider = registry.get('local');
  const origOpenWrite = localProvider.openWriteStream.bind(localProvider);
  let abortedMidStream = false;
  localProvider.openWriteStream = async (location, options) => {
    const stream = await origOpenWrite(location, options);
    const origWrite = stream.write.bind(stream);
    stream.write = (...args) => {
      const ok = origWrite(...args);
      if (!abortedMidStream && location.path.includes('.mdir-')) {
        abortedMidStream = true;
        controller.abort();
      }
      return ok;
    };
    return stream;
  };
  let abortRes;
  try {
    abortRes = await extractArchive(registry, {
      operation: 'archive-extract',
      items: [{source: bigZip}],
      destination: abortDest,
      signal: controller.signal,
      onConflict: async () => ({resolution: 'overwrite'}),
    });
  } finally {
    localProvider.openWriteStream = origOpenWrite;
  }
  assert.equal(abortedMidStream, true);
  assert.equal(abortRes.status, 'cancelled');
  assert.deepEqual(abortRes.cleanupErrors, []);
  assert.equal(await fs.readFile(path.join(abortDest.path, 'target.bin'), 'utf8'), 'must-stay-intact');
  await noTempFiles(abortDest.path);

  // Corrupt CRC-32 mid-extraction cleans up temp files and preserves existing file
  const corruptBytes = Buffer.from(await makeZip([{path: 'target.txt', data: Buffer.from('valid-payload'), compress: false}]));
  const payloadOffset = corruptBytes.indexOf(Buffer.from('valid-payload'));
  corruptBytes[payloadOffset] ^= 0xff;
  const corruptZip = await writeFileAt('corrupt-crc.zip', corruptBytes);
  const crcDest = loc('crc-out');
  await writeFileAt('crc-out/target.txt', 'existing-safe');
  const crcRes = await extractArchive(registry, {
    operation: 'archive-extract',
    items: [{source: corruptZip}],
    destination: crcDest,
    onConflict: async () => ({resolution: 'overwrite'}),
  });
  assert.equal(crcRes.status, 'failed');
  assert.equal(crcRes.failed.length, 1);
  assert.equal(crcRes.failed[0].error.code, 'EBADMSG');
  assert.deepEqual(crcRes.cleanupErrors, []);
  assert.equal(await fs.readFile(path.join(crcDest.path, 'target.txt'), 'utf8'), 'existing-safe');
  await noTempFiles(crcDest.path);
});

test('integrates with planArchiveOperation and createFileOperations executor contract', async t => {
  const {archives, registry, loc, writeFileAt} = await setup(t);
  const archiveLoc = await writeFileAt('ops/bundle.tgz', gzipSync(await buildTarBytes([
    writeEntry('/docs/note.txt', 'hello-ops'),
  ], 'tar')));
  const mount = await archives.mount(archiveLoc, {parentLocation: loc('ops')});
  const listing = await archives.list(mount.root);

  const panelState = {
    screen: 'files',
    location: mount.root,
    workLocation: loc('ops-work'),
    entries: listing.entries,
    visibleEntries: listing.entries,
    cursor: 0,
    selection: new Set(['/docs']),
    archiveSession: {hostLocation: loc('ops'), format: 'tar.gz', writable: true, flat: false},
  };
  await fs.mkdir(loc('ops-work').path);

  const selection = snapshotArchiveSelection(panelState);
  const {request} = await planArchiveOperation(registry, {
    operation: 'archive-extract',
    selection,
    destination: 'unpacked',
  });

  const progressEvents = [];
  const manager = createFileOperations(registry);
  const {completion} = manager.start(
    {...request, onProgress: event => progressEvents.push(event)},
    {execute: extractArchive},
  );
  const result = await completion;

  assert.equal(result.status, 'completed');
  assert.deepEqual(result.completed.map(i => i.source.path), ['/docs']);
  assert.equal(await fs.readFile(path.join(loc('ops-work').path, 'unpacked', 'docs', 'note.txt'), 'utf8'), 'hello-ops');
  assert.ok(progressEvents.length > 0);
  assert.ok(progressEvents.every(event => event.operation === 'archive-extract'));
  assert.equal(progressEvents.at(-1).phase, 'cleanup');
});
