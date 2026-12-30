import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Readable, Writable} from 'node:stream';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {LocalVfs} from '../../src/vfs/local-vfs.js';
import {enterArchive, VfsRegistry} from '../../src/vfs/registry.js';
import {applyRenamePattern, planTransfer, runTransfer} from '../../src/vfs/transfer.js';
import {VfsError} from '../../src/vfs/types.js';
import {localLocation} from '../../src/vfs/uri.js';

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'mdir-transfer-'));
  t.after(() => fs.rm(directory, {recursive: true, force: true}));
  const vfs = new LocalVfs();
  const registry = new VfsRegistry().register(vfs);
  const location = name => localLocation(path.join(directory, name));
  const write = async (name, contents = name) => {
    const loc = location(name);
    await fs.mkdir(path.dirname(loc.path), {recursive: true});
    await fs.writeFile(loc.path, contents);
    return loc;
  };
  const read = loc => fs.readFile(loc.path, 'utf8');
  const run = (operation, items, options) => runTransfer(registry, {operation, items, ...options});
  const noTemps = async (...directories) => {
    for (const folder of [directory, ...directories]) {
      assert.ok((await fs.readdir(folder)).every(name => !name.startsWith('.mdir-')));
    }
  };
  return {vfs, registry, location, write, read, run, noTemps};
}

const absent = loc => assert.rejects(fs.lstat(loc.path), {code: 'ENOENT'});
const fail = code => new VfsError(code, 'Injected ' + code);
const answer = resolution => async () => ({resolution});

test('planning is read-only, rejects overlap, and estimates descendant bytes', async t => {
  const {registry, location, write, read} = await fixture(t);
  const child = await write('source/file', 'abc');
  const source = location('source');
  const target = location('target');
  const request = {operation: 'copy', items: [{source, target}]};
  const plan = await planTransfer(registry, request);
  assert.equal(plan.filesTotal, 1);
  assert.equal(plan.bytesTotal, 3);
  assert.equal(plan.totalKnown, true);
  assert.equal(plan.directoriesTotal, 1);
  assert.deepEqual(plan.failed, []);
  assert.equal(plan.items[0].entry.kind, 'directory');
  await absent(target);
  const overlap = await planTransfer(registry, {...request,
    items: [...request.items, {source: child, target: location('elsewhere')}]});
  assert.deepEqual(overlap.failed.map(({error}) => error.code), ['EINVAL', 'EINVAL']);
  assert.equal(await read(child), 'abc');
});

test('mkdir, copy and native move return top-level results and count published bytes', async t => {
  const {location, write, read, run, noTemps} = await fixture(t);
  const folder = location('folder');
  assert.equal((await run('mkdir', [{source: location(''), target: folder}])).status, 'completed');
  const source = await write('folder/source', 'abc');
  const target = location('folder/target');
  const moved = location('moved');
  const progress = [];
  const copy = await run('copy', [{source, target}], {onProgress: snapshot => progress.push(snapshot)});
  assert.equal(copy.status, 'completed');
  assert.equal(copy.bytesWritten, 3);
  assert.equal(copy.completed[0].target.path, target.path);
  assert.deepEqual([...new Set(progress.map(({phase}) => phase))], ['scan', 'transfer', 'cleanup']);
  assert.equal(progress.at(-1).bytesDone, 3);
  const move = await run('move', [{source, target: moved}]);
  assert.equal(move.status, 'completed');
  assert.equal(move.bytesWritten, 0);
  assert.equal(await read(target), 'abc');
  assert.equal(await read(moved), 'abc');
  await absent(source);
  await noTemps(folder.path);
});

test('collision choices have job scope and default to skip', async t => {
  for (const [choice, copies, prompts] of [
    [undefined, 0, 0], ['overwrite', 2, 2], ['overwrite_all', 2, 1],
    ['skip', 0, 2], ['skip_all', 0, 1], ['cancel', 0, 1],
  ]) {
    await t.test(choice ?? 'default', async t => {
      const {write, read, run, noTemps} = await fixture(t);
      const items = [];
      for (const id of [1, 2]) {
        items.push({source: await write('src' + id, 'new'), target: await write('dst' + id, 'old')});
      }
      let called = 0;
      const onConflict = choice && (async () => { called++; return {resolution: choice}; });
      const result = await run('copy', items, {onConflict});
      assert.equal(called, prompts);
      assert.equal(result.completed.length, copies);
      assert.equal(result.skipped.length, choice === 'cancel' ? 0 : 2 - copies);
      assert.equal(result.remaining.length, choice === 'cancel' ? 2 : 0);
      if (choice === 'cancel') assert.equal(result.status, 'cancelled');
      for (const item of items) assert.equal(await read(item.target), copies ? 'new' : 'old');
      await noTemps();
    });
  }
});

test('newer compares each collision and skips equal and unknown times', async t => {
  const {vfs, write, read, run} = await fixture(t);
  const items = [];
  for (const id of [0, 1, 2, 3]) {
    const source = await write('source' + id, 'new');
    const target = await write('target' + id, 'old');
    await fs.utimes(source.path, 100 + id, 100 + id);
    await fs.utimes(target.path, 100, 100);
    items.push({source, target});
  }
  const stat = vfs.stat.bind(vfs);
  t.mock.method(vfs, 'stat', async (loc, options) => {
    const entry = await stat(loc, options);
    return loc.path === items[2].source.path ? {...entry, mtimeMs: Number.NaN} : entry;
  });
  let prompts = 0;
  const result = await run('copy', items, {onConflict: async () => {
    prompts++;
    return {resolution: 'newer'};
  }});
  assert.equal(prompts, 1);
  assert.equal(result.completed.length, 2);
  assert.equal(result.skipped.length, 2);
  assert.deepEqual(result.skipReasons.map(({reason}) => reason), ['equalModificationTime', 'unknownModificationTime']);
  assert.deepEqual(await Promise.all(items.map(item => read(item.target))), ['old', 'new', 'old', 'new']);
});

test('rename repeatedly checks collisions and can choose a new copy destination', async t => {
  const {location, write, read, run} = await fixture(t);
  const source = await write('source', 'payload');
  const target = await write('target', 'old');
  const occupied = await write('occupied');
  const names = ['occupied', 'new.txt'];
  const seen = [];
  const result = await run('copy', [{source, target}], {onConflict: async conflict => {
    seen.push(conflict.target.name);
    return {resolution: 'rename', name: names.shift()};
  }});
  assert.deepEqual(seen, ['target', 'occupied']);
  assert.equal(result.completed[0].target.path, location('new.txt').path);
  assert.equal(await read(location('new.txt')), 'payload');
  assert.equal(await read(target), 'old');
  assert.equal(await read(occupied), 'occupied');
});

test('identity and directory/file mismatches cannot be overwritten', async t => {
  const {location, write, read, run} = await fixture(t);
  const source = await write('file', 'original');
  const hardLink = location('hardlink');
  const folder = location('folder');
  await fs.link(source.path, hardLink.path);
  await fs.mkdir(folder.path);
  for (const target of [source, hardLink, folder]) {
    const result = await run('copy', [{source, target}], {
      onConflict: async ({resolutions}) => {
        assert.ok(!resolutions.includes('overwrite_all'));
        return {resolution: 'overwrite_all'};
      },
    });
    assert.equal(result.skipped.length, 1);
  }
  const reverse = await run('copy', [{source: folder, target: hardLink}], {onConflict: answer('overwrite')});
  assert.equal(reverse.skipped.length, 1);
  assert.equal(await read(source), 'original');
  assert.equal(await read(hardLink), 'original');
  assert.ok((await fs.stat(folder.path)).isDirectory());
});

test('directory merge requires confirmation and applies file conflicts separately', async t => {
  const {location, write, read, run} = await fixture(t);
  await write('source/existing', 'new');
  await write('source/extra', 'extra');
  const existing = await write('target/existing', 'old');
  const source = location('source');
  const target = location('target');
  const items = [{source, target}];
  assert.equal((await run('copy', items, {onConflict: answer('overwrite_all')})).skipped.length, 1);
  await absent(location('target/extra'));
  const confirms = [];
  const merged = await run('copy', items, {
    onConfirm: async ({kind}) => { confirms.push(kind); return true; },
    onConflict: answer('overwrite_all'),
  });
  assert.deepEqual(confirms, ['merge']);
  assert.equal(merged.status, 'completed');
  assert.equal(await read(existing), 'new');
  assert.equal(await read(location('target/extra')), 'extra');
});

test('EXDEV move stages and publishes before deleting the revalidated source', async t => {
  const {vfs, location, write, read, run, noTemps} = await fixture(t);
  const source = await write('original', 'payload');
  const target = location('next');
  t.mock.method(vfs, 'rename', async () => { throw fail('EXDEV'); });
  const open = vfs.openWriteStream.bind(vfs);
  const tempPaths = [];
  t.mock.method(vfs, 'openWriteStream', async (temp, options) => {
    assert.equal(options.exclusive, true);
    assert.equal(path.dirname(temp.path), path.dirname(target.path));
    await absent(target);
    tempPaths.push(temp.path);
    return open(temp, options);
  });
  const remove = vfs.remove.bind(vfs);
  t.mock.method(vfs, 'remove', async (loc, options) => {
    if (loc.path === source.path) assert.equal(await read(target), 'payload');
    return remove(loc, options);
  });
  const result = await run('move', [{source, target}]);
  assert.equal(result.status, 'completed');
  assert.equal(result.bytesWritten, 7);
  assert.equal(tempPaths.length, 1);
  assert.equal(await read(target), 'payload');
  await absent(source);
  await noTemps();
});

test('read, write, publication and delete errors preserve recoverable data', async t => {
  for (const [stage, code] of [
    ['read', 'EIO'], ['write-open', 'ENOSPC'], ['write-stream', 'ENOSPC'],
    ['publish', 'EACCES'], ['source-remove', 'EACCES'], ['truncated-read', 'EIO'],
  ]) {
    await t.test(stage, async t => {
      const {vfs, write, read, run, noTemps} = await fixture(t);
      const source = await write('source', 'source payload');
      const target = await write('target', 'old data');
      if (stage === 'read') {
        t.mock.method(vfs, 'openReadStream', async () => Readable.from((async function* () {
          yield Buffer.from('prefix');
          throw fail(code);
        })()));
      }
      if (stage === 'truncated-read') {
        t.mock.method(vfs, 'openReadStream', async () => Readable.from([Buffer.from('short')]));
      }
      if (stage === 'write-open') {
        t.mock.method(vfs, 'openWriteStream', async () => { throw fail(code); });
      }
      if (stage === 'write-stream') {
        const open = vfs.openWriteStream.bind(vfs);
        t.mock.method(vfs, 'openWriteStream', async (loc, options) => {
          const real = await open(loc, options);
          await new Promise((resolve, reject) => real.end(resolve).once('error', reject));
          return new Writable({write(chunk, encoding, callback) { callback(fail(code)); }});
        });
      }
      if (stage === 'publish') t.mock.method(vfs, 'publishFile', async () => { throw fail(code); });
      if (stage === 'source-remove') {
        const remove = vfs.remove.bind(vfs);
        t.mock.method(vfs, 'remove', (loc, options) => {
          if (loc.path === source.path) throw fail(code);
          return remove(loc, options);
        });
      }
      const result = await run('move', [{source, target}], {onConflict: answer('overwrite')});
      assert.equal(result.status, 'failed');
      assert.equal(result.failed[0].error.code, code);
      assert.deepEqual(result.cleanupErrors, []);
      assert.equal(await read(source), 'source payload');
      assert.equal(await read(target), stage === 'source-remove' ? 'source payload' : 'old data');
      await noTemps();
    });
  }
});

test('racing source and destination changes keep current data', async t => {
  for (const altered of ['source-before', 'target-before', 'source-after']) {
    await t.test(altered, async t => {
      const {vfs, write, read, run, noTemps} = await fixture(t);
      const source = await write('source', 'old source');
      const target = await write('target', 'old target');
      if (altered.endsWith('before')) {
        const open = vfs.openReadStream.bind(vfs);
        t.mock.method(vfs, 'openReadStream', async (loc, options) => {
          const stream = await open(loc, options);
          await fs.appendFile(altered === 'target-before' ? target.path : source.path, '-changed');
          return stream;
        });
      } else {
        const publish = vfs.publishFile.bind(vfs);
        t.mock.method(vfs, 'publishFile', async (...args) => {
          const result = await publish(...args);
          await fs.appendFile(source.path, '-changed');
          return result;
        });
      }
      const result = await run('move', [{source, target}], {onConflict: answer('overwrite')});
      assert.equal(result.status, 'failed');
      assert.ok(['ESTALE', 'EIO'].includes(result.failed[0].error.code));
      assert.equal(await read(source), altered === 'target-before' ? 'old source' : 'old source-changed');
      assert.equal(await read(target), altered === 'target-before' ? 'old target-changed' :
        altered === 'source-after' ? 'old source' : 'old target');
      await noTemps();
    });
  }
});

test('filesystem roots cannot be removed, moved, or renamed', async () => {
  const local = {scheme: 'local', parent() { assert.fail('Root should be rejected lexically'); }};
  const archive = {scheme: 'archive', parent() { assert.fail('Must not escape archive'); }};
  const registry = new VfsRegistry().register(local).register(archive);
  const roots = ['/', 'C:\\', 'D:', '\\\\server\\share\\'].map(path => ({scheme: 'local', path, rootId: path}));
  roots.push(enterArchive('arch', localLocation('.')));
  for (const source of roots) {
    for (const operation of ['delete', 'move', 'rename']) {
      const result = await runTransfer(registry, {operation, items: [{source, target: localLocation('placeholder')}]});
      assert.equal(result.failed[0].error.code, 'EPERM');
    }
  }
});

test('non-empty and protected deletions need separate confirmations and preserve link targets', async t => {
  const {location, write, read, run} = await fixture(t);
  const file = await write('folder/.hidden', 'child');
  const outside = await write('outside/file', 'preserved');
  const folder = location('folder');
  const link = location('folder/link');
  await fs.symlink(location('outside').path, link.path, 'junction');
  const items = [{source: folder}];
  const declined = [];
  const skipped = await run('delete', items, {onConfirm: async ({kind}) => {
    declined.push(kind);
    return kind === 'delete';
  }});
  assert.equal(skipped.skipped.length, 1);
  assert.deepEqual(declined, ['delete', 'recursiveDelete']);
  assert.equal(await read(file), 'child');
  const approved = [];
  const removed = await run('delete', items, {onConfirm: async request => {
    approved.push(request.kind);
    if (request.kind === 'recursiveDelete') {
      assert.equal(request.files, 1);
      assert.equal(request.bytes, 5);
    }
    return true;
  }});
  assert.deepEqual(approved, ['delete', 'recursiveDelete', 'protected']);
  assert.equal(removed.status, 'completed');
  await absent(folder);
  assert.equal(await read(outside), 'preserved');
});

test('listing and entry errors stop recursive deletion before any modification', async t => {
  for (const kind of ['listing', 'entry']) {
    await t.test(kind, async t => {
      const {vfs, location, write, read, run} = await fixture(t);
      const child = await write('folder/child', 'preserved');
      const list = vfs.list.bind(vfs);
      t.mock.method(vfs, 'list', async (...args) => {
        const listing = await list(...args);
        if (kind === 'listing') return {entries: [], error: fail('EACCES')};
        return {entries: [{...listing.entries[0], error: fail('EACCES')}]};
      });
      const result = await run('delete', [{source: location('folder')}], {onConfirm: async () => true});
      assert.equal(result.failed[0].error.code, 'EACCES');
      assert.equal(await read(child), 'preserved');
    });
  }
});

test('self-subtree checks resolve junctions and recursive copy never follows cycles', async t => {
  const {location, write, read, run} = await fixture(t);
  const original = await write('source/child', 'payload');
  const source = location('source');
  await fs.symlink(source.path, location('alias').path, 'junction');
  for (const target of [location('source/subdir'), location('alias/subdir')]) {
    const result = await run('copy', [{source, target}]);
    assert.equal(result.failed[0].error.code, 'EINVAL');
    await absent(target);
  }
  await fs.symlink(source.path, location('source/cycle').path, 'junction');
  const result = await run('copy', [{source, target: location('copy')}]);
  assert.equal(result.failed[0].error.code, 'ENOTSUP');
  assert.equal(await read(original), 'payload');
  await absent(location('copy'));
});

test('rename masks consume graphemes and reject unsafe or duplicate destinations', async t => {
  const {location, write, read, run, noTemps} = await fixture(t);
  assert.equal(applyRenamePattern('report.txt', '*.bak'), 'report.bak');
  assert.equal(applyRenamePattern('report.txt', 'prefix_*.*'), 'prefix_report.txt');
  assert.equal(applyRenamePattern('한글이름.log', '??-*.txt'), '한글-이름.txt');
  for (const pattern of ['NUL.txt', 'COM¹.bak', 'bad/name', 'bad:name', 'bad*. ', '.']) {
    assert.throws(() => applyRenamePattern('source.txt', pattern), {code: 'EINVAL'});
  }
  const a = await write('a.txt', 'a');
  const b = await write('b.txt', 'b');
  const duplicate = await run('rename', [{source: a}, {source: b}], {renamePattern: 'one.txt'});
  assert.equal(duplicate.failed.length, 2);
  assert.equal(await read(a), 'a');
  assert.equal(await read(b), 'b');
  const renamed = await run('rename', [{source: a}, {source: b}], {renamePattern: '*.bak'});
  assert.equal(renamed.status, 'completed');
  assert.equal(await read(location('a.bak')), 'a');
  assert.equal(await read(location('b.bak')), 'b');
  await noTemps();
});

test('rename supports a cycle, a case-only change, and collision name re-entry', async t => {
  const {location, write, read, run, noTemps} = await fixture(t);
  const a = await write('a.txt', 'a');
  const b = await write('b.txt', 'b');
  const c = await write('c.txt', 'c');
  const caseTarget = location('C.TXT');
  const cycle = await run('rename', [{source: a, target: b}, {source: b, target: c}, {source: c, target: a}]);
  assert.equal(cycle.status, 'completed');
  assert.deepEqual(await Promise.all([a, b, c].map(read)), ['c', 'a', 'b']);
  assert.equal((await run('rename', [{source: c, target: caseTarget}])).status, 'completed');
  assert.ok((await fs.readdir(path.dirname(c.path))).includes('C.TXT'));
  const chosen = await run('rename', [{source: a, target: b}], {onConflict: async ({resolutions}) => {
    assert.ok(!resolutions.includes('overwrite'));
    return {resolution: 'rename', name: 'external-safe.txt'};
  }});
  assert.equal(chosen.status, 'completed');
  assert.equal(chosen.completed[0].target.path, location('external-safe.txt').path);
  assert.equal(await read(location('external-safe.txt')), 'c');
  assert.equal(await read(b), 'a');
  await noTemps();
});

test('rename rolls a two-stage exchange back in reverse after failure or cancellation', async t => {
  for (const cancel of [false, true]) {
    await t.test(cancel ? 'cancel' : 'failure', async t => {
      const {vfs, write, read, run, noTemps} = await fixture(t);
      const a = await write('a', 'first');
      const b = await write('b', 'second');
      const controller = new AbortController();
      const rename = vfs.rename.bind(vfs);
      let calls = 0;
      t.mock.method(vfs, 'rename', async (from, to) => {
        calls++;
        if (!cancel && calls === 4) throw fail('EACCES');
        await rename(from, to);
        if (cancel && calls === 3) controller.abort();
      });
      const result = await run('rename', [{source: a, target: b}, {source: b, target: a}],
        {signal: controller.signal});
      assert.equal(result.status, cancel ? 'cancelled' : 'failed');
      assert.deepEqual(result.cleanupErrors, []);
      assert.equal(await read(a), 'first');
      assert.equal(await read(b), 'second');
      await noTemps();
    });
  }
});

test('only changed and supported attributes are passed to the provider', async t => {
  const {vfs, write, run} = await fixture(t);
  const source = await write('source');
  const original = await vfs.stat(source);
  const apply = t.mock.method(vfs, 'setAttributes', async () => {});
  const result = await run('attributes', [{source}], {
    attributes: {hidden: original.isHidden, readOnly: !original.isReadOnly},
  });
  assert.equal(result.status, 'completed');
  assert.deepEqual(apply.mock.calls[0].arguments, [source, {readOnly: !original.isReadOnly}]);
  const noChange = await run('attributes', [{source}], {attributes: {readOnly: original.isReadOnly}});
  assert.equal(noChange.status, 'completed');
  assert.equal(apply.mock.callCount(), 1);
  const unsupported = await run('attributes', [{source}], {attributes: {system: true}});
  assert.equal(unsupported.failed[0].error.code, 'ENOTSUP');
  assert.equal(apply.mock.callCount(), 1);
});

test('protected file overwrite requires approval even after overwrite all', async t => {
  const {vfs, write, read, run} = await fixture(t);
  const source = await write('source', 'new');
  const target = await write('target', 'old');
  const stat = vfs.stat.bind(vfs);
  t.mock.method(vfs, 'stat', async (loc, options) => {
    const entry = await stat(loc, options);
    return loc.path === target.path ? {...entry, isSystem: true} : entry;
  });
  const requests = [];
  const result = await run('copy', [{source, target}], {
    onConflict: answer('overwrite_all'), onConfirm: async request => { requests.push(request); return false; },
  });
  assert.equal(result.skipped.length, 1);
  assert.equal(requests[0].kind, 'protected');
  assert.equal(requests[0].items[0].entry.isSystem, true);
  assert.equal(await read(target), 'old');
});

test('abort during a stream preserves published, existing and untouched files', async t => {
  const {vfs, location, write, read, run, noTemps} = await fixture(t);
  const first = await write('first', 'first');
  const second = await write('second', 'second');
  const third = await write('third', 'third');
  const target = await write('second-target', 'existing');
  const controller = new AbortController();
  const open = vfs.openReadStream.bind(vfs);
  t.mock.method(vfs, 'openReadStream', async (loc, options) => {
    if (loc.path !== second.path) return open(loc, options);
    return Readable.from((async function* () {
      yield Buffer.from('sec');
      controller.abort();
      await delay(1, undefined, {signal: options.signal});
    })());
  });
  const items = [
    {source: first, target: location('first-target')},
    {source: second, target}, {source: third, target: location('third-target')},
  ];
  const result = await run('copy', items, {signal: controller.signal, onConflict: answer('overwrite')});
  assert.equal(result.status, 'cancelled');
  assert.equal(result.completed.length, 1);
  assert.deepEqual(result.remaining, items.slice(1));
  assert.equal(await read(items[0].target), 'first');
  assert.equal(await read(target), 'existing');
  assert.equal(await read(second), 'second');
  assert.equal(await read(third), 'third');
  await absent(items[2].target);
  await noTemps();
});

test('abort interrupts an unresolved conflict, confirmation, or scan', async t => {
  for (const stage of ['conflict', 'confirm', 'scan']) {
    await t.test(stage, {timeout: 3000}, async t => {
      const {vfs, write, read, run, noTemps} = await fixture(t);
      const source = await write('source');
      const target = await write('target');
      const controller = new AbortController();
      const pause = () => {
        controller.abort();
        return new Promise(() => {});
      };
      if (stage === 'scan') t.mock.method(vfs, 'stat', pause);
      const items = [{source, target}];
      const result = await run(stage === 'confirm' ? 'delete' : 'copy', items, {
        signal: controller.signal, onConflict: pause, onConfirm: pause,
      });
      assert.equal(result.status, 'cancelled');
      assert.deepEqual(result.remaining, items);
      assert.equal(await read(source), 'source');
      assert.equal(await read(target), 'target');
      await noTemps();
    });
  }
});

test('temporary cleanup failure reports its path and preserves existing data', async t => {
  const {vfs, write, read, run} = await fixture(t);
  const source = await write('source');
  const target = await write('target');
  t.mock.method(vfs, 'publishFile', async () => { throw fail('EACCES'); });
  t.mock.method(vfs, 'remove', async () => { throw fail('EPERM'); });
  const result = await run('copy', [{source, target}], {onConflict: answer('overwrite')});
  assert.equal(result.failed[0].error.code, 'EACCES');
  assert.equal(result.cleanupErrors[0].code, 'EPERM');
  assert.match(path.basename(result.cleanupErrors[0].path), /^\.mdir-.*\.tmp$/);
  assert.equal(await read(source), 'source');
  assert.equal(await read(target), 'target');
  assert.equal(await fs.readFile(result.cleanupErrors[0].path, 'utf8'), 'source');
});

test('cross-provider directory move commits each file before removing it and keeps skipped children', async t => {
  const {vfs, registry, location, write, read, noTemps} = await fixture(t);
  const first = await write('source/copied', 'payload');
  const skipped = await write('source/skipped', 'source version');
  await write('remote/folder/skipped', 'remote version');
  const map = loc => location(path.posix.join('remote', loc.path));
  const remote = {
    scheme: 'sftp',
    capabilities: vfs.capabilities,
    parent(loc) { return loc.path === '/' ? null : {...loc, path: path.posix.dirname(loc.path)}; },
    join(loc, name) { return {...loc, path: path.posix.join(loc.path, name)}; },
    stat(loc, options) { return vfs.stat(map(loc), options); },
    mkdir(loc) { return vfs.mkdir(map(loc)); },
    openWriteStream(loc, options) { return vfs.openWriteStream(map(loc), options); },
    publishFile(temp, target, options) { return vfs.publishFile(map(temp), map(target), options); },
    remove(loc, options) { return vfs.remove(map(loc), options); },
  };
  registry.register(remote);
  const source = location('source');
  const target = {scheme: 'sftp', rootId: 'example:22', path: '/folder'};
  const result = await runTransfer(registry, {
    operation: 'move', items: [{source, target}],
    onConfirm: async ({kind}) => kind === 'merge', onConflict: answer('skip'),
  });
  assert.equal(result.status, 'partial');
  assert.equal(result.skipped.length, 1);
  assert.equal(result.bytesWritten, 7);
  await absent(first);
  assert.equal(await read(location('remote/folder/copied')), 'payload');
  assert.equal(await read(location('remote/folder/skipped')), 'remote version');
  assert.equal(await read(skipped), 'source version');
  await noTemps(map(target).path);
});

test('progress pulses are throttled within the transfer phase', async t => {
  const {vfs, location, write, run} = await fixture(t);
  const source = await write('source', 'abcdefghijklmnop');
  t.mock.method(vfs, 'openReadStream', async () => Readable.from((async function* () {
    for (const letter of 'abcdefghijklmnop') {
      yield Buffer.from(letter);
      await delay(15);
    }
  })()));
  const progress = [];
  const result = await run('copy', [{source, target: location('target')}], {
    onProgress: value => progress.push(value),
  });
  assert.equal(result.status, 'completed');
  const transfer = progress.filter(({phase}) => phase === 'transfer');
  assert.ok(transfer.length >= 2);
  for (let i = 1; i < transfer.length; i++) {
    assert.ok(transfer[i].elapsedMs - transfer[i - 1].elapsedMs >= 100);
  }
  assert.equal(progress.at(-1).bytesDone, 16);
  assert.equal(progress.at(-1).filesDone, 1);
});
