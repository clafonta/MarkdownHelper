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

  const api = {
    parseWikilink, wikilinkLabel, extractLinks, maskCode, createResolver, resolveLink,
    normalizePath, dirOf, baseOf, stripMd,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.LinkIndex = api;
})(typeof window !== 'undefined' ? window : globalThis);
