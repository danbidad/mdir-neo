import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {recordVisit, computeFrecency, fuzzyMatch, rankJumpCandidates} from '../../src/core/frecency.js';

test('visit, normalization and aging', () => {
  const data = {entries: {}};
  recordVisit(data, 'C:\\Work', 1, {platform: 'win32'});
  recordVisit(data, 'c:\\work', 2, {platform: 'win32'});
  assert.equal(Object.values(data.entries)[0].visits, 2);
  const entry = {rank: 2, lastVisitedMs: 0};
  assert.deepEqual([0, 3600000, 86400000, 604800000].map(t => computeFrecency(entry, t)), [8, 4, 1, 0.5]);
  const old = {entries: {a: {rank: 10000, visits: 1, lastVisitedMs: 0}, b: {rank: 0.5, visits: 1, lastVisitedMs: 0}}};
  recordVisit(old, '/new', 1);
  assert.equal(old.entries.b, undefined);
});

test('fuzzy unicode and multiple tokens', () => {
  assert.equal(fuzzyMatch('한 pjt', '/한글/project').matched, true);
  assert.equal(fuzzyMatch('한 missing', '/한글/project').matched, false);
  assert.equal(fuzzyMatch('별명', '/abc', '별명').matched, true);
});

test('merge sources and exclude current', () => {
  const items = rankJumpCandidates({qcd: [{path: '/a'}], bookmarks: [{path: '/a', name: 'A'}], history: [{path: '/a', visitedAt: 10}], workPath: '/b', currentPath: '/b', nowMs: 10});
  assert.equal(items.length, 1);
  assert.deepEqual(items[0].sources, ['qcd', 'bookmark', 'history']);
  assert.equal(items[0].qcdSlot, 0);
  assert.equal(items[0].bookmarkName, 'A');
  assert.deepEqual(rankJumpCandidates({limit: 0}), []);
});
