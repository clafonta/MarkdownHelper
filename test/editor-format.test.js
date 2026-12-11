const test = require('node:test');
const assert = require('node:assert/strict');
const {
  toggleInline, inlineStylesAt, blockTypeAt, setBlockType, tableAt, tableEdit,
} = require('../src/renderer/tools.js');

// « and » mark the selection (or one « for a cursor) in inputs and outputs.
function run(fn, marked, ...args) {
  const start = marked.indexOf('«');
  const plain = marked.replace('«', '').replace('»', '');
  const end = marked.includes('»') ? marked.indexOf('»') - 1 : start;
  const r = fn(plain, start, end, ...args);
  return r.start === r.end
    ? `${r.text.slice(0, r.start)}«${r.text.slice(r.start)}`
    : `${r.text.slice(0, r.start)}«${r.text.slice(r.start, r.end)}»${r.text.slice(r.end)}`;
}

test('toggleInline: strikethrough and inline code wrap and unwrap', () => {
  assert.equal(run(toggleInline, 'a «b» c', 'strike'), 'a ~~«b»~~ c');
  assert.equal(run(toggleInline, 'a ~~«b»~~ c', 'strike'), 'a «b» c');
  assert.equal(run(toggleInline, 'a «b» c', 'code'), 'a `«b»` c');
  assert.equal(run(toggleInline, 'a `«b»` c', 'code'), 'a «b» c');
  assert.equal(run(toggleInline, '«- one\n- two»', 'code'), '«- `one`\n- `two`»');
});

test('inlineStylesAt finds the styles around the cursor or selection', () => {
  const text = 'a **bold** and *it* and ~~gone~~ and `x()` end';
  const at = (word) => inlineStylesAt(text, text.indexOf(word), text.indexOf(word) + word.length);
  assert.deepEqual(at('bold'), { bold: true, italic: false, strike: false, code: false });
  assert.deepEqual(at('it'), { bold: false, italic: true, strike: false, code: false });
  assert.deepEqual(at('gone'), { bold: false, italic: false, strike: true, code: false });
  assert.deepEqual(at('x()'), { bold: false, italic: false, strike: false, code: true });
  assert.deepEqual(at('end'), { bold: false, italic: false, strike: false, code: false });
  assert.equal(inlineStylesAt('snake_case_name', 6, 10).italic, false);
});

test('blockTypeAt', () => {
  const doc = '# H\n\n### H3\n\npara\n\n- a\n1. b\n\n> q\n\n```\ncode\n```\n\n| a | b |\n| - | - |';
  const at = (s) => blockTypeAt(doc, doc.indexOf(s));
  assert.equal(at('# H'), 'h1');
  assert.equal(at('### H3'), 'h3');
  assert.equal(at('para'), 'p');
  assert.equal(at('- a'), 'ul');
  assert.equal(at('1. b'), 'ol');
  assert.equal(at('> q'), 'blockquote');
  assert.equal(at('code'), 'pre');
  assert.equal(at('| a'), 'table');
});

test('setBlockType: headings, lists, quotes, code blocks, and back', () => {
  assert.equal(run(setBlockType, 'x\n\nTi«tle\n\ny', 'h2'), 'x\n\n## Title«\n\ny');
  assert.equal(run(setBlockType, '## Ti«tle', 'h2'), 'Title«'); // same type again = off
  assert.equal(run(setBlockType, '## Ti«tle', 'h1'), '# Title«');
  // no selection: the whole wrapped paragraph
  assert.equal(run(setBlockType, 'one\ntw«o\n\nnext', 'h1'), '# one two«\n\nnext');
  assert.equal(run(setBlockType, '«one\ntwo»', 'ul'), '«- one\n- two»');
  assert.equal(run(setBlockType, '«- one\n- two»', 'ol'), '«1. one\n2. two»');
  assert.equal(run(setBlockType, '«1. one\n2. two»', 'ol'), '«one\ntwo»');
  assert.equal(run(setBlockType, '«one\n\ntwo»', 'blockquote'), '«> one\n>\n> two»');
  assert.equal(run(setBlockType, '«> one\n> two»', 'p'), '«one\ntwo»');
  assert.equal(run(setBlockType, 'a\n\nle«t x = 1;\n\nb', 'pre'), 'a\n\n```\nlet x = 1;\n```«\n\nb');
  // in a code block: the whole fence; Code Block again = plain text
  assert.equal(run(setBlockType, '```js\nle«t x;\nf();\n```', 'pre'), 'let x;\nf();«');
  assert.equal(run(setBlockType, '```\nle«t x;\n```', 'ul'), '- let x;«');
});

const TABLE = '| Item   | Qty |\n| ------ | --: |\n| Apples |   3 |\n| Pears  |  12 |';

test('tableAt: row, column, alignment', () => {
  const t = tableAt(`x\n\n${TABLE}`, `x\n\n${TABLE}`.indexOf('12'));
  assert.equal(t.row, 2);
  assert.equal(t.column, 1);
  assert.equal(t.align, 'right');
  assert.equal(t.header, false);
  assert.equal(tableAt(TABLE, 2).header, true);
  assert.equal(tableAt('no table', 0), null);
});

test('tableEdit: rows', () => {
  const at = (word) => TABLE.indexOf(word);
  const edit = (word, cmd) => {
    const r = tableEdit(TABLE, at(word), cmd);
    return `${r.text.slice(0, r.start)}«${r.text.slice(r.start)}`;
  };
  assert.equal(edit('Apples', 'table-row-below'),
    '| Item   | Qty |\n| ------ | --: |\n| Apples |   3 |\n| «       |     |\n| Pears  |  12 |');
  assert.equal(edit('Apples', 'table-row-above'),
    '| Item   | Qty |\n| ------ | --: |\n| «       |     |\n| Apples |   3 |\n| Pears  |  12 |');
  // above the header: a new empty header, the old one becomes a row
  assert.equal(edit('Item', 'table-row-above'),
    '| «       |     |\n| ------ | --: |\n| Item   | Qty |\n| Apples |   3 |\n| Pears  |  12 |');
  assert.equal(edit('Apples', 'table-delete-row'), // the column gets narrower again
    '| Item  | Qty |\n| ----- | --: |\n| Pears« |  12 |');
  // deleting the header: the next row becomes the header
  assert.equal(edit('Item', 'table-delete-row'),
    '| Apples« |   3 |\n| ------ | --: |\n| Pears  |  12 |');
});

test('tableEdit: columns, alignment, delete table', () => {
  const r1 = tableEdit(TABLE, TABLE.indexOf('Apples'), 'table-col-right');
  assert.equal(r1.text, '| Item   |     | Qty |\n| ------ | --- | --: |\n| Apples |     |   3 |\n| Pears  |     |  12 |');
  assert.equal(`${r1.text.slice(0, r1.start)}«${r1.text.slice(r1.start)}`.split('\n')[2], '| Apples | «    |   3 |'); // cursor in the new cell
  const r2 = tableEdit(TABLE, TABLE.indexOf('3'), 'table-delete-col');
  assert.equal(r2.text, '| Item   |\n| ------ |\n| Apples |\n| Pears  |');
  const r3 = tableEdit(TABLE, TABLE.indexOf('Apples'), 'table-align-center');
  assert.equal(r3.text.split('\n')[1], '| :----: | --: |');
  const r4 = tableEdit(TABLE, TABLE.indexOf('3'), 'table-align-right'); // again = none
  assert.equal(r4.text.split('\n')[1], '| ------ | --- |');
  const doc = `Before\n\n${TABLE}\n\nAfter\n`;
  const r5 = tableEdit(doc, doc.indexOf('Pears'), 'table-delete');
  assert.equal(r5.text, 'Before\n\nAfter\n');
  assert.equal(tableEdit('plain', 0, 'table-delete'), null);
});

test('insertTable: on a blank line, or after the current paragraph; Column 1 selected', () => {
  const T = '| Column 1 | Column 2 | Column 3 |\n| -------- | -------- | -------- |\n|          |          |          |\n|          |          |          |';
  const { insertTable } = require('../src/renderer/tools.js');
  const show = (r) => `${r.text.slice(0, r.start)}«${r.text.slice(r.start, r.end)}»${r.text.slice(r.end)}`;
  const sel = `| «Column 1» | Column 2 | Column 3 |\n${T.split('\n').slice(1).join('\n')}`;
  assert.equal(show(insertTable('Intro\n\n\n\nEnd', 'Intro\n\n'.length)), `Intro\n\n${sel}\n\nEnd`);
  assert.equal(show(insertTable('one\ntw|o\n\nEnd'.replace('|', ''), 5)), `one\ntwo\n\n${sel}\n\nEnd`);
  assert.equal(show(insertTable('', 0)), sel);
  assert.equal(show(insertTable('para', 2)), `para\n\n${sel}`);
});

test('insertTable: any number of columns and rows; 0 rows = just the header', () => {
  const { insertTable } = require('../src/renderer/tools.js');
  assert.equal(insertTable('', 0, 2, 1).text,
    '| Column 1 | Column 2 |\n| -------- | -------- |\n|          |          |');
  assert.equal(insertTable('', 0, 1, 0).text, '| Column 1 |\n| -------- |');
  const wide = insertTable('', 0, 5, 3).text.split('\n');
  assert.equal(wide.length, 5);
  assert.equal(wide[0].split('|').length - 2, 5);
});

test('setBlockType: code block with a language', () => {
  const { codeLanguageAt } = require('../src/renderer/tools.js');
  // new block: the language goes after the fence
  assert.equal(run(setBlockType, 'a\n\nb«ody {}\n\nc', 'pre', { language: 'css' }), 'a\n\n```css\nbody {}\n```«\n\nc');
  assert.equal(run(setBlockType, 'x«', 'pre', { language: '' }), '```\nx\n```«');
  // inside a block: relabel only (never back to text), fence characters kept
  assert.equal(run(setBlockType, '```js\nle«t x;\n```', 'pre', { language: 'javascript' }), '```javascript\nle«t x;\n```');
  assert.equal(run(setBlockType, '~~~~\nle«t x;\n~~~~', 'pre', { language: 'ts' }), '~~~~ts\nle«t x;\n~~~~');
  assert.equal(run(setBlockType, '```python\nx«\n```', 'pre', { language: '' }), '```\nx«\n```');
  assert.equal(run(setBlockType, '```python\nx«\n```', 'pre', { language: 'python' }), '```python\nx«\n```');
  // a language can't break the fence: one word, no backticks
  assert.equal(run(setBlockType, 'x«', 'pre', { language: ' c`s s ' }), '```cs\nx\n```«');
  // content that starts with backticks gets a longer fence
  assert.equal(run(setBlockType, '«a\n``` b»', 'pre', { language: 'md' }), '«````md\na\n``` b\n````»');

  assert.equal(codeLanguageAt('```css\nbody {}\n```', 8), 'css');
  assert.equal(codeLanguageAt('```\nx\n```', 4), '');
  assert.equal(codeLanguageAt('~~~ js extra\nx\n~~~', 14), 'js');
  assert.equal(codeLanguageAt('plain', 1), null);
});

// ---------- Checklist (task list) ----------
{
  const { toggleTask } = require('../src/renderer/tools.js');

  test('Checklist: setBlockType makes task items, again turns them back into text', () => {
    assert.deepEqual(setBlockType('one\ntwo', 0, 7, 'task').text, '- [ ] one\n- [ ] two');
    assert.equal(setBlockType('- a\n- b', 0, 7, 'task').text, '- [ ] a\n- [ ] b');
    assert.equal(setBlockType('- [ ] one\n- [x] two', 0, 19, 'task').text, 'one\ntwo');
    assert.equal(setBlockType('- [x] done', 0, 10, 'ul').text, '- done');
  });

  test('Checklist: blockTypeAt reports task items', () => {
    assert.equal(blockTypeAt('- [ ] a', 3), 'task');
    assert.equal(blockTypeAt('1. [x] a', 4), 'task');
    assert.equal(blockTypeAt('- a', 2), 'ul');
    assert.equal(blockTypeAt('- [link](x)', 4), 'ul');
  });

  test('⌘L ticks and unticks the item at the cursor, keeping the cursor on its text', () => {
    assert.deepEqual(toggleTask('- [ ] milk', 8, 8), { text: '- [x] milk', start: 8, end: 8 });
    assert.deepEqual(toggleTask('- [x] milk', 8, 8), { text: '- [ ] milk', start: 8, end: 8 });
    assert.deepEqual(toggleTask('- [X] milk', 8, 8), { text: '- [ ] milk', start: 8, end: 8 });
    assert.deepEqual(toggleTask('  * [ ] nested', 10, 10).text, '  * [x] nested');
  });

  test('⌘L on lines that are not tasks makes them tasks (list items keep their marker)', () => {
    assert.deepEqual(toggleTask('buy milk', 3, 3), { text: '- [ ] buy milk', start: 9, end: 9 });
    assert.equal(toggleTask('- a\n1. b\n> quote', 0, 14).text, '- [ ] a\n1. [ ] b\n> - [ ] quote');
    // A mix: the tasks keep their state, the rest become tasks.
    assert.equal(toggleTask('- [x] done\n- todo', 0, 17).text, '- [x] done\n- [ ] todo');
  });

  test('⌘L on several tasks: ticks all, or unticks all when all are ticked', () => {
    assert.equal(toggleTask('- [ ] a\n- [x] b', 0, 15).text, '- [x] a\n- [x] b');
    assert.equal(toggleTask('- [x] a\n- [x] b', 0, 15).text, '- [ ] a\n- [ ] b');
    assert.equal(toggleTask('- [ ] a\n\n- [ ] b', 0, 16).text, '- [x] a\n\n- [x] b'); // blank lines skipped
  });

  test('⌘L leaves headings, code and tables alone', () => {
    assert.equal(toggleTask('# Heading', 3, 3), null);
    assert.equal(toggleTask('```\ncode\n```', 5, 5), null);
    assert.equal(toggleTask('| a | b |\n| - | - |', 2, 2), null);
    assert.equal(toggleTask('', 0, 0), null);
  });
}
