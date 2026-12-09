// Git sync for the open folder (main process; Node only). Uses the git installed on the Mac
// (Xcode Command Line Tools or Homebrew), run directly (no shell) with prompts turned off, so a
// missing credential fails instead of hanging. Only the open folder's files are committed, even
// when it's a subfolder of a bigger repository.
//
//   status(root)  → { repo: false } or { repo: true, top, branch, upstream, upstreamGone, ahead,
//                    behind, changed, conflicts, remote }
//   sync(root, { message }) → { ok, committed, pulled, pushed, error?, conflicts? }
//     1. commit the folder's changes (if any)  2. pull --rebase from the upstream (if any)
//     3. push (setting the upstream on the first push when there's a remote "origin").
//   A pull that conflicts is undone (rebase --abort): the local commit stays, nothing is lost,
//   and the conflicting files are reported.
const { execFile } = require('node:child_process');
const path = require('node:path');

const EXTRA_PATH = ['/usr/bin', '/usr/local/bin', '/opt/homebrew/bin']; // a GUI app's PATH is short
const TIMEOUT_MS = 60000;

function defaultRunner(args, cwd) {
  return new Promise((resolve) => {
    const env = {
      ...process.env,
      PATH: [...new Set([...(process.env.PATH || '').split(path.delimiter), ...EXTRA_PATH])].filter(Boolean).join(path.delimiter),
      GIT_TERMINAL_PROMPT: '0', // never wait for a password
      GIT_OPTIONAL_LOCKS: '0', // status mustn't fight with another git
    };
    execFile('git', args, { cwd, env, timeout: TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout: String(stdout), stderr: String(stderr), missing: err?.code === 'ENOENT' });
    });
  });
}

/**
 * Parses `git status --porcelain=v2 --branch -z`. Returns
 * { branch, upstream, ahead, behind, changed (paths), conflicts (paths) }.
 */
function parseStatus(out) {
  const result = { branch: null, upstream: null, upstreamGone: false, ahead: 0, behind: 0, changed: [], conflicts: [] };
  let counted = false;
  const entries = out.split('\0');
  for (let i = 0; i < entries.length; i += 1) {
    const line = entries[i];
    if (!line) continue;
    if (line.startsWith('# branch.head ')) {
      const head = line.slice(14);
      result.branch = head === '(detached)' ? null : head;
    } else if (line.startsWith('# branch.upstream ')) {
      result.upstream = line.slice(18);
    } else if (line.startsWith('# branch.ab ')) {
      const m = /\+(\d+) -(\d+)/.exec(line);
      if (m) { result.ahead = Number(m[1]); result.behind = Number(m[2]); counted = true; }
    } else if (line.startsWith('1 ')) {
      result.changed.push(line.split(' ').slice(8).join(' '));
    } else if (line.startsWith('2 ')) {
      result.changed.push(line.split(' ').slice(9).join(' '));
      i += 1; // the original path follows as its own entry
    } else if (line.startsWith('u ')) {
      const p = line.split(' ').slice(10).join(' ');
      result.conflicts.push(p);
      result.changed.push(p);
    } else if (line.startsWith('? ')) {
      result.changed.push(line.slice(2));
    }
  }
  // An upstream without ahead/behind counts doesn't exist on the remote (yet): e.g. a clone of an
  // empty repository, or a branch deleted on the remote.
  result.upstreamGone = !!result.upstream && !counted;
  return result;
}

const firstLine = (s) => (s || '').trim().split('\n').filter(Boolean).pop() || '';

function createGitSync(run = defaultRunner) {
  async function status(root) {
    const top = await run(['rev-parse', '--show-toplevel'], root);
    if (top.missing) return { repo: false, missingGit: true };
    if (top.code !== 0) return { repo: false };
    const st = await run(['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all', '--', '.'], root);
    if (st.code !== 0) return { repo: false, error: firstLine(st.stderr) };
    const remotes = await run(['remote'], root);
    const remote = remotes.stdout.split('\n').map((r) => r.trim()).filter(Boolean);
    return { repo: true, top: top.stdout.trim(), ...parseStatus(st.stdout), remote: remote.includes('origin') ? 'origin' : remote[0] || null };
  }

  async function sync(root, { message } = {}) {
    const result = { ok: false, committed: false, pulled: false, pushed: false };
    const before = await status(root);
    if (!before.repo) return { ...result, error: before.missingGit ? 'Git isn’t installed. Install the Xcode Command Line Tools (xcode-select --install).' : 'This folder isn’t in a Git repository.' };
    if (before.conflicts.length) return { ...result, error: 'The repository has unresolved conflicts.', conflicts: before.conflicts };
    if (!before.branch) return { ...result, error: 'The repository isn’t on a branch (detached HEAD).' };

    if (before.changed.length) {
      const add = await run(['add', '-A', '--', '.'], root);
      if (add.code !== 0) return { ...result, error: firstLine(add.stderr) };
      const commit = await run(['commit', '-m', message || `Update notes (${before.changed.length} file${before.changed.length === 1 ? '' : 's'})`], root);
      if (commit.code !== 0) return { ...result, error: firstLine(commit.stderr) || firstLine(commit.stdout) };
      result.committed = true;
    }

    const upstream = before.upstream && !before.upstreamGone;
    if (upstream) {
      const pull = await run(['pull', '--rebase', '--no-edit'], root);
      if (pull.code !== 0) {
        const st = await status(root);
        const conflicts = st.repo ? st.conflicts : [];
        await run(['rebase', '--abort'], root);
        return conflicts.length
          ? { ...result, error: 'These files were changed both here and on the remote. Your changes are committed locally; merge them in a Git client or terminal.', conflicts }
          : { ...result, error: firstLine(pull.stderr) || 'Pull failed.' };
      }
      result.pulled = !/Already up to date|is up to date/i.test(pull.stdout + pull.stderr);
    }

    if (upstream || before.remote) {
      const args = upstream ? ['push'] : ['push', '-u', before.remote, before.branch];
      const after = upstream ? await status(root) : null;
      if (!after || after.ahead > 0) {
        const push = await run(args, root);
        if (push.code !== 0) return { ...result, error: firstLine(push.stderr) || 'Push failed.' };
        result.pushed = true;
      }
    }
    return { ...result, ok: true };
  }

  return { status, sync };
}

module.exports = { createGitSync, parseStatus, defaultRunner };
