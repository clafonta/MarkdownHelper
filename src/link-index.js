/**
 * Links between notes: [[wikilinks]] and Markdown links to other files, Obsidian-style.
 * Shared by the main process (require: the vault index, see vault.js) and the renderer
 * (classic <script>, window.LinkIndex: drawing and following links in the preview).
 *
 * Paths here are vault-relative and always use "/" (e.g. "projects/plan.md").
 *
 * Resolution follows Obsidian:
 *   [[Note]]              the file named Note.md anywhere in the vault (case-insensitive); with
 *                         several, the one in the linking note's folder, else the shortest path
 *   [[folder/Note]]       a path from the vault root, else from the linking note's folder, else
 *                         any file whose path ends with folder/Note.md
 *   [[./Note]] [[../x]]   relative to the linking note's folder only
 *   [[Note#Heading]]      heading (or ^block) in Note; [[#Heading]] is in the same note
 *   [[Note|shown text]]   alias: the text shown instead of the target
 *   ![[Note]]             embed (shown as a link here)
 *   [[image.png]]         other files need their extension
 */
(function (root) {
  const WIKILINK = /(!?)\[\[([^[\]\n]+?)\]\]/g;
  // [text](dest "title") and [text](<dest with spaces>); images too (embed = true).
  const MD_LINK = /(!?)\[(?:[^[\]\n]|\[[^[\]\n]*\])*\]\(\s*(?:<([^<>\n]+)>|([^\s()<>]+))(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g;
  const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

  /** "Note#Heading|alias" → { target: 'Note', heading: 'Heading', alias: 'alias' } (null when absent). */
  function parseWikilink(inner) {
    const bar = inner.indexOf('|');
    const ref = bar < 0 ? inner : inner.slice(0, bar);
    const alias = bar < 0 ? null : inner.slice(bar + 1).trim() || null;
    const hash = ref.indexOf('#');
    const target = (hash < 0 ? ref : ref.slice(0, hash)).trim();
    const heading = hash < 0 ? null : ref.slice(hash + 1).trim() || null;
    return { target, heading, alias };
  }

  /** What a wikilink shows when it has no alias: "Note", "Note > Heading", or "Heading". */
  function wikilinkLabel({ target, heading, alias }) {
    if (alias) return alias;
    if (!heading) return target;
    return target ? `${target} > ${heading}` : heading;
  }

  /**
   * `text` with front matter, fenced code blocks and inline code spans blanked out (same length,
   * newlines kept), so link offsets and line numbers still match the original.
   */
  function maskCode(text) {
    const blank = (s) => s.replace(/[^\n]/g, ' ');
    let out = text;
    // Front matter: --- on the first line, up to the next --- or ... line.
    const fm = /^---[ \t]*\n[\s\S]*?\n(?:---|\.\.\.)[ \t]*(?:\n|$)/.exec(out);
    if (fm) out = blank(fm[0]) + out.slice(fm[0].length);
    // Fenced code blocks (``` or ~~~, closed by the same character, at least as long).
    const lines = out.split('\n');
    let fence = null;
    for (let i = 0; i < lines.length; i += 1) {
      const m = /^ {0,3}(`{3,}|~{3,})/.exec(lines[i]);
      if (fence) {
        if (m && m[1][0] === fence[0] && m[1].length >= fence.length && /^ {0,3}[`~]+\s*$/.test(lines[i])) fence = null;
        lines[i] = blank(lines[i]);
      } else if (m && !(m[1][0] === '`' && lines[i].slice(m.index + m[0].length).includes('`'))) {
        fence = m[1];
        lines[i] = blank(lines[i]);
      }
    }
    out = lines.join('\n');
    // Inline code: a run of backticks up to the next run of the same length, within a paragraph.
    return out.replace(/(`+)((?:[^`\n]|`(?!\1)|\n(?![ \t]*\n))+?)\1(?!`)/g, blank);
  }

  const lineStarts = (text) => {
    const starts = [0];
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
    return starts;
  };
  const lineAt = (starts, offset) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid; else hi = mid - 1;
    }
    return lo;
  };

  function decodePath(p) {
    try { return decodeURIComponent(p); } catch { return p; }
  }

  /**
   * Every link to another note or file in `text`, in order:
   * { kind: 'wiki'|'md', target, heading, alias, embed, start, end, line (0-based) }.
   * Markdown links only count when they point at a file: not URLs (http:, mailto: …) or #anchors.
   * Links inside code, and in front matter, are ignored.
   */
  function extractLinks(text) {
    const masked = maskCode(text);
    const starts = lineStarts(text);
    const links = [];
    for (const m of masked.matchAll(WIKILINK)) {
      const parts = parseWikilink(m[2]);
      if (!parts.target && !parts.heading) continue;
      links.push({ kind: 'wiki', ...parts, embed: m[1] === '!', start: m.index, end: m.index + m[0].length, line: lineAt(starts, m.index) });
    }
    for (const m of masked.matchAll(MD_LINK)) {
      // A [[wikilink]] looks like the start of a Markdown link's text: skip overlaps.
      if (links.some((l) => l.kind === 'wiki' && m.index < l.end && l.start < m.index + m[0].length)) continue;
      const dest = (m[2] || m[3] || '').trim();
      if (!dest || dest.startsWith('#') || SCHEME.test(dest) || dest.startsWith('//')) continue;
      const hash = dest.indexOf('#');
      const target = decodePath(hash < 0 ? dest : dest.slice(0, hash));
      const heading = hash < 0 ? null : decodePath(dest.slice(hash + 1)) || null;
      if (!target) continue;
      links.push({ kind: 'md', target, heading, alias: null, embed: m[1] === '!', start: m.index, end: m.index + m[0].length, line: lineAt(starts, m.index) });
    }
    return links.sort((a, b) => a.start - b.start);
  }

  // ---------- Paths ----------
  const dirOf = (p) => (p && p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
  const baseOf = (p) => p.slice(p.lastIndexOf('/') + 1);
  const stripMd = (name) => (/\.md$/i.test(name) ? name.slice(0, -3) : name);

  /** "a/./b/../c" → "a/c"; null if it climbs above the vault. */
  function normalizePath(p) {
    const out = [];
    for (const part of p.split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') {
        if (!out.length) return null;
        out.pop();
      } else out.push(part);
    }
    return out.join('/');
  }
  const joinPath = (dir, p) => (dir ? `${dir}/${p}` : p);

  /**
   * A resolver for one set of vault files (vault-relative paths, any type):
   *   resolve(linkpath, fromPath)   wikilink target → file path, or null
   *   resolveMd(dest, fromPath)     Markdown link destination → file path, or null
   *   linkFor(path, fromPath)       the shortest wikilink target that resolves to `path`
   */
  function createResolver(files) {
    const byPath = new Map();
    const byName = new Map();
    const add = (key, file) => {
      const list = byName.get(key);
      if (list) list.push(file); else byName.set(key, [file]);
    };
    for (const file of files) {
      byPath.set(file.toLowerCase(), file);
      const name = baseOf(file).toLowerCase();
      add(name, file);
      if (name.endsWith('.md')) add(name.slice(0, -3), file);
    }

    const tryPath = (p) => (p == null ? null : byPath.get(p.toLowerCase()) || byPath.get(`${p}.md`.toLowerCase()) || null);

    // Same folder as the linking note first, then fewest folders, then shortest, then A–Z.
    function pick(list, fromDir) {
      const depth = (f) => f.split('/').length;
      return [...list].sort((a, b) => (dirOf(b) === fromDir) - (dirOf(a) === fromDir)
        || depth(a) - depth(b) || a.length - b.length || (a < b ? -1 : a > b ? 1 : 0))[0];
    }

    function resolve(linkpath, fromPath = '') {
      let lp = String(linkpath || '').replace(/\\/g, '/').trim();
      if (!lp) return fromPath && byPath.has(fromPath.toLowerCase()) ? fromPath : null; // [[#Heading]]
      const fromDir = dirOf(fromPath);
      if (/^\.\.?\//.test(lp)) return tryPath(normalizePath(joinPath(fromDir, lp)));
      lp = lp.replace(/^\/+/, '');
      const exact = tryPath(normalizePath(lp));
      if (exact) return exact;
      if (fromDir) {
        const relative = tryPath(normalizePath(joinPath(fromDir, lp)));
        if (relative) return relative;
      }
      let list = byName.get(baseOf(lp).toLowerCase()) || [];
      if (lp.includes('/')) {
        const suffix = `/${lp.toLowerCase()}`;
        list = list.filter((f) => {
          const lower = `/${f.toLowerCase()}`;
          return lower.endsWith(suffix) || lower.endsWith(`${suffix}.md`);
        });
      }
      return list.length ? pick(list, fromDir) : null;
    }

    function resolveMd(dest, fromPath = '') {
      const p = String(dest || '').replace(/\\/g, '/');
      if (p.startsWith('/')) return tryPath(normalizePath(p));
      return tryPath(normalizePath(joinPath(dirOf(fromPath), p)));
    }

    function linkFor(path, fromPath = '') {
      const name = /\.md$/i.test(path) ? stripMd(baseOf(path)) : baseOf(path);
      if ((byName.get(name.toLowerCase()) || []).length === 1 && resolve(name, fromPath) === path) return name;
      return /\.md$/i.test(path) ? stripMd(path) : path;
    }

    return { resolve, resolveMd, linkFor, files };
  }

  /** The resolved file path of a link from extractLinks(), or null. */
  function resolveLink(link, resolver, fromPath) {
    return link.kind === 'wiki' ? resolver.resolve(link.target, fromPath) : resolver.resolveMd(link.target, fromPath);
  }

  // ---------- Renaming: keeping links pointed at a renamed note or folder ----------

  /** A function mapping old vault paths to new ones after `from` (a file or folder) became `to`. */
  function renameMapper(from, to) {
    return (p) => {
      if (p === from) return to;
      if (p.startsWith(`${from}/`)) return to + p.slice(from.length);
      return p;
    };
  }

  /** The relative path from folder `fromDir` to file `to` ("../b/c.md"). */
  function relativePath(fromDir, to) {
    const a = fromDir ? fromDir.split('/') : [];
    const b = to.split('/');
    let i = 0;
    while (i < a.length && i < b.length - 1 && a[i] === b[i]) i += 1;
    return [...Array(a.length - i).fill('..'), ...b.slice(i)].join('/');
  }

  const LINK_TEXT = /^!?\[(?:[^[\]\n]|\[[^[\]\n]*\])*\]\(\s*/;

  /**
   * After a rename, the links in one note (`text`, at `oldPath` before and `newPath` after; the same
   * unless the note itself moved) that no longer point where they did. Each changed link is
   * rewritten to reach the same file at its new path: a wikilink gets the shortest target that
   * resolves there (heading, alias and ! kept), a Markdown link a new relative destination (its
   * #heading, title and <…> style kept). Links that still resolve correctly are left exactly as
   * written. Returns { text, count }.
   *   oldResolver / newResolver: createResolver() for the files before / after the rename
   *   movePath: renameMapper(from, to)
   */
  function rewriteForRename(text, oldPath, newPath, oldResolver, newResolver, movePath) {
    const edits = [];
    for (const link of extractLinks(text)) {
      if (link.kind === 'wiki' && !link.target) continue; // [[#Heading]]: same note
      const before = resolveLink(link, oldResolver, oldPath);
      if (!before) continue;
      const after = movePath(before);
      if (resolveLink(link, newResolver, newPath) === after) continue;
      const raw = text.slice(link.start, link.end);
      if (link.kind === 'wiki') {
        const inner = newResolver.linkFor(after, newPath)
          + (link.heading ? `#${link.heading}` : '') + (link.alias ? `|${link.alias}` : '');
        edits.push({ start: link.start, end: link.end, text: `${link.embed ? '!' : ''}[[${inner}]]` });
      } else {
        const head = LINK_TEXT.exec(raw)[0];
        const rest = raw.slice(head.length);
        const angled = rest.startsWith('<');
        const destEnd = angled ? rest.indexOf('>') + 1 : rest.search(/[\s)]/);
        const dest = angled ? rest.slice(1, destEnd - 1) : rest.slice(0, destEnd);
        const hash = dest.indexOf('#');
        const fragment = hash < 0 ? '' : dest.slice(hash);
        const rel = relativePath(dirOf(newPath), after);
        const written = angled ? `<${rel}${fragment}>` : rel.replace(/ /g, '%20').replace(/[()]/g, (c) => encodeURIComponent(c)) + fragment;
        edits.push({ start: link.start + head.length, end: link.start + head.length + destEnd, text: written });
      }
    }
    let out = text;
    for (const edit of edits.sort((a, b) => b.start - a.start)) out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
    return { text: out, count: edits.length };
  }

  const api = {
    parseWikilink, wikilinkLabel, extractLinks, maskCode, createResolver, resolveLink,
    normalizePath, dirOf, baseOf, stripMd, renameMapper, relativePath, rewriteForRename,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.LinkIndex = api;
})(typeof window !== 'undefined' ? window : globalThis);
