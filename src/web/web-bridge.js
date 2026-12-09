/**
 * window.markdownHelper for the web build (the phone / browser version, see scripts/build-web.js):
 * the same bridge preload.js gives the desktop app, backed by the browser instead of the main
 * process. Loaded before renderer.js, after the shared modules (FileTypes, LinkIndex,
 * VaultSearch, Menus, WebMenu, GitHubSync).
 *
 * - Notes live in IndexedDB ("markdown-helper" database, "notes" store), as one folder ("Notes",
 *   path /vault) that is always open in the sidebar. Browsers can't open a folder of files on an
 *   iPhone, so notes get here by File ▸ Open (import), by typing, or by syncing with GitHub.
 * - Links, backlinks, search and the graph use the same modules as the desktop app.
 * - Sync (the sidebar's Sync button) talks to a GitHub repository through its REST API
 *   (github-sync.js) with a personal access token kept in this browser's localStorage.
 * - Menus are drawn in HTML (web-menu.js) from the desktop app's templates (menus.js); keyboard
 *   shortcuts are caught here and sent as the same commands the desktop menus send.
 */
(function () {
  const ROOT = '/vault';
  const ROOT_NAME = 'Notes';
  const { LinkIndex, VaultSearch, FileTypes, Menus, WebMenu, GitHubSync } = window;
  const PREFIX = 'markdown-helper:';

  // ---------- IndexedDB ----------
  let dbPromise = null;
  function db() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open('markdown-helper', 1);
        req.onupgradeneeded = () => {
          req.result.createObjectStore('notes', { keyPath: 'path' });
          req.result.createObjectStore('meta');
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      // Ask the browser not to clear this site's data when space runs low (best effort).
      navigator.storage?.persist?.().catch(() => {});
    }
    return dbPromise;
  }
  async function idb(storeName, mode, fn) {
    const d = await db();
    return new Promise((resolve, reject) => {
      const tx = d.transaction(storeName, mode);
      const req = fn(tx.objectStore(storeName));
      tx.oncomplete = () => resolve(req?.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  // ---------- The notes, in memory (loaded once) ----------
  // record: { path (vault-relative), text, mtime, syncedSha, synced, deleted }
  const notes = new Map();
  const folders = new Set(); // empty folders made in the sidebar (vault-relative)
  const ready = (async () => {
    const all = await idb('notes', 'readonly', (s) => s.getAll());
    for (const r of all || []) notes.set(r.path, r);
    for (const f of (await idb('meta', 'readonly', (s) => s.get('folders'))) || []) folders.add(f);
  })();

  const live = () => [...notes.values()].filter((r) => !r.deleted);
  const relOf = (p) => (typeof p === 'string' && p.startsWith(`${ROOT}/`) ? p.slice(ROOT.length + 1) : null);
  const absOf = (rel) => `${ROOT}/${rel}`;
  const baseName = (p) => p.slice(p.lastIndexOf('/') + 1);
  const dirName = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

  async function putNote(record) {
    notes.set(record.path, record);
    await idb('notes', 'readwrite', (s) => s.put(record));
  }
  async function dropNote(path) {
    notes.delete(path);
    await idb('notes', 'readwrite', (s) => s.delete(path));
  }
  /** A note removed here: forgotten if it was never synced, else kept as "deleted" until the next sync. */
  async function deleteNote(path) {
    const r = notes.get(path);
    if (!r) return;
    if (r.syncedSha) await putNote({ ...r, deleted: true, synced: false });
    else await dropNote(path);
  }
  async function saveFolders() {
    await idb('meta', 'readwrite', (s) => s.put([...folders], 'folders'));
  }
  const folderExists = (rel) => !rel || folders.has(rel) || live().some((r) => r.path.startsWith(`${rel}/`));

  // ---------- Commands to the renderer ----------
  let handler = null;
  const send = (command, arg) => handler?.(command, arg);
  let changeTimer = 0;
  function changed() {
    clearTimeout(changeTimer);
    changeTimer = setTimeout(() => send('vault-changed', []), 60);
  }

  // ---------- The folder tree (same shape as folder-scan.js) ----------
  function tree() {
    const rootNode = { name: ROOT_NAME, path: ROOT, children: [], truncated: false };
    const dirs = new Map([['', rootNode]]);
    const dirFor = (rel) => {
      if (dirs.has(rel)) return dirs.get(rel);
      const parent = dirFor(dirName(rel));
      const node = { name: baseName(rel), path: absOf(rel), type: 'dir', children: [] };
      parent.children.push(node);
      dirs.set(rel, node);
      return node;
    };
    for (const f of folders) dirFor(f);
    for (const r of live()) {
      dirFor(dirName(r.path)).children.push({ name: baseName(r.path), path: absOf(r.path), type: 'file', supported: FileTypes.isSupported(r.path) });
    }
    const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    const sort = (node) => {
      const ds = node.children.filter((c) => c.type === 'dir').sort(byName);
      const fs = node.children.filter((c) => c.type !== 'dir').sort(byName);
      ds.forEach(sort);
      node.children = [...ds, ...fs];
    };
    sort(rootNode);
    return rootNode;
  }

  // ---------- Names ----------
  function checkName(name) {
    const trimmed = typeof name === 'string' ? name.trim() : '';
    if (!trimmed || trimmed === '.' || trimmed === '..' || /[\\/:]/.test(trimmed)) {
      throw new Error('Please enter a name without slashes or colons.');
    }
    return trimmed;
  }
  function uniquePath(rel) {
    if (!notes.has(rel) || notes.get(rel).deleted) return rel;
    const dot = rel.lastIndexOf('.');
    const stem = dot > rel.lastIndexOf('/') ? rel.slice(0, dot) : rel;
    const ext = dot > rel.lastIndexOf('/') ? rel.slice(dot) : '';
    for (let n = 2; ; n += 1) {
      const candidate = `${stem} ${n}${ext}`;
      if (!notes.has(candidate) || notes.get(candidate).deleted) return candidate;
    }
  }

  function readDocument(filePath) {
    const rel = relOf(filePath);
    const r = rel && notes.get(rel);
    if (!r || r.deleted) throw new Error(`${filePath ? baseName(filePath) : 'The file'} doesn’t exist.`);
    if (!FileTypes.isSupported(rel)) throw new Error('Markdown Helper can’t open this type of file.');
    return { filePath, content: r.text, eol: '\n', mtimeMs: r.mtime };
  }

  async function writeNote(rel, text) {
    const r = notes.get(rel);
    const record = { path: rel, text, mtime: Date.now(), syncedSha: r && !r.deleted ? r.syncedSha : r?.syncedSha || null, synced: !!r && !r.deleted && r.synced && r.text === text, deleted: false };
    await putNote(record);
    return record;
  }

  // ---------- File picker (File ▸ Open imports a file from the device) ----------
  function pickFiles({ multiple = false } = {}) {
    return new Promise((resolve) => {
      const input = Object.assign(document.createElement('input'), { type: 'file', multiple });
      input.accept = FileTypes.EXTENSIONS.map((e) => `.${e}`).join(',');
      input.addEventListener('change', () => resolve([...input.files]));
      input.addEventListener('cancel', () => resolve([]));
      input.click();
    });
  }

  // ---------- Clipboard ----------
  async function writeClipboard(items) {
    try {
      await navigator.clipboard.write([new ClipboardItem(items)]);
      return true;
    } catch (err) {
      console.error('Copy failed:', err);
      return false;
    }
  }

  // ---------- Printing / PDF: the browser's print dialog (it can save as PDF) ----------
  function printHtml(html) {
    return new Promise((resolve) => {
      const frame = document.createElement('iframe');
      frame.style.cssText = 'position:fixed;width:0;height:0;border:0;right:0;bottom:0';
      frame.srcdoc = html;
      frame.onload = async () => {
        try {
          await frame.contentDocument.fonts?.ready;
          frame.contentWindow.focus();
          frame.contentWindow.print();
          resolve(true);
        } catch {
          resolve(false);
        } finally {
          setTimeout(() => frame.remove(), 1000);
        }
      };
      document.body.append(frame);
    });
  }

  // ---------- GitHub sync settings ----------
  const GH_KEY = `${PREFIX}github`;
  const ghConfig = () => {
    try { return JSON.parse(localStorage.getItem(GH_KEY) || 'null'); } catch { return null; }
  };

  function settingsDialog() {
    return new Promise((resolve) => {
      const current = ghConfig() || { owner: '', repo: '', branch: 'main', folder: '', token: '' };
      const dialog = document.createElement('dialog');
      dialog.className = 'web-dialog';
      dialog.innerHTML = `
        <form method="dialog">
          <h2>Sync with GitHub</h2>
          <p class="web-dialog-note">Notes are synced with a folder of a GitHub repository. Use a
            <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener">fine-grained token</a>
            limited to that repository, with <b>Contents: Read and write</b>. It's kept in this browser only.</p>
          <label>Owner <input name="owner" required autocapitalize="off" spellcheck="false" placeholder="your-name"></label>
          <label>Repository <input name="repo" required autocapitalize="off" spellcheck="false" placeholder="notes"></label>
          <label>Branch <input name="branch" required autocapitalize="off" spellcheck="false"></label>
          <label>Folder in the repository <input name="folder" autocapitalize="off" spellcheck="false" placeholder="(the whole repository)"></label>
          <label>Token <input name="token" type="password" required autocomplete="off" spellcheck="false"></label>
          <p class="web-dialog-error" hidden></p>
          <div class="web-dialog-buttons">
            ${current.token ? '<button type="button" value="forget" class="tool-btn">Disconnect</button>' : ''}
            <span></span>
            <button type="button" value="cancel" class="tool-btn">Cancel</button>
            <button type="submit" value="save" class="tool-btn web-primary">Save</button>
          </div>
        </form>`;
      const form = dialog.querySelector('form');
      for (const key of ['owner', 'repo', 'branch', 'folder', 'token']) form.elements[key].value = current[key] || '';
      const error = dialog.querySelector('.web-dialog-error');
      const done = (value) => { dialog.close(); dialog.remove(); resolve(value); };
      dialog.querySelector('[value="cancel"]').addEventListener('click', () => done(null));
      dialog.querySelector('[value="forget"]')?.addEventListener('click', () => {
        localStorage.removeItem(GH_KEY);
        done(null);
      });
      dialog.addEventListener('cancel', () => done(null));
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const config = Object.fromEntries(['owner', 'repo', 'branch', 'folder', 'token'].map((k) => [k, form.elements[k].value.trim()]));
        error.hidden = true;
        try {
          await GitHubSync.createGitHubSync({ fetch: window.fetch.bind(window), store: syncStore, config }).checkConfig();
        } catch (err) {
          error.textContent = err.message;
          error.hidden = false;
          return;
        }
        localStorage.setItem(GH_KEY, JSON.stringify(config));
        done(config);
      });
      document.body.append(dialog);
      dialog.showModal();
    });
  }

  // The store github-sync.js reads and writes (records as kept here).
  const syncStore = {
    async list() { return [...notes.values()].map((r) => ({ ...r })); },
    async put(r) { await putNote({ mtime: Date.now(), ...notes.get(r.path), ...r, mtime: notes.get(r.path)?.text === r.text ? notes.get(r.path).mtime : Date.now() }); },
    async remove(path) { await dropNote(path); },
  };

  let syncRunning = false;
  let renamePlan = null; // between vaultPrepareRename and vaultApplyRename

  // ---------- Keyboard shortcuts (the desktop app's menu accelerators) ----------
  const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  window.addEventListener('keydown', (e) => {
    const mod = isMac ? e.metaKey : e.ctrlKey;
    if (!mod || e.isComposing) return;
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    const combo = `${e.shiftKey ? 'shift+' : ''}${e.altKey ? 'alt+' : ''}${isMac && e.ctrlKey ? 'ctrl+' : ''}${key}`;
    const map = {
      s: ['save'], 'shift+s': ['save-as'], o: ['open'], p: ['print'],
      z: ['undo'], 'shift+z': ['redo'],
      f: ['find', 'open'], 'alt+f': ['find', 'replace'], 'shift+f': ['find', 'folder'],
      g: ['find', 'next'], 'shift+g': ['find', 'previous'], 'alt+g': ['graph'],
      1: ['view', 'editor'], 2: ['view', 'split'], 3: ['view', 'preview'],
      'ctrl+s': ['git-sync'],
    };
    const hit = map[combo];
    if (!hit) return;
    e.preventDefault();
    send(...hit);
  }, true);

  // ---------- The bridge ----------
  window.markdownHelper = {
    platform: 'web',
    setTheme: () => {},

    openFile: async () => {
      await ready;
      const [file] = await pickFiles();
      if (!file) return null;
      const rel = uniquePath(file.name);
      await writeNote(rel, (await file.text()).replace(/\r\n?/g, '\n'));
      changed();
      return readDocument(absOf(rel));
    },
    openPath: async (filePath) => { await ready; return readDocument(filePath); },
    saveFile: async (filePath, content, { saveAs = false } = {}) => {
      await ready;
      let rel = saveAs ? null : relOf(filePath);
      if (!rel) {
        const suggested = filePath ? baseName(filePath) : 'Untitled.md';
        const name = window.prompt('Save as', suggested);
        if (name === null) return null;
        rel = checkName(name);
        if (!/\.[a-z0-9]+$/i.test(rel)) rel += '.md';
        if (notes.has(rel) && !notes.get(rel).deleted && !window.confirm(`“${rel}” already exists. Replace it?`)) return null;
      }
      const record = await writeNote(rel, content);
      changed();
      return { filePath: absOf(rel), mtimeMs: record.mtime };
    },
    statFile: async (filePath) => {
      await ready;
      const r = notes.get(relOf(filePath));
      return r && !r.deleted ? { mtimeMs: r.mtime } : null;
    },

    openFolder: async () => { await ready; return tree(); },
    listFolder: async () => { await ready; return tree(); },
    closeFolder: () => {},
    isFolder: async (p) => { await ready; return p === ROOT || (relOf(p) !== null && folderExists(relOf(p))); },

    confirmUnsaved: async (fileName) => {
      if (window.confirm(`Save the changes you made to “${fileName}”?\n\nOK saves them; Cancel asks whether to discard them.`)) return 'save';
      return window.confirm('Discard your changes?') ? 'discard' : 'cancel';
    },
    confirmReload: async (fileName) => window.confirm(`Reload “${fileName}”? Your unsaved changes will be replaced (Undo brings them back).`),
    confirmUnsavedMany: async (count) => (window.confirm(`${count} documents have unsaved changes. Review them one by one?`) ? 'review' : 'cancel'),
    confirmCreateNote: async (relPath) => window.confirm(`“${relPath}” doesn’t exist yet. Create it?`),
    getPathForFile: () => null,

    copyRich: (html, text) => writeClipboard({ 'text/html': new Blob([html], { type: 'text/html' }), 'text/plain': new Blob([text], { type: 'text/plain' }) }),
    copyText: async (text) => {
      try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
    },
    copyPng: async (dataUrl) => writeClipboard({ 'image/png': await (await fetch(dataUrl)).blob() }),
    copySvg: (svg) => writeClipboard({ 'text/plain': new Blob([svg], { type: 'text/plain' }) }),
    diagramFonts: async () => {
      const read = async (file) => {
        const bytes = new Uint8Array(await (await fetch(`fonts/${file}.woff2`)).arrayBuffer());
        let binary = '';
        for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        return btoa(binary);
      };
      const [inter, interExt, grotesk, groteskExt] = await Promise.all(['inter-latin', 'inter-latin-ext', 'space-grotesk-latin', 'space-grotesk-latin-ext'].map(read));
      return { inter, interExt, grotesk, groteskExt };
    },

    exportFile: async (content, { defaultName, kind }) => {
      const name = window.prompt('Save as', `${(defaultName || 'Untitled').replace(/\.[^.]+$/, '')}.${kind === 'csv' ? 'csv' : 'md'}`);
      if (!name) return null;
      const rel = uniquePath(checkName(name));
      await writeNote(rel, content);
      changed();
      return absOf(rel);
    },
    exportPdf: ({ html }) => printHtml(html),
    printDocument: ({ html }) => printHtml(html),

    showFormatMenu: ({ x, y, context, ...state } = {}) => WebMenu.showMenu(
      Menus.formatMenuTemplate((command) => send('format', command), { ...state, markdownTools: state.markdownTools !== false }, { context: !!context }), x, y),
    showPreviewMenu: ({ x, y, state } = {}) => WebMenu.showMenu(Menus.previewMenuTemplate((command) => send('preview-format', command), state || {}), x, y),
    showFolderMenu: ({ x, y, target } = {}) => WebMenu.showMenu(
      Menus.folderMenuTemplate((action) => send('folder-action', { action, path: target.path, type: target.type }), { ...target, noReveal: true }), x, y),

    createEntry: async (dir, name, kind) => {
      await ready;
      const parent = dir === ROOT ? '' : relOf(dir);
      if (parent === null) throw new Error('That is outside the folder.');
      const rel = parent ? `${parent}/${checkName(name)}` : checkName(name);
      if ((notes.has(rel) && !notes.get(rel).deleted) || folders.has(rel)) throw new Error(`“${baseName(rel)}” already exists.`);
      if (kind === 'folder') { folders.add(rel); await saveFolders(); } else await writeNote(rel, '');
      changed();
      return absOf(rel);
    },
    renameEntry: async (target, name) => {
      await ready;
      const from = relOf(target);
      if (!from) throw new Error('That is outside the folder.');
      const to = dirName(from) ? `${dirName(from)}/${checkName(name)}` : checkName(name);
      if (to === from) return target;
      const moving = live().filter((r) => r.path === from || r.path.startsWith(`${from}/`));
      if (live().some((r) => r.path === to || r.path.startsWith(`${to}/`)) && to.toLowerCase() !== from.toLowerCase()) throw new Error(`“${baseName(to)}” already exists.`);
      for (const r of moving) {
        const dest = to + r.path.slice(from.length);
        await deleteNote(r.path);
        await putNote({ ...r, path: dest, syncedSha: null, synced: false, deleted: false });
      }
      for (const f of [...folders]) if (f === from || f.startsWith(`${from}/`)) { folders.delete(f); folders.add(to + f.slice(from.length)); }
      await saveFolders();
      changed();
      return absOf(to);
    },
    duplicateEntry: async (target) => {
      await ready;
      const from = relOf(target);
      const r = notes.get(from);
      if (!r || r.deleted) throw new Error('Only notes can be duplicated here.');
      const dot = from.lastIndexOf('.');
      const stem = dot > from.lastIndexOf('/') ? from.slice(0, dot) : from;
      const ext = dot > from.lastIndexOf('/') ? from.slice(dot) : '';
      let n = 1;
      let to = `${stem} copy${ext}`;
      while (notes.has(to) && !notes.get(to).deleted) { n += 1; to = `${stem} copy ${n}${ext}`; }
      await writeNote(to, r.text);
      changed();
      return absOf(to);
    },
    trashEntry: async (target) => {
      await ready;
      const rel = relOf(target);
      const inside = live().filter((r) => r.path === rel || r.path.startsWith(`${rel}/`));
      const isFolder = !notes.has(rel);
      if (!window.confirm(`Delete “${baseName(rel)}”${isFolder ? ' and everything in it' : ''}? This can't be undone here (synced notes stay in GitHub's history).`)) return false;
      for (const r of inside) await deleteNote(r.path);
      for (const f of [...folders]) if (f === rel || f.startsWith(`${rel}/`)) folders.delete(f);
      await saveFolders();
      changed();
      return true;
    },
    revealEntry: () => {},
    copyEntryPath: async (target, relative) => {
      const rel = relOf(target) ?? '.';
      try { await navigator.clipboard.writeText(relative ? rel : target); } catch { /* not allowed */ }
    },

    // Unsaved-text recovery: localStorage.
    saveRecovery: async (id, filePath, content) => {
      try { localStorage.setItem(`${PREFIX}recovery:${id}`, JSON.stringify({ filePath, content, updatedAt: Date.now() })); } catch { /* full */ }
    },
    deleteRecovery: async (id) => { localStorage.removeItem(`${PREFIX}recovery:${id}`); },
    listRecovery: async () => {
      const entries = [];
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (!key.startsWith(`${PREFIX}recovery:`)) continue;
        try {
          const data = JSON.parse(localStorage.getItem(key));
          entries.push({ id: key.slice(`${PREFIX}recovery:`.length), filePath: data.filePath, name: data.filePath ? baseName(data.filePath) : 'Untitled', updatedAt: data.updatedAt, preview: data.content.trim().split('\n')[0].slice(0, 80) });
        } catch { /* skip */ }
      }
      return entries.sort((a, b) => b.updatedAt - a.updatedAt);
    },
    readRecovery: async (id) => JSON.parse(localStorage.getItem(`${PREFIX}recovery:${id}`) || 'null'),

    reportState: (_filePath, dirty) => { window.__markdownHelperDirty = !!dirty; },
    respondToClose: () => {},

    // Links, search, graph: the same modules as the desktop app's main process.
    vaultState: async () => {
      await ready;
      return { root: ROOT, sep: '/', files: live().map((r) => r.path).sort(), truncated: false };
    },
    vaultBacklinks: async (filePath) => {
      await ready;
      const target = relOf(filePath);
      if (!target) return [];
      const resolver = LinkIndex.createResolver(live().map((r) => r.path).sort());
      const result = [];
      for (const r of live()) {
        if (r.path === target || FileTypes.fileKind(r.path) !== 'markdown') continue;
        const hits = LinkIndex.extractLinks(r.text).filter((l) => LinkIndex.resolveLink(l, resolver, r.path) === target);
        if (!hits.length) continue;
        const lines = r.text.split('\n');
        result.push({ from: r.path, path: absOf(r.path), count: hits.length, mentions: [...new Set(hits.map((h) => h.line))].map((line) => ({ line, context: lines[line].trim().slice(0, 300) })) });
      }
      return result.sort((a, b) => a.from.localeCompare(b.from));
    },
    vaultSearch: async ({ query, matchCase, wholeWord, unsaved = [] } = {}) => {
      await ready;
      const overrides = new Map(unsaved.map(([p, text]) => [relOf(p), text]));
      const entries = live().filter((r) => FileTypes.fileKind(r.path) === 'markdown').map((r) => [r.path, overrides.has(r.path) ? overrides.get(r.path) : r.text]).sort((a, b) => a[0].localeCompare(b[0]));
      const result = VaultSearch.searchNotes(entries, query, { matchCase: !!matchCase, wholeWord: !!wholeWord });
      result.files = result.files.map((f) => ({ ...f, abs: absOf(f.path) }));
      return result;
    },
    vaultGraph: async () => {
      await ready;
      const files = live().map((r) => r.path).sort();
      const resolver = LinkIndex.createResolver(files);
      const isNote = (p) => FileTypes.fileKind(p) === 'markdown';
      const nodes = new Map(files.filter(isNote).map((p) => [p, { id: p, note: true, unresolved: false }]));
      const edges = new Map();
      for (const r of live().filter((x) => isNote(x.path))) {
        for (const link of LinkIndex.extractLinks(r.text)) {
          if (link.embed && link.kind === 'md') continue;
          const resolved = LinkIndex.resolveLink(link, resolver, r.path);
          const id = resolved || `?${link.target}`;
          if (id === r.path || (!resolved && link.kind === 'md')) continue;
          if (!nodes.has(id)) nodes.set(id, { id, note: !!resolved && isNote(resolved), unresolved: !resolved });
          edges.set(`${r.path}\u0000${id}`, { source: r.path, target: id });
        }
      }
      return { nodes: [...nodes.values()], edges: [...edges.values()] };
    },
    // Renaming with links pointing at it: same flow as the desktop app (vault.js renamePlan / applyRename).
    vaultPrepareRename: async (target, name) => {
      await ready;
      renamePlan = null;
      const from = relOf(target);
      if (!from) return 'keep';
      const to = dirName(from) ? `${dirName(from)}/${checkName(name)}` : checkName(name);
      if (to === from) return 'keep';
      const move = LinkIndex.renameMapper(from, to);
      const oldFiles = live().map((r) => r.path).sort();
      const oldR = LinkIndex.createResolver(oldFiles);
      const newR = LinkIndex.createResolver(oldFiles.map(move));
      const affected = live().filter((r) => FileTypes.fileKind(r.path) === 'markdown')
        .map((r) => ({ rel: r.path, newRel: move(r.path), count: LinkIndex.rewriteForRename(r.text, r.path, move(r.path), oldR, newR, move).count }))
        .filter((a) => a.count);
      if (!affected.length) return 'keep';
      const links = affected.reduce((n, a) => n + a.count, 0);
      if (!window.confirm(`Update ${links} link${links === 1 ? '' : 's'} in ${affected.length} note${affected.length === 1 ? '' : 's'} that point to “${baseName(from)}”?`)) return 'keep';
      renamePlan = { from, to, oldFiles, affected };
      return 'update';
    },
    vaultApplyRename: async (skip = []) => {
      const plan = renamePlan;
      renamePlan = null;
      if (!plan) return [];
      const skipped = new Set(skip.map(relOf));
      const move = LinkIndex.renameMapper(plan.from, plan.to);
      const oldR = LinkIndex.createResolver(plan.oldFiles);
      const newR = LinkIndex.createResolver(plan.oldFiles.map(move));
      const written = [];
      for (const { rel, newRel } of plan.affected) {
        const r = notes.get(newRel);
        if (skipped.has(newRel) || !r || r.deleted) continue;
        const out = LinkIndex.rewriteForRename(r.text, rel, newRel, oldR, newR, move);
        if (!out.count) continue;
        const record = await writeNote(newRel, out.text);
        written.push({ rel: newRel, path: absOf(newRel), content: out.text, count: out.count, mtimeMs: record.mtime });
      }
      changed();
      return written;
    },

    // GitHub sync, shown by the sidebar's Git bar.
    gitStatus: async () => {
      await ready;
      const config = ghConfig();
      const changedCount = [...notes.values()].filter((r) => !r.synced || r.deleted).length;
      if (!config) return { repo: true, branch: 'GitHub: not connected', changed: changedCount, ahead: 0, behind: 0, conflicts: 0, remote: 'github', upstream: null };
      return { repo: true, branch: `${config.repo}/${config.branch}`, changed: changedCount, ahead: 0, behind: 0, conflicts: 0, remote: 'github', upstream: `github.com/${config.owner}/${config.repo}` };
    },
    gitSync: async (unsaved) => {
      await ready;
      let config = ghConfig();
      if (!config) config = await settingsDialog();
      if (!config || syncRunning) return null;
      if (unsaved > 0 && !window.confirm(`${unsaved} note${unsaved === 1 ? ' has' : 's have'} unsaved changes. They won’t be included. Sync anyway?`)) return null;
      syncRunning = true;
      try {
        const result = await GitHubSync.createGitHubSync({ fetch: window.fetch.bind(window), store: syncStore, config }).sync();
        changed();
        if (result.conflicts.length) {
          window.alert(`Changed both here and on GitHub:\n${result.conflicts.join('\n')}\n\nYour version was kept; GitHub's is saved next to it as “(GitHub copy)”.`);
        }
        return { ok: true, committed: result.pushed.length > 0 || result.deleted.length > 0, pulled: result.pulled.length > 0, pushed: !!result.commit };
      } catch (err) {
        window.alert(`Couldn’t sync with GitHub.\n\n${err.message}`);
        return { ok: false, error: err.message };
      } finally {
        syncRunning = false;
      }
    },
    gitSettings: () => settingsDialog(),

    onCommand: (fn) => {
      handler = fn;
      // The web build always shows its notes folder.
      ready.then(() => send('open-folder-path', ROOT));
    },
  };

  window.addEventListener('beforeunload', (e) => {
    if (window.__markdownHelperDirty) { e.preventDefault(); e.returnValue = ''; }
  });
})();
