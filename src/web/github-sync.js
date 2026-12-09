/**
 * Two-way sync between the web build's notes (in the browser's IndexedDB) and a folder of a
 * GitHub repository, through GitHub's REST API (which allows calls from web pages, unlike git's
 * own protocol, so no proxy is needed). Pure apart from the injected `fetch` and `store`, so it's
 * unit-tested in Node against a fake GitHub.
 *
 * createGitHubSync({ fetch, store, config }) → { sync(), checkConfig() }
 *   config: { owner, repo, branch, folder ('' = the whole repo), token }
 *   store (async):
 *     list()        → [{ path, text, syncedSha, deleted }]   path: vault-relative ("a/b.md")
 *     put(record)   saves { path, text, syncedSha, deleted }
 *     remove(path)
 *   A record's `syncedSha` is the blob SHA of the version last synced (null = never synced) and
 *   `synced` is true when the text hasn't changed since (set by the store's writers: a local edit
 *   clears it). `deleted` marks a note deleted here that is still on GitHub.
 *
 * sync() → { pulled: [paths], pushed: [paths], deleted: [paths], conflicts: [paths], commit }
 *   1. Reads the branch's tree. Files changed on GitHub replace unchanged local copies; files
 *      changed in both places keep the local text and get the GitHub version saved next to it as
 *      "name (GitHub copy).md" (both are then pushed), so nothing is lost.
 *   2. Commits every local change (edits, new notes, deletions) in one commit on top of what it
 *      read, then moves the branch to it. If the branch moved meanwhile, it starts over (once).
 */
(function (root) {
  const API = 'https://api.github.com';
  const SUPPORTED = /\.(md|markdown|mdown|mkd|mdx|txt|csv|tsv|json|svg|mmd|mermaid|html?|css|ya?ml|toml)$/i;

  class GitHubError extends Error {
    constructor(message, status) {
      super(message);
      this.status = status;
    }
  }

  function decodeBase64Utf8(b64) {
    const binary = atob(String(b64).replace(/\s/g, ''));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  const conflictName = (path) => {
    const dot = path.lastIndexOf('.');
    const slash = path.lastIndexOf('/');
    return dot > slash ? `${path.slice(0, dot)} (GitHub copy)${path.slice(dot)}` : `${path} (GitHub copy)`;
  };

  function createGitHubSync({ fetch, store, config }) {
    const prefix = config.folder ? `${config.folder.replace(/^\/+|\/+$/g, '')}/` : '';
    const repoUrl = `${API}/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}`;

    async function call(method, path, body) {
      const res = await fetch(`${repoUrl}${path}`, {
        method,
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${config.token}`,
          'X-GitHub-Api-Version': '2022-11-28',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (!res.ok) {
        let detail = '';
        try { detail = (await res.json()).message || ''; } catch { /* no body */ }
        const what = {
          401: 'GitHub didn’t accept the token.',
          403: 'The token isn’t allowed to do this (it needs Contents: read and write).',
          404: 'Repository or branch not found (or the token can’t see it).',
          409: 'The repository is empty: add a first commit (e.g. a README) on GitHub.',
        }[res.status];
        throw new GitHubError(what || `GitHub: ${detail || res.statusText} (${res.status})`, res.status);
      }
      return res.status === 204 ? null : res.json();
    }

    const branchRef = `heads/${encodeURIComponent(config.branch)}`;

    async function readRemote() {
      const ref = await call('GET', `/git/ref/${branchRef}`);
      const head = ref.object.sha;
      const commit = await call('GET', `/git/commits/${head}`);
      const tree = await call('GET', `/git/trees/${commit.tree.sha}?recursive=1`);
      if (tree.truncated) throw new GitHubError('The repository is too large to sync from the browser.');
      const files = new Map();
      for (const entry of tree.tree) {
        if (entry.type !== 'blob' || !entry.path.startsWith(prefix)) continue;
        const rel = entry.path.slice(prefix.length);
        if (!SUPPORTED.test(rel) || rel.split('/').some((p) => p.startsWith('.'))) continue;
        files.set(rel, entry.sha);
      }
      return { head, treeSha: commit.tree.sha, files };
    }

    async function download(sha) {
      const blob = await call('GET', `/git/blobs/${sha}`);
      return blob.encoding === 'base64' ? decodeBase64Utf8(blob.content) : blob.content;
    }

    async function checkConfig() {
      await call('GET', `/git/ref/${branchRef}`);
      return true;
    }

    async function syncOnce() {
      const result = { pulled: [], pushed: [], deleted: [], conflicts: [], commit: null };
      const remote = await readRemote();
      const local = new Map((await store.list()).map((r) => [r.path, r]));

      // 1. Bring GitHub's changes in.
      for (const [path, sha] of remote.files) {
        const mine = local.get(path);
        if (mine && mine.syncedSha === sha) continue; // GitHub unchanged since the last sync
        const text = await download(sha);
        if (!mine || (mine.synced && !mine.deleted) || (!mine.syncedSha && mine.text === text)) {
          const record = { path, text, syncedSha: sha, synced: true, deleted: false };
          await store.put(record);
          local.set(path, record);
          if (!mine || mine.text !== text) result.pulled.push(path);
        } else if (mine.deleted) {
          // Deleted here but changed on GitHub: GitHub's version comes back.
          const record = { path, text, syncedSha: sha, synced: true, deleted: false };
          await store.put(record);
          local.set(path, record);
          result.pulled.push(path);
        } else if (mine.text !== text) {
          // Changed in both places: keep ours, put theirs next to it.
          let copy = conflictName(path);
          while (local.has(copy) || remote.files.has(copy)) copy = conflictName(copy);
          const record = { path: copy, text, syncedSha: null, synced: false, deleted: false };
          await store.put(record);
          local.set(copy, record);
          result.conflicts.push(path);
          const updated = { ...mine, syncedSha: sha };
          await store.put(updated);
          local.set(path, updated);
        } else {
          const updated = { ...mine, syncedSha: sha, synced: true };
          await store.put(updated);
          local.set(path, updated);
        }
      }
      // Notes deleted on GitHub: gone here too, unless they were edited here since.
      for (const [path, mine] of [...local]) {
        if (remote.files.has(path) || !mine.syncedSha) continue;
        if (mine.synced || mine.deleted) {
          await store.remove(path);
          local.delete(path);
          if (!mine.deleted) result.deleted.push(path);
        } else {
          const updated = { ...mine, syncedSha: null };
          await store.put(updated);
          local.set(path, updated);
        }
      }

      // 2. Send our changes.
      const tree = [];
      for (const [path, mine] of local) {
        if (mine.deleted) {
          if (remote.files.has(path)) tree.push({ path: prefix + path, mode: '100644', type: 'blob', sha: null });
        } else if (!mine.synced || !remote.files.has(path)) {
          tree.push({ path: prefix + path, mode: '100644', type: 'blob', content: mine.text });
        }
      }
      if (!tree.length) return result;
      const newTree = await call('POST', '/git/trees', { base_tree: remote.treeSha, tree });
      const n = tree.length;
      const commit = await call('POST', '/git/commits', {
        message: `Update notes from Markdown Helper (${n} file${n === 1 ? '' : 's'})`,
        tree: newTree.sha,
        parents: [remote.head],
      });
      await call('PATCH', `/git/refs/${branchRef}`, { sha: commit.sha, force: false });
      result.commit = commit.sha;

      // Record the new versions' SHAs.
      const after = await call('GET', `/git/trees/${newTree.sha}?recursive=1`);
      const shas = new Map(after.tree.filter((e) => e.type === 'blob').map((e) => [e.path, e.sha]));
      for (const entry of tree) {
        const path = entry.path.slice(prefix.length);
        if (entry.sha === null) {
          await store.remove(path);
          result.deleted.push(path);
        } else {
          await store.put({ ...local.get(path), syncedSha: shas.get(entry.path) || null, synced: true });
          result.pushed.push(path);
        }
      }
      return result;
    }

    async function sync() {
      try {
        return await syncOnce();
      } catch (err) {
        // 422 on the ref update: someone pushed between our read and our write. Try again once.
        if (err instanceof GitHubError && err.status === 422) return syncOnce();
        throw err;
      }
    }

    return { sync, checkConfig };
  }

  const api = { createGitHubSync, GitHubError, decodeBase64Utf8, conflictName };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.GitHubSync = api;
})(typeof window !== 'undefined' ? window : globalThis);
