import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MdirApp } from '../../src/app.js';
import { createLink, updateSymlinkTarget } from '../../src/core/link-operations.js';
import { parseKeys } from '../../src/input/key-parser.js';
import { localLocation } from '../../src/vfs/uri.js';

const windows = process.platform === 'win32';
const directoryLink = windows ? 'junction' : 'symlink';

async function temporaryDirectory(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mdir-link-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

test('createLink creates a hardlink and rejects occupied paths and directory targets', async t => {
  const directory = await temporaryDirectory(t);
  const targetPath = path.join(directory, 'source.txt');
  const linkPath = path.join(directory, 'alias.txt');
  await fs.writeFile(targetPath, 'source');
  await createLink({ linkPath, targetPath, type: 'hardlink' });
  assert.equal((await fs.stat(linkPath)).nlink, 2);
  await fs.writeFile(linkPath, 'updated');
  assert.equal(await fs.readFile(targetPath, 'utf8'), 'updated');
  const otherPath = path.join(directory, 'other.txt');
  await fs.writeFile(otherPath, 'other');
  await assert.rejects(createLink({ linkPath, targetPath: otherPath, type: 'hardlink' }), /이미 같은 이름/);
  assert.equal(await fs.readFile(linkPath, 'utf8'), 'updated');
  await assert.rejects(createLink({ linkPath: path.join(directory, 'invalid'), targetPath: directory, type: 'hardlink' }), /일반 파일/);
  await assert.rejects(createLink({ linkPath: '', targetPath }), /경로를 입력/);
});

test('createLink and updateSymlinkTarget handle directory links with relative targets', async t => {
  const directory = await temporaryDirectory(t);
  const linkPath = path.join(directory, 'alias');
  const first = path.join(directory, 'first');
  const second = path.join(directory, 'second');
  await fs.mkdir(first);
  await fs.mkdir(second);
  await fs.writeFile(path.join(first, 'first.txt'), 'first');
  await fs.writeFile(path.join(second, 'second.txt'), 'second');

  await createLink({ linkPath, targetPath: 'first', type: directoryLink });
  assert.equal(await fs.readFile(path.join(linkPath, 'first.txt'), 'utf8'), 'first');
  assert.equal(await fs.readlink(linkPath), windows ? first : 'first');
  await fs.rename(first, path.join(directory, 'moved'));
  await assert.rejects(fs.stat(linkPath), { code: 'ENOENT' });
  await assert.rejects(createLink({ linkPath, targetPath: second, type: directoryLink }), /이미 같은 이름/);

  await updateSymlinkTarget({ linkPath, newTarget: 'second' });
  assert.equal(await fs.readFile(path.join(linkPath, 'second.txt'), 'utf8'), 'second');
  assert.equal(await fs.readlink(linkPath), windows ? second : 'second');
  assert.equal(await fs.readFile(path.join(directory, 'moved', 'first.txt'), 'utf8'), 'first');
});

test('updateSymlinkTarget refuses to change ordinary files and directories', async t => {
  const directory = await temporaryDirectory(t);
  const file = path.join(directory, 'file.txt');
  await fs.writeFile(file, 'keep');
  for (const linkPath of [file, directory]) {
    await assert.rejects(updateSymlinkTarget({ linkPath, newTarget: 'elsewhere' }), /심볼릭 링크 또는 정션/);
  }
  assert.equal(await fs.readFile(file, 'utf8'), 'keep');
});

test('updateSymlinkTarget preserves the old target when replacement fails', async t => {
  const directory = await temporaryDirectory(t);
  const first = path.join(directory, 'first');
  const second = path.join(directory, 'second');
  const linkPath = path.join(directory, 'alias');
  await fs.mkdir(first);
  await fs.mkdir(second);
  await createLink({ linkPath, targetPath: first, type: directoryLink });
  const oldTarget = await fs.readlink(linkPath);
  const failure = Object.assign(new Error('injected replacement failure'), { code: 'EACCES' });
  const operation = windows ? 'symlink' : 'rename';
  const replace = fs[operation];
  let calls = 0;
  t.mock.method(fs, operation, (...args) => {
    if (++calls === 1) return Promise.reject(failure);
    return replace(...args);
  });

  await assert.rejects(updateSymlinkTarget({ linkPath, newTarget: second }), failure);
  assert.equal(calls, windows ? 2 : 1);
  assert.equal(await fs.readlink(linkPath), oldTarget);
  assert.deepEqual((await fs.readdir(directory)).sort(), ['alias', 'first', 'second']);
});

test('createLink explains Windows symlink permissions and available alternatives', async t => {
  const directory = await temporaryDirectory(t);
  const failure = Object.assign(new Error('permission denied'), { code: 'EPERM' });
  const symlink = t.mock.method(fs, 'symlink', async () => { throw failure; });
  const linkPath = path.join(directory, 'alias');
  const targetPath = 'missing.txt';
  await assert.rejects(createLink({ linkPath, targetPath, platform: 'win32' }), {
    message: /개발자 모드.*관리자 권한.*정션.*하드링크/,
    cause: failure,
  });
  assert.deepEqual(symlink.mock.calls[0].arguments, [targetPath, linkPath, 'file']);
});

test('createLink attempts a real symlink and Windows can fall back to a junction on retarget', async t => {
  const directory = await temporaryDirectory(t);
  const first = path.join(directory, 'first');
  const second = path.join(directory, 'second');
  const linkPath = path.join(directory, 'alias');
  await fs.mkdir(first);
  await fs.mkdir(second);
  await fs.writeFile(path.join(second, 'second.txt'), 'second');
  try {
    await createLink({ linkPath, targetPath: 'first' });
  } catch (err) {
    if (!windows || err.cause?.code !== 'EPERM') throw err;
    assert.match(err.message, /개발자 모드.*관리자 권한.*정션.*하드링크/);
    t.diagnostic('Windows denied real symlink creation. The permission message was verified.');
    return;
  }
  assert.equal(await fs.realpath(linkPath), await fs.realpath(first));

  if (windows) {
    const symlink = fs.symlink;
    const mock = t.mock.method(fs, 'symlink', (target, link, type) => {
      if (type === 'dir') return Promise.reject(Object.assign(new Error('permission denied'), { code: 'EPERM' }));
      return symlink(target, link, type);
    });
    await updateSymlinkTarget({ linkPath, newTarget: 'second' });
    assert.deepEqual(mock.mock.calls.map(call => call.arguments[2]), ['dir', 'junction']);
    assert.equal(await fs.readFile(path.join(linkPath, 'second.txt'), 'utf8'), 'second');
  }
});

function makeApp(directory, { platform = process.platform, scheme = 'local', entry } = {}) {
  const app = new MdirApp({ platform });
  app.workspaces = { current: { cursor: 0, location: { ...localLocation(directory, platform), scheme } } };
  app.visibleEntries = entry ? [entry] : [];
  app.store = { dualHistory: { visited: [], operation: [] } };
  app.setStatus = message => { app.statusMessage = message; };
  app.requestRender = () => {};
  return app;
}

test('openLinkMenu offers context-sensitive actions and sequential hotkeys', () => {
  const directory = 'C:\\work';
  const common = [
    '현재 폴더에 새 심볼릭 링크 만들기',
    '현재 폴더에 새 정션(Junction) 만들기',
    '현재 폴더에 새 하드링크 만들기',
  ];
  const currentSymlink = '현재 항목의 심볼릭 링크 만들기 (위치 선택...)';
  for (const [entry, expected] of [
    [{ kind: 'file' }, [currentSymlink, '현재 파일의 하드링크 만들기 (위치 선택...)']],
    [{ kind: 'directory' }, [currentSymlink, '현재 폴더의 정션(Junction) 만들기 (위치 선택...)']],
    [{ kind: 'symlink', linkTarget: 'first' }, ['링크 대상 수정 (현재: first)', currentSymlink]],
    [{ kind: 'symlink', linkTargetKind: 'directory' }, ['링크 대상 수정 (현재: 알 수 없음)', currentSymlink, '현재 폴더의 정션(Junction) 만들기 (위치 선택...)']],
    [{ kind: 'parent' }, []],
    [undefined, []],
  ]) {
    const app = makeApp(directory, { platform: 'win32', entry });
    app.openLinkMenu();
    assert.equal(app.modal.title, 'Link');
    assert.equal(app.modal.titleHotkey, 'L');
    assert.equal(app.modal.cursor, 0);
    assert.deepEqual(app.modal.items.map(item => item.label), [...expected, ...common]);
    assert.deepEqual(app.modal.items.map(item => item.hotkey), app.modal.items.map((_, index) => String(index + 1)));
  }

  const posixApp = makeApp('/work', { platform: 'linux', entry: { kind: 'directory' } });
  posixApp.openLinkMenu();
  assert.deepEqual(posixApp.modal.items.map(item => item.label), [currentSymlink, common[0], common[2]]);
});

test('openLinkMenu blocks archive and SFTP locations', () => {
  for (const [scheme, reason] of [['archive', /압축 파일 내부/], ['sftp', /SFTP 원격 경로/]]) {
    const app = makeApp(process.cwd(), { scheme });
    app.openLinkMenu();
    assert.equal(app.modal, null);
    assert.match(app.statusMessage, reason);
  }
});

test('Any+L opens the menu and both hardlink creation flows run from its actions', async t => {
  const directory = await temporaryDirectory(t);
  const name = 'source.txt';
  const targetPath = path.join(directory, name);
  const otherDir = path.join(directory, 'other');
  await fs.writeFile(targetPath, 'contents');
  await fs.mkdir(otherDir);
  const app = makeApp(directory, { entry: { kind: 'file', name, path: targetPath } });
  const reload = t.mock.method(app, 'loadLocation', async () => {});
  app.searchBuffer = 'old search';
  const [ctrlL] = parseKeys('\x0c', { flushEscape: true }).events;
  await app.handleKey(ctrlL);
  assert.equal(app.searchBuffer, '');

  await app.handleModalKey({ key: '2' });
  assert.equal(app.modal.ctrl.value, directory);
  await app.modal.onConfirm(directory);
  assert.equal(app.modal.editor.getText(), `${name}.link`);
  const sameDirLink = path.join(directory, `${name}.link`);
  await app.modal.onConfirm(`${name}.link`);
  assert.equal(await fs.readFile(sameDirLink, 'utf8'), 'contents');
  assert.deepEqual(reload.mock.calls[0].arguments, [app.ws.location, { selectPath: sameDirLink }]);

  app.openLinkMenu();
  await app.handleModalKey({ key: '2' });
  await app.modal.onConfirm(otherDir);
  assert.equal(app.modal.editor.getText(), name);
  await app.modal.onConfirm(name);
  assert.equal(await fs.readFile(path.join(otherDir, name), 'utf8'), 'contents');
  assert.equal(reload.mock.calls.length, 1);
  assert.ok(app.statusMessage.includes(path.join(otherDir, name)));

  app.openLinkMenu();
  await app.handleModalKey({ key: windows ? '5' : '4' });
  await app.modal.onConfirm(name);
  assert.equal(app.modal.editor.getText(), name);
  await app.modal.onConfirm('external.txt');
  const externalLink = path.join(directory, 'external.txt');
  assert.equal(await fs.readFile(externalLink, 'utf8'), 'contents');
  assert.deepEqual(reload.mock.calls[1].arguments, [app.ws.location, { selectPath: externalLink }]);
});

test('openCurrentEntry navigates into directory symlinks and reports broken symlinks', async t => {
  const directory = await temporaryDirectory(t);
  const targetDir = path.join(directory, 'target-dir');
  const linkPath = path.join(directory, 'dir-link');
  await fs.mkdir(targetDir);

  // 1. Directory symlink with linkTargetKind='directory' enters the directory
  const app = makeApp(directory, {
    entry: { kind: 'symlink', name: 'dir-link', path: linkPath, linkTarget: targetDir, linkTargetKind: 'directory' },
  });
  const load = t.mock.method(app, 'loadLocation', async () => {});
  const view = t.mock.method(app, 'openBuiltInViewer', async () => {});
  await app.openCurrentEntry();
  assert.equal(load.mock.calls.length, 1);
  assert.deepEqual(load.mock.calls[0].arguments, [{ ...app.ws.location, path: linkPath }, { recordHistory: true }]);
  assert.equal(view.mock.calls.length, 0);

  // 2. Directory symlink without pre-populated linkTargetKind still resolves via fs.stat and enters
  const appFallback = makeApp(directory, {
    entry: { kind: 'symlink', name: 'target-dir', path: targetDir, linkTarget: targetDir },
  });
  const loadFallback = t.mock.method(appFallback, 'loadLocation', async () => {});
  const viewFallback = t.mock.method(appFallback, 'openBuiltInViewer', async () => {});
  await appFallback.openCurrentEntry();
  assert.equal(loadFallback.mock.calls.length, 1);
  assert.deepEqual(loadFallback.mock.calls[0].arguments, [{ ...appFallback.ws.location, path: targetDir }, { recordHistory: true }]);
  assert.equal(viewFallback.mock.calls.length, 0);

  // 3. Broken symlink reports status message instead of opening viewer
  const brokenApp = makeApp(directory, {
    entry: { kind: 'symlink', name: 'dead-link', path: path.join(directory, 'dead-link'), linkTarget: 'missing', error: new Error('ENOENT') },
  });
  const brokenLoad = t.mock.method(brokenApp, 'loadLocation', async () => {});
  const brokenView = t.mock.method(brokenApp, 'openBuiltInViewer', async () => {});
  await brokenApp.openCurrentEntry();
  assert.equal(brokenLoad.mock.calls.length, 0);
  assert.equal(brokenView.mock.calls.length, 0);
  assert.match(brokenApp.statusMessage, /링크 대상을 찾을 수 없습니다/);
});
