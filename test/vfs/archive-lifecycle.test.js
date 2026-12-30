import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readdir, rename, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {finished} from 'node:stream/promises';
import {text} from 'node:stream/consumers';
import test from 'node:test';
import {Worker} from 'node:worker_threads';
import yauzl from 'yauzl';
import {searchFiles} from '../../src/core/search.js';
import {ArchiveVfs} from '../../src/vfs/archive-vfs.js';
import {LocalVfs} from '../../src/vfs/local-vfs.js';
import {VfsRegistry} from '../../src/vfs/registry.js';
import {localLocation} from '../../src/vfs/uri.js';
import {tarEnd, tarRecord} from '../helpers/archive-tar-fixtures.js';
import {makeZip} from '../helpers/archive-zip-fixtures.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'mdir-p5-lifecycle-'));
  const cache = join(root, 'cache');
  const host = new LocalVfs();
  const registry = new VfsRegistry().register(host);
  const archives = new ArchiveVfs(registry, {tempRoot: cache});
  registry.register(archives);
  t.after(async () => {
    try {
      assert.deepEqual(await archives.close(), {cleanupErrors: []});
      assert.deepEqual(await readdir(cache), []);
    } finally {
      await rm(root, {recursive: true, force: true});
    }
  });
  await mkdir(cache);
  return {
    host, registry, archives, cache,
    async file(name, bytes) {
      const source = localLocation(join(root, name));
      await writeFile(source.path, bytes);
      return source;
    },
  };
}

test('ZIP unmount closes its readers and preserves a second mount until provider close', {timeout: 15000}, async t => {
  const {host, archives, cache, file} = await fixture(t);
  const streams = [];
  const open = host.openReadStream.bind(host);
  t.mock.method(host, 'openReadStream', async (location, options) => {
    const stream = await open(location, options);
    streams.push({location, stream});
    return stream;
  });
  const closedZipFiles = [];
  const closeZip = yauzl.ZipFile.prototype.close;
  t.mock.method(yauzl.ZipFile.prototype, 'close', function () {
    if (this.isOpen) this.once('close', () => closedZipFiles.push(this));
    return closeZip.call(this);
  });
  const zipBody = Buffer.from('one cached ZIP member');
  const zip = await file('notes.zip', await makeZip([{path: 'report.txt', data: zipBody}]));
  const tar = await file('notes.tar', Buffer.concat([tarRecord('report.txt', {data: 'one cached TAR member'}), tarEnd]));
  const zipMount = await archives.mount(zip);
  const tarMount = await archives.mount(tar);
  const zipMember = archives.join(zipMount.root, 'report.txt');
  const tarMember = archives.join(tarMount.root, 'report.txt');
  const zipStream = await archives.openReadStream(zipMember);
  const tarStream = await archives.openReadStream(tarMember);
  const zipDone = assert.rejects(finished(zipStream, {cleanup: true}), {code: 'ESTALE'});
  const tarDone = assert.rejects(finished(tarStream, {cleanup: true}), {code: 'ESTALE'});
  assert.equal((await readdir(cache)).length, 1);

  assert.deepEqual(await archives.unmount(zipMount.root), {cleanupErrors: []});
  await zipDone;
  assert.equal(zipStream.closed, true);
  assert.equal(closedZipFiles.length, 1);
  assert.equal(closedZipFiles[0].isOpen, false);
  const zipSources = streams.filter(({location}) => location.path === zip.path);
  assert.ok(zipSources.length > 0);
  assert.ok(zipSources.every(({stream}) => stream.closed));
  await rename(zip.path, zip.path + '.moved');
  await assert.rejects(archives.openReadStream(zipMember), {code: 'ESTALE'});
  assert.equal(tarStream.destroyed, false);
  assert.equal(await text(await archives.openReadStream(tarMember)), 'one cached TAR member');

  const closing = archives.close();
  assert.equal(archives.close(), closing);
  assert.deepEqual(await closing, {cleanupErrors: []});
  await tarDone;
  assert.equal(tarStream.closed, true);
  assert.ok(streams.every(({stream}) => stream.closed));
  await rename(tar.path, tar.path + '.moved');
  assert.deepEqual(await readdir(cache), []);
});

for (const cancel of [false, true]) {
  test(`regex search releases its Worker before completing (cancel ${cancel})`, {timeout: 15000}, async t => {
    const {registry, archives, cache, file} = await fixture(t);
    const zip = await file('notes.zip', await makeZip([
      {path: 'report.txt', data: Buffer.from('quarterly report')},
    ]));
    const {root} = await archives.mount(zip);
    const controller = new AbortController();
    const workers = new Set();
    const post = Worker.prototype.postMessage;
    const terminate = Worker.prototype.terminate;
    t.after(async () => {
      await Promise.all([...workers].filter(worker => worker.threadId !== -1)
        .map(worker => terminate.call(worker)));
    });
    t.mock.method(Worker.prototype, 'postMessage', function (...args) {
      workers.add(this);
      const result = Reflect.apply(post, this, args);
      if (cancel) controller.abort();
      return result;
    });

    const hits = [];
    let done;
    for await (const event of searchFiles(registry, {
      root, mode: 'regex', pattern: 'report[.]txt$', content: 'quarterly',
      signal: controller.signal,
    })) {
      if (event.type === 'warning') assert.fail(event.error.message);
      if (event.type === 'batch') hits.push(...event.hits);
      if (event.type === 'done') {
        assert.equal(workers.size, 1);
        assert.ok([...workers].every(worker => worker.threadId === -1));
        done = event;
      }
    }
    assert.equal(done?.cancelled, cancel);
    assert.deepEqual(hits.map(hit => hit.relativePath), cancel ? [] : ['report.txt']);
    assert.deepEqual(await archives.close(), {cleanupErrors: []});
    assert.deepEqual(await readdir(cache), []);
  });
}
