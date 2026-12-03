/**
 * Bookkeeping for the open documents' tabs (renderer.js "Tabs"): where an opened file goes,
 * which tab is shown after one closes, next / previous. Pure, unit-tested in Node.
 *
 * A tab here is any object with { filePath, dirty, transient }:
 * - filePath null = an Untitled document;
 * - transient = opened by browsing the folder sidebar (click, arrow keys): the next file browsed
 *   to replaces it, like a preview tab, until it's edited, saved or opened for real (Enter,
 *   double-click).
 */
(function (root) {
  /** An Untitled document without changes (the welcome text, a new empty document). */
  const isBlank = (tab) => !tab.filePath && !tab.dirty;

  /**
   * Where to show the file at `filePath`:
   * - { action: 'activate', index } – it's already open in that tab;
   * - { action: 'replace', index } – load it into that tab (a clean browsing tab when browsing,
   *   else the active tab when it's blank);
   * - { action: 'new', index } – insert a new tab at index (right after the active one).
   */
  function placeOpen(tabs, activeIndex, filePath, { transient = false } = {}) {
    const same = filePath ? tabs.findIndex((t) => t.filePath === filePath) : -1;
    if (same !== -1) return { action: 'activate', index: same };
    if (transient) {
      const browsing = tabs.findIndex((t) => t.transient && !t.dirty);
      if (browsing !== -1) return { action: 'replace', index: browsing };
    }
    const active = tabs[activeIndex];
    if (active && isBlank(active)) return { action: 'replace', index: activeIndex };
    return { action: 'new', index: Math.min(activeIndex + 1, tabs.length) };
  }

  /**
   * The index (in the list without it) of the tab to show once the tab at `closed` is closed;
   * -1 when it was the last one. Closing the active tab shows its right neighbour, or the left
   * one at the end of the row, like a browser.
   */
  function indexAfterClose(count, closed, active) {
    if (count <= 1) return -1;
    if (closed < active) return active - 1;
    if (closed > active) return active;
    return closed === count - 1 ? closed - 1 : closed;
  }

  /** Next (delta 1) or previous (-1) tab, wrapping around. */
  function cycle(count, active, delta) {
    if (count <= 0) return -1;
    return (((active + delta) % count) + count) % count;
  }

  const api = { isBlank, placeOpen, indexAfterClose, cycle };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TabList = api;
})(typeof window !== 'undefined' ? window : globalThis);
