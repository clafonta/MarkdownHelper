const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createGitHubSync, decodeBase64Utf8, conflictName } = require('../src/web/github-sync.js');

// ---------- A fake GitHub: just the Git Data API calls github-sync.js makes ----------
function fakeGitHub({ files = {}, branch = 'main' } = {}) {
  const blobs = new Map();
  const trees = new Map(); // sha → Map(path → blob sha)
  const commits = new Map();
  const refs = new Map();
  const hash = (s) => crypto.createHash('sha1').update(s).digest('hex');
  const blob = (text) => {
    const sha = hash(`blob ${Buffer.byteLength(text)}\0${text}`);
    blobs.set(sha, text);
    return sha;
  };
  const tree = (map) => {
    const sha = hash(JSON.stringify([...map].sort()));
    trees.set(sha, map);
    return sha;
  };
  const commit = (treeSha, parents) => {
    const sha = hash(`${treeSha}${parents.join()}${commits.size}`);
    commits.set(sha, { tree: treeSha, parents });
    return sha;
  };
  refs.set(branch, commit(tree(new Map(Object.entries(files).map(([p, t]) => [p, blob(t)]))), []));
  const calls = [];

  async function fetch(url, { method = 'GET', body } = {}) {
    const path = url.replace(/^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+/, '');
    calls.push(`${method} ${path}`);
    const json = body ? JSON.parse(body) : null;
    const ok = (data, status = 200) => ({ ok: true, status, json: async () => data });
    const fail = (status, message) => ({ ok: false, status, statusText: message, json: async () => ({ message }) });
    let m;
    if (method === 'GET' && (m = /^\/git\/ref\/heads\/(.+)$/.exec(path))) {
      const sha = refs.get(decodeURIComponent(m[1]));
      return sha ? ok({ object: { sha } }) : fail(404, 'Not Found');
    }
    if (method === 'GET' && (m = /^\/git\/commits\/(\w+)$/.exec(path))) return ok({ tree: { sha: commits.get(m[1]).tree } });
    if (method === 'GET' && (m = /^\/git\/trees\/(\w+)\?recursive=1$/.exec(path))) {
      return ok({ truncated: false, tree: [...trees.get(m[1])].map(([p, sha]) => ({ path: p, sha, type: 'blob', mode: '100644' })) });
    }
    if (method === 'GET' && (m = /^\/git\/blobs\/(\w+)$/.exec(path))) {
      return ok({ encoding: 'base64', content: Buffer.from(blobs.get(m[1])).toString('base64').replace(/(.{60})/g, '$1\n') });
    }
    if (method === 'POST' && path === '/git/trees') {
      const map = new Map(trees.get(json.base_tree));
      for (const e of json.tree) {
        if (e.sha === null) map.delete(e.path); else map.set(e.path, e.content !== undefined ? blob(e.content) : e.sha);
      }
      return ok({ sha: tree(map) }, 201);
    }
    if (method === 'POST' && path === '/git/commits') return ok({ sha: commit(json.tree, json.parents) }, 201);
    if (method === 'PATCH' && (m = /^\/git\/refs\/heads\/(.+)$/.exec(path))) {
      const name = decodeURIComponent(m[1]);
      if (!commits.get(json.sha).parents.includes(refs.get(name))) return fail(422, 'Update is not a fast forward');
      refs.set(name, json.sha);
      return ok({ object: { sha: json.sha } });
    }
    return fail(500, `unexpected ${method} ${path}`);
  }

  const read = () => {
    const map = trees.get(commits.get(refs.get(branch)).tree);
    return Object.fromEntries([...map].map(([p, sha]) => [p, blobs.get(sha)]));
  };
  // A commit made elsewhere (another device, the GitHub website).
  const pushElsewhere = (changes) => {
    const map = new Map(trees.get(commits.get(refs.get(branch)).tree));
    for (const [p, t] of Object.entries(changes)) { if (t === null) map.delete(p); else map.set(p, blob(t)); }
    refs.set(branch, commit(tree(map), [refs.get(branch)]));
  };
  return { fetch, read, pushElsewhere, calls };
}

function memoryStore(initial = {}) {
  const records = new Map(Object.entries(initial).map(([path, text]) => [path, { path, text, syncedSha: null, synced: false, deleted: false }]));
  return {
    records,
    async list() { return [...records.values()].map((r) => ({ ...r })); },
    async put(r) { records.set(r.path, { ...r }); },
    async remove(p) { records.delete(p); },
    // What the app does when a note is edited / deleted here.
    edit(path, text) { const r = records.get(path) || { path, syncedSha: null }; records.set(path, { ...r, text, synced: false, deleted: false }); },
    del(path) { const r = records.get(path); records.set(path, { ...r, deleted: true }); },
    texts() { return Object.fromEntries([...records.values()].filter((r) => !r.deleted).map((r) => [r.path, r.text])); },
  };
}

const CONFIG = { owner: 'me', repo: 'notes', branch: 'main', folder: 'vault', token: 't' };

test('first sync pulls the folder\'s notes only, then a local edit and a new note are pushed in one commit', async () => {
  const gh = fakeGitHub({ files: { 'vault/Home.md': '# Home', 'vault/sub/a.md': 'é ünïcode', 'README.md': 'outside', 'vault/pic.png': 'bin', 'vault/.obsidian/x.json': '{}' } });
  const store = memoryStore();
  const sync = createGitHubSync({ fetch: gh.fetch, store, config: CONFIG });
  let r = await sync.sync();
  assert.deepEqual(r.pulled.sort(), ['Home.md', 'sub/a.md']);
  assert.deepEqual(store.texts(), { 'Home.md': '# Home', 'sub/a.md': 'é ünïcode' });
  assert.equal(r.commit, null);

  store.edit('Home.md', '# Home\nedited');
  store.edit('New.md', 'new');
  r = await sync.sync();
  assert.deepEqual(r.pushed.sort(), ['Home.md', 'New.md']);
  assert.equal(gh.calls.filter((c) => c.startsWith('POST /git/commits')).length, 1);
  assert.equal(gh.read()['vault/Home.md'], '# Home\nedited');
  assert.equal(gh.read()['vault/New.md'], 'new');
  assert.equal(gh.read()['README.md'], 'outside');

  // Nothing changed anywhere: no commit.
  r = await sync.sync();
  assert.deepEqual([r.pulled, r.pushed, r.commit], [[], [], null]);
});

test('changes from elsewhere come in; deletions go both ways', async () => {
  const gh = fakeGitHub({ files: { 'vault/a.md': 'a', 'vault/b.md': 'b', 'vault/c.md': 'c' } });
  const store = memoryStore();
  const sync = createGitHubSync({ fetch: gh.fetch, store, config: CONFIG });
  await sync.sync();
  gh.pushElsewhere({ 'vault/a.md': 'a2', 'vault/b.md': null, 'vault/d.md': 'd' });
  store.del('c.md');
  const r = await sync.sync();
  assert.deepEqual(r.pulled.sort(), ['a.md', 'd.md']);
  assert.deepEqual(r.deleted.sort(), ['b.md', 'c.md']);
  assert.deepEqual(store.texts(), { 'a.md': 'a2', 'd.md': 'd' });
  assert.deepEqual(Object.keys(gh.read()).sort(), ['vault/a.md', 'vault/d.md']);
  assert.equal(store.records.has('c.md'), false);
});

test('a note changed in both places keeps ours and saves GitHub\'s as a copy; both end up on GitHub', async () => {
  const gh = fakeGitHub({ files: { 'vault/n.md': 'base' } });
  const store = memoryStore();
  const sync = createGitHubSync({ fetch: gh.fetch, store, config: CONFIG });
  await sync.sync();
  gh.pushElsewhere({ 'vault/n.md': 'theirs' });
  store.edit('n.md', 'ours');
  const r = await sync.sync();
  assert.deepEqual(r.conflicts, ['n.md']);
  assert.deepEqual(store.texts(), { 'n.md': 'ours', 'n (GitHub copy).md': 'theirs' });
  assert.deepEqual(gh.read(), { 'vault/n.md': 'ours', 'vault/n (GitHub copy).md': 'theirs' });
});

test('edited here but deleted on GitHub: kept and pushed back; deleted here but edited there: comes back', async () => {
  const gh = fakeGitHub({ files: { 'vault/x.md': 'x', 'vault/y.md': 'y' } });
  const store = memoryStore();
  const sync = createGitHubSync({ fetch: gh.fetch, store, config: CONFIG });
  await sync.sync();
  gh.pushElsewhere({ 'vault/x.md': null, 'vault/y.md': 'y2' });
  store.edit('x.md', 'x edited');
  store.del('y.md');
  await sync.sync();
  assert.deepEqual(store.texts(), { 'x.md': 'x edited', 'y.md': 'y2' });
  assert.deepEqual(gh.read(), { 'vault/x.md': 'x edited', 'vault/y.md': 'y2' });
});

test('a branch moved between read and write: the sync starts over once', async () => {
  const gh = fakeGitHub({ files: { 'vault/a.md': 'a' } });
  const store = memoryStore();
  const sync = createGitHubSync({ fetch: gh.fetch, store, config: CONFIG });
  await sync.sync();
  store.edit('a.md', 'mine');
  let raced = false;
  const racing = async (url, opts) => {
    if (!raced && opts?.method === 'POST' && url.endsWith('/git/commits')) { raced = true; gh.pushElsewhere({ 'vault/other.md': 'o' }); }
    return gh.fetch(url, opts);
  };
  const r = await createGitHubSync({ fetch: racing, store, config: CONFIG }).sync();
  assert.deepEqual(r.pulled, ['other.md']);
  assert.deepEqual(gh.read(), { 'vault/a.md': 'mine', 'vault/other.md': 'o' });
});

test('helpful errors and the whole repository as the folder', async () => {
  const gh = fakeGitHub({ files: { 'top.md': 't' } });
  const bad = createGitHubSync({ fetch: gh.fetch, store: memoryStore(), config: { ...CONFIG, branch: 'nope' } });
  await assert.rejects(bad.checkConfig(), /not found/);
  const store = memoryStore();
  await createGitHubSync({ fetch: gh.fetch, store, config: { ...CONFIG, folder: '' } }).sync();
  assert.deepEqual(store.texts(), { 'top.md': 't' });
});

test('helpers', () => {
  assert.equal(decodeBase64Utf8(Buffer.from('héllo ✓').toString('base64')), 'héllo ✓');
  assert.equal(conflictName('a/b.md'), 'a/b (GitHub copy).md');
  assert.equal(conflictName('a.b/c'), 'a.b/c (GitHub copy)');
});
