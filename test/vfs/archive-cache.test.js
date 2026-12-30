import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readdir, rm, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {buffer} from 'node:stream/consumers';
import {test} from 'node:test';
import {createArchiveCache} from '../../src/vfs/archive-cache.js';

async function fixture(t, options) {
  const tempRoot = await mkdtemp(join(tmpdir(), 'mdir-cache-test-'));
  let cache;
  t.after(async () => {
    try {
      await cache?.close();
    } finally {
      await rm(tempRoot, {recursive: true, force: true});
    }
  });
  cache = await createArchiveCache({tempRoot, ...options});
  const [name] = await readdir(tempRoot);
  return {cache, tempRoot, directory: join(tempRoot, name)};
}

function write(writer, value, signal) {
  return pipeline(Readable.from([Buffer.from(value)]), writer, {signal});
}

async function save(cache, key, value) {
  await write(cache.createWriter(key), value);
  return cache.commit(key, {size: Buffer.byteLength(value)});
}

test('publishes only after commit and keeps keys out of private file paths', async t => {
  const {cache, directory} = await fixture(t);
  const key = '../../archive.zip/member.txt';
  const writer = cache.createWriter(key);
  assert.throws(() => cache.createWriter(key), {code: 'EEXIST'});
  await write(writer, 'abcdef');
  assert.equal(cache.has(key), false);
  await assert.rejects(cache.open(key), {code: 'ENOENT'});
  assert.deepEqual(await cache.commit(key, {size: 6, label: 'member'}), {size: 6, label: 'member'});
  assert.equal(cache.has(key), true);

  const files = await readdir(directory);
  assert.equal(files.length, 1);
  assert.match(files[0], /^\d+$/);
  if (process.platform !== 'win32') {
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    assert.equal((await stat(join(directory, files[0]))).mode & 0o777, 0o600);
  }

  assert.equal((await buffer(await cache.open(key))).toString(), 'abcdef');
  assert.equal((await buffer(await cache.open(key, {start: 1, endExclusive: 4}))).toString(), 'bcd');
  assert.equal((await buffer(await cache.open(key, {start: 4, endExclusive: 10}))).toString(), 'ef');
  for (const range of [{start: 6}, {start: 12}, {start: 2, endExclusive: 2}]) {
    assert.equal((await buffer(await cache.open(key, range))).length, 0);
  }
  for (const range of [{start: -1}, {start: 2, endExclusive: 1}, {endExclusive: 1.5}]) {
    await assert.rejects(cache.open(key, range), {code: 'EINVAL'});
  }
  await save(cache, 'empty', '');
  assert.equal((await buffer(await cache.open('empty'))).length, 0);
});

test('removes aborted, failed and size-mismatched writes before reuse', async t => {
  const {cache, directory} = await fixture(t, {limits: {maxCacheBytes: 4}});
  const controller = new AbortController();
  await write(cache.createWriter('aborted', {signal: controller.signal}), '1234');
  controller.abort();
  await assert.rejects(cache.commit('aborted'), {code: 'ENOENT'});
  await cache.remove('aborted');
  const failure = new Error('source failed');
  const writer = cache.createWriter('failed');
  const source = Readable.from((async function* () {
    yield Buffer.from('1234');
    throw failure;
  })());
  await assert.rejects(pipeline(source, writer), failure);
  await cache.remove('failed');
  await write(cache.createWriter('bad-size'), '1234');
  await assert.rejects(cache.commit('bad-size', {size: 3}), {code: 'EBADMSG'});
  for (const key of ['aborted', 'failed', 'bad-size']) assert.equal(cache.has(key), false);
  assert.deepEqual(await readdir(directory), []);
  await save(cache, 'bad-size', '1234');
});

test('counts concurrent staged and committed bytes against the same limit', async t => {
  const {cache, directory} = await fixture(t, {limits: {maxCacheBytes: 5}});
  const results = await Promise.allSettled([
    write(cache.createWriter('a'), 'aaa'),
    write(cache.createWriter('b'), 'bbb'),
  ]);
  const keys = ['a', 'b'];
  const rejected = results.findIndex(result => result.status === 'rejected');
  assert.notEqual(rejected, -1);
  assert.equal(results[rejected].reason.code, 'EFBIG');
  assert.equal(results[1 - rejected].status, 'fulfilled');
  await cache.remove(keys[rejected]);
  assert.deepEqual(await cache.commit(keys[1 - rejected]), {size: 3});
  assert.equal((await readdir(directory)).length, 1);

  await save(cache, 'fits', '12');
  await assert.rejects(write(cache.createWriter('too-large'), 'x'), {code: 'EFBIG'});
  await cache.remove('too-large');
  assert.equal(await cache.remove('fits'), true);
  assert.equal(await cache.remove('fits'), false);
  await save(cache, 'replacement', '12');
});

test('coalesces creation and isolates each consumer signal', async t => {
  const {cache} = await fixture(t);
  const gate = Promise.withResolvers();
  const controller = new AbortController();
  let calls = 0;
  const first = cache.getOrCreate('shared', async (writer, {signal}) => {
    calls++;
    await write(writer, 'shared-data', signal);
    await gate.promise;
    signal.throwIfAborted();
    return {size: 11};
  }, {signal: controller.signal});
  const other = cache.getOrCreate('shared', () => assert.fail('duplicate producer'));
  const cancellation = assert.rejects(first, {name: 'AbortError'});
  controller.abort();
  try {
    await cancellation;
    assert.equal(cache.has('shared'), false);
  } finally {
    gate.resolve();
  }
  assert.deepEqual(await other, {size: 11});
  assert.deepEqual(await cache.getOrCreate('shared', () => assert.fail('cache hit')), {size: 11});
  assert.equal(calls, 1);

  const readAbort = new AbortController();
  const firstRead = await cache.open('shared', {signal: readAbort.signal});
  const otherRead = await cache.open('shared', {start: 7});
  const abortedRead = assert.rejects(buffer(firstRead), {name: 'AbortError'});
  readAbort.abort();
  await abortedRead;
  assert.equal((await buffer(otherRead)).toString(), 'data');
});

test('discards a rejected shared validation and allows a later producer to retry', async t => {
  const {cache, directory} = await fixture(t);
  const invalid = new Error('member did not validate');
  const first = cache.getOrCreate('member', async writer => {
    await write(writer, 'invalid');
    throw invalid;
  });
  const joined = cache.getOrCreate('member', () => assert.fail('duplicate producer'));
  await Promise.all([assert.rejects(first, invalid), assert.rejects(joined, invalid)]);
  assert.equal(cache.has('member'), false);
  assert.deepEqual(await readdir(directory), []);
  assert.deepEqual(await cache.getOrCreate('member', writer => write(writer, 'ok')), {size: 2});
});

test('invalidates removed entries while allowing an active read to finish', async t => {
  const {cache, directory} = await fixture(t);
  await save(cache, 'member', 'ok');
  const reader = await cache.open('member');
  const removed = cache.remove('member');
  assert.equal(cache.has('member'), false);
  await assert.rejects(cache.open('member'), {code: 'ENOENT'});
  assert.equal((await readdir(directory)).length, 1);
  assert.equal((await buffer(reader)).toString(), 'ok');
  assert.equal(await removed, true);
  assert.deepEqual(await readdir(directory), []);
});

test('close shuts down active readers and writers before removing the directory', async t => {
  const {cache, tempRoot} = await fixture(t);
  await save(cache, 'member', 'ok');
  const reader = await cache.open('member');
  const writer = cache.createWriter('unfinished');
  writer.write(Buffer.from('unfinished'));
  const started = Promise.withResolvers();
  let producerEnded = false;
  const generated = cache.getOrCreate('generating', async (output, {signal}) => {
    started.resolve();
    try {
      await pipeline(Readable.from(['data']), output, {signal});
      signal.throwIfAborted();
    } finally {
      producerEnded = true;
    }
  });
  const failedProducer = assert.rejects(generated, {name: 'AbortError'});
  await started.promise;

  const closing = cache.close();
  assert.equal(cache.close(), closing);
  assert.deepEqual(await closing, {cleanupErrors: []});
  await failedProducer;
  assert.equal(producerEnded, true);
  assert.equal(reader.closed, true);
  assert.equal(writer.closed, true);
  assert.deepEqual(await readdir(tempRoot), []);
  await assert.rejects(cache.open('member'), {code: 'EBADF'});
  assert.throws(() => cache.createWriter('late'), {code: 'EBADF'});
});

test('close reports cleanup failures discovered while removing an entry', async t => {
  const {cache, directory, tempRoot} = await fixture(t);
  await save(cache, 'member', 'data');
  const [file] = await readdir(directory);
  const entryPath = join(directory, file);
  await rm(entryPath);
  await mkdir(entryPath);
  const {cleanupErrors} = await cache.close();
  assert.equal(cleanupErrors.length, 1);
  assert.equal(cleanupErrors[0].path, entryPath);
  assert.deepEqual(await readdir(tempRoot), []);
});
