const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createGitSync, parseStatus, defaultRunner } = require('../src/git-sync.js');

test('parseStatus reads branch, ahead/behind, changes and conflicts', () => {
  const out = [
    '# branch.oid abc',
    '# branch.head main',
    '# branch.upstream origin/main',
    '# branch.ab +2 -1',
    '1 .M N... 100644 100644 100644 a b notes/a b.md',
    '2 R. N... 100644 100644 100644 a b R100 new.md',
    'old.md',
    'u UU N... 100644 100644 100644 100644 a b c clash.md',
    '? untracked.md',
    '',
  ].join('\0');
  assert.deepEqual(parseStatus(out), {
    branch: 'main', upstream: 'origin/main', upstreamGone: false, ahead: 2, behind: 1,
    changed: ['notes/a b.md', 'new.md', 'clash.md', 'untracked.md'], conflicts: ['clash.md'],
  });
  assert.equal(parseStatus('# branch.head (detached)\0').branch, null);
});

// ---------- Against real repositories (needs git on PATH) ----------
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const hasGit = (() => { try { execFileSync('git', ['--version']); return true; } catch { return false; } })();

async function setup() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'mdh-git-'));
  const remote = path.join(base, 'remote.git');
  git(base, 'init', '-q', '--bare', '-b', 'main', remote);
  const clone = async (name) => {
    const dir = path.join(base, name);
    git(base, 'clone', '-q', remote, dir);
    git(dir, 'config', 'user.name', 'Test');
    git(dir, 'config', 'user.email', 'test@example.com');
    git(dir, 'checkout', '-q', '-B', 'main');
    return dir;
  };
  return { base, remote, clone };
}

test('status and sync: commit, first push sets upstream, then pull from another clone', { skip: !hasGit }, async () => {
  const { base, clone } = await setup();
  try {
    const sync = createGitSync(defaultRunner);
    const a = await clone('a');
    assert.deepEqual(await sync.status(path.join(base)), { repo: false });
    await fs.writeFile(path.join(a, 'Home.md'), '# Home\n');
    let st = await sync.status(a);
    assert.equal(st.repo, true);
    assert.equal(st.branch, 'main');
    assert.equal(st.upstreamGone, true); // cloned from an empty repository: no origin/main yet
    assert.deepEqual(st.changed, ['Home.md']);

    let r = await sync.sync(a, { message: 'First' });
    assert.deepEqual(r, { ok: true, committed: true, pulled: false, pushed: true });
    st = await sync.status(a);
    assert.equal(st.upstream, 'origin/main');
    assert.equal(st.upstreamGone, false);
    assert.deepEqual(st.changed, []);

    const b = await clone('b');
    assert.equal(await fs.readFile(path.join(b, 'Home.md'), 'utf8'), '# Home\n');
    await fs.writeFile(path.join(b, 'Other.md'), 'from b');
    r = await sync.sync(b);
    assert.equal(r.ok, true);
    assert.match(git(b, 'log', '-1', '--format=%s'), /Update notes \(1 file\)/);

    // a edits another file and syncs: pulls b's commit (rebase) and pushes its own.
    await fs.writeFile(path.join(a, 'Home.md'), '# Home\nmore\n');
    r = await sync.sync(a);
    assert.deepEqual(r, { ok: true, committed: true, pulled: true, pushed: true });
    assert.equal(await fs.readFile(path.join(a, 'Other.md'), 'utf8'), 'from b');

    // Nothing to do.
    r = await sync.sync(a);
    assert.deepEqual(r, { ok: true, committed: false, pulled: false, pushed: false });
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('sync only commits the open folder, and a conflicting pull is undone with the conflicts reported', { skip: !hasGit }, async () => {
  const { base, clone } = await setup();
  try {
    const sync = createGitSync(defaultRunner);
    const a = await clone('a');
    await fs.mkdir(path.join(a, 'notes'));
    await fs.writeFile(path.join(a, 'notes', 'n.md'), 'one\n');
    await fs.writeFile(path.join(a, 'outside.txt'), 'not mine');
    assert.equal((await sync.sync(path.join(a, 'notes'))).ok, true);
    assert.equal(git(a, 'status', '--porcelain').trim(), '?? outside.txt');

    const b = await clone('b');
    await fs.writeFile(path.join(b, 'notes', 'n.md'), 'from b\n');
    assert.equal((await sync.sync(path.join(b, 'notes'))).ok, true);

    await fs.writeFile(path.join(a, 'notes', 'n.md'), 'from a\n');
    const r = await sync.sync(path.join(a, 'notes'));
    assert.equal(r.ok, false);
    assert.equal(r.committed, true);
    assert.deepEqual(r.conflicts, ['notes/n.md']);
    // The rebase was aborted: a's own version is committed and the tree is clean.
    assert.equal(await fs.readFile(path.join(a, 'notes', 'n.md'), 'utf8'), 'from a\n');
    assert.equal(git(a, 'status', '--porcelain', '--', 'notes').trim(), '');
    assert.equal((await sync.status(a)).conflicts.length, 0);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('sync without a remote just commits; outside a repository it says so', { skip: !hasGit }, async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'mdh-git-'));
  try {
    const sync = createGitSync(defaultRunner);
    assert.match((await sync.sync(base)).error, /isn’t in a Git repository/);
    git(base, 'init', '-q', '-b', 'main');
    git(base, 'config', 'user.name', 'Test');
    git(base, 'config', 'user.email', 'test@example.com');
    await fs.writeFile(path.join(base, 'a.md'), 'x');
    assert.deepEqual(await sync.sync(base), { ok: true, committed: true, pulled: false, pushed: false });
    assert.equal(git(base, 'rev-list', '--count', 'HEAD').trim(), '1');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('a missing git is reported, not thrown', async () => {
  const sync = createGitSync(async () => ({ code: -1, stdout: '', stderr: '', missing: true }));
  assert.deepEqual(await sync.status('/x'), { repo: false, missingGit: true });
  assert.match((await sync.sync('/x')).error, /Command Line Tools/);
});
