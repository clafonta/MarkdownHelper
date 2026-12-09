const test = require('node:test');
const assert = require('node:assert/strict');
const { searchNotes } = require('../src/vault-search.js');

const NOTES = [
  ['Home.md', '# Home\nThe plan is simple.\nNothing here.\nPlan B and plan C.'],
  ['Projects/Plan.md', '# Roadmap\nNo match in the body'],
  ['Other.md', 'airplane'],
];

test('finds matches per line, with offsets of the first match on each line', () => {
  const { files, totalMatches, totalFiles } = searchNotes(NOTES, 'plan');
  assert.equal(totalMatches, 4); // plan, Plan, plan, airplane
  assert.equal(totalFiles, 3);
  const home = files.find((f) => f.path === 'Home.md');
  assert.deepEqual(home.lines.map((l) => [l.line, l.text, l.ranges]), [
    [1, 'The plan is simple.', [[4, 8]]],
    [3, 'Plan B and plan C.', [[0, 4], [11, 15]]],
  ]);
  const text = NOTES[0][1];
  assert.equal(text.slice(home.lines[1].start, home.lines[1].end), 'Plan');
});

test('files whose name matches come first, even without matches in the text', () => {
  const { files } = searchNotes(NOTES, 'plan');
  assert.equal(files[0].path, 'Projects/Plan.md');
  assert.equal(files[0].nameMatch, true);
  assert.equal(files[0].count, 0);
  assert.equal(files[1].path, 'Home.md'); // 3 matches beats 1
});

test('match case and whole word', () => {
  assert.equal(searchNotes(NOTES, 'Plan', { matchCase: true }).totalMatches, 1);
  assert.equal(searchNotes(NOTES, 'plan', { wholeWord: true }).totalMatches, 3); // not "airplane"
});

test('an empty query finds nothing; limits cap files and lines', () => {
  assert.deepEqual(searchNotes(NOTES, '  ').files, []);
  const many = Array.from({ length: 5 }, (_, i) => [`n${i}.md`, 'x\nx\nx']);
  const result = searchNotes(many, 'x', { maxFiles: 2, maxLines: 2 });
  assert.equal(result.files.length, 2);
  assert.equal(result.truncated, true);
  assert.equal(result.totalFiles, 5);
  assert.equal(result.files[0].lines.length, 2);
  assert.equal(result.files[0].count, 3);
});

test('long lines are cut around the match, and ranges still point at it', () => {
  const long = `${'word '.repeat(40)}needle ${'tail '.repeat(60)}`;
  const { files } = searchNotes([['a.md', `  ${long}`]], 'needle');
  const { text, ranges } = files[0].lines[0];
  assert.ok(text.startsWith('…') && text.endsWith('…'));
  assert.equal(text.slice(ranges[0][0], ranges[0][1]), 'needle');
  assert.ok(text.length <= 162);
});

test('a match on the last line without a trailing newline', () => {
  const { files } = searchNotes([['a.md', 'one\ntwo needle']], 'needle');
  assert.deepEqual(files[0].lines.map((l) => [l.line, l.text]), [[1, 'two needle']]);
});
