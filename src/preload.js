const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('markdownHelper', {
  platform: process.platform,
  setTheme: (mode) => ipcRenderer.send('theme:set', mode),

  // File I/O (handled by the main process)
  openFile: () => ipcRenderer.invoke('file:open'),
  openPath: (filePath) => ipcRenderer.invoke('file:open-path', filePath),
  // eol: the file's line ending ('\n' or '\r\n') as returned by openFile/openPath.
  saveFile: (filePath, content, { saveAs = false, defaultDir = null, eol = '\n' } = {}) =>
    ipcRenderer.invoke('file:save', { filePath, content, saveAs, defaultDir, eol }),
  // { mtimeMs } of a file, or null if it no longer exists (noticing changes made elsewhere).
  statFile: (filePath) => ipcRenderer.invoke('file:stat', filePath),
  // Folders: each returns { name, path, children: [{ name, path, type: 'dir'|'file', children? }] }
  openFolder: () => ipcRenderer.invoke('folder:open'),
  listFolder: (folderPath) => ipcRenderer.invoke('folder:list', folderPath),
  closeFolder: () => ipcRenderer.send('folder:close'),
  isFolder: (p) => ipcRenderer.invoke('path:is-folder', p),
  confirmUnsaved: (fileName) => ipcRenderer.invoke('dialog:confirm-unsaved', fileName),
  // Reload from Disk over unsaved changes: true = reload.
  confirmReload: (fileName) => ipcRenderer.invoke('dialog:confirm-reload', fileName),
  // Following a [[link]] to a missing note: true = create it (relPath is vault-relative).
  confirmCreateNote: (relPath) => ipcRenderer.invoke('dialog:confirm-create-note', relPath),
  // Closing a window with several unsaved tabs: 'review' | 'discard' | 'cancel'.
  confirmUnsavedMany: (count) => ipcRenderer.invoke('dialog:confirm-unsaved-many', count),
  getPathForFile: (file) => webUtils.getPathForFile(file),
  copyRich: (html, text) => ipcRenderer.invoke('clipboard:write-rich', { html, text }),
  copyText: (text) => ipcRenderer.invoke('clipboard:write-text', text),
  copyPng: (dataUrl) => ipcRenderer.invoke('clipboard:write-png', dataUrl), // 'data:image/png;base64,…'
  copySvg: (svg) => ipcRenderer.invoke('clipboard:write-svg', svg),
  // { inter, interExt, grotesk, groteskExt }: the brand fonts' woff2 files as base64 (Mermaid images).
  diagramFonts: () => ipcRenderer.invoke('fonts:diagram'),
  // Save a converted copy (kind: 'markdown' | 'csv') via a Save dialog; resolves to the path or null.
  exportFile: (content, { defaultName, defaultDir, kind }) => ipcRenderer.invoke('file:export', { content, defaultName, defaultDir, kind }),
  // Export as PDF: a self-contained HTML document → Save dialog → PDF; resolves to the path or null.
  exportPdf: (options) => ipcRenderer.invoke('file:export-pdf', options),
  // Print the same document through the system print dialog; resolves true if printed.
  printDocument: (options) => ipcRenderer.invoke('file:print', options),
  // Native Format menu at (x, y) in the window; resolves when it closes. Picks arrive as 'format'.
  showFormatMenu: (options) => ipcRenderer.invoke('format-menu:show', options),
  // Right-click menu of the editable preview at (x, y); picks arrive as 'preview-format'.
  // state: { editable, bold, italic, strike, code, block: 'p'|'h1'|'h2'|'h3'|'ul'|'ol'|'blockquote'|'pre' }
  showPreviewMenu: (options) => ipcRenderer.invoke('preview-menu:show', options),
  // Folder sidebar right-click menu; picks arrive as 'folder-action' ({ action, path, type }).
  showFolderMenu: (options) => ipcRenderer.invoke('folder-menu:show', options),
  // Sidebar file operations; all stay inside the open folder (checked in main).
  createEntry: (dir, name, kind) => ipcRenderer.invoke('entry:create', { dir, name, kind }), // → new path
  renameEntry: (target, name) => ipcRenderer.invoke('entry:rename', { target, name }), // → new path
  duplicateEntry: (target) => ipcRenderer.invoke('entry:duplicate', target), // → new path
  trashEntry: (target) => ipcRenderer.invoke('entry:trash', target), // asks first; → moved?
  revealEntry: (target) => ipcRenderer.invoke('entry:reveal', target),
  copyEntryPath: (target, relative) => ipcRenderer.invoke('entry:copy-path', { target, relative }),

  // Recovering unsaved text (see main.js): a copy of the text while it has unsaved changes.
  saveRecovery: (id, filePath, content) => ipcRenderer.invoke('recovery:save', { id, filePath, content }),
  deleteRecovery: (id) => ipcRenderer.invoke('recovery:delete', id),
  listRecovery: () => ipcRenderer.invoke('recovery:list'), // → [{ id, filePath, name, updatedAt, preview }]
  readRecovery: (id) => ipcRenderer.invoke('recovery:read', id), // → { filePath, content }

  // Document state / window lifecycle. dirty: any tab has unsaved changes.
  reportState: (filePath, dirty) => ipcRenderer.send('doc:state', { filePath, dirty }),
  // Answers 'request-close'; also sent unasked (true) when the last tab is closed.
  respondToClose: (proceed) => ipcRenderer.send('app:close-response', proceed),

  // Menu commands: 'new' | 'open' | 'open-folder' | 'save' | 'save-as' | 'copy-formatted' |
  // 'undo' | 'redo' | 'reload' | 'close-tab' | 'next-tab' | 'previous-tab' |
  // 'request-close', plus 'open-path' / 'open-folder-path' with a path argument and 'format' with
  // a FORMAT_COMMANDS key from renderer.js ('clean-up', 'uppercase', 'convert-table', …).
  onCommand: (handler) => {
    const map = {
      'menu:new': 'new',
      'menu:open': 'open',
      'menu:open-folder': 'open-folder',
      'menu:save': 'save',
      'menu:save-as': 'save-as',
      'menu:copy-formatted': 'copy-formatted',
      'menu:undo': 'undo',
      'menu:redo': 'redo',
      'menu:reload': 'reload',
      'menu:export-pdf-portrait': 'export-pdf-portrait',
      'menu:export-pdf-landscape': 'export-pdf-landscape',
      'menu:print': 'print',
      'menu:graph': 'graph',
      'menu:git-sync': 'git-sync',
      'menu:close-tab': 'close-tab',
      'menu:next-tab': 'next-tab',
      'menu:previous-tab': 'previous-tab',
      'app:request-close': 'request-close',
    };
    for (const [channel, command] of Object.entries(map)) {
      ipcRenderer.on(channel, () => handler(command));
    }
    ipcRenderer.on('menu:open-path', (_e, filePath) => handler('open-path', filePath));
    ipcRenderer.on('menu:open-folder-path', (_e, folderPath) => handler('open-folder-path', folderPath));
    ipcRenderer.on('menu:format', (_e, command) => handler('format', command));
    ipcRenderer.on('menu:preview-format', (_e, command) => handler('preview-format', command));
    ipcRenderer.on('menu:folder-action', (_e, pick) => handler('folder-action', pick));
    ipcRenderer.on('menu:find', (_e, action) => handler('find', action)); // open | replace | next | previous
    ipcRenderer.on('menu:view', (_e, mode) => handler('view', mode)); // editor | split | preview
    ipcRenderer.on('vault:changed', (_e, paths) => handler('vault-changed', paths)); // vault-relative
  },

  // Vault (the open folder's notes and links, see vault.js). state: { root, sep, files, truncated } | null
  vaultState: () => ipcRenderer.invoke('vault:state'),
  // [{ from, path, count, mentions: [{ line, context }] }] for the notes linking to filePath.
  vaultBacklinks: (filePath) => ipcRenderer.invoke('vault:backlinks', filePath),
  // Git (git-sync.js): status of the open folder, and commit + pull + push (unsaved: count, asks first).
  gitStatus: () => ipcRenderer.invoke('git:status'),
  gitSync: (unsaved) => ipcRenderer.invoke('git:sync', { unsaved }),
  // { nodes: [{ id, note, unresolved }], edges: [{ source, target }] } (vault-relative ids).
  vaultGraph: () => ipcRenderer.invoke('vault:graph'),
  // Search the folder's notes (vault-search.js); unsaved: [[path, text]] of open notes with changes.
  vaultSearch: (options) => ipcRenderer.invoke('vault:search', options),
  // Before a sidebar rename: 'update' | 'keep' | 'cancel' (asks when links point at it).
  vaultPrepareRename: (target, name) => ipcRenderer.invoke('vault:rename-prepare', { target, name }),
  // After it: rewrites the links on disk; skip = open notes with unsaved changes. → [{ path, content, count, mtimeMs }]
  vaultApplyRename: (skip) => ipcRenderer.invoke('vault:rename-apply', { skip }),
});
