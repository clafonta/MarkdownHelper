/**
 * Search across the open folder's notes (the sidebar's search field, ⇧⌘F). Pure; used by the
 * main process (vault.js holds the note texts) and testable in Node. Plain text, not a regular
 * expression, with the same Match Case / Whole Word rules as Find (renderer/find.js).
 *
 * searchNotes(entries, query, { matchCase, wholeWord, maxFiles, maxLines }) where entries is an
 * iterable of [path, text] →
 *   { files: [{ path, count, nameMatch, lines: [{ line, start, end, text, ranges }] }],
 *     totalMatches, totalFiles, truncated }
 * Each line is one source line with at least one match: `start`/`end` are the first match's
 * offsets in the whole text (for selecting it), `text` a snippet of the line around the matches
 * and `ranges` the matches within that snippet. Files whose name matches come first, then the
 * ones with the most matches.
 */
(function (root) {
  const { findMatches } = typeof module !== 'undefined' && module.exports
    ? require('./renderer/find.js')
    : root.Find;

  const SNIPPET_BEFORE = 40;
  const SNIPPET_MAX = 160;

  function lineSnippet(text, lineStart, lineEnd, matches) {
    const first = matches[0][0];
    let from = Math.max(lineStart, first - SNIPPET_BEFORE);
    // Start at a word boundary when cutting into the line.
    if (from > lineStart) {
      const space = text.lastIndexOf(' ', from);
      if (space >= lineStart && first - space < SNIPPET_BEFORE + 20) from = space + 1;
    }
    const to = Math.min(lineEnd, from + SNIPPET_MAX);
    const lead = text.slice(from, to).match(/^\s*/)[0].length; // indentation isn't worth showing
    const prefix = from > lineStart ? '…' : '';
    const suffix = to < lineEnd ? '…' : '';
    const shift = prefix.length - from - lead;
    const ranges = matches
      .filter(([s, e]) => s >= from + lead && e <= to)
      .map(([s, e]) => [s + shift, e + shift]);
    return { text: prefix + text.slice(from + lead, to) + suffix, ranges };
  }

  function searchNotes(entries, query, { matchCase = false, wholeWord = false, maxFiles = 200, maxLines = 50 } = {}) {
    const files = [];
    let totalMatches = 0;
    if (!query || !query.trim()) return { files, totalMatches, totalFiles: 0, truncated: false };
    const options = { matchCase, wholeWord };
    for (const [path, text] of entries) {
      const name = path.slice(path.lastIndexOf('/') + 1);
      const nameMatch = findMatches(name, query, options).length > 0;
      const matches = findMatches(text, query, options);
      if (!matches.length && !nameMatch) continue;
      totalMatches += matches.length;
      const lines = [];
      let i = 0;
      let line = 0;
      let lineStart = 0;
      while (i < matches.length && lines.length < maxLines) {
        // Advance to the line holding matches[i].
        let nl = text.indexOf('\n', lineStart);
        while (nl !== -1 && nl < matches[i][0]) {
          lineStart = nl + 1;
          line += 1;
          nl = text.indexOf('\n', lineStart);
        }
        const lineEnd = nl === -1 ? text.length : nl;
        const onLine = [];
        while (i < matches.length && matches[i][0] < lineEnd + (lineEnd === text.length ? 1 : 0)) {
          onLine.push(matches[i]);
          i += 1;
        }
        lines.push({ line, start: onLine[0][0], end: onLine[0][1], ...lineSnippet(text, lineStart, lineEnd, onLine) });
      }
      files.push({ path, count: matches.length, nameMatch, lines });
    }
    files.sort((a, b) => (b.nameMatch - a.nameMatch) || (b.count - a.count) || a.path.localeCompare(b.path));
    return { files: files.slice(0, maxFiles), totalMatches, totalFiles: files.length, truncated: files.length > maxFiles };
  }

  const api = { searchNotes };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.VaultSearch = api;
})(typeof window !== 'undefined' ? window : globalThis);
