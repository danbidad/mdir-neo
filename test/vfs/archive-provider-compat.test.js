import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, posix} from 'node:path';
import {Readable} from 'node:stream';
import {text} from 'node:stream/consumers';
import test from 'node:test';
import {gzipSync} from 'node:zlib';
import {extractArchive} from '../../src/vfs/archive-extract.js';
import {rewriteArchive} from '../../src/vfs/archive-rewrite.js';
import {ArchiveVfs} from '../../src/vfs/archive-vfs.js';
import {LocalVfs} from '../../src/vfs/local-vfs.js';
import {VfsRegistry} from '../../src/vfs/registry.js';
import {formatVfsUri, localLocation, parseVfsUri} from '../../src/vfs/uri.js';
import {tarEnd, tarRecord} from '../helpers/archive-tar-fixtures.js';
import {makeZip} from '../helpers/archive-zip-fixtures.js';

async function fixture(t, name, bytes, {rangeRead, write = false}) {
  const root = await mkdtemp(join(tmpdir(), 'mdir-p5-provider-'));
  const cache = join(root, 'cache');
  const source = {scheme: 'sftp', rootId: 'archive.example.test:22', path: `/shared/${name}`};
  const reads = [];
  const unexpectedWrite = t.mock.fn(() => assert.fail('remote mutation was attempted'));
  const provider = {
    scheme: 'sftp',
    capabilities: {read: true, rangeRead, write, exclusiveCreate: false, safePublish: false},
    parent: location => ({...location, path: posix.dirname(location.path)}),
    async stat(location) {
      assert.deepEqual(location, source);
      return {kind: 'file', name, size: bytes.length, mtimeMs: 123};
    },
    async openReadStream(location, {signal, ...bounds}) {
      assert.deepEqual(location, source);
      if (rangeRead) {
        assert.ok(Number.isSafeInteger(bounds.start) && bounds.start >= 0);
        assert.ok(Number.isSafeInteger(bounds.endExclusive) && bounds.endExclusive <= bytes.length);
        assert.ok(bounds.start <= bounds.endExclusive);
      } else {
        assert.deepEqual(bounds, {});
      }
      reads.push(bounds);
      return Readable.from([bytes.subarray(bounds.start, bounds.endExclusive)], {objectMode: false, signal});
    },
    openWriteStream: unexpectedWrite,
    publishFile: unexpectedWrite,
    remove: unexpectedWrite,
  };
  const registry = new VfsRegistry().register(new LocalVfs()).register(provider);
  const archives = new ArchiveVfs(registry, {tempRoot: cache});
  registry.register(archives);
  t.after(async () => {
    try {
      assert.deepEqual(await archives.close(), {cleanupErrors: []});
      assert.deepEqual(await readdir(cache), []);
      assert.equal(unexpectedWrite.mock.callCount(), 0);
    } finally {
      await rm(root, {recursive: true, force: true});
    }
  });
  await mkdir(cache);
  return {source, reads, registry, archives, location: name => localLocation(join(root, name))};
}

const payload = 'first line\nsecond line\n';
const tar = Buffer.concat([tarRecord('notes/report.txt', {data: payload}), tarEnd]);

for (const write of [false, true]) {
  test(`SFTP ZIP without safe publication stays read-only (write capability ${write})`, async t => {
    const bytes = await makeZip([{path: 'notes/report.txt', data: Buffer.from(payload)}]);
    const {source, reads, registry, archives, location} = await fixture(t, 'docs.zip', bytes, {
      rangeRead: true, write,
    });
    const mount = await archives.mount(source);
    assert.equal(mount.writable, false);
    assert.equal(mount.root.rootId, formatVfsUri(source));
    assert.deepEqual(registry.parent(mount.root), {...source, path: '/shared'});
    const member = archives.join(archives.join(mount.root, 'notes'), 'report.txt');
    assert.deepEqual(parseVfsUri(formatVfsUri(member)), {
      scheme: 'archive', rootId: mount.root.rootId, path: '/notes/report.txt',
    });
    assert.equal(await text(await archives.openReadStream(member, {start: 11, endExclusive: 17})), 'second');
    assert.ok(reads.length > 1);
    await assert.rejects(archives.openWriteStream(member), {code: 'ENOTSUP'});

    const destination = location('output');
    const extracted = await extractArchive(registry, {
      operation: 'archive-extract', archive: mount.root, items: [{source: member}], destination,
    });
    assert.equal(extracted.status, 'completed');
    assert.equal(await readFile(join(destination.path, 'notes', 'report.txt'), 'utf8'), payload);

    const pending = location('local.txt');
    await writeFile(pending.path, 'local source');
    const rejected = await rewriteArchive(registry, {
      operation: 'archive-add', archive: source, items: [{source: pending}],
    });
    assert.equal(rejected.status, 'failed');
    assert.equal(rejected.published, false);
    assert.deepEqual(rejected.failed.map(({error}) => error.code), ['EROFS']);
    assert.equal(await readFile(pending.path, 'utf8'), 'local source');
  });
}

for (const [name, format, bytes] of [
  ['docs.tar', 'tar', tar],
  ['docs.tgz', 'tar.gz', gzipSync(tar)],
]) {
  test(`sequential SFTP ${format} serves cached ranges without seeking the host`, async t => {
    const {source, reads, archives} = await fixture(t, name, bytes, {rangeRead: false});
    const mount = await archives.mount(source);
    assert.equal(mount.format, format);
    assert.equal(mount.writable, false);
    const member = archives.join(archives.join(mount.root, 'notes'), 'report.txt');
    assert.deepEqual(await Promise.all([
      archives.openReadStream(member, {start: 0, endExclusive: 5}).then(text),
      archives.openReadStream(member, {start: 11, endExclusive: 17}).then(text),
      archives.openReadStream(member, {start: 23}).then(text),
    ]), ['first', 'second', '']);
    assert.deepEqual(reads, [{}, {}]);
  });
}

test('sequential SFTP ZIP fails before requesting any host ranges', async t => {
  const bytes = await makeZip([{path: 'report.txt', data: Buffer.from(payload)}]);
  const {source, reads, archives, location} = await fixture(t, 'docs.zip', bytes, {rangeRead: false});
  await assert.rejects(archives.mount(source), {code: 'ENOTSUP'});
  assert.deepEqual(reads, [{}]);
  assert.deepEqual(await readdir(location('cache').path), []);
});
