const test = require('node:test');
const assert = require('node:assert/strict');
const { formatTables, quickScrub, joinLines } = require('../src/renderer/tools.js');

const GOOD = [
  '| Shortcut | Action |',
  '| -------- | ------ |',
  '| Cmd + Z  | Undo   |',
  '| Tab      | Indent |',
].join('\n');

test('splits rows that were merged onto one line (two lines)', () => {
  const bad = '| Shortcut | Action | | -------- | ------ |\n| Cmd + Z  | Undo   | | Tab      | Indent |';
  assert.equal(formatTables(bad), GOOD);
});

test('splits a whole table merged onto a single line', () => {
  const bad = '| Shortcut | Action | | -------- | ------ | | Cmd + Z  | Undo   | | Tab      | Indent |';
  assert.equal(formatTables(bad), GOOD);
});

test('aligns a valid but ragged table', () => {
  const ragged = '|Shortcut|Action|\n|-|-|\n|Cmd + Z|Undo|\n| Tab | Indent |';
  assert.equal(formatTables(ragged), GOOD);
});

test('is idempotent on a well-formatted table', () => {
  assert.equal(formatTables(GOOD), GOOD);
});

test('works without leading/trailing pipes and pads short rows', () => {
  const input = 'a | b | c\n--- | --- | ---\n1 | 2';
  assert.equal(formatTables(input), '| a   | b   | c   |\n| --- | --- | --- |\n| 1   | 2   |     |');
});

test('keeps legitimately empty cells', () => {
  const input = '| a | b |\n| --- | --- |\n|  | x |';
  assert.equal(formatTables(input), '| a   | b   |\n| --- | --- |\n|     | x   |');
});

test('preserves column alignment markers', () => {
  const input = '| Left | Center | Right |\n|:--|:-:|--:|\n| a | b | c |';
  assert.equal(formatTables(input), [
    '| Left | Center | Right |',
    '| :--- | :----: | ----: |',
    '| a    |   b    |     c |',
  ].join('\n'));
});

test('keeps escaped pipes inside cells', () => {
  const input = '| Expr | Meaning |\n| --- | --- |\n| a \\| b | or |';
  assert.equal(formatTables(input), '| Expr   | Meaning |\n| ------ | ------- |\n| a \\| b | or      |');
});

test('leaves surrounding text, code fences and non-tables untouched', () => {
  const input = [
    '# Title',
    'Some text with a | pipe.',
    '',
    '```',
    '|a|b|',
    '|-|-|',
    '```',
    '',
    '|x|y|',
    '|-|-|',
    '|1|2|',
    '',
    'After.',
  ].join('\n');
  const expected = input.replace('|x|y|\n|-|-|\n|1|2|', '| x   | y   |\n| --- | --- |\n| 1   | 2   |');
  assert.equal(formatTables(input), expected);
});

test('only reformats from the header row when a paragraph line precedes the table', () => {
  const input = 'intro | text\n| a | b |\n| --- | --- |\n| 1 | 2 |';
  assert.equal(formatTables(input), 'intro | text\n| a   | b   |\n| --- | --- |\n| 1   | 2   |');
});

test('formats multiple tables and keeps trailing newline', () => {
  const input = '|a|b|\n|-|-|\n\ntext\n\n|c|\n|-|\n';
  assert.equal(formatTables(input), '| a   | b   |\n| --- | --- |\n\ntext\n\n| c   |\n| --- |\n');
});

test('quickScrub removes pipes, leading indentation and double spaces', () => {
  const input = '| Name  | Qty |\n|-------|-----|\n|  Apples |  3 |\n\n    indented   line\n\n\tTabbed\there\n\nKeep a|b and a\\|c';
  assert.equal(quickScrub(input),
    'Name Qty\n------- -----\nApples 3\n\nindented line\n\nTabbed\there\n\nKeep a b and a c');
});

test('quickScrub joins a lowercase line across blank lines', () => {
  assert.equal(quickScrub('This is a line that should be appended\n\nand this.'),
    'This is a line that should be appended and this.');
  assert.equal(quickScrub('first part\n\n\n  second part'), 'first part second part');
  assert.equal(quickScrub('Ends here.\n\nnew paragraph'), 'Ends here.\n\nnew paragraph');
  assert.equal(quickScrub('No period\n\nUppercase start'), 'No period\n\nUppercase start');
  assert.equal(quickScrub('| a | b |\n\nlowercase'), 'a b\n\nlowercase');
});

test('quickScrub removes leading quote pipes and rejoins the quoted text', () => {
  assert.equal(quickScrub('| This is quoted text that\n| wraps onto the next line.'),
    'This is quoted text that wraps onto the next line.');
  assert.equal(quickScrub('  │ │ nested quote\n  │ │ continues'), 'nested quote continues');
  assert.equal(quickScrub('| First paragraph.\n|\n| Second paragraph.'), 'First paragraph.\n\nSecond paragraph.');
  assert.equal(quickScrub('| a | b |\n| c | d |'), 'a b\nc d'); // still a table
  assert.equal(quickScrub('▎ Quoted with a quarter block that\n▎ wraps here.\n▎\n▎ Next.'),
    'Quoted with a quarter block that wraps here.\n\nNext.');
  assert.equal(quickScrub('stray▎bar'), 'stray bar');
});

test('quickScrub keeps table rows on their own lines', () => {
  assert.equal(quickScrub('| Name | Qty |\n|------|-----|\n| apples | 3 |\nmore text\nhere'),
    'Name Qty\n------ -----\napples 3\nmore text here');
  assert.equal(quickScrub('│ a │ b │\n│ c │ d │'), 'a b\nc d');
  assert.equal(quickScrub('Intro without period\n| x | y |'), 'Intro without period\nx y');
  assert.equal(quickScrub('keep a|b\nand more'), 'keep a b and more');
});

test('quickScrub keeps line breaks and blank lines, normalizes CRLF', () => {
  assert.equal(quickScrub('a  b\r\n\r\n   C  \r\n'), 'a b\n\nC\n');
});

test('quickScrub rejoins terminal-wrapped bullets', () => {
  const pad = ' '.repeat(40);
  const input = [
    `  Decisions for you:${pad}`,
    `  - "Double spaces" appears twice. If you meant something else, tell me and I'll${pad}`,
    `    add it.${pad}`,
    `  - The old behaviour is gone. If you still${pad}`,
    `    want joining, I can fold it into Quick Scrub or bring it back as its own menu item.${pad}`,
    `      - nested item that`,
    `        wraps`,
    `  Next paragraph`,
  ].join('\n');
  assert.equal(quickScrub(input), [
    'Decisions for you:',
    `- "Double spaces" appears twice. If you meant something else, tell me and I'll add it.`,
    '- The old behaviour is gone. If you still want joining, I can fold it into Quick Scrub or bring it back as its own menu item.',
    '- nested item that wraps',
    'Next paragraph',
  ].join('\n'));
});

test('quickScrub removes box-drawing pipes', () => {
  assert.equal(quickScrub('│ a │ b │'), 'a b');
});

test('quickScrub leaves clean text alone', () => {
  const doc = '# Title\n\nA sentence with single spaces.\n- item\n';
  assert.equal(quickScrub(doc), doc);
});

test('joinLines still joins paragraph lines', () => {
  assert.equal(joinLines('a\nb\n\nc\nd\n'), 'a b\n\nc d\n');
});

test('joinLines leaves tables, lists, code and headings alone', () => {
  const input = [
    '# Heading',
    'wrapped paragraph',
    'continues here',
    '',
    '- item one',
    '- item two',
    '  continued item',
    '1. first',
    '2. second',
    '',
    '| a | b |',
    '| --- | --- |',
    '| 1 | 2 |',
    '',
    '```js',
    'const a = 1;',
    'const b = 2;',
    '```',
    '',
    '    indented code',
    '    more code',
    '',
    'last',
    'para',
    '',
  ].join('\n');
  const expected = input
    .replace('wrapped paragraph\ncontinues here', 'wrapped paragraph continues here')
    .replace('last\npara', 'last para');
  assert.equal(joinLines(input), expected);
});

test('joinLines joins blockquote paragraphs under one marker', () => {
  const input = '> Tip: select some text\n> to only join lines.\n\n> - a\n> - b';
  assert.equal(joinLines(input), '> Tip: select some text to only join lines.\n\n> - a\n> - b');
});

test('joinLines does not break a table directly after a paragraph', () => {
  const input = 'Intro line\nwraps\n| a | b |\n| --- | --- |\n| 1 | 2 |';
  assert.equal(joinLines(input), 'Intro line wraps\n| a | b |\n| --- | --- |\n| 1 | 2 |');
});

test('joinLines leaves the welcome document structure intact', () => {
  const doc = '## Features\n\n- Live preview\n- Dark mode\n\n```js\nconsole.log(1);\n```\n\n| Shortcut | Action |\n| -------- | ------ |\n| Cmd + Z  | Undo   |\n';
  assert.equal(joinLines(doc), doc);
});

test('quickScrub joins paragraph lines the terminal wrapped at the same indent', () => {
  const input = '  First line of a paragraph   \n  That the terminal wrapped.   \n\n  - a bullet\n  - another';
  assert.equal(quickScrub(input),
    'First line of a paragraph That the terminal wrapped.\n\n- a bullet\n- another');
});

test('quickScrub joins a lowercase line onto a line that does not end in a period', () => {
  assert.equal(quickScrub('- a bullet that\nwraps here.\n- next'), '- a bullet that wraps here.\n- next');
  assert.equal(quickScrub('- ends a sentence.\nlowercase start'), '- ends a sentence.\nlowercase start');
  assert.equal(quickScrub('- no period\nUppercase start'), '- no period\nUppercase start');
});

// ---------- changeCase ----------
const { changeCase } = require('../src/renderer/tools.js');

test('changeCase upper/lower on plain Markdown text', () => {
  assert.equal(changeCase('# Hello World\n\nSome *Text* and **More**.', 'upper'), '# HELLO WORLD\n\nSOME *TEXT* AND **MORE**.');
  assert.equal(changeCase('- Item ONE\n- Item Two', 'lower'), '- item one\n- item two');
});

test('changeCase leaves code, URLs, HTML tags and entities alone', () => {
  const src = 'See [the Docs](https://Example.com/Guide "Title") and `npm Run Build`, <span class="Big">Hi</span> &nbsp; www.Site.com/Path or Me@Mail.com';
  assert.equal(
    changeCase(src, 'upper'),
    'SEE [THE DOCS](https://Example.com/Guide "Title") AND `npm Run Build`, <span class="Big">HI</span> &nbsp; www.Site.com/Path OR Me@Mail.com',
  );
});

test('changeCase skips fenced and indented code but not list continuations', () => {
  const src = [
    'Intro text',
    '```js',
    'const Value = 1;',
    '```',
    '',
    '    indented Code',
    '',
    '- List item',
    '',
    '    continued Paragraph',
  ].join('\n');
  assert.equal(changeCase(src, 'upper'), [
    'INTRO TEXT',
    '```js',
    'const Value = 1;',
    '```',
    '',
    '    indented Code',
    '',
    '- LIST ITEM',
    '',
    '    CONTINUED PARAGRAPH',
  ].join('\n'));
});

test('changeCase keeps reference definitions and (whole document) front matter', () => {
  const src = '---\nTitle: My Post\n---\n# Post\n\n[Ref]: https://X.com/A\nText';
  assert.equal(changeCase(src, 'lower', { wholeDocument: true }), '---\nTitle: My Post\n---\n# post\n\n[Ref]: https://X.com/A\ntext');
  // A selection that starts with a rule isn't front matter.
  assert.equal(changeCase('---\nAbc\n---', 'lower'), '---\nabc\n---');
});

test('changeCase leaves table structure intact', () => {
  assert.equal(changeCase('| Name | Role |\n| :--- | ---: |\n| Ada | Eng |', 'upper'), '| NAME | ROLE |\n| :--- | ---: |\n| ADA | ENG |');
});

// ---------- Title Case / Sentence case ----------

test('Title Case: short words lowercase except first/last/after a colon; acronyms and brands kept', () => {
  assert.equal(changeCase('# the lord of the rings: the return of the king', 'title'), '# The Lord of the Rings: The Return of the King');
  assert.equal(changeCase('- get an iPhone from the NASA store\n- what is it for', 'title'), '- Get an iPhone from the NASA Store\n- What Is It For');
  assert.equal(changeCase('A TALE OF TWO CITIES', 'title'), 'A Tale of Two Cities'); // all caps: no acronyms to keep
  assert.equal(changeCase('a well-known fact', 'title'), 'A Well-Known Fact');
});

test('Sentence case: capitalizes sentence starts across wrapped lines, keeps acronyms, fixes "i"', () => {
  assert.equal(
    changeCase('Use The NASA API On My iPhone And i Think\nIt Continues Here. Next Sentence!', 'sentence'),
    'Use the NASA API on my iPhone and I think\nit continues here. Next sentence!',
  );
  assert.equal(changeCase('THIS IS ALL CAPS. SECOND ONE.', 'sentence'), 'This is all caps. Second one.');
  // A shouted run inside a mixed line is re-cased; a lone acronym is kept.
  assert.equal(changeCase('THIS LINE WAS SHOUTED. it uses the NASA API.', 'sentence'), 'This line was shouted. It uses the NASA API.');
  assert.equal(changeCase('READ THIS NOW about NASA', 'title'), 'Read This Now About NASA');
  assert.equal(changeCase('| Name Here | Some Role |\n| --- | --- |\n| Big Cell | Other Cell |', 'sentence'),
    '| Name here | Some role |\n| --- | --- |\n| Big cell | Other cell |');
});

test('Title/Sentence case skip code and URLs in Markdown; markdown:false changes everything', () => {
  assert.equal(changeCase('read [the docs](https://X.com/A) and `npm Run`', 'title'), 'Read [the Docs](https://X.com/A) and `npm Run`');
  assert.equal(changeCase('```\nconst Value\n```\nthe end', 'title'), '```\nconst Value\n```\nThe End');
  assert.equal(changeCase('hello world. again', 'sentence', { markdown: false }), 'Hello world. Again');
});

// ---------- Clean up pasted text ----------
const { cleanUpText, toTable } = require('../src/renderer/tools.js');

test('cleanUpText rejoins hyphenated words, collapses spaces, converts bullets', () => {
  const src = 'The exam-\nple shows a fact.   Too   many  spaces.\n• First bullet\n  ◦ Nested\n– Dash item';
  assert.equal(cleanUpText(src), 'The example\nshows a fact. Too many spaces.\n- First bullet\n  - Nested\n- Dash item');
});

test('cleanUpText fixes odd spaces, invisible characters, trailing spaces and extra blank lines', () => {
  const src = 'no break​ here­   \n\n\n\nhard break  \nnext line';
  assert.equal(cleanUpText(src), 'no break here\n\nhard break  \nnext line');
});

test('cleanUpText leaves code and tables alone (only code\'s trailing spaces go)', () => {
  const src = '```\nkeep   this  \n```\n\n| a  | b |\n| -- | - |\n| 1  | 2 |';
  assert.equal(cleanUpText(src), src.replace('this  ', 'this'));
});

// ---------- Convert to table ----------

test('toTable converts tab-, comma- (quoted), and space-separated rows', () => {
  assert.equal(toTable('Name\tRole\nAda\tEngineer'), '| Name | Role     |\n| ---- | -------- |\n| Ada  | Engineer |');
  assert.equal(toTable('Name,Role\n"Smith, J",Lead'), '| Name     | Role |\n| -------- | ---- |\n| Smith, J | Lead |');
  assert.equal(toTable('Product    Units\nWidget     12'), '| Product | Units |\n| ------- | ----- |\n| Widget  | 12    |');
});

test('toTable escapes pipes, pads short rows, and leaves non-tabular text alone', () => {
  assert.equal(toTable('a\tb\tc\nx|y\t1'), '| a    | b   | c   |\n| ---- | --- | --- |\n| x\\|y | 1   |     |');
  assert.equal(toTable('Just a sentence, with a comma.'), 'Just a sentence, with a comma.');
});

test('formatTables turns a box-drawn terminal table into Markdown', () => {
  const input = [
    'Before',
    '┌────┬──────────────┬────────┐',
    '│ ID │ Service      │ Status │',
    '├────┼──────────────┼────────┤',
    '│ 1  │ Auth API     │ Online │',
    '│ 2  │ Billing      │ Active │',
    '│ 3  │ Search Index │ Down   │',
    '└────┴──────────────┴────────┘',
    'After',
  ].join('\n');
  assert.equal(formatTables(input), [
    'Before',
    '',
    '| ID  | Service      | Status |',
    '| --- | ------------ | ------ |',
    '| 1   | Auth API     | Online |',
    '| 2   | Billing      | Active |',
    '| 3   | Search Index | Down   |',
    '',
    'After',
  ].join('\n'));
});

test('formatTables converts ASCII (MySQL) and psql tables', () => {
  const mysql = '+----+-------+\n| id | name  |\n+----+-------+\n|  1 | alice |\n+----+-------+';
  assert.equal(formatTables(mysql), '| id  | name  |\n| --- | ----- |\n| 1   | alice |');
  const psql = ' id | name\n----+-------\n  1 | alice\n(1 row)';
  assert.equal(formatTables(psql), '| id  | name  |\n| --- | ----- |\n| 1   | alice |\n\n(1 row)');
});

test('formatTables: double / rounded borders, wrapped cells, no header divider', () => {
  const double = [
    '╔══════╦═══════╗',
    '║ Name ║ Notes ║',
    '╠══════╬═══════╣',
    '║ a    ║ wraps ║',
    '║      ║ here  ║',
    '╟──────╫───────╢',
    '║ b    ║ x|y   ║',
    '╚══════╩═══════╝',
  ].join('\n');
  // Dividers between body rows: the lines between two of them are one row.
  assert.equal(formatTables(double), '| Name | Notes      |\n| ---- | ---------- |\n| a    | wraps here |\n| b    | x\\|y       |');
  assert.equal(formatTables('╭───┬───╮\n│ a │ b │\n│ 1 │ 2 │\n╰───┴───╯'), '| a   | b   |\n| --- | --- |\n| 1   | 2   |');
});

test('formatTables leaves terminal tables in code fences, rules and underlines alone', () => {
  const input = '```\n┌───┐\n│ a │\n└───┘\n```\n\n---\n\nText\n===\n\n+ list item';
  assert.equal(formatTables(input), input);
});

test('alignedToTable splits terminal output by column position', () => {
  const { alignedToTable } = require('../src/renderer/tools.js');
  // Empty cell (PORTS), spaces inside cells and in a header (CONTAINER ID, 2 hours ago).
  const docker = [
    'CONTAINER ID   IMAGE     CREATED       PORTS     NAMES',
    'a1b2c3d4e5f6   nginx     2 hours ago   80/tcp    web',
    '0f9e8d7c6b5a   redis:7   3 days ago              cache',
  ].join('\n');
  assert.equal(alignedToTable(docker), [
    '| CONTAINER ID | IMAGE   | CREATED     | PORTS  | NAMES |',
    '| ------------ | ------- | ----------- | ------ | ----- |',
    '| a1b2c3d4e5f6 | nginx   | 2 hours ago | 80/tcp | web   |',
    '| 0f9e8d7c6b5a | redis:7 | 3 days ago  |        | cache |',
  ].join('\n'));
  // Right-aligned numbers one space apart; "Mounted on" stays one header.
  const df = 'Filesystem  Size  Used Avail Mounted on\n/dev/disk1  460G   15G  300G /\ndevfs       207K  207K    0B /dev';
  assert.equal(alignedToTable(df), [
    '| Filesystem | Size | Used | Avail | Mounted on |',
    '| ---------- | ---- | ---- | ----- | ---------- |',
    '| /dev/disk1 | 460G | 15G  | 300G  | /          |',
    '| devfs      | 207K | 207K | 0B    | /dev       |',
  ].join('\n'));
});

test('alignedToTable: an underline row gives the columns; the last column runs to the end', () => {
  const { alignedToTable } = require('../src/renderer/tools.js');
  assert.equal(alignedToTable('Package    Version\n---------- -------\npip        24.0'),
    '| Package | Version |\n| ------- | ------- |\n| pip     | 24.0    |');
  assert.equal(alignedToTable('  PID CMD\n  123 -zsh\n 4567 node server.js --port 3000'),
    '| PID  | CMD                        |\n| ---- | -------------------------- |\n| 123  | -zsh                       |\n| 4567 | node server.js --port 3000 |');
  assert.equal(alignedToTable('Just a sentence.'), 'Just a sentence.');
  assert.equal(alignedToTable('one line only   here'), 'one line only   here');
});

test('cleanUp: whole document = safe fixes only; a selection is also scrubbed', () => {
  const { cleanUp, cleanUpText, quickScrub } = require('../src/renderer/tools.js');
  const doc = '| a | b |\n| - | - |\n| 1 | 2 |\n\n• first  item\n\nan exam-\nple here\n';
  assert.equal(cleanUp(doc, { wholeDocument: true }), cleanUpText(doc, { wholeDocument: true }));
  assert.match(cleanUp(doc, { wholeDocument: true }), /^\| a \| b \|/); // table kept
  const sel = '│ wrapped terminal\n│   line that continues\n• a  bullet';
  assert.equal(cleanUp(sel), quickScrub(cleanUpText(sel)));
  assert.equal(cleanUp(sel), 'wrapped terminal line that continues\n- a bullet');
});

describeCleanUpCode();
function describeCleanUpCode() {
  const { cleanUp } = require('../src/renderer/tools.js');
  const F = '```';
  const whole = (t) => cleanUp(t, { wholeDocument: true });
  const block = (lang, body) => `${F}${lang}\n${body}\n${F}`;

  test('Clean Up, code blocks: never reflowed, in a selection or the whole document', () => {
    const doc = `Some  text\n\n${block('python', 'def f(x):\n    if x:   # check\n        return  1')}\n\nafter`;
    const expected = `Some text\n\n${block('python', 'def f(x):\n    if x:   # check\n        return  1')}\n\nafter`;
    assert.equal(whole(doc), expected);
    assert.equal(cleanUp(doc), expected);
  });

  test('Clean Up, code blocks: invisible / no-break characters, trailing spaces, blank runs', () => {
    const nb = '\u00A0';
    const body = `def f():\u200B   \n${nb}${nb}${nb}${nb}return 1\t\n\n\n\nx = 2`;
    assert.equal(whole(block('python', body)), block('python', 'def f():\n    return 1\n\nx = 2'));
  });

  test('Clean Up, code blocks: smart quotes and dashes, except in prose blocks', () => {
    const body = 'print(\u201Chello\u201D, \u2018x\u2019)\ncurl \u2014silent \u2013v 5\u22121 \u2026';
    assert.equal(whole(block('python', body)), block('python', 'print("hello", \'x\')\ncurl --silent -v 5-1 ...'));
    assert.equal(whole(block('bash', '')), block('bash', '')); // empty block is fine
    const prose = 'He said \u201Chi\u201D \u2014 twice';
    assert.equal(whole(block('markdown', prose)), block('markdown', prose));
    assert.equal(whole(block('', prose)), block('', prose));
  });

  test('Clean Up, code blocks: shell prompts and continuation lines', () => {
    const body = '$ npm install \\\n>   --save-dev x\nadded 1 package\n$ ls -la\n❯ git status\nPS C:\\work> dir';
    assert.equal(whole(block('bash', body)),
      block('bash', 'npm install \\\n  --save-dev x\nadded 1 package\nls -la\ngit status\ndir'));
    // "> " without a continued command, and $variables, stay.
    const keep = 'echo hi > out.txt\n> not a continuation\n$x = 1;';
    assert.equal(whole(block('php', keep)), block('php', keep));
  });

  test('Clean Up, code blocks: Python session prompts, only in a session', () => {
    assert.equal(whole(block('python', '>>> def f():\n...     return 1\n...\n>>> f()\n1')),
      block('python', 'def f():\n    return 1\n\nf()\n1'));
    const rest = 'def f(*args):\n    ...';
    assert.equal(whole(block('python', rest)), block('python', rest)); // Ellipsis, no >>> anywhere
  });

  test('Clean Up, code blocks: consecutive line numbers are removed with their gutter', () => {
    assert.equal(whole(block('js', ' 9  function f() {\n10    return 1;\n11  }')),
      block('js', 'function f() {\n  return 1;\n}'));
    assert.equal(whole(block('', '1 | a = 1\n2 | b = 2')), block('', 'a = 1\nb = 2'));
    assert.equal(whole(block('py', '1: x = 1\n2:\n3: y = 2')), block('py', 'x = 1\n\ny = 2'));
    // A gap is fine where the blank line had no number.
    assert.equal(whole(block('py', '1 x = 1\n\n3 y = 2')), block('py', 'x = 1\n\ny = 2'));
    // Numbers that are data, not a gutter, stay.
    for (const keep of ['200 OK\n404 Not Found', '1 apple\n1 banana', '3 x\n2 y', '42 is the answer']) {
      assert.equal(whole(block('', keep)), block('', keep), keep);
    }
  });

  test('Clean Up, code blocks: a selection that starts inside a block knows it is code', () => {
    const before = `Intro\n\n${F}bash\n$ echo one\n`;
    const selected = '$ echo   two\n```\n\nwrapped  line\nthat continues';
    assert.equal(cleanUp(selected, { before }), 'echo   two\n```\n\nwrapped line that continues');
    // Without a fence open before it, the same text is prose.
    assert.equal(cleanUp('$ echo   two', { before: 'Intro\n' }), '$ echo two');
  });

  test('Clean Up, code blocks: several blocks and an indented block, text between scrubbed', () => {
    const doc = `│ intro that\n│ wraps\n\n${block('js', 'a( )')}\n${block('sh', '$ ls')}\n\nmid  text\n\n    indented\u00A0code   \n\nend`;
    assert.equal(cleanUp(doc), `intro that wraps\n\n${block('js', 'a( )')}\n${block('sh', 'ls')}\n\nmid text\n\n    indented code\n\nend`);
  });
}
