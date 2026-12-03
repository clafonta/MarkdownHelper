const test = require('node:test');
const assert = require('node:assert/strict');
const { placeOpen, indexAfterClose, cycle, isBlank } = require('../src/renderer/tab-list.js');

const tab = (filePath, { dirty = false, transient = false } = {}) => ({ filePath, dirty, transient });

test('placeOpen switches to a tab that already has the file', () => {
  const tabs = [tab('/a.md'), tab('/b.md', { dirty: true })];
  assert.deepEqual(placeOpen(tabs, 0, '/b.md'), { action: 'activate', index: 1 });
  assert.deepEqual(placeOpen(tabs, 0, '/b.md', { transient: true }), { action: 'activate', index: 1 });
});

test('placeOpen replaces a blank Untitled tab, never one with changes', () => {
  assert.deepEqual(placeOpen([tab(null)], 0, '/a.md'), { action: 'replace', index: 0 });
  assert.deepEqual(placeOpen([tab(null, { dirty: true })], 0, '/a.md'), { action: 'new', index: 1 });
  assert.deepEqual(placeOpen([tab('/x.md')], 0, '/a.md'), { action: 'new', index: 1 });
  assert.equal(isBlank(tab(null)), true);
  assert.equal(isBlank(tab('/x.md')), false);
});

test('placeOpen opens a new tab right after the active one', () => {
  const tabs = [tab('/a.md'), tab('/b.md'), tab('/c.md')];
  assert.deepEqual(placeOpen(tabs, 0, '/d.md'), { action: 'new', index: 1 });
  assert.deepEqual(placeOpen(tabs, 2, '/d.md'), { action: 'new', index: 3 });
});

test('placeOpen: browsing the sidebar reuses the clean browsing tab', () => {
  const tabs = [tab('/a.md', { dirty: true }), tab('/b.md', { transient: true })];
  assert.deepEqual(placeOpen(tabs, 0, '/c.md', { transient: true }), { action: 'replace', index: 1 });
  // An edited browsing tab is kept.
  tabs[1].dirty = true;
  assert.deepEqual(placeOpen(tabs, 0, '/c.md', { transient: true }), { action: 'new', index: 1 });
  // Opening for real (not browsing) never replaces the browsing tab.
  const kept = [tab('/a.md'), tab('/b.md', { transient: true })];
  assert.deepEqual(placeOpen(kept, 1, '/c.md'), { action: 'new', index: 2 });
});

test('indexAfterClose shows the right neighbour, or the left one at the end', () => {
  assert.equal(indexAfterClose(1, 0, 0), -1);
  assert.equal(indexAfterClose(3, 1, 1), 1); // middle: the one that was to its right
  assert.equal(indexAfterClose(3, 2, 2), 1); // last: the one to its left
  assert.equal(indexAfterClose(3, 0, 2), 1); // closing another tab keeps the active one
  assert.equal(indexAfterClose(3, 2, 0), 0);
});

test('cycle wraps around', () => {
  assert.equal(cycle(3, 2, 1), 0);
  assert.equal(cycle(3, 0, -1), 2);
  assert.equal(cycle(3, 1, 1), 2);
  assert.equal(cycle(0, 0, 1), -1);
});
