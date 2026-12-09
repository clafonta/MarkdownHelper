const test = require('node:test');
const assert = require('node:assert/strict');
const { createLayout, neighborhood } = require('../src/renderer/graph-layout.js');

const ids = (n) => Array.from({ length: n }, (_, i) => ({ id: `n${i}` }));
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

test('linked nodes end up closer together than unlinked ones', () => {
  // Two clusters of 6, fully linked inside, one bridge between them.
  const nodes = ids(12);
  const edges = [];
  for (const base of [0, 6]) for (let i = 0; i < 6; i += 1) for (let j = i + 1; j < 6; j += 1) edges.push({ source: `n${base + i}`, target: `n${base + j}` });
  edges.push({ source: 'n0', target: 'n6' });
  const layout = createLayout(nodes, edges);
  layout.run(300);
  const avg = (pairs) => pairs.reduce((s, [a, b]) => s + dist(layout.nodes[a], layout.nodes[b]), 0) / pairs.length;
  const inside = []; const across = [];
  for (let i = 1; i < 6; i += 1) for (let j = i + 1; j < 6; j += 1) inside.push([i, j]);
  for (let i = 1; i < 6; i += 1) for (let j = 7; j < 12; j += 1) across.push([i, j]);
  assert.ok(avg(inside) < avg(across) * 0.6, `inside ${avg(inside)} vs across ${avg(across)}`);
  for (const n of layout.nodes) assert.ok(Number.isFinite(n.x) && Number.isFinite(n.y));
});

test('layout is deterministic, keeps nodes apart, and fixed nodes stay put', () => {
  const nodes = ids(30);
  const edges = nodes.slice(1).map((n, i) => ({ source: 'n0', target: n.id, i }));
  const a = createLayout(nodes, edges); a.run(200);
  const b = createLayout(nodes, edges); b.run(200);
  assert.deepEqual(a.nodes.map((n) => [n.x, n.y]), b.nodes.map((n) => [n.x, n.y]));
  for (let i = 1; i < 30; i += 1) for (let j = i + 1; j < 30; j += 1) assert.ok(dist(a.nodes[i], a.nodes[j]) > 5);
  a.nodes[3].fixed = true;
  const [x, y] = [a.nodes[3].x, a.nodes[3].y];
  a.run(20);
  assert.deepEqual([a.nodes[3].x, a.nodes[3].y], [x, y]);
  assert.equal(a.nodes[0].degree, 29);
});

test('ignores edges to unknown nodes and self-links; nodeAt and bounds', () => {
  const layout = createLayout(ids(2), [{ source: 'n0', target: 'n0' }, { source: 'n0', target: 'zz' }, { source: 'n0', target: 'n1' }]);
  assert.equal(layout.edges.length, 1);
  const n = layout.nodes[1];
  assert.equal(layout.nodeAt(n.x + 1, n.y, 5).id, 'n1');
  assert.equal(layout.nodeAt(n.x + 100, n.y + 100, 5), null);
  const box = layout.bounds();
  assert.ok(box.minX <= n.x && n.x <= box.maxX);
  assert.deepEqual(createLayout([], []).bounds(), { minX: -1, minY: -1, maxX: 1, maxY: 1 });
});

test('neighborhood walks links in both directions up to a depth', () => {
  const edges = [{ source: 'a', target: 'b' }, { source: 'c', target: 'b' }, { source: 'c', target: 'd' }, { source: 'x', target: 'y' }];
  assert.deepEqual([...neighborhood(edges, 'a', 1)].sort(), ['a', 'b']);
  assert.deepEqual([...neighborhood(edges, 'a', 2)].sort(), ['a', 'b', 'c']);
  assert.deepEqual([...neighborhood(edges, 'b', 2)].sort(), ['a', 'b', 'c', 'd']);
  assert.deepEqual([...neighborhood(edges, 'lonely', 2)], ['lonely']);
});
