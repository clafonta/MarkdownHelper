const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseWikilink, wikilinkLabel, extractLinks, maskCode, createResolver, resolveLink, normalizePath,
} = require('../src/link-index.js');

test('parseWikilink splits target, heading and alias', () => {
  assert.deepEqual(parseWikilink('Note'), { target: 'Note', heading: null, alias: null });
  assert.deepEqual(parseWikilink('Note#Plan|the plan'), { target: 'Note', heading: 'Plan', alias: 'the plan' });
  assert.deepEqual(parseWikilink('#Only heading'), { target: '', heading: 'Only heading', alias: null });
  assert.deepEqual(parseWikilink('a/b/Note | x '), { target: 'a/b/Note', heading: null, alias: 'x' });
  assert.deepEqual(parseWikilink('Note#^block1'), { target: 'Note', heading: '^block1', alias: null });
});

test('wikilinkLabel shows the alias, else target > heading', () => {
  assert.equal(wikilinkLabel(parseWikilink('Note')), 'Note');
  assert.equal(wikilinkLabel(parseWikilink('Note#H')), 'Note > H');
  assert.equal(wikilinkLabel(parseWikilink('#H')), 'H');
  assert.equal(wikilinkLabel(parseWikilink('Note#H|x')), 'x');
});

test('extractLinks finds wikilinks, embeds and Markdown links to files, with line numbers', () => {
  const text = 'See [[Alpha]] and ![[pic.png]].\n\n[Beta](notes/beta.md#Intro) [web](https://x.com) [top](#top)\n[spaced](<my note.md>) [enc](my%20note.md)';
  const links = extractLinks(text);
  assert.deepEqual(links.map((l) => [l.kind, l.target, l.heading, l.embed, l.line]), [
    ['wiki', 'Alpha', null, false, 0],
    ['wiki', 'pic.png', null, true, 0],
    ['md', 'notes/beta.md', 'Intro', false, 2],
    ['md', 'my note.md', null, false, 3],
    ['md', 'my note.md', null, false, 3],
  ]);
  assert.equal(text.slice(links[0].start, links[0].end), '[[Alpha]]');
});

test('extractLinks ignores links in code and front matter', () => {
  const text = [
    '---',
    'related: "[[Hidden]]"',
    '---',
    'Real [[One]] and `[[Code]]` and ``a `[[Two]]` b``.',
    '```',
    '[[Fenced]]',
    '```',
    '~~~md',
    '[x](fenced.md)',
    '~~~',
    'After [[Three]]',
  ].join('\n');
  assert.deepEqual(extractLinks(text).map((l) => l.target), ['One', 'Three']);
  assert.equal(maskCode(text).length, text.length);
});

test('extractLinks skips empty wikilinks and does not double-count [[x]](y)', () => {
  assert.deepEqual(extractLinks('[[]] [[ ]] [[#]]').length, 0);
  const links = extractLinks('[[A]](b.md)');
  assert.deepEqual(links.map((l) => l.kind), ['wiki']);
});

test('normalizePath resolves . and .. and refuses to leave the vault', () => {
  assert.equal(normalizePath('a/./b/../c.md'), 'a/c.md');
  assert.equal(normalizePath('../x.md'), null);
});

const FILES = [
  'Home.md',
  'Projects/Plan.md',
  'Projects/Notes.md',
  'Archive/Notes.md',
  'Archive/2020/Plan.md',
  'images/pic.png',
  'deep/a/b/Unique.md',
  'Readme',
];

test('resolve: by name anywhere, case-insensitively', () => {
  const r = createResolver(FILES);
  assert.equal(r.resolve('home'), 'Home.md');
  assert.equal(r.resolve('Unique'), 'deep/a/b/Unique.md');
  assert.equal(r.resolve('Unique.md'), 'deep/a/b/Unique.md');
  assert.equal(r.resolve('Missing'), null);
});

test('resolve: same name in several folders prefers the linking note\'s folder, then the shortest path', () => {
  const r = createResolver(FILES);
  assert.equal(r.resolve('Notes', 'Archive/2020/Plan.md'), 'Archive/Notes.md'); // shallower wins
  assert.equal(r.resolve('Notes', 'Projects/Plan.md'), 'Projects/Notes.md'); // same folder wins
  assert.equal(r.resolve('Notes', 'Archive/Notes.md'), 'Archive/Notes.md');
  assert.equal(r.resolve('Plan', 'Home.md'), 'Projects/Plan.md'); // 2 levels beats 3
  assert.equal(r.resolve('Plan', 'Archive/2020/Plan.md'), 'Archive/2020/Plan.md');
});

test('resolve: paths from the root, from the note\'s folder, or as a path suffix', () => {
  const r = createResolver(FILES);
  assert.equal(r.resolve('Archive/Notes', 'Projects/Plan.md'), 'Archive/Notes.md');
  assert.equal(r.resolve('2020/Plan', 'Home.md'), 'Archive/2020/Plan.md'); // suffix
  assert.equal(r.resolve('/Projects/Notes'), 'Projects/Notes.md');
  assert.equal(r.resolve('../Home', 'Projects/Plan.md'), 'Home.md');
  assert.equal(r.resolve('./Notes', 'Archive/2020/Plan.md'), null); // relative only
  assert.equal(r.resolve('../../../Home', 'Projects/Plan.md'), null);
});

test('resolve: other files need their extension; [[#H]] is the note itself', () => {
  const r = createResolver(FILES);
  assert.equal(r.resolve('pic'), null);
  assert.equal(r.resolve('pic.png'), 'images/pic.png');
  assert.equal(r.resolve('Readme'), 'Readme');
  assert.equal(r.resolve('', 'Projects/Plan.md'), 'Projects/Plan.md');
});

test('resolveMd: Markdown links are relative to the note (or the vault root with /)', () => {
  const r = createResolver(FILES);
  assert.equal(r.resolveMd('Notes.md', 'Projects/Plan.md'), 'Projects/Notes.md');
  assert.equal(r.resolveMd('../Home.md', 'Projects/Plan.md'), 'Home.md');
  assert.equal(r.resolveMd('/images/pic.png', 'Projects/Plan.md'), 'images/pic.png');
  assert.equal(r.resolveMd('Plan.md', 'Home.md'), null);
});

test('resolveLink dispatches on the link kind', () => {
  const r = createResolver(FILES);
  const [wiki, md] = extractLinks('[[Notes]] [n](../Home.md)');
  assert.equal(resolveLink(wiki, r, 'Projects/Plan.md'), 'Projects/Notes.md');
  assert.equal(resolveLink(md, r, 'Projects/Plan.md'), 'Home.md');
});

test('linkFor: the name alone when it is unique, else the path without .md', () => {
  const r = createResolver(FILES);
  assert.equal(r.linkFor('deep/a/b/Unique.md'), 'Unique');
  assert.equal(r.linkFor('Archive/Notes.md', 'Home.md'), 'Archive/Notes');
  assert.equal(r.linkFor('images/pic.png'), 'pic.png');
  for (const f of FILES) assert.equal(r.resolve(r.linkFor(f, 'Home.md'), 'Home.md'), f);
});

const { renameMapper, relativePath, rewriteForRename } = require('../src/link-index.js');

function renamed(files, from, to) {
  const move = renameMapper(from, to);
  return { move, oldR: createResolver(files), newR: createResolver(files.map(move)) };
}

test('relativePath and renameMapper', () => {
  assert.equal(relativePath('a/b', 'a/c/d.md'), '../c/d.md');
  assert.equal(relativePath('', 'x/y.md'), 'x/y.md');
  assert.equal(relativePath('a', 'a/y.md'), 'y.md');
  const move = renameMapper('Projects', 'Work');
  assert.equal(move('Projects/Plan.md'), 'Work/Plan.md');
  assert.equal(move('ProjectsX/a.md'), 'ProjectsX/a.md');
});

test('rewriteForRename: wikilinks follow a renamed note, keeping heading, alias and !', () => {
  const files = ['Home.md', 'Projects/Plan.md', 'pic.png'];
  const { move, oldR, newR } = renamed(files, 'Projects/Plan.md', 'Projects/Roadmap.md');
  const text = 'See [[Plan]], [[Plan#Goals|goals]], ![[Plan]], [[Home]] and `[[Plan]]`.';
  const out = rewriteForRename(text, 'Home.md', 'Home.md', oldR, newR, move);
  assert.equal(out.text, 'See [[Roadmap]], [[Roadmap#Goals|goals]], ![[Roadmap]], [[Home]] and `[[Plan]]`.');
  assert.equal(out.count, 3);
});

test('rewriteForRename: a name that becomes ambiguous gets a path', () => {
  const files = ['Home.md', 'a/Plan.md', 'b/Draft.md'];
  const { move, oldR, newR } = renamed(files, 'b/Draft.md', 'b/Plan.md');
  // [[Draft]] → b/Plan.md, but "Plan" alone would resolve to a/Plan.md from Home.md (same depth, a < b)
  const out = rewriteForRename('[[Draft]] and [[Plan]]', 'Home.md', 'Home.md', oldR, newR, move);
  assert.equal(out.text, '[[b/Plan]] and [[Plan]]');
});

test('rewriteForRename: Markdown links get a new relative destination', () => {
  const files = ['Home.md', 'Projects/Plan.md', 'Projects/my notes.md'];
  const { move, oldR, newR } = renamed(files, 'Projects', 'Work/Projects');
  const text = '[p](Projects/Plan.md#Goals "t") [n](<Projects/my notes.md>) [e](Projects/my%20notes.md) [w](https://x.y/Projects/Plan.md)';
  const out = rewriteForRename(text, 'Home.md', 'Home.md', oldR, newR, move);
  assert.equal(out.text, '[p](Work/Projects/Plan.md#Goals "t") [n](<Work/Projects/my notes.md>) [e](Work/Projects/my%20notes.md) [w](https://x.y/Projects/Plan.md)');
  assert.equal(out.count, 3);
});

test('rewriteForRename: a note that moved fixes its own relative links; name links still resolve', () => {
  const files = ['Home.md', 'Projects/Plan.md', 'Projects/Notes.md'];
  const { move, oldR, newR } = renamed(files, 'Projects', 'Archive/Projects');
  const text = '[home](../Home.md) [n](Notes.md) [[Home]] [[Notes]]';
  const out = rewriteForRename(text, 'Projects/Plan.md', 'Archive/Projects/Plan.md', oldR, newR, move);
  assert.equal(out.text, '[home](../../Home.md) [n](Notes.md) [[Home]] [[Notes]]');
  assert.equal(out.count, 1);
});

test('rewriteForRename leaves the text alone when nothing pointed at the renamed file', () => {
  const files = ['Home.md', 'Other.md'];
  const { move, oldR, newR } = renamed(files, 'Other.md', 'Else.md');
  const text = '[[Home]] [[Missing]] [[#Top]]';
  assert.deepEqual(rewriteForRename(text, 'Home.md', 'Home.md', oldR, newR, move), { text, count: 0 });
});
