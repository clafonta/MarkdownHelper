const test = require('node:test');
const assert = require('node:assert/strict');
const { roundPath, roundPolygon } = require('../src/renderer/round-corners.js');

const corners = (d) => (d.match(/Q/g) || []).length;

test('a diamond polygon gets four rounded corners', () => {
  const d = roundPolygon('83,0 166,-83 83,-166 0,-83', 7);
  assert.equal(corners(d), 4);
  assert.match(d, /^M/);
  assert.match(d, /Z$/);
  assert.match(d, /Q83 0 /); // the old vertex is the curve's control point
});

test('a right angle is trimmed by the radius; sharper angles more, blunter less', () => {
  const square = roundPolygon('0,0 100,0 100,100 0,100', 10);
  assert.match(square, /^M10 0 L90 0 Q100 0 100 10 /);
  const tri = roundPolygon('0,0 100,0 50,-100', 5);
  const hex = roundPolygon('25,0 75,0 100,-44 75,-88 25,-88 0,-44', 5);
  const firstTrim = (d) => Number(d.match(/^M([-\d.]+)/)[1]);
  assert.ok(firstTrim(tri) > 5); // acute corner: trimmed further for the same visible radius
  assert.ok(firstTrim(hex) - 25 < 5); // obtuse corner: trimmed less
});

test('short edges limit the trim', () => {
  const d = roundPolygon('0,0 4,0 4,4 0,4', 10);
  assert.match(d, /^M1\.8 0 L2\.2 0 /); // 45% of a 4-unit edge
});

test('a polygon that revisits a vertex is split into rings (subroutine shape)', () => {
  const d = roundPolygon('0,0 148,0 148,-30 0,-30 0,0 -8,0 156,0 156,-30 -8,-30 -8,0', 6);
  assert.equal((d.match(/M/g) || []).length, 2);
  assert.equal(corners(d), 8);
});

test('degenerate polygons are left alone', () => {
  assert.equal(roundPolygon('0,0 10,10', 5), null);
  assert.equal(roundPolygon('', 5), null);
});

test('paths with arcs or quadratic curves are not touched', () => {
  assert.equal(roundPath('M0,10 a72,13 0,0,0 144,0 l0,55', 7), null);
  assert.equal(roundPath('M0 0 Q 10 10 20 0', 7), null);
});

test('smooth curves without corners are not touched', () => {
  assert.equal(roundPath('M0 0 C10 10, 20 10, 30 0 C40 -10, 50 -10, 60 0', 7), null);
});

test('rough.js outlines (one subpath per edge, drawn twice) are chained and rounded', () => {
  const d = roundPath([
    'M0 0 C10 0, 20 0, 50 0', 'M0 0 C20 0, 30 0, 50 0',
    'M50 0 C50 10, 50 20, 50 40', 'M50 0 C50 5, 50 30, 50 40',
    'M50 40 C30 40, 10 40, 0 40', 'M50 40 C40 40, 20 40, 0 40',
    'M0 40 C0 30, 0 10, 0 0', 'M0 40 C0 20, 0 15, 0 0',
  ].join(' '), 5);
  assert.equal(corners(d), 4);
  assert.match(d, /Z$/);
  assert.equal((d.match(/M/g) || []).length, 1);
});

test('an open fill-only path is closed when asked, so its last corner is rounded too', () => {
  const d = 'M-26 -39 L26 -39 L26 39 L-26 39';
  assert.equal(corners(roundPath(d, 7)), 2);
  const filled = roundPath(d, 7, { filled: true });
  assert.equal(corners(filled), 4);
  assert.match(filled, /Z$/);
});

test('an open polyline gets only its inner corners rounded', () => {
  const d = roundPath('M0 0 L0 50 L50 50', 5);
  assert.equal(d, 'M0 0 L0 45 Q0 50 5 50 L50 50');
});

test('relative and H/V commands are understood', () => {
  const d = roundPath('m0,0 h50 v40 h-50 z', 5);
  assert.equal(corners(d), 4);
});

test('reversals (a shape doubling back) are not rounded', () => {
  assert.equal(roundPath('M0 0 L50 0 L0 0', 5), null);
});
