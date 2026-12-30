import assert from 'node:assert/strict';
import {mkdtemp, mkdir, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import test from 'node:test';
import iconv from 'iconv-lite';
import {searchFiles} from '../../src/core/search.js';
import {LocalVfs} from '../../src/vfs/local-vfs.js';
import {VfsRegistry} from '../../src/vfs/registry.js';
import {localLocation} from '../../src/vfs/uri.js';

const root = {scheme: 'archive', rootId: 'search-test', path: '/'};

function entry(name, kind = 'file', fields = {}) {
  return {name, kind, size: 0, mtimeMs: 0, isHidden: false, isExecutable: false, isReadOnly: false, ...fields};
}

function fixture(directories, openReadStream) {
  const listed = [];
  const registry = new VfsRegistry().register({
    scheme: 'archive',
    join: (parent, name) => ({...parent, path: `${parent.path.replace(/\/$/, '')}/${name}`}),
    async list(location) {
      listed.push(location.path);
      const value = typeof directories === 'function' ? directories(location) : directories[location.path];
      if (value instanceof Error) throw value;
      return Array.isArray(value) ? {entries: value} : value;
    },
    openReadStream,
  });
  return {registry, listed};
}

function request(overrides) {
  return {root, pattern: '*.*', mode: 'glob', caseSensitive: false, includeHidden: false, ...overrides};
}

async function collect(registry, overrides) {
  const events = [];
  for await (const event of searchFiles(registry, request(overrides))) events.push(event);
  return {
    events,
    hits: events.filter(event => event.type === 'batch').flatMap(event => event.hits),
    warnings: events.filter(event => event.type === 'warning'),
    done: events.at(-1),
  };
}

test('DOS filters and path globs preserve unique locations and discovery order', async () => {
  const {registry} = fixture({
    '/': [entry('docs', 'directory'), entry('other', 'directory'), entry('README'), entry('root.TXT')],
    '/docs': [entry('nested', 'directory'), entry('same.TXT'), entry('notes.MD')],
    '/docs/nested': [entry('same.TXT'), entry('extra.md')],
    '/other': [entry('skip.md')],
  });
  const result = await collect(registry, {pattern: 'read;docs/**/*.txt;docs/*.md'});
  assert.deepEqual(result.hits.map(hit => hit.relativePath), ['README', 'docs/same.TXT', 'docs/notes.MD', 'docs/nested/same.TXT']);
  assert.equal(new Set(result.hits.map(hit => hit.id)).size, 4);
  assert.deepEqual(result.hits.map(hit => hit.parent.path), ['/', '/docs', '/docs', '/docs/nested']);
  assert.deepEqual(result.hits.map(hit => hit.ordinal), [0, 2, 3, 4]);

  const extensions = await collect(registry, {pattern: '.txt;.md', caseSensitive: true});
  assert.deepEqual(extensions.hits.map(hit => hit.relativePath), ['docs/nested/extra.md', 'other/skip.md']);
});

test('ignored and hidden directories are pruned before list; listing errors do not halt DFS', async () => {
  const denied = Object.assign(new Error('access denied'), {code: 'EACCES'});
  const {registry, listed} = fixture({
    '/': [entry('.git', 'directory'), entry('NODE_MODULES', 'directory'), entry('denied', 'directory'),
      entry('partial', 'directory'), entry('regular', 'directory'), entry('secret', 'directory', {isHidden: true}),
      entry('link', 'symlink', {linkTarget: '/'}), entry('root.txt'), entry('.dot.txt')],
    '/denied': denied,
    '/partial': {entries: [entry('good.txt'), entry('bad.txt', 'file', {error: denied})], error: denied},
    '/regular': [entry('cache', 'directory'), entry('good.txt')],
    '/secret': [entry('inside.txt')],
    '/.git': [entry('included.txt')],
    '/NODE_MODULES': [],
    '/regular/cache': [],
  });
  const result = await collect(registry);
  assert.deepEqual(listed, ['/', '/denied', '/partial', '/regular', '/regular/cache']);
  assert.deepEqual(result.hits.map(hit => hit.relativePath), ['root.txt', 'partial/good.txt', 'regular/good.txt']);
  assert.deepEqual(result.warnings.map(event => [event.location.path, event.error.code]), [
    ['/denied', 'EACCES'], ['/partial', 'EACCES'], ['/partial/bad.txt', 'EACCES'],
  ]);
  assert.equal(result.done.errors, 3);

  const withHidden = await collect(registry, {includeHidden: true, ignore: ['**/cache/**']});
  assert.ok(withHidden.hits.some(hit => hit.relativePath === '.git/included.txt'));
  assert.ok(withHidden.hits.some(hit => hit.relativePath === 'secret/inside.txt'));
  assert.equal(listed.filter(path => path === '/regular/cache').length, 1);
});

test('local search does not traverse a directory junction or symlink back to its root', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mdir-search-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  await mkdir(join(directory, 'nested'));
  await writeFile(join(directory, 'nested', 'file.txt'), '안녕하세요');
  const link = join(directory, 'nested', 'loop');
  await symlink(directory, link, process.platform === 'win32' ? 'junction' : 'dir');
  const registry = new VfsRegistry().register(new LocalVfs());
  const result = await collect(registry, {root: localLocation(directory), content: '하세요'});
  assert.deepEqual(result.hits.map(hit => hit.relativePath), ['nested/file.txt']);
  assert.equal(result.done.directories, 2);
  const linkedRoot = await collect(registry, {root: localLocation(link)});
  assert.equal(linkedRoot.done.directories, 0);
});

test('iterative traversal handles a deep provider tree', async () => {
  const depth = 8000;
  let index = 0;
  const {registry} = fixture(() => ++index < depth ? [entry('d', 'directory')] : [entry('leaf')]);
  const result = await collect(registry);
  assert.equal(result.done.directories, depth);
  assert.equal(result.hits[0].entry.name, 'leaf');
});

test('content decoder preserves Korean and keywords across the 64 KiB boundary and counts binary files', async () => {
  const prefix = Buffer.alloc(64 * 1024 - 1, 0x61);
  const payloads = new Map([
    ['/utf8.txt', iconv.encode('한글 키워드', 'utf8')],
    ['/korean.txt', iconv.encode('한글 키워드', 'cp949')],
    ['/binary.txt', Buffer.from('한글 키워드\0', 'utf8')],
  ]);
  const {registry} = fixture({
    '/': [entry('utf8.txt'), entry('korean.txt'), entry('binary.txt'), entry('skip.md')],
  }, async location => {
    const payload = payloads.get(location.path);
    assert.ok(payload);
    const bytes = location.path === '/binary.txt' ? [payload] : [prefix, ...Array.from(payload, byte => Buffer.from([byte]))];
    return Readable.from(bytes, {objectMode: false});
  });
  const utf8 = await collect(registry, {pattern: 'utf8.txt;binary.txt', content: '한글 키워드'});
  assert.equal(utf8.done.binaryFiles, 1);
  assert.equal(utf8.done.errors, 0);
  assert.deepEqual(utf8.hits.map(hit => [hit.entry.name, hit.match.line, hit.match.column]), [['utf8.txt', 1, 65536]]);
  for (const encoding of ['cp949', 'euc-kr']) {
    const result = await collect(registry, {pattern: 'korean.txt', content: '한글 키워드', encoding});
    assert.equal(result.hits[0].match.column, 65536);
    assert.ok(result.hits[0].match.preview.endsWith('한글 키워드'));
  }
  const names = await collect(registry, {pattern: 'binary.txt'});
  assert.equal(names.hits.length, 1);
  assert.equal(names.done.binaryFiles, 0);
});

test('regex validates before traversal and matches name and per-line content in the Worker', async () => {
  const prefix = Buffer.concat([Buffer.alloc(65535, 0x61), Buffer.from('\r')]);
  const {registry, listed} = fixture({'/': [entry('NAME.TXT'), entry('name.md')]}, async () =>
    Readable.from([prefix, Buffer.from('\n'), Buffer.from('예시 KEY\r\n')], {objectMode: false}));
  const invalid = await collect(registry, {mode: 'regex', pattern: '['});
  assert.deepEqual(listed, []);
  assert.equal(invalid.warnings[0].error.code, 'EINVAL');
  const oversized = await collect(registry, {content: 'a'.repeat(4097), contentMode: 'regex'});
  assert.deepEqual(listed, []);
  assert.equal(oversized.warnings[0].error.code, 'E2BIG');

  const result = await collect(registry, {mode: 'regex', pattern: '^name\\.txt$', content: '^예시\\s+(key)$', contentMode: 'regex'});
  assert.equal(result.hits.length, 1);
  assert.deepEqual(result.hits[0].match, {line: 2, column: 1, preview: '예시 KEY'});
  assert.equal(result.done.errors, 0);
});

test('oversized regex lines warn and timeout terminates the Worker before continuing', {timeout: 8000}, async () => {
  const {registry} = fixture({'/': [entry('slow'), entry('long'), entry('good')]}, async location => {
    const input = location.path === '/slow' ? 'a'.repeat(60) + '!' :
      location.path === '/long' ? 'x'.repeat(65537) + '\nOK' : 'no\r\nOK';
    return Readable.from([Buffer.from(input)], {objectMode: false});
  });
  const result = await collect(registry, {content: '^(a+)+$|^OK$', contentMode: 'regex'});
  assert.deepEqual(result.hits.map(hit => [hit.entry.name, hit.match.line]).sort(), [['good', 2], ['long', 2]]);
  assert.deepEqual(result.warnings.map(event => [event.location.path, event.error.code]).sort(), [
    ['/long', 'E2BIG'], ['/slow', 'ETIMEDOUT'],
  ]);
});

test('stream read errors warn while other files finish', async () => {
  const {registry} = fixture({'/': [entry('broken'), entry('good')]}, async location => {
    if (location.path === '/good') return Readable.from([Buffer.from('needle')], {objectMode: false});
    return new Readable({read() { this.destroy(Object.assign(new Error('read failed'), {code: 'EIO'})); }});
  });
  const result = await collect(registry, {content: 'needle'});
  assert.deepEqual(result.hits.map(hit => hit.entry.name), ['good']);
  assert.equal(result.warnings[0].error.code, 'EIO');
  assert.equal(result.done.errors, 1);
});

test('line regex does not add an empty line at EOF', async () => {
  const {registry} = fixture({'/': [entry('empty'), entry('single'), entry('blank')]}, async location => {
    const input = {'/empty': '', '/single': 'abc\r\n', '/blank': 'abc\r\n\r\n'}[location.path];
    return Readable.from(input ? [Buffer.from(input)] : [], {objectMode: false});
  });
  const result = await collect(registry, {content: '^$', contentMode: 'regex'});
  assert.deepEqual(result.hits.map(hit => [hit.entry.name, hit.match.line]), [['blank', 2]]);
});

test('batches contain 64 hits and the hard cap retains 50,000 hits', {timeout: 10000}, async () => {
  const entries = Array.from({length: 50_005}, (_, index) => entry(`file${index}.txt`));
  const {registry} = fixture({'/': entries});
  const limited = await collect(registry, {maxResults: 70});
  assert.deepEqual(limited.events.filter(event => event.type === 'batch').map(event => event.hits.length), [64, 6]);
  assert.equal(limited.done.truncated, true);
  const result = await collect(registry, {maxResults: 60_000});
  assert.equal(result.done.matches, 50_000);
  assert.equal(result.hits.length, 50_000);
  assert.equal(result.done.truncated, true);
  assert.equal(result.hits.at(-1).entry.name, 'file49999.txt');
});

test('time-based batches flush partial results during pending reads and cancellation closes every stream', {timeout: 6000}, async () => {
  const controller = new AbortController();
  const streams = [];
  let active = 0;
  let peak = 0;
  const {registry} = fixture({'/': Array.from({length: 12}, (_, index) => entry(`file${index}`))}, async location => {
    const stream = location.path === '/file0'
      ? Readable.from([Buffer.from('needle')], {objectMode: false})
      : new Readable({read() {}});
    streams.push(stream);
    active++;
    peak = Math.max(peak, active);
    stream.once('close', () => { active--; });
    return stream;
  });
  const events = [];
  const iterator = searchFiles(registry, request({content: 'needle', signal: controller.signal}));
  const watchdog = setTimeout(() => controller.abort(), 3000);
  try {
    for await (const event of iterator) {
      events.push(event);
      if (event.type === 'batch') {
        assert.equal(event.hits.length, 1);
        assert.equal(active, 4);
        controller.abort();
      }
    }
  } finally {
    clearTimeout(watchdog);
  }
  assert.equal(peak, 4);
  assert.equal(active, 0);
  assert.ok(streams.every(stream => stream.closed));
  assert.equal(events.at(-1).cancelled, true);
  assert.equal(events.at(-1).matches, 1);
  assert.ok(events.findIndex(event => event.type === 'batch') < events.findIndex(event => event.type === 'done'));
});

test('returning the iterator early shuts down an active content regex search', {timeout: 6000}, async () => {
  let opened = 0;
  let active = 0;
  const {registry} = fixture({'/': [entry('slow'), entry('pending')]}, async location => {
    opened++;
    active++;
    const stream = location.path === '/slow'
      ? Readable.from([Buffer.from('a'.repeat(60) + '!')], {objectMode: false})
      : new Readable({read() {}});
    stream.once('close', () => { active--; });
    return stream;
  });
  const controller = new AbortController();
  const iterator = searchFiles(registry, request({content: '^(a+)+$', contentMode: 'regex', signal: controller.signal}));
  const watchdog = setTimeout(() => controller.abort(), 3000);
  try {
    let event = (await iterator.next()).value;
    while (event?.type === 'progress' && opened < 2) event = (await iterator.next()).value;
    assert.equal(event.type, 'progress');
    assert.equal(opened, 2);
    const start = performance.now();
    assert.equal((await iterator.return()).done, true);
    assert.ok(performance.now() - start < 1000);
    assert.equal(active, 0);
  } finally {
    clearTimeout(watchdog);
    controller.abort();
    await iterator.return();
  }
});
