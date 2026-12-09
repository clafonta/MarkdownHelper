const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Vault } = require('../src/vault.js');

async function makeVault(files) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mdh-vault-'));
  for (const [rel, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await fs.writeFile(path.join(root, rel), text);
  }
  return root;
}

const waitFor = async (check, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
};

test('indexes notes and answers backlinks, outgoing links and the graph', async () => {
  const root = await makeVault({
    'Home.md': '# Home\nSee [[Plan]] and [[Missing]].\n',
    'Projects/Plan.md': 'Back to [[Home#Top|home]].\n```\n[[Home]]\n```\n',
    'Projects/Notes.md': 'Plan: [plan](Plan.md)\nAgain [[Plan]]',
    '.git/HEAD': 'ref: x',
    'node_modules/x/Home.md': '[[Plan]]',
    'img/a.png': 'x',
  });
  const vault = new Vault(root);
  await vault.ready;
  try {
    assert.deepEqual([...vault.files].sort(), ['Home.md', 'Projects/Notes.md', 'Projects/Plan.md', 'img/a.png']);
    assert.deepEqual(vault.backlinks('Projects/Plan.md'), [
      { from: 'Home.md', count: 1, mentions: [{ line: 1, context: 'See [[Plan]] and [[Missing]].' }] },
      { from: 'Projects/Notes.md', count: 2, mentions: [{ line: 0, context: 'Plan: [plan](Plan.md)' }, { line: 1, context: 'Again [[Plan]]' }] },
    ]);
    assert.deepEqual(vault.backlinks('Home.md').map((b) => b.from), ['Projects/Plan.md']); // not the fenced one
    assert.deepEqual(vault.outgoing('Home.md').map((l) => l.resolved), ['Projects/Plan.md', null]);
    const graph = vault.graph();
    assert.ok(graph.nodes.some((n) => n.id === '?Missing' && n.unresolved));
    assert.equal(graph.edges.length, 4); // Home→Plan, Home→?Missing, Plan→Home, Notes→Plan (deduplicated)
    assert.equal(vault.rel(path.join(root, 'Projects', 'Plan.md')), 'Projects/Plan.md');
    assert.equal(vault.rel(path.join(root, '..', 'x.md')), null);
  } finally {
    vault.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('follows changes on disk: edits, new files, deletions, renamed folders', async () => {
  const root = await makeVault({ 'A.md': 'nothing yet', 'sub/B.md': '# B' });
  const changes = [];
  const vault = new Vault(root, (paths) => changes.push(paths));
  await vault.ready;
  try {
    assert.equal(vault.backlinks('sub/B.md').length, 0);
    await fs.writeFile(path.join(root, 'A.md'), 'now [[B]]');
    assert.ok(await waitFor(() => vault.backlinks('sub/B.md').length === 1), 'edit noticed');
    await fs.writeFile(path.join(root, 'C.md'), '[[B]] too');
    assert.ok(await waitFor(() => vault.backlinks('sub/B.md').length === 2), 'new file noticed');
    await fs.rename(path.join(root, 'sub'), path.join(root, 'moved'));
    assert.ok(await waitFor(() => vault.files.has('moved/B.md') && !vault.files.has('sub/B.md')), 'folder rename noticed');
    assert.equal(vault.backlinks('moved/B.md').length, 2); // [[B]] still resolves by name
    await fs.rm(path.join(root, 'C.md'));
    assert.ok(await waitFor(() => !vault.files.has('C.md')), 'deletion noticed');
    assert.ok(changes.length > 0);
  } finally {
    vault.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('renamePlan / applyRename rewrite links on disk, keeping line endings and skipping open notes', async () => {
  const root = await makeVault({
    'Home.md': 'See [[Plan]] and [p](Projects/Plan.md).\r\nBye\r\n',
    'Projects/Plan.md': '# Plan\n[home](../Home.md)\n',
    'Other.md': '[[Plan#Goals|goals]]',
    'Open.md': '[[Plan]]',
  });
  const vault = new Vault(root);
  await vault.ready;
  try {
    const plan = vault.renamePlan('Projects/Plan.md', 'Projects/Roadmap.md');
    assert.deepEqual(plan.affected.map((a) => [a.rel, a.count]), [['Home.md', 2], ['Open.md', 1], ['Other.md', 1]]);
    await fs.rename(path.join(root, 'Projects/Plan.md'), path.join(root, 'Projects/Roadmap.md'));
    const written = await vault.applyRename(plan, new Set(['Open.md']));
    assert.deepEqual(written.map((w) => w.rel), ['Home.md', 'Other.md']);
    assert.equal(await fs.readFile(path.join(root, 'Home.md'), 'utf8'), 'See [[Roadmap]] and [p](Projects/Roadmap.md).\r\nBye\r\n');
    assert.equal(await fs.readFile(path.join(root, 'Other.md'), 'utf8'), '[[Roadmap#Goals|goals]]');
    assert.equal(await fs.readFile(path.join(root, 'Open.md'), 'utf8'), '[[Plan]]'); // skipped
    assert.equal(written[0].content, 'See [[Roadmap]] and [p](Projects/Roadmap.md).\nBye\n');

    // A folder rename: the moved note's relative link is fixed too.
    assert.ok(await waitFor(() => vault.notes.has('Projects/Roadmap.md') && !vault.notes.has('Projects/Plan.md')), 'first rename noticed');
    const plan2 = vault.renamePlan('Projects', 'Work/Projects');
    await fs.mkdir(path.join(root, 'Work'));
    await fs.rename(path.join(root, 'Projects'), path.join(root, 'Work/Projects'));
    const written2 = await vault.applyRename(plan2);
    assert.ok(written2.some((w) => w.rel === 'Work/Projects/Roadmap.md'));
    assert.equal(await fs.readFile(path.join(root, 'Work/Projects/Roadmap.md'), 'utf8'), '# Plan\n[home](../../Home.md)\n');
    assert.match(await fs.readFile(path.join(root, 'Home.md'), 'utf8'), /\[p\]\(Work\/Projects\/Roadmap\.md\)/);
  } finally {
    vault.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
