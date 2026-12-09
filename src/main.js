const {
  app, BrowserWindow, ClipboardItem, Menu, clipboard, dialog, ipcMain, nativeTheme, shell,
} = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const { scanFolder } = require('./folder-scan');
const { Vault } = require('./vault');
const { createGitSync } = require('./git-sync');
const { DIALOG_FILTERS, extensionOf, isSupported } = require('./file-types');
const { detectLineEnding, normalizeLineEndings, withLineEnding } = require('./text-format');

const isMac = process.platform === 'darwin';
const MIN_WIDTH = 720;
const MIN_WIDTH_WITH_SIDEBAR = 960; // file sidebar + both panes at their minimum widths
const MIN_HEIGHT = 480;

// Per-window document state: { filePath, dirty, closeConfirmed }
const docState = new WeakMap();
// Windows whose page has finished loading. webContents.isLoading() isn't usable for this: it's
// also true while any sub-frame (the HTML preview iframe) loads, after did-finish-load has fired.
const loadedWindows = new WeakSet();
let quitting = false;

// blank: start with an empty Untitled tab instead of the welcome text (File ▸ New Window).
function createWindow({ blank = false } = {}) {
  // A new window opens a little below and right of the current one, like other Mac apps.
  const from = (BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0])?.getBounds();
  const win = new BrowserWindow({
    width: from?.width ?? 1280,
    height: from?.height ?? 820,
    ...(from ? { x: from.x + 24, y: from.y + 24 } : {}),
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    title: 'Markdown Helper',
    // Let our own global header act as the title bar (traffic lights inset on macOS).
    titleBarStyle: isMac ? 'hiddenInset' : 'default',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1e1f22' : '#ffffff',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  docState.set(win, { filePath: null, dirty: false, closeConfirmed: false });
  win.webContents.on('did-start-navigation', ({ isMainFrame, isSameDocument }) => {
    if (isMainFrame && !isSameDocument) loadedWindows.delete(win);
  });
  win.webContents.on('did-finish-load', () => loadedWindows.add(win));
  win.on('closed', () => closeVault(win));

  win.loadFile(path.join(__dirname, 'renderer', 'index.html'), blank ? { query: { blank: '1' } } : {});

  // Links clicked in the preview open in the default browser, never inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    event.preventDefault();
    if (/^https?:/i.test(url)) shell.openExternal(url);
  });

  // Unsaved changes: let the renderer run its save/discard/cancel flow first.
  win.on('close', (event) => {
    const state = docState.get(win);
    if (!state.dirty || state.closeConfirmed) return;
    event.preventDefault();
    win.webContents.send('app:request-close');
  });

  return win;
}

// ---------- File operations (all disk access lives in the main process) ----------

const MAX_FILE_BYTES = 20 * 1024 * 1024; // the editor is a plain textarea; huge logs make it crawl

// Returns { filePath, content, eol, mtimeMs }: content always uses \n (as the textarea does);
// `eol` is the file's own line ending, handed back on save so a Windows (CRLF) file stays CRLF;
// `mtimeMs` lets the renderer notice when another program changes the file (file:stat).
async function readDocument(filePath) {
  if (!isSupported(filePath)) {
    const ext = extensionOf(filePath);
    throw new Error(ext ? `Markdown Helper can't open .${ext} files.` : "Markdown Helper can't open this type of file.");
  }
  const { size, mtimeMs } = await fs.stat(filePath);
  if (size > MAX_FILE_BYTES) {
    throw new Error(`${path.basename(filePath)} is ${(size / 1048576).toFixed(0)} MB; Markdown Helper opens files up to 20 MB.`);
  }
  const raw = await fs.readFile(filePath, 'utf8');
  app.addRecentDocument(filePath);
  return { filePath, content: normalizeLineEndings(raw), eol: detectLineEnding(raw), mtimeMs };
}

ipcMain.handle('file:open', async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    properties: ['openFile'],
    filters: DIALOG_FILTERS,
  });
  if (canceled || !filePaths.length) return null;
  return readDocument(filePaths[0]);
});

ipcMain.handle('file:open-path', async (_event, filePath) => {
  if (typeof filePath !== 'string' || !filePath) return null;
  return readDocument(filePath);
});

ipcMain.handle('file:save', async (event, { filePath, content, saveAs, defaultDir, eol }) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  let target = saveAs ? null : filePath;
  if (!target) {
    const { canceled, filePath: chosen } = await dialog.showSaveDialog(win, {
      // New documents default to the folder shown in the sidebar, if any.
      defaultPath: filePath
        || (typeof defaultDir === 'string' && defaultDir ? path.join(defaultDir, 'Untitled.md') : 'Untitled.md'),
      filters: DIALOG_FILTERS,
    });
    if (canceled || !chosen) return null;
    target = chosen;
  }
  await fs.writeFile(target, withLineEnding(content, eol), 'utf8');
  app.addRecentDocument(target);
  const { mtimeMs } = await fs.stat(target);
  return { filePath: target, mtimeMs };
});

// ---------- Export as PDF ----------
// The renderer sends a complete, self-contained HTML document (the preview in the light theme,
// see renderer.js "Export as PDF"); it's printed by Chromium in a hidden window, so the PDF has
// the same fonts, code colors and diagrams as the preview. Letter in the US / Canada, else A4.
const PDF_MARGINS = { marginType: 'custom', top: 0.6, bottom: 0.65, left: 0.6, right: 0.6 }; // inches
const PDF_FOOTER = `<div style="width:100%; padding:0 0.6in; font-family:-apple-system,Helvetica,sans-serif; font-size:8px; color:#8a93a0; display:flex; justify-content:space-between;">
  <span class="title"></span><span><span class="pageNumber"></span> / <span class="totalPages"></span></span></div>`;

function pdfPageSize() {
  return ['US', 'CA', 'MX', 'PH'].includes(app.getLocaleCountryCode()) ? 'Letter' : 'A4';
}

ipcMain.handle('file:export-pdf', async (event, { html, title, landscape, defaultDir }) => {
  if (typeof html !== 'string' || !html) return null;
  const win = BrowserWindow.fromWebContents(event.sender);
  const name = `${String(title || 'Untitled').replace(/[/\\:]/g, '-')}.pdf`;
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    defaultPath: typeof defaultDir === 'string' && defaultDir ? path.join(defaultDir, name) : name,
    filters: [{ name: 'PDF', extensions: ['pdf'] }],
  });
  if (canceled || !filePath) return null;
  return withPrintWindow(html, async (printer) => {
    const pdf = await printer.webContents.printToPDF({
      landscape: !!landscape,
      pageSize: pdfPageSize(),
      margins: PDF_MARGINS,
      printBackground: true,
      displayHeaderFooter: true,
      headerTemplate: '<div></div>',
      footerTemplate: PDF_FOOTER,
      generateDocumentOutline: true, // headings → the PDF's sidebar outline
    });
    await fs.writeFile(filePath, pdf);
    return filePath;
  });
});

// File ▸ Print…: the same document, through the system print dialog (printer, orientation,
// paper size, copies; its PDF button also saves). Resolves true if it was printed.
// With no printer set up, Electron doesn't open the dialog at all: say so, and offer the PDF.
ipcMain.handle('file:print', async (event, { html }) => {
  if (typeof html !== 'string' || !html) return false;
  const win = BrowserWindow.fromWebContents(event.sender);
  let reason = '';
  const printed = await withPrintWindow(html, (printer) => new Promise((resolve) => {
    printer.webContents.print({ silent: false, printBackground: true }, (ok, why) => {
      reason = why || '';
      resolve(ok);
    });
  }));
  if (printed || !reason || /cancel/i.test(reason)) return printed;
  const noPrinter = /no printers/i.test(reason);
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: ['Export as PDF…', 'OK'],
    defaultId: 1,
    cancelId: 1,
    message: noPrinter ? 'No printer is set up on this Mac.' : 'The document could not be printed.',
    detail: noPrinter
      ? 'Add one in System Settings ▸ Printers & Scanners, or export the document as a PDF instead.'
      : reason,
  });
  if (response === 0) event.sender.send('menu:export-pdf-portrait');
  return false;
});

/**
 * Loads a print document (see renderer.js "Export as PDF") in a hidden, sandboxed window, waits
 * for its fonts and images, runs `use(printer)`, then closes it. The document goes through a temp
 * file, so its stylesheets / fonts (file: URLs) and relative images (<base>) load as in the preview.
 */
async function withPrintWindow(html, use) {
  const temp = path.join(app.getPath('temp'), `markdown-helper-print-${process.pid}-${Date.now()}.html`);
  await fs.writeFile(temp, html, 'utf8');
  const printer = new BrowserWindow({
    show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  printer.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  printer.webContents.on('will-navigate', (e) => e.preventDefault());
  try {
    await printer.loadFile(temp);
    // Fonts and images (diagrams are data: images) must be ready before printing.
    await printer.webContents.executeJavaScript(`Promise.race([
      Promise.all([document.fonts.ready, ...[...document.images].map((i) => i.decode().catch(() => {}))]),
      new Promise((r) => setTimeout(r, 5000)),
    ]).then(() => true)`);
    return await use(printer);
  } finally {
    printer.destroy();
    fs.rm(temp, { force: true }).catch(() => {});
  }
}

// Watching the open file (renderer.js "Changed on disk"): its modification time, or null when
// it's gone. Re-read with file:open-path only once this changes.
ipcMain.handle('file:stat', async (_event, filePath) => {
  if (typeof filePath !== 'string' || !filePath) return null;
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile() ? { mtimeMs: stat.mtimeMs } : null;
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    throw err;
  }
});

// ---------- Folders (sidebar) ----------

// Room for the sidebar next to both panes; grow the window if it's currently narrower.
function setSidebarLayout(win, visible) {
  const minWidth = visible ? MIN_WIDTH_WITH_SIDEBAR : MIN_WIDTH;
  win.setMinimumSize(minWidth, MIN_HEIGHT);
  const [width, height] = win.getSize();
  if (width < minWidth) win.setSize(minWidth, height);
}

// The folder each window's sidebar shows: sidebar file operations must stay inside it.
const folderRoots = new WeakMap();

async function listFolder(win, folderPath) {
  const tree = await scanFolder(folderPath);
  setSidebarLayout(win, true);
  app.addRecentDocument(folderPath);
  folderRoots.set(win, tree.path);
  openVault(win, tree.path);
  return tree;
}

// ---------- Vault: the open folder's notes and the links between them (see vault.js) ----------
// One per window, for the folder its sidebar shows. It watches the folder, so changes made by
// other programs reach the renderer as 'vault:changed' (sidebar, links and backlinks refresh).
const vaults = new WeakMap();

function openVault(win, root) {
  if (vaults.get(win)?.root === path.resolve(root)) return vaults.get(win);
  closeVault(win);
  const vault = new Vault(root, (paths) => {
    if (!win.isDestroyed() && loadedWindows.has(win)) win.webContents.send('vault:changed', paths);
  });
  vaults.set(win, vault);
  return vault;
}

function closeVault(win) {
  vaults.get(win)?.close();
  vaults.delete(win);
}

async function senderVault(event) {
  const vault = vaults.get(BrowserWindow.fromWebContents(event.sender));
  if (vault) await vault.ready;
  return vault || null;
}

// { root, files: [vault-relative paths], truncated }, or null with no folder open.
ipcMain.handle('vault:state', async (event) => {
  const vault = await senderVault(event);
  if (!vault) return null;
  return { root: vault.root, sep: path.sep, files: [...vault.files].sort(), truncated: vault.truncated };
});

// Renaming in the sidebar with links pointing at the file (or into the folder): asks whether to
// update them. Returns 'update' | 'keep' (rename, leave links) | 'cancel' (don't rename). With
// 'update', the plan is kept for vault:rename-apply, called once entry:rename has succeeded.
const renamePlans = new WeakMap();
ipcMain.handle('vault:rename-prepare', async (event, { target, name }) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  renamePlans.delete(win);
  const vault = await senderVault(event);
  const from = inOpenFolder(event, target);
  const to = path.join(path.dirname(from), checkName(name));
  const fromRel = vault?.rel(from);
  const toRel = vault?.rel(to);
  if (!fromRel || !toRel || fromRel === toRel) return 'keep';
  const plan = vault.renamePlan(fromRel, toRel);
  if (!plan.affected.length) return 'keep';
  const links = plan.affected.reduce((n, a) => n + a.count, 0);
  const notes = plan.affected.length;
  const shown = plan.affected.slice(0, 8).map((a) => `• ${a.rel}`).join('\n') + (notes > 8 ? `\n… and ${notes - 8} more` : '');
  const { response } = await dialog.showMessageBox(win, {
    type: 'question',
    buttons: ['Update Links', "Don't Update", 'Cancel'],
    defaultId: 0,
    cancelId: 2,
    message: `Update ${links} link${links === 1 ? '' : 's'} in ${notes} note${notes === 1 ? '' : 's'}?`,
    detail: `These notes link to “${path.basename(from)}”:\n${shown}`,
  });
  if (response === 2) return 'cancel';
  if (response === 1) return 'keep';
  renamePlans.set(win, plan);
  return 'update';
});

// skip: absolute paths (after the rename) of notes open with unsaved changes, left to the renderer.
// Returns [{ path, content, count, mtimeMs }] for each note rewritten on disk.
ipcMain.handle('vault:rename-apply', async (event, { skip = [] } = {}) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const plan = renamePlans.get(win);
  renamePlans.delete(win);
  const vault = await senderVault(event);
  if (!plan || !vault) return [];
  const skipRels = new Set((Array.isArray(skip) ? skip : []).map((p) => vault.rel(p)).filter(Boolean));
  return vault.applyRename(plan, skipRels);
});

// Search the folder's notes: { query, matchCase, wholeWord, unsaved: [[path, text]] } (open notes
// with unsaved changes are searched as they are in the editor). See vault-search.js for the result;
// each file also gets its absolute `abs`.
ipcMain.handle('vault:search', async (event, { query, matchCase, wholeWord, unsaved = [] } = {}) => {
  const vault = await senderVault(event);
  if (!vault || typeof query !== 'string') return null;
  const overrides = new Map();
  for (const [p, text] of Array.isArray(unsaved) ? unsaved : []) {
    const rel = typeof p === 'string' && typeof text === 'string' ? vault.rel(p) : null;
    if (rel && vault.notes.has(rel)) overrides.set(rel, text);
  }
  const result = vault.search(query, { matchCase: !!matchCase, wholeWord: !!wholeWord }, overrides);
  result.files = result.files.map((f) => ({ ...f, abs: vault.abs(f.path) }));
  return result;
});

// The link graph for View ▸ Graph: { nodes: [{ id, note, unresolved }], edges: [{ source, target }] }
// with vault-relative ids ("?Name" for links to notes that don't exist).
ipcMain.handle('vault:graph', async (event) => {
  const vault = await senderVault(event);
  return vault ? vault.graph() : null;
});

// ---------- Git sync for the open folder (see git-sync.js) ----------
const gitSync = createGitSync();
const syncing = new WeakSet(); // windows with a sync running

// { repo: false } or { repo, branch, ahead, behind, changed (count), conflicts (count), remote, upstream }.
ipcMain.handle('git:status', async (event) => {
  const vault = await senderVault(event);
  if (!vault) return { repo: false };
  const st = await gitSync.status(vault.root);
  if (!st.repo) return { repo: false, missingGit: !!st.missingGit };
  return {
    repo: true,
    branch: st.branch,
    upstream: st.upstream && !st.upstreamGone ? st.upstream : null,
    ahead: st.ahead,
    behind: st.behind,
    changed: st.changed.length,
    conflicts: st.conflicts.length,
    remote: st.remote,
    syncing: syncing.has(BrowserWindow.fromWebContents(event.sender)),
  };
});

// Commit the folder, pull (rebase) and push. unsaved: how many of the folder's notes have unsaved
// changes (they're not included: asks first). Problems are shown in a dialog here. → result | null (cancelled)
ipcMain.handle('git:sync', async (event, { unsaved = 0 } = {}) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const vault = await senderVault(event);
  if (!vault || syncing.has(win)) return null;
  if (unsaved > 0) {
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning',
      buttons: ['Sync Anyway', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      message: `${unsaved} note${unsaved === 1 ? ' has' : 's have'} unsaved changes.`,
      detail: 'Unsaved changes aren’t included in the sync. Save them first to include them.',
    });
    if (response !== 0) return null;
  }
  syncing.add(win);
  let result;
  try {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const when = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`; // local time
    result = await gitSync.sync(vault.root, { message: `Update notes ${when}` });
  } finally {
    syncing.delete(win);
  }
  if (!result.ok && !win.isDestroyed()) {
    const list = (result.conflicts || []).slice(0, 10).map((p) => `• ${p}`).join('\n');
    await dialog.showMessageBox(win, {
      type: 'warning',
      buttons: ['OK'],
      message: 'Couldn’t sync the folder.',
      detail: [result.error, list].filter(Boolean).join('\n\n'),
    });
  }
  return result;
});

// Notes linking to filePath (absolute): [{ from, path, count, mentions: [{ line, context }] }].
ipcMain.handle('vault:backlinks', async (event, filePath) => {
  const vault = await senderVault(event);
  const rel = vault && typeof filePath === 'string' ? vault.rel(filePath) : null;
  if (!rel) return [];
  return vault.backlinks(rel).map((b) => ({ ...b, path: vault.abs(b.from) }));
});

ipcMain.handle('folder:open', async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    properties: ['openDirectory', 'createDirectory'],
  });
  if (canceled || !filePaths.length) return null;
  return listFolder(win, filePaths[0]);
});

ipcMain.handle('folder:list', async (event, folderPath) => {
  if (typeof folderPath !== 'string' || !folderPath) return null;
  return listFolder(BrowserWindow.fromWebContents(event.sender), folderPath);
});

ipcMain.handle('path:is-folder', async (_event, p) => {
  if (typeof p !== 'string' || !p) return false;
  try { return (await fs.stat(p)).isDirectory(); } catch { return false; }
});

ipcMain.on('folder:close', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win) setSidebarLayout(win, false);
  if (win) folderRoots.delete(win);
  if (win) closeVault(win);
});

// ---------- Sidebar file operations (right-click menu in the folder sidebar) ----------

/** `p` resolved, if it's inside (or, with allowRoot, is) the sender window's open folder. */
function inOpenFolder(event, p, { allowRoot = false } = {}) {
  const root = folderRoots.get(BrowserWindow.fromWebContents(event.sender));
  if (!root || typeof p !== 'string' || !p) throw new Error('No folder is open.');
  const resolved = path.resolve(p);
  const rel = path.relative(root, resolved);
  if (rel === '' ? !allowRoot : (rel.startsWith('..') || path.isAbsolute(rel))) {
    throw new Error('That is outside the open folder.');
  }
  return resolved;
}

/** A single file or folder name: not empty, no slashes, not . or .. */
function checkName(name) {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (!trimmed || trimmed === '.' || trimmed === '..' || /[\\/:]/.test(trimmed)) {
    throw new Error('Please enter a name without slashes or colons.');
  }
  return trimmed;
}

const exists = (p) => fs.access(p).then(() => true, () => false);

// New file or folder `name` inside `dir`. Returns the new path. Never overwrites.
ipcMain.handle('entry:create', async (event, { dir, name, kind }) => {
  const parent = inOpenFolder(event, dir, { allowRoot: true });
  const target = path.join(parent, checkName(name));
  if (await exists(target)) throw new Error(`“${path.basename(target)}” already exists.`);
  if (kind === 'folder') await fs.mkdir(target);
  else await fs.writeFile(target, '', { flag: 'wx' });
  return target;
});

// Renames in place. Returns the new path.
ipcMain.handle('entry:rename', async (event, { target, name }) => {
  const from = inOpenFolder(event, target);
  const to = path.join(path.dirname(from), checkName(name));
  if (to === from) return from;
  // (A change of case only is fine on a case-insensitive disk.)
  if (to.toLowerCase() !== from.toLowerCase() && await exists(to)) {
    throw new Error(`“${path.basename(to)}” already exists.`);
  }
  await fs.rename(from, to);
  return to;
});

// "name copy.ext", "name copy 2.ext", … next to the original. Returns the new path.
ipcMain.handle('entry:duplicate', async (event, target) => {
  const from = inOpenFolder(event, target);
  const isDir = (await fs.stat(from)).isDirectory();
  const ext = isDir ? '' : path.extname(from);
  const stem = path.basename(from, ext);
  for (let n = 1; n < 1000; n += 1) {
    const to = path.join(path.dirname(from), `${stem} copy${n > 1 ? ` ${n}` : ''}${ext}`);
    if (!(await exists(to))) {
      await fs.cp(from, to, { recursive: isDir, errorOnExist: true, force: false });
      return to;
    }
  }
  throw new Error('Too many copies already.');
});

// Asks first. Resolves true if it was moved to the Trash.
ipcMain.handle('entry:trash', async (event, target) => {
  const p = inOpenFolder(event, target);
  const isDir = (await fs.stat(p)).isDirectory();
  const { response } = await dialog.showMessageBox(BrowserWindow.fromWebContents(event.sender), {
    type: 'warning',
    buttons: ['Move to Trash', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
    message: `Move “${path.basename(p)}” to the Trash?`,
    detail: isDir ? 'The folder and everything in it will be moved to the Trash.' : 'You can put it back from the Trash in Finder.',
  });
  if (response !== 0) return false;
  await shell.trashItem(p);
  return true;
});

ipcMain.handle('entry:reveal', (event, target) => {
  shell.showItemInFolder(inOpenFolder(event, target, { allowRoot: true }));
});

// relative: the path from the open folder (e.g. docs/intro.md) instead of the full path.
ipcMain.handle('entry:copy-path', async (event, { target, relative }) => {
  const p = inOpenFolder(event, target, { allowRoot: true });
  const root = folderRoots.get(BrowserWindow.fromWebContents(event.sender));
  await clipboard.writeText(relative ? (path.relative(root, p) || '.') : p); // (async in Electron 45)
});

// Returns 'save' | 'discard' | 'cancel'.
ipcMain.handle('dialog:confirm-unsaved', async (event, fileName) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: ['Save', "Don't Save", 'Cancel'],
    defaultId: 0,
    cancelId: 2,
    message: `Do you want to save the changes you made to “${fileName}”?`,
    detail: "Your changes will be lost if you don't save them.",
  });
  return ['save', 'discard', 'cancel'][response];
});

// Reload from Disk with unsaved changes. Returns true to discard them and reload.
ipcMain.handle('dialog:confirm-reload', async (event, fileName) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: ['Reload', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    message: `Reload “${fileName}” from disk?`,
    detail: 'Your unsaved changes will be replaced by the version on disk. You can still get them back with Undo.',
  });
  return response === 0;
});

// Following a [[link]] to a note that doesn't exist yet. Returns true to create it.
ipcMain.handle('dialog:confirm-create-note', async (event, relPath) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const { response } = await dialog.showMessageBox(win, {
    type: 'question',
    buttons: ['Create Note', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
    message: `“${relPath}” doesn't exist yet. Create it?`,
    detail: 'The new note is created in the open folder and opened in a tab.',
  });
  return response === 0;
});

// Closing a window (or quitting) with several tabs that have changes; the renderer then asks
// about each tab after 'review'. Returns 'review' | 'discard' | 'cancel'.
ipcMain.handle('dialog:confirm-unsaved-many', async (event, count) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: ['Review Changes…', 'Discard Changes', 'Cancel'],
    defaultId: 0,
    cancelId: 2,
    message: `You have ${count} documents with unsaved changes. Do you want to review these changes before closing?`,
    detail: "If you don't review your documents, all your changes will be lost.",
  });
  return ['review', 'discard', 'cancel'][response];
});

// ---------- Recovering unsaved text ----------
// While a document has unsaved changes, the renderer keeps a copy of its text here (one JSON
// file per open document, keyed by a random id). Saving deletes it; "Don't Save", opening
// another file without saving, or a crash leave it, and the next launch offers it back.
// Copies older than RECOVERY_DAYS are deleted.
const RECOVERY_DAYS = 7;
const RECOVERY_ID = /^[A-Za-z0-9-]{8,64}$/;
const recoveryDir = () => path.join(app.getPath('userData'), 'Recovery');
const recoveryFile = (id) => {
  if (typeof id !== 'string' || !RECOVERY_ID.test(id)) throw new Error('Bad recovery id.');
  return path.join(recoveryDir(), `${id}.json`);
};
let recoveryOffered = false; // offered once per app launch, to the first window that asks

ipcMain.handle('recovery:save', async (_event, { id, filePath, content }) => {
  const file = recoveryFile(id);
  if (typeof content !== 'string') return;
  await fs.mkdir(recoveryDir(), { recursive: true });
  const tmp = `${file}.${process.hrtime.bigint()}.tmp`; // write, then rename: never half a file
  await fs.writeFile(tmp, JSON.stringify({
    id, filePath: typeof filePath === 'string' ? filePath : null, content, updatedAt: Date.now(),
  }), 'utf8');
  await fs.rename(tmp, file);
});

ipcMain.handle('recovery:delete', async (_event, id) => {
  await fs.rm(recoveryFile(id), { force: true });
});

// [{ id, filePath, name, updatedAt, preview }], newest first; [] after the first call.
ipcMain.handle('recovery:list', async () => {
  if (recoveryOffered) return [];
  recoveryOffered = true;
  let names = [];
  try { names = await fs.readdir(recoveryDir()); } catch { return []; }
  const entries = [];
  const oldest = Date.now() - RECOVERY_DAYS * 24 * 60 * 60 * 1000;
  for (const name of names) {
    const file = path.join(recoveryDir(), name);
    if (name.endsWith('.tmp')) { await fs.rm(file, { force: true }); continue; } // an interrupted write
    if (!name.endsWith('.json')) continue;
    try {
      const data = JSON.parse(await fs.readFile(file, 'utf8'));
      if (!(data.updatedAt > oldest) || typeof data.content !== 'string' || !RECOVERY_ID.test(data.id)) {
        await fs.rm(file, { force: true });
        continue;
      }
      entries.push({
        id: data.id,
        filePath: data.filePath,
        name: data.filePath ? path.basename(data.filePath) : 'Untitled',
        updatedAt: data.updatedAt,
        preview: data.content.trim().split('\n')[0].slice(0, 80),
      });
    } catch {
      await fs.rm(file, { force: true }); // unreadable: nothing to recover
    }
  }
  return entries.sort((x, y) => y.updatedAt - x.updatedAt);
});

ipcMain.handle('recovery:read', async (_event, id) => {
  const data = JSON.parse(await fs.readFile(recoveryFile(id), 'utf8'));
  return { filePath: data.filePath, content: data.content };
});

// Renderer reports which file is open and whether it has unsaved edits.
ipcMain.on('doc:state', (event, { filePath, dirty }) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return;
  Object.assign(docState.get(win), { filePath, dirty });
  const name = filePath ? path.basename(filePath) : 'Untitled';
  win.setTitle(`${name} — Markdown Helper`);
  if (isMac) {
    win.setDocumentEdited(dirty);
    win.setRepresentedFilename(filePath || '');
  }
});

ipcMain.on('app:close-response', (event, proceed) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return;
  if (!proceed) {
    quitting = false; // user cancelled, so abort a pending Cmd+Q as well
    return;
  }
  docState.get(win).closeConfirmed = true;
  win.close();
  if (quitting) app.quit();
});

// ---------- Formatting menus ----------
// Two menus share their items:
//  - Markdown pane: the Edit button and right-click (formatMenuTemplate) → 'format' commands,
//    applied to the Markdown text (FORMAT_COMMANDS in renderer.js);
//  - preview: right-click (previewMenuTemplate) → 'preview-format' commands, applied to the
//    preview (applyPreviewFormat).
// Each formatting item shows the Markdown it writes (sublabel), so the menus double as a cheat
// sheet; checkmarks show the formatting at the cursor. Accelerators are display-only: the panes
// handle those keys themselves.

// checked: true/false for a format that can be on or off, undefined for a plain action.
function menuItem(send, enabled, label, syntax, command, checked, accelerator) {
  return {
    label,
    ...(syntax ? { sublabel: syntax } : {}),
    ...(checked === undefined ? {} : { type: 'checkbox', checked: !!checked }),
    enabled,
    ...(accelerator ? { accelerator, registerAccelerator: false } : {}),
    click: () => send(command),
  };
}
const menuHeading = (label) => ({ label, enabled: false });
const SEPARATOR = { type: 'separator' };
const CLIPBOARD = [SEPARATOR, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }];

// Code Block ▸ languages: [menu label, what goes after the ``` fence].
const CODE_LANGUAGES = [
  ['Bash', 'bash'], ['C', 'c'], ['C#', 'csharp'], ['C++', 'cpp'], ['CSS', 'css'], ['Diff', 'diff'],
  ['Go', 'go'], ['HTML', 'html'], ['Java', 'java'], ['JavaScript', 'javascript'], ['JSON', 'json'],
  ['Kotlin', 'kotlin'], ['Markdown', 'markdown'], ['Mermaid', 'mermaid'], ['PHP', 'php'],
  ['PowerShell', 'powershell'], ['Python', 'python'], ['Ruby', 'ruby'], ['Rust', 'rust'],
  ['SQL', 'sql'], ['Swift', 'swift'], ['TypeScript', 'typescript'], ['XML', 'xml'], ['YAML', 'yaml'],
];

/**
 * The Code Block submenu: no language, or one of CODE_LANGUAGES (command 'pre-lang:<id>').
 * `language`: the block at the cursor's own ('' = none; null = not in a code block). One that
 * isn't in the list (```js) is shown checked at the top, so the menu says what's there.
 */
function codeBlockMenu(item, language, enabled) {
  const current = typeof language === 'string' ? language.slice(0, 40) : null;
  const known = CODE_LANGUAGES.some(([, id]) => id === current?.toLowerCase());
  const own = current && !known ? [item(current, '```' + current, `pre-lang:${current}`, true), SEPARATOR] : [];
  return {
    label: 'Code Block',
    sublabel: current ? '```' + current : '```lang code ```',
    enabled,
    submenu: [
      ...own,
      item('No Language', '```', 'pre-lang:', current === ''),
      SEPARATOR,
      ...CODE_LANGUAGES.map(([label, id]) => item(label, '```' + id, `pre-lang:${id}`, current?.toLowerCase() === id)),
    ],
  };
}

/**
 * Text styles; then the paragraph types (not in a table: a cell can't hold them); then a Table
 * submenu, so the top level stays short: in a table, its rows / columns / alignment, elsewhere
 * Insert Table.
 */
function formattingItems(item, state) {
  const { block, table } = state;
  const text = [
    menuHeading('Text'),
    item('Bold', '**text**', 'bold', state.bold, 'CmdOrCtrl+B'),
    item('Italic', '*text*', 'italic', state.italic, 'CmdOrCtrl+I'),
    item('Strikethrough', '~~text~~', 'strike', state.strike, 'CmdOrCtrl+Shift+X'),
    item('Inline Code', '`text`', 'code', state.code, 'CmdOrCtrl+E'),
  ];
  const paragraph = [
    menuHeading('Paragraph'),
    item('Normal Text', 'just text', 'p', block === 'p'),
    item('Heading 1', '# Heading', 'h1', block === 'h1'),
    item('Heading 2', '## Heading', 'h2', block === 'h2'),
    item('Heading 3', '### Heading', 'h3', block === 'h3'),
    item('Bulleted List', '- item', 'ul', block === 'ul'),
    item('Numbered List', '1. item', 'ol', block === 'ol'),
    item('Quote', '> text', 'blockquote', block === 'blockquote'),
    codeBlockMenu(item, block === 'pre' ? (state.codeLanguage ?? '') : null, item('', '', '').enabled),
  ];
  const tableItems = table
    ? [
      item('Insert Row Above', '| … | … |', 'table-row-above'),
      item('Insert Row Below', '| … | … |', 'table-row-below'),
      item('Insert Column Left', 'a cell in every row', 'table-col-left'),
      item('Insert Column Right', 'a cell in every row', 'table-col-right'),
      SEPARATOR,
      item('Align Left', '| :--- |', 'table-align-left', table.align === 'left'),
      item('Align Center', '| :---: |', 'table-align-center', table.align === 'center'),
      item('Align Right', '| ---: |', 'table-align-right', table.align === 'right'),
      SEPARATOR,
      item('Delete Row', table.header ? 'the next row becomes the header' : '', 'table-delete-row'),
      item('Delete Column', '', 'table-delete-col'),
      item('Delete Table', '', 'table-delete'),
      SEPARATOR,
      item('Copy Table as CSV', 'for Excel, Numbers, Sheets', 'table-copy-csv'),
      item('Save Table as CSV…', '', 'table-save-csv'),
    ]
    : [item('Insert Table…', 'pick columns × rows', 'table-insert')]; // opens the size grid (renderer.js "Table size picker")
  const tableMenu = { label: 'Table', submenu: tableItems, enabled: tableItems[0].enabled };
  return [...text, SEPARATOR, ...(table ? [] : [...paragraph, SEPARATOR]), tableMenu];
}

/**
 * The Markdown pane's menu (Edit button, right-click): formatting (Markdown & text files only),
 * then the text tools. state: { markdownTools, bold, italic, strike, code, block, table }.
 */
function formatMenuTemplate(send, state, { context = false } = {}) {
  const { markdownTools } = state;
  const markdownOnly = markdownTools ? {} : { enabled: false };
  const item = (...args) => menuItem(send, true, ...args);
  return [
    ...(markdownTools ? [...formattingItems(item, state), SEPARATOR] : []),
    ...(state.dataTable ? [...convertItems(item), SEPARATOR] : []),
    menuHeading('Clean Up'),
    { label: 'Clean Up Pasted Text', click: () => send('clean-up'), ...markdownOnly },
    // Selection only: it rewrites structure too bluntly to run on a whole document.
    { label: 'Quick Scrub', click: () => send('quick-scrub'), enabled: markdownTools && !!state.hasSelection },
    { label: 'Format Tables', click: () => send('format-tables'), ...markdownOnly },
    { label: 'Convert to Table', click: () => send('convert-table'), ...markdownOnly },
    // Terminal output (docker ps, df -h …): columns found by position, not by separators.
    { label: 'Convert Aligned Columns to Table', click: () => send('convert-aligned-table'), ...markdownOnly },
    SEPARATOR,
    menuHeading('Change Case'),
    { label: 'UPPERCASE', click: () => send('uppercase') },
    { label: 'lowercase', click: () => send('lowercase') },
    { label: 'Title Case', click: () => send('title-case') },
    { label: 'Sentence case', click: () => send('sentence-case') },
    ...(context ? CLIPBOARD : []),
  ];
}

/** Pops a menu up at (x, y) in the sender's window; resolves when it closes. */
function showMenu(event, template, x, y) {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return null;
  const menu = Menu.buildFromTemplate(template);
  return new Promise((resolve) => {
    menu.popup({ window: win, x: Math.round(x) || 0, y: Math.round(y) || 0, callback: () => resolve(null) });
  });
}

// Resolves once the menu closes (picked or dismissed), so the Edit button can reset its state.
// context: opened by right-click (adds Cut / Copy / Paste).
ipcMain.handle('format-menu:show', (event, { x, y, context, ...state } = {}) => {
  const send = (command) => event.sender.send('menu:format', command);
  const template = formatMenuTemplate(send, { ...state, markdownTools: state.markdownTools !== false }, { context: !!context });
  return showMenu(event, template, x, y);
});

/** A CSV / TSV document as Markdown. */
function convertItems(item) {
  return [
    menuHeading('Convert'),
    item('Copy as Markdown Table', '| a | b |', 'copy-markdown'),
    item('Save as Markdown…', '', 'save-markdown'),
  ];
}

function previewMenuTemplate(send, state) {
  const item = (...args) => menuItem(send, state.editable !== false, ...args);
  if (state.dataTable) {
    // A CSV / TSV table: its rows and columns (no text styles or alignment in a CSV).
    return [
      menuHeading('Table'),
      item('Insert Row Above', '', 'table-row-above'),
      item('Insert Row Below', '', 'table-row-below'),
      item('Insert Column Left', '', 'table-col-left'),
      item('Insert Column Right', '', 'table-col-right'),
      SEPARATOR,
      item('Delete Row', state.header ? 'the next row becomes the header' : '', 'table-delete-row'),
      item('Delete Column', '', 'table-delete-col'),
      SEPARATOR,
      ...convertItems(item),
      ...CLIPBOARD,
    ];
  }
  return [...formattingItems(item, state), ...CLIPBOARD];
}

ipcMain.handle('preview-menu:show', (event, { x, y, state } = {}) => {
  const send = (command) => event.sender.send('menu:preview-format', command);
  return showMenu(event, previewMenuTemplate(send, state || {}), x, y);
});

/**
 * Folder sidebar right-click menu. target: { path, type: 'file' | 'dir', root, supported }
 * (root: the open folder itself, from a right-click on empty space). Picks come back to the
 * renderer as 'folder-action' commands ({ action, path, type }); it asks for names inline.
 */
function folderMenuTemplate(send, target) {
  const act = (label, action, extra = {}) => ({ label, click: () => send(action), ...extra });
  const fileOrFolder = target.type === 'dir' ? 'Folder' : 'File';
  const locate = [
    act('Reveal in Finder', 'reveal'),
    act('Copy Path', 'copy-path'),
    ...(target.root ? [] : [act('Copy Relative Path', 'copy-relative-path')]),
  ];
  const create = [act('New File…', 'new-file'), act('New Folder…', 'new-folder')];
  if (target.root) {
    return [...create, SEPARATOR, ...locate, SEPARATOR, act('Refresh', 'refresh'), act('Close Folder', 'close-folder')];
  }
  return [
    ...(target.type === 'file' ? [act('Open', 'open', { enabled: !!target.supported }), SEPARATOR] : []),
    ...create,
    SEPARATOR,
    act('Rename…', 'rename'),
    act(`Duplicate ${fileOrFolder}`, 'duplicate'),
    act('Move to Trash', 'trash'),
    SEPARATOR,
    ...locate,
  ];
}

ipcMain.handle('folder-menu:show', (event, { x, y, target } = {}) => {
  if (!target || typeof target.path !== 'string') return null;
  const send = (action) => event.sender.send('menu:folder-action', { action, path: target.path, type: target.type });
  return showMenu(event, folderMenuTemplate(send, target), x, y);
});

// Plain text only (e.g. a table converted to CSV or Markdown).
ipcMain.handle('clipboard:write-text', async (_event, text) => {
  if (typeof text !== 'string') return false;
  await clipboard.writeText(text); // (async in Electron 45)
  return true;
});

// A diagram as an image (the preview's hover "Copy PNG"): a PNG data URL from the renderer.
const PNG_PREFIX = 'data:image/png;base64,';
ipcMain.handle('clipboard:write-png', async (_event, dataUrl) => {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith(PNG_PREFIX) || dataUrl.length > 64 * 1024 * 1024) return false;
  try {
    const png = Buffer.from(dataUrl.slice(PNG_PREFIX.length), 'base64');
    await clipboard.write([new ClipboardItem({ 'image/png': new Blob([png], { type: 'image/png' }) })]);
    return true;
  } catch (err) {
    console.error('Copy failed:', err);
    return false;
  }
});

// A diagram as SVG ("Copy SVG"): the image type for apps that take it (Figma, Keynote, …), and the
// markup as text for code editors. Electron drops a plain 'image/svg+xml' entry on macOS; the
// native pasteboard type public.svg-image works (and Chromium reads it back as image/svg+xml).
const SVG_TYPE = isMac ? 'electron application/osclipboard;format="public.svg-image"' : 'image/svg+xml';
ipcMain.handle('clipboard:write-svg', async (_event, svg) => {
  if (typeof svg !== 'string' || !svg.trimStart().startsWith('<svg')) return false;
  try {
    await clipboard.write([new ClipboardItem({ [SVG_TYPE]: svg, 'text/plain': svg })]);
  } catch (err) {
    console.error('SVG copy failed, copying the markup as text:', err);
    await clipboard.writeText(svg);
  }
  return true;
});

// "Save as Markdown…" / "Save Table as CSV…": writes `content` to a file the user picks.
// Resolves to the path, or null if cancelled.
ipcMain.handle('file:export', async (event, { content, defaultName, defaultDir, kind }) => {
  if (typeof content !== 'string') return null;
  const filters = kind === 'csv'
    ? [{ name: 'CSV', extensions: ['csv'] }]
    : [{ name: 'Markdown', extensions: ['md', 'markdown'] }];
  const name = typeof defaultName === 'string' && defaultName ? path.basename(defaultName) : 'Untitled';
  const { canceled, filePath } = await dialog.showSaveDialog(BrowserWindow.fromWebContents(event.sender), {
    defaultPath: typeof defaultDir === 'string' && defaultDir ? path.join(defaultDir, name) : name,
    filters,
  });
  if (canceled || !filePath) return null;
  await fs.writeFile(filePath, content, 'utf8');
  app.addRecentDocument(filePath);
  return filePath;
});

// Rich copy: HTML for mail/docs apps, plain text for everything else.
// Electron 45+ clipboard API: async, takes W3C-style ClipboardItems keyed by MIME type.
ipcMain.handle('clipboard:write-rich', async (_event, { html, text }) => {
  if (typeof html !== 'string' || typeof text !== 'string') return false;
  try {
    await clipboard.write([new ClipboardItem({ 'text/html': html, 'text/plain': text })]);
    return true;
  } catch (err) {
    console.error('Copy failed:', err);
    return false;
  }
});

// The brand fonts as base64, for embedding in Mermaid diagram images (an SVG shown as an <img>
// can't load font files, and the sandboxed renderer can't fetch file:// URLs). Read once.
let diagramFonts = null;
ipcMain.handle('fonts:diagram', async () => {
  if (!diagramFonts) {
    const dir = path.join(__dirname, 'renderer', 'fonts');
    const read = async (file) => (await fs.readFile(path.join(dir, `${file}.woff2`))).toString('base64');
    const [inter, interExt, grotesk, groteskExt] = await Promise.all([
      read('inter-latin'), read('inter-latin-ext'), read('space-grotesk-latin'), read('space-grotesk-latin-ext'),
    ]);
    diagramFonts = { inter, interExt, grotesk, groteskExt };
  }
  return diagramFonts;
});

// Keep native chrome (scrollbars, dialogs, window background) in sync with the app theme.
ipcMain.on('theme:set', (_event, mode) => {
  nativeTheme.themeSource = mode === 'dark' ? 'dark' : 'light';
});

// ---------- Menu ----------

function sendView(mode) {
  BrowserWindow.getFocusedWindow()?.webContents.send('menu:view', mode);
}

function sendFind(action) {
  BrowserWindow.getFocusedWindow()?.webContents.send('menu:find', action);
}

function sendIfOpen(channel) {
  const win = BrowserWindow.getFocusedWindow();
  if (win) win.webContents.send(channel);
}

function sendToFocused(channel) {
  const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
  if (win) {
    win.webContents.send(channel);
    return;
  }
  // No window open (macOS): open one, then run the command once it has loaded.
  const created = createWindow();
  if (channel !== 'menu:new') {
    created.webContents.once('did-finish-load', () => created.webContents.send(channel));
  }
}

function buildMenu() {
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    {
      label: 'File',
      submenu: [
        { label: 'New Tab', accelerator: 'CmdOrCtrl+T', click: () => sendToFocused('menu:new') },
        { label: 'New Window', accelerator: 'CmdOrCtrl+N', click: () => createWindow({ blank: true }) },
        { label: 'Open…', accelerator: 'CmdOrCtrl+O', click: () => sendToFocused('menu:open') },
        {
          label: 'Open Folder…',
          accelerator: 'CmdOrCtrl+Shift+O',
          click: () => sendToFocused('menu:open-folder'),
        },
        ...(isMac ? [{ role: 'recentDocuments', submenu: [{ role: 'clearRecentDocuments' }] }] : []),
        { type: 'separator' },
        { label: 'Save', accelerator: 'CmdOrCtrl+S', click: () => sendToFocused('menu:save') },
        { label: 'Save As…', accelerator: 'CmdOrCtrl+Shift+S', click: () => sendToFocused('menu:save-as') },
        {
          label: 'Export as PDF',
          submenu: [
            { label: 'Portrait…', accelerator: 'Alt+CmdOrCtrl+P', click: () => sendIfOpen('menu:export-pdf-portrait') },
            { label: 'Landscape…', accelerator: 'Shift+CmdOrCtrl+P', click: () => sendIfOpen('menu:export-pdf-landscape') },
          ],
        },
        { label: 'Print…', accelerator: 'CmdOrCtrl+P', click: () => sendIfOpen('menu:print') },
        { label: 'Reload from Disk', accelerator: 'CmdOrCtrl+R', click: () => sendIfOpen('menu:reload') },
        // Commit, pull and push the open folder (renderer.js "Git sync").
        { label: 'Sync Folder with Git', accelerator: 'Ctrl+CmdOrCtrl+S', click: () => sendIfOpen('menu:git-sync') },
        { type: 'separator' },
        // Tabs (renderer.js "Tabs"): closing the last tab closes the window.
        { label: 'Close Tab', accelerator: 'CmdOrCtrl+W', click: () => sendIfOpen('menu:close-tab') },
        isMac ? { role: 'close', label: 'Close Window', accelerator: 'Shift+CmdOrCtrl+W' } : { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        // The renderer keeps its own history (undo-history.js) shared by the editor and the
        // editable preview; Chromium's native undo can't follow edits made in the preview.
        { label: 'Undo', accelerator: 'CmdOrCtrl+Z', click: () => sendIfOpen('menu:undo') },
        { label: 'Redo', accelerator: 'Shift+CmdOrCtrl+Z', click: () => sendIfOpen('menu:redo') },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        {
          label: 'Copy Formatted',
          accelerator: 'CmdOrCtrl+Shift+C',
          click: () => sendToFocused('menu:copy-formatted'),
        },
        { role: 'paste' },
        { role: 'pasteAndMatchStyle' },
        { role: 'delete' },
        { role: 'selectAll' },
        { type: 'separator' },
        {
          // Find & Replace in the Markdown text (renderer.js, "Find & Replace").
          label: 'Find',
          submenu: [
            { label: 'Find…', accelerator: 'CmdOrCtrl+F', click: () => sendFind('open') },
            { label: 'Find and Replace…', accelerator: 'Alt+CmdOrCtrl+F', click: () => sendFind('replace') },
            { label: 'Find Next', accelerator: 'CmdOrCtrl+G', click: () => sendFind('next') },
            { label: 'Find Previous', accelerator: 'Shift+CmdOrCtrl+G', click: () => sendFind('previous') },
            { type: 'separator' },
            { label: 'Search Folder…', accelerator: 'Shift+CmdOrCtrl+F', click: () => sendFind('folder') },
          ],
        },
      ],
    },
    {
      label: 'View',
      submenu: [
        // Which panes show (renderer.js "View mode"; also the buttons in the header).
        { label: 'Markdown Only', accelerator: 'CmdOrCtrl+1', click: () => sendView('editor') },
        { label: 'Markdown and Preview', accelerator: 'CmdOrCtrl+2', click: () => sendView('split') },
        { label: 'Preview Only', accelerator: 'CmdOrCtrl+3', click: () => sendView('preview') },
        { type: 'separator' },
        // The open folder's notes and the links between them (renderer.js "Graph view").
        { label: 'Graph of Linked Notes', accelerator: 'Alt+CmdOrCtrl+G', click: () => sendIfOpen('menu:graph') },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        { type: 'separator' },
        // ⌘R is File ▸ Reload from Disk; reloading the page would drop every tab's unsaved text.
        { role: 'reload', accelerator: 'Alt+Shift+CmdOrCtrl+R' },
        { role: 'toggleDevTools' },
      ],
    },
    {
      role: 'windowMenu',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        { type: 'separator' },
        // The renderer handles these keys itself (they also work while the menu bar is hidden);
        // the accelerators here are display only.
        { label: 'Show Next Tab', accelerator: 'Shift+CmdOrCtrl+]', registerAccelerator: false, click: () => sendIfOpen('menu:next-tab') },
        { label: 'Show Previous Tab', accelerator: 'Shift+CmdOrCtrl+[', registerAccelerator: false, click: () => sendIfOpen('menu:previous-tab') },
        { type: 'separator' },
        ...(isMac ? [{ role: 'front' }] : [{ role: 'close' }]),
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// Files and folders opened from Finder / Dock / "Open Recent" / `mdh` (`open -a`).
// A folder is shown in the file sidebar; a file is opened in the editor.
async function openPathInWindow(filePath) {
  let isFolder = false;
  try { isFolder = (await fs.stat(filePath)).isDirectory(); } catch { /* let the renderer report it */ }
  const channel = isFolder ? 'menu:open-folder-path' : 'menu:open-path';
  const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
  const send = (w) => w.webContents.send(channel, filePath);
  if (win && loadedWindows.has(win)) send(win);
  else {
    const target = win || createWindow();
    target.webContents.once('did-finish-load', () => send(target));
  }
}

app.on('open-file', (event, filePath) => {
  event.preventDefault();
  if (app.isReady()) openPathInWindow(filePath);
  else app.whenReady().then(() => openPathInWindow(filePath));
});

app.on('before-quit', () => { quitting = true; });

app.whenReady().then(() => {
  // Packaged builds get their icon from the bundle; in `npm start` replace Electron's default.
  if (isMac && !app.isPackaged) app.dock.setIcon(path.join(__dirname, '..', 'build', 'icon.png'));
  buildMenu();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (!isMac) app.quit();
});
