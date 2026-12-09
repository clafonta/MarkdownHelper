// The open folder as a vault of linked notes (main process; Node only).
// Keeps every file's vault-relative path and every note's text in memory, watches the folder for
// changes made by any program (Git, an editor, an AI agent …), and answers questions about links:
// backlinks, outgoing links, the link graph. Link parsing and resolution are in link-index.js.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { fileKind } = require('./file-types');
const { extractLinks, createResolver, resolveLink, renameMapper, rewriteForRename } = require('./link-index');
const { searchNotes } = require('./vault-search');
const { detectLineEnding, normalizeLineEndings, withLineEnding } = require('./text-format');

const SKIP_DIRS = new Set(['node_modules']);
const MAX_FILES = 20000;
const MAX_NOTE_BYTES = 2 * 1024 * 1024; // notes bigger than this are listed but not indexed
const WATCH_DEBOUNCE_MS = 150;

const isNote = (rel) => fileKind(rel) === 'markdown';
const skipped = (rel) => rel.split('/').some((part) => part.startsWith('.') || SKIP_DIRS.has(part));

class Vault {
  /** onChange(paths): called (debounced) with the vault-relative paths that changed on disk. */
  constructor(root, onChange = () => {}) {
    this.root = path.resolve(root);
    this.onChange = onChange;
    this.files = new Set(); // vault-relative, "/"-separated
    this.notes = new Map(); // note path → { text, links }
    this.truncated = false;
    this.resolverCache = null;
    this.watcher = null;
    this.pending = new Set();
    this.timer = null;
    this.ready = this.load();
  }

  rel(abs) {
    const r = path.relative(this.root, path.resolve(abs));
    if (!r || r.startsWith('..') || path.isAbsolute(r)) return null;
    return r.split(path.sep).join('/');
  }

  abs(rel) {
    return path.join(this.root, ...rel.split('/'));
  }

  async load() {
    await this.walk('');
    this.startWatching();
  }

  async walk(relDir) {
    let entries;
    try {
      entries = await fsp.readdir(relDir ? this.abs(relDir) : this.root, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (skipped(rel)) continue;
      if (entry.isDirectory()) await this.walk(rel);
      else if (entry.isFile() || entry.isSymbolicLink()) await this.addFile(rel);
    }
  }

  async addFile(rel) {
    if (!this.files.has(rel)) {
      if (this.files.size >= MAX_FILES) { this.truncated = true; return; }
      this.files.add(rel);
      this.resolverCache = null;
    }
    if (isNote(rel)) await this.readNote(rel);
  }

  async readNote(rel) {
    try {
      const { size } = await fsp.stat(this.abs(rel));
      const text = size > MAX_NOTE_BYTES ? '' : (await fsp.readFile(this.abs(rel), 'utf8')).replace(/\r\n?/g, '\n');
      this.notes.set(rel, { text, links: extractLinks(text) });
    } catch {
      this.notes.delete(rel);
    }
  }

  removeUnder(rel) {
    for (const f of [...this.files]) {
      if (f === rel || f.startsWith(`${rel}/`)) {
        this.files.delete(f);
        this.notes.delete(f);
        this.resolverCache = null;
      }
    }
  }

  // ---------- Watching ----------
  startWatching() {
    try {
      this.watcher = fs.watch(this.root, { recursive: true }, (_event, filename) => {
        if (filename == null) { this.queue(''); return; } // unknown: rescan everything
        this.queue(String(filename).split(path.sep).join('/'));
      });
      this.watcher.on('error', () => this.stopWatching());
    } catch {
      this.watcher = null; // no watching (e.g. the folder is on a network volume)
    }
  }

  stopWatching() {
    this.watcher?.close();
    this.watcher = null;
    clearTimeout(this.timer);
  }

  queue(rel) {
    if (rel && skipped(rel)) return;
    this.pending.add(rel);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), WATCH_DEBOUNCE_MS);
  }

  async flush() {
    const changed = [...this.pending];
    this.pending.clear();
    if (changed.includes('')) {
      this.files.clear();
      this.notes.clear();
      this.resolverCache = null;
      await this.walk('');
    } else {
      for (const rel of changed) await this.refresh(rel);
    }
    this.onChange(changed);
  }

  /** Brings one path up to date: gone, a file, or a folder (renamed in, or new). */
  async refresh(rel) {
    let stat = null;
    try { stat = await fsp.stat(this.abs(rel)); } catch { /* gone */ }
    if (!stat) this.removeUnder(rel);
    else if (stat.isDirectory()) { this.removeUnder(rel); await this.walk(rel); }
    else if (stat.isFile()) await this.addFile(rel);
  }

  close() {
    this.stopWatching();
  }

  // ---------- Links ----------
  resolver() {
    if (!this.resolverCache) this.resolverCache = createResolver([...this.files].sort());
    return this.resolverCache;
  }

  /** Notes linking to `rel`: [{ from, line (0-based), context, count }], sorted by path. */
  backlinks(rel) {
    const resolver = this.resolver();
    const result = [];
    for (const [from, note] of this.notes) {
      if (from === rel) continue;
      const hits = note.links.filter((l) => resolveLink(l, resolver, from) === rel);
      if (!hits.length) continue;
      const lines = note.text.split('\n');
      result.push({
        from,
        count: hits.length,
        mentions: [...new Set(hits.map((h) => h.line))].map((line) => ({ line, context: lines[line].trim().slice(0, 300) })),
      });
    }
    return result.sort((a, b) => a.from.localeCompare(b.from));
  }

  /** Links in `rel`: [{ target, heading, resolved (path or null), line }]. */
  outgoing(rel) {
    const note = this.notes.get(rel);
    if (!note) return [];
    const resolver = this.resolver();
    return note.links.map((l) => ({ kind: l.kind, target: l.target, heading: l.heading, line: l.line, resolved: resolveLink(l, resolver, rel) }));
  }

  /**
   * Before renaming `fromRel` (a file or folder) to `toRel`: which notes have links that would
   * need rewriting. { from, to, oldFiles, affected: [{ rel, newRel, count }] }; pass it to
   * applyRename() once the rename is done.
   */
  renamePlan(fromRel, toRel) {
    const move = renameMapper(fromRel, toRel);
    const oldFiles = [...this.files].sort();
    const oldR = this.resolver();
    const newR = createResolver(oldFiles.map(move));
    const affected = [];
    for (const [rel, note] of this.notes) {
      const { count } = rewriteForRename(note.text, rel, move(rel), oldR, newR, move);
      if (count) affected.push({ rel, newRel: move(rel), count });
    }
    return { from: fromRel, to: toRel, oldFiles, affected: affected.sort((a, b) => a.rel.localeCompare(b.rel)) };
  }

  /**
   * After the rename: rewrites the links in the plan's notes on disk (re-read first, line endings
   * kept), except those in `skip` (new vault paths: notes open with unsaved changes, which the
   * renderer updates itself). Returns [{ rel, path, content, count, mtimeMs }] for what it wrote.
   */
  async applyRename(plan, skip = new Set()) {
    const move = renameMapper(plan.from, plan.to);
    const oldR = createResolver(plan.oldFiles);
    const newR = createResolver(plan.oldFiles.map(move));
    const written = [];
    for (const { rel, newRel } of plan.affected) {
      if (skip.has(newRel)) continue;
      const file = this.abs(newRel);
      let raw;
      try { raw = await fsp.readFile(file, 'utf8'); } catch { continue; }
      const out = rewriteForRename(normalizeLineEndings(raw), rel, newRel, oldR, newR, move);
      if (!out.count) continue;
      await fsp.writeFile(file, withLineEnding(out.text, detectLineEnding(raw)), 'utf8');
      const { mtimeMs } = await fsp.stat(file);
      this.notes.set(newRel, { text: out.text, links: extractLinks(out.text) });
      written.push({ rel: newRel, path: file, content: out.text, count: out.count, mtimeMs });
    }
    return written;
  }

  /**
   * Text search across the notes (see vault-search.js). `overrides`: Map of vault path → text to
   * search instead of the disk version (open notes with unsaved changes).
   */
  search(query, options = {}, overrides = new Map()) {
    const entries = [...this.notes].map(([rel, note]) => [rel, overrides.has(rel) ? overrides.get(rel) : note.text]);
    entries.sort((a, b) => a[0].localeCompare(b[0]));
    return searchNotes(entries, query, options);
  }

  /** { nodes: [{ id, note, unresolved }], edges: [{ source, target }] } for the graph view. */
  graph() {
    const resolver = this.resolver();
    const nodes = new Map();
    const edges = new Map();
    for (const rel of this.notes.keys()) nodes.set(rel, { id: rel, note: true, unresolved: false });
    for (const [from, note] of this.notes) {
      for (const link of note.links) {
        if (link.embed && link.kind === 'md') continue; // images
        const resolved = resolveLink(link, resolver, from);
        const id = resolved || `?${link.target}`;
        if (id === from || (!resolved && link.kind === 'md')) continue;
        if (!nodes.has(id)) nodes.set(id, { id, note: !!resolved && isNote(resolved), unresolved: !resolved });
        edges.set(`${from}\u0000${id}`, { source: from, target: id });
      }
    }
    return { nodes: [...nodes.values()], edges: [...edges.values()] };
  }
}

module.exports = { Vault, isNote };
