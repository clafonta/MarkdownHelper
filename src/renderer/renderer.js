/* global marked, DOMPurify */
(() => {
  const editor = document.getElementById('editor');
  const preview = document.getElementById('preview');
  const stats = document.getElementById('stats');
  const themeToggle = document.getElementById('theme-toggle');
  const bridge = window.markdownHelper || {};

  const { tokenStartLines, createScrollMap, interpolate } = window.ScrollMap;

  // ---------- Preview rendering ----------
  marked.setOptions({ gfm: true, breaks: false });

  // ---------- Links between notes: [[wikilinks]] (parsing + resolution in link-index.js) ----------
  // With a folder open, links resolve the way Obsidian does (by note name anywhere in the folder;
  // see link-index.js) against `vault.files`, which main keeps current by watching the folder.
  // Each link is drawn as <a class="wikilink" data-wikilink="Note#H|alias" data-label="shown">;
  // html-to-markdown.js turns that back into [[…]] when the preview is edited. Links that don't
  // resolve get .is-unresolved; Cmd+click follows a link (creating the note if it's missing).
  const LinkIndex = window.LinkIndex;
  let vault = null; // { root, sep, files, resolver } for the open folder, or null
  const escapeText = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  /** filePath (absolute) as a vault path ("a/b.md"), or null if it's outside the open folder. */
  function vaultPathOf(filePath) {
    if (!vault || !filePath) return null;
    const prefix = vault.root.replace(/[\\/]$/, '') + vault.sep;
    return filePath.startsWith(prefix) ? filePath.slice(prefix.length).split(vault.sep).join('/') : null;
  }
  const absoluteOf = (rel) => vault.root.replace(/[\\/]$/, '') + vault.sep + rel.split('/').join(vault.sep);

  /** The vault path a wikilink target resolves to from the active document; null = not found; undefined = no folder open. */
  function resolveWikilink(target) {
    if (!vault) return undefined;
    return vault.resolver.resolve(target, vaultPathOf(doc?.filePath) || '');
  }

  marked.use({
    extensions: [{
      name: 'wikilink',
      level: 'inline',
      start(src) {
        const i = src.search(/!?\[\[/);
        return i < 0 ? undefined : i;
      },
      tokenizer(src) {
        const m = /^(!?)\[\[([^[\]\n]+?)\]\]/.exec(src);
        if (!m) return undefined;
        const parts = LinkIndex.parseWikilink(m[2]);
        if (!parts.target && !parts.heading) return undefined;
        return { type: 'wikilink', raw: m[0], inner: m[2], embed: m[1] === '!', ...parts };
      },
      renderer(token) {
        const resolved = resolveWikilink(token.target);
        const label = LinkIndex.wikilinkLabel(token);
        const title = resolved === undefined ? token.target || label
          : resolved ? resolved : `${token.target} doesn't exist yet: ⌘-click to create it`;
        return `<a class="wikilink${resolved === null ? ' is-unresolved' : ''}" href="#" data-wikilink="${escapeText(token.inner)}"`
          + `${token.embed ? ' data-embed="1"' : ''} data-label="${escapeText(label)}" title="${escapeText(title)}">${escapeText(label)}</a>`;
      },
    }],
  });

  let renderQueued = false;
  function render() {
    renderQueued = false;
    const source = editor.value;
    updateStats(source);
    switch (kind) {
      case 'html': return scheduleHtmlRender(source);
      case 'code': return undefined; // no preview
      case 'csv': renderTable(source, ','); break;
      case 'tsv': renderTable(source, '\t'); break;
      case 'json': renderJson(source); break;
      case 'svg': renderSvg(source); break;
      case 'mermaid': renderMermaidFile(source); break;
      default: renderMarkdown(source);
    }
    invalidateScrollMap();
    if (syncEnabled) syncScroll(editor);
    return undefined;
  }

  function updateStats(source) {
    if (kind === 'csv' || kind === 'tsv') return; // renderTable shows rows · columns instead
    const words = source.trim() ? source.trim().split(/\s+/).length : 0;
    stats.textContent = `${words} words · ${source.length} chars`;
  }

  /**
   * Renders block by block so every top-level preview element can be tagged with the source
   * line it came from (data-line). Synchronized scrolling uses those tags as anchors.
   */
  function renderMarkdown(source) {
    const tokens = marked.lexer(source);
    const startLines = tokenStartLines(tokens);
    const fragment = document.createDocumentFragment();
    const previous = [...preview.querySelectorAll('.mermaid-diagram')];
    let diagrams = 0;
    resetPreviewBlocks(tokens);
    tokens.forEach((token, i) => {
      if (token.type === 'space') return;
      if (token.type === 'code' && /^mermaid\b/i.test((token.lang || '').trim())) {
        const block = mermaidBlock(token.text, startLines[i], previous[diagrams]);
        block.dataset.block = String(i);
        fragment.append(block);
        lockPreviewBlock(i, [block]);
        diagrams += 1;
        return;
      }
      const html = DOMPurify.sanitize(marked.parser(tokenList(token, tokens.links)), { RETURN_DOM_FRAGMENT: true });
      for (const el of html.children) {
        el.dataset.line = String(startLines[i]);
        el.dataset.block = String(i); // which token it came from, for editing in the preview
      }
      // Raw HTML can't be edited as Markdown: it stays as written (but can be deleted).
      if (token.type === 'html') lockPreviewBlock(i, [...html.childNodes]);
      for (const box of html.querySelectorAll('input[type="checkbox"]')) box.disabled = false; // tickable
      if (token.type === 'code') highlightCode(html);
      fragment.append(html);
    });
    preview.replaceChildren(fragment);
    previewRendered();
    if (diagrams) drawPendingDiagrams();
  }

  // ---------- Syntax colors (```css, ```python … in the preview) ----------
  // highlight.js (src/vendor, see scripts/vendor.js) colors a fenced block whose language it
  // knows; the colors are CSS (.hljs-* in styles.css, light and dark). Blocks without a language
  // stay plain (no guessing). The <code> keeps its language-x class: editing in the preview and
  // html-to-markdown read the language from it; Copy strips the spans' classes (no colors).
  const HIGHLIGHT_CACHE_MAX = 300;
  const highlighted = new Map(); // language + source → sanitized HTML (re-rendered every keystroke)

  function highlightCode(root) {
    const hljs = window.hljs;
    if (!hljs) return;
    for (const code of root.querySelectorAll('pre > code[class*="language-"]')) {
      const language = (code.className.match(/(?:^|\s)language-(\S+)/) || [])[1];
      if (!language || !hljs.getLanguage(language)) continue;
      const source = code.textContent;
      const key = `${language}\u0000${source}`;
      let html = highlighted.get(key);
      if (html === undefined) {
        try {
          html = DOMPurify.sanitize(hljs.highlight(source, { language, ignoreIllegals: true }).value);
        } catch {
          html = null;
        }
        if (highlighted.size >= HIGHLIGHT_CACHE_MAX) highlighted.delete(highlighted.keys().next().value);
        highlighted.set(key, html);
      }
      if (html === null) continue;
      code.innerHTML = html;
      code.classList.add('hljs');
    }
  }

  /** A one-token list for marked.parser(); reference-style links are defined document-wide. */
  function tokenList(token, links) {
    const list = [token];
    list.links = links;
    return list;
  }

  // ---------- Mermaid diagrams (```mermaid blocks, and .mmd / .mermaid files) ----------
  // Each diagram is an <img> of the SVG mermaid draws (see mermaid-render.js). Drawing is async,
  // so a block first shows the cached drawing, or the previous drawing at the same position
  // (faded) while the new one is made, then gets filled in.
  const mermaidSources = new WeakMap(); // .mermaid-diagram element → its source
  const previewTheme = () => (document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light');

  function fillDiagram(block, result) {
    block.classList.remove('is-stale');
    delete block.dataset.pending;
    if (result.error) {
      const box = make('div', 'json-error mermaid-error');
      box.append(make('strong', '', 'Mermaid diagram error'));
      const pre = make('pre');
      pre.append(make('code', '', result.error));
      box.append(pre);
      block.replaceChildren(box);
      return;
    }
    const img = new Image();
    img.alt = 'Diagram';
    img.style.width = `${result.width}px`;
    img.dataset.width = String(result.width); // natural size, for the zoom view
    img.dataset.height = String(result.height);
    img.title = 'Click to zoom';
    img.src = window.MermaidRender.svgUrl(result.svg);
    block.replaceChildren(img);
  }

  function mermaidBlock(source, line, previous) {
    const block = make('div', 'mermaid-diagram');
    block.dataset.line = String(line);
    block.contentEditable = 'false';
    mermaidSources.set(block, source);
    const done = window.MermaidRender.cached(source, previewTheme());
    if (done) {
      fillDiagram(block, done);
    } else {
      block.dataset.pending = '1';
      if (previous && !previous.querySelector('.mermaid-error')) {
        block.append(...[...previous.childNodes].map((n) => n.cloneNode(true)));
        block.classList.add('is-stale');
      } else {
        block.append(make('p', 'preview-message', 'Drawing diagram…'));
      }
    }
    return block;
  }

  let diagramTimer = 0;
  function drawPendingDiagrams() {
    clearTimeout(diagramTimer);
    // Redraw right away the first time; while typing, wait for a pause.
    const typing = preview.querySelector('.mermaid-diagram.is-stale');
    diagramTimer = setTimeout(async () => {
      const theme = previewTheme();
      for (const block of preview.querySelectorAll('.mermaid-diagram[data-pending]')) {
        const result = await window.MermaidRender.render(mermaidSources.get(block), theme);
        if (!block.isConnected) continue; // the preview was re-rendered meanwhile
        fillDiagram(block, result);
        invalidateScrollMap();
      }
      if (syncEnabled) syncScroll(editor);
    }, typing ? 300 : 0);
  }

  function renderMermaidFile(source) {
    if (!source.trim()) { previewMessage('Nothing to show yet.'); return; }
    const previous = preview.querySelector('.mermaid-diagram');
    preview.replaceChildren(mermaidBlock(source, 0, previous));
    drawPendingDiagrams();
  }

  // ---------- Diagram hover buttons: Copy PNG / Copy SVG ----------
  // One floating toolbar (outside #preview, see index.html), placed at the top-right corner of the
  // diagram under the pointer. Both copies use the light theme, like Copy: they're meant for
  // documents, mail and design apps, whatever the app's own theme.
  const diagramActions = document.getElementById('diagram-actions');
  let actionsBlock = null;

  function placeDiagramActions() {
    if (!actionsBlock?.isConnected) { hideDiagramActions(); return; }
    const box = actionsBlock.getBoundingClientRect();
    const view = previewScroller().getBoundingClientRect();
    const top = Math.max(box.top, view.top) + 8;
    if (top + diagramActions.offsetHeight > Math.min(box.bottom, view.bottom)) { diagramActions.hidden = true; return; }
    diagramActions.hidden = false;
    // The image's right edge (it's centered and may be narrower than the block), within the pane.
    const img = actionsBlock.querySelector('img')?.getBoundingClientRect() || box;
    const right = Math.min(img.right, view.right - 16);
    diagramActions.style.top = `${top}px`;
    diagramActions.style.left = `${Math.max(view.left + 8, right - diagramActions.offsetWidth - 8)}px`;
  }

  function showDiagramActions(block) {
    if (actionsBlock === block && !diagramActions.hidden) return;
    actionsBlock = block;
    diagramActions.hidden = false; // (measured in place)
    placeDiagramActions();
  }

  function hideDiagramActions() {
    actionsBlock = null;
    diagramActions.hidden = true;
  }

  preview.addEventListener('mouseover', (e) => {
    const block = e.target.closest('.mermaid-diagram');
    if (block && preview.contains(block) && block.querySelector('img') && !block.dataset.pending) showDiagramActions(block);
    else hideDiagramActions();
  });
  preview.addEventListener('mouseleave', (e) => {
    if (!diagramActions.contains(e.relatedTarget)) hideDiagramActions();
  });
  diagramActions.addEventListener('mouseleave', (e) => {
    if (!actionsBlock?.contains(e.relatedTarget)) hideDiagramActions();
  });
  preview.addEventListener('scroll', () => { if (actionsBlock) placeDiagramActions(); });
  window.addEventListener('resize', hideDiagramActions);
  diagramActions.addEventListener('mousedown', (e) => e.preventDefault()); // keep the focus/caret

  const copyLabels = { png: 'Copy PNG', svg: 'Copy SVG' };
  diagramActions.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-copy]');
    const block = actionsBlock;
    if (!btn || !block) return;
    const kind = btn.dataset.copy;
    let ok = false;
    try {
      const result = await window.MermaidRender.render(mermaidSources.get(block), 'light');
      if (result.svg) {
        ok = kind === 'png'
          ? await bridge.copyPng(await window.MermaidRender.toPng(result))
          : await bridge.copySvg(window.MermaidRender.standaloneSvg(result));
      }
    } catch (err) {
      console.error(err);
    }
    btn.textContent = ok ? 'Copied ✓' : 'Copy failed';
    btn.classList.toggle('is-done', ok);
    setTimeout(() => { btn.textContent = copyLabels[kind]; btn.classList.remove('is-done'); }, 1600);
  });

  // ---------- Diagram zoom (click a diagram in the preview) ----------
  // The diagram's SVG image over the panes at any size: pinch / ⌘-scroll / + − zoom about the
  // pointer, scroll or drag pans, double-click toggles Fit ↔ 100%, Escape closes. The image is
  // resized (not CSS-scaled) so the SVG is redrawn sharp at every zoom. Math: zoom-view.js.
  const zoomBox = document.getElementById('diagram-zoom');
  const zoomViewport = zoomBox.querySelector('.diagram-zoom-viewport');
  const zoomImg = zoomBox.querySelector('.diagram-zoom-img');
  const zoomLevel = zoomBox.querySelector('.diagram-zoom-level');
  const Zoom = window.ZoomView;
  const zoom = { open: false, content: null, view: null, fitted: true, source: null, returnFocus: null };
  const zoomViewportSize = () => ({ width: zoomViewport.clientWidth, height: zoomViewport.clientHeight });

  function paintZoom() {
    const { scale, x, y } = zoom.view;
    zoomImg.style.width = `${zoom.content.width * scale}px`;
    zoomImg.style.height = `${zoom.content.height * scale}px`;
    zoomImg.style.transform = `translate(${x}px, ${y}px)`;
    zoomLevel.textContent = `${Math.round(scale * 100)}%`;
  }

  function setZoomView(view, fitted = false) {
    zoom.view = view;
    zoom.fitted = fitted;
    paintZoom();
  }

  const fitZoom = () => setZoomView(Zoom.fitView(zoom.content, zoomViewportSize()), true);

  function zoomTo(scale, point = { x: zoomViewport.clientWidth / 2, y: zoomViewport.clientHeight / 2 }) {
    setZoomView(Zoom.zoomAt(zoom.view, scale, point, zoom.content, zoomViewportSize()));
  }

  function openZoom(img) {
    const width = Number(img.dataset.width);
    const height = Number(img.dataset.height);
    if (!width || !height) return;
    zoom.content = { width, height };
    zoom.source = mermaidSources.get(img.closest('.mermaid-diagram'));
    zoom.returnFocus = document.activeElement;
    zoomImg.src = img.src;
    zoomBox.hidden = false;
    zoom.open = true;
    hideDiagramActions();
    fitZoom();
    zoomBox.focus();
  }

  function closeZoom() {
    if (!zoom.open) return;
    zoom.open = false;
    zoomBox.hidden = true;
    zoomImg.removeAttribute('src');
    zoom.returnFocus?.focus?.({ preventScroll: true });
  }

  /** Dark mode toggled while zoomed: show the same diagram in the new theme. */
  async function refreshZoomTheme() {
    if (!zoom.open || zoom.source == null) return;
    const result = await window.MermaidRender.render(zoom.source, previewTheme());
    if (zoom.open && result.svg) zoomImg.src = window.MermaidRender.svgUrl(result.svg);
  }

  preview.addEventListener('click', (e) => {
    const img = e.target.closest('.mermaid-diagram img');
    if (img && preview.contains(img) && e.button === 0) openZoom(img);
  });

  zoomBox.querySelector('.diagram-zoom-bar').addEventListener('click', (e) => {
    const action = e.target.closest('[data-zoom]')?.dataset.zoom;
    if (action === 'in') zoomTo(zoom.view.scale * 1.25);
    else if (action === 'out') zoomTo(zoom.view.scale / 1.25);
    else if (action === 'fit') fitZoom();
    else if (action === 'actual') zoomTo(1);
    else if (action === 'close') closeZoom();
  });

  const pointIn = (e) => {
    const r = zoomViewport.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  // Trackpad pinch arrives as a wheel event with ctrlKey; ⌘-scroll zooms too; plain scroll pans.
  zoomViewport.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (e.ctrlKey || e.metaKey) {
      const step = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      zoomTo(zoom.view.scale * Math.exp(-step * (e.ctrlKey ? 0.01 : 0.002)), pointIn(e));
    } else {
      setZoomView(Zoom.panBy(zoom.view, -e.deltaX, -e.deltaY, zoom.content, zoomViewportSize()));
    }
  }, { passive: false });

  let panFrom = null;
  zoomViewport.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    panFrom = { x: e.clientX, y: e.clientY };
    zoomViewport.setPointerCapture(e.pointerId);
    zoomViewport.classList.add('is-panning');
  });
  zoomViewport.addEventListener('pointermove', (e) => {
    if (!panFrom) return;
    const dx = e.clientX - panFrom.x;
    const dy = e.clientY - panFrom.y;
    panFrom = { x: e.clientX, y: e.clientY };
    setZoomView(Zoom.panBy(zoom.view, dx, dy, zoom.content, zoomViewportSize()));
  });
  const endPan = () => { panFrom = null; zoomViewport.classList.remove('is-panning'); };
  zoomViewport.addEventListener('pointerup', endPan);
  zoomViewport.addEventListener('pointercancel', endPan);

  zoomViewport.addEventListener('dblclick', (e) => {
    if (zoom.fitted && Math.abs(zoom.view.scale - 1) > 0.01) zoomTo(1, pointIn(e));
    else fitZoom();
  });

  zoomBox.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return; // menu shortcuts
    const PAN = 60;
    const actions = {
      Escape: closeZoom,
      '+': () => zoomTo(zoom.view.scale * 1.25),
      '=': () => zoomTo(zoom.view.scale * 1.25),
      '-': () => zoomTo(zoom.view.scale / 1.25),
      0: fitZoom,
      1: () => zoomTo(1),
      ArrowLeft: () => setZoomView(Zoom.panBy(zoom.view, PAN, 0, zoom.content, zoomViewportSize())),
      ArrowRight: () => setZoomView(Zoom.panBy(zoom.view, -PAN, 0, zoom.content, zoomViewportSize())),
      ArrowUp: () => setZoomView(Zoom.panBy(zoom.view, 0, PAN, zoom.content, zoomViewportSize())),
      ArrowDown: () => setZoomView(Zoom.panBy(zoom.view, 0, -PAN, zoom.content, zoomViewportSize())),
    };
    const action = actions[e.key];
    if (!action) return;
    e.preventDefault();
    action();
  });

  window.addEventListener('resize', () => {
    if (!zoom.open) return;
    if (zoom.fitted) fitZoom();
    else setZoomView(Zoom.clampPan(zoom.view, zoom.content, zoomViewportSize()));
  });

  /** Copy: diagrams go to the clipboard as light-theme PNGs (documents and mail don't take SVG). */
  async function prepareDiagramsForCopy() {
    for (const block of preview.querySelectorAll('.mermaid-diagram')) {
      const img = block.querySelector('img');
      if (!img) continue;
      const result = await window.MermaidRender.render(mermaidSources.get(block), 'light');
      if (result.error) continue;
      try {
        img.dataset.exportSrc = await window.MermaidRender.toPng(result);
        img.dataset.exportWidth = String(result.width);
      } catch (err) {
        console.error(err);
      }
    }
  }

  const make = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const previewMessage = (text) => preview.replaceChildren(make('p', 'preview-message', text));

  // CSV / TSV: a table, first row as the header. Each row is tagged with its source line.
  const MAX_TABLE_ROWS = 2000;
  function renderTable(source, delimiter) {
    const rows = window.DataPreview.parseDelimited(source, delimiter);
    if (!rows.length) { previewMessage('Nothing to show yet.'); return; }
    const columns = Math.max(...rows.map((r) => r.cells.length));
    const dataRows = rows.length - 1;
    stats.textContent = `${dataRows.toLocaleString()} ${dataRows === 1 ? 'row' : 'rows'} · ${columns} ${columns === 1 ? 'column' : 'columns'}`;

    // Every cell can be edited (plain text; see "Editing a CSV / TSV table").
    const makeRow = (row, index, cellTag) => {
      const tr = document.createElement('tr');
      tr.dataset.line = String(row.line);
      tr.dataset.row = String(index); // 0 = the header
      for (let i = 0; i < columns; i += 1) {
        const cell = make(cellTag, '', row.cells[i] ?? '');
        cell.contentEditable = 'plaintext-only';
        cell.spellcheck = false;
        tr.append(cell);
      }
      return tr;
    };
    const table = make('table', 'data-table');
    const thead = make('thead');
    thead.append(makeRow(rows[0], 0, 'th'));
    const tbody = make('tbody');
    rows.slice(1, MAX_TABLE_ROWS + 1).forEach((row, i) => tbody.append(makeRow(row, i + 1, 'td')));
    table.append(thead, tbody);
    const parts = [table];
    if (dataRows > MAX_TABLE_ROWS) {
      parts.push(make('p', 'preview-message', `Showing the first ${MAX_TABLE_ROWS.toLocaleString()} of ${dataRows.toLocaleString()} rows.`));
    }
    preview.replaceChildren(...parts);
  }

  // JSON: a collapsible tree when valid; otherwise where and why it's invalid (click to jump there).
  //
  // Which objects/arrays are open is remembered by path (e.g. $/"users"/3) so it survives typing:
  // a node is open if the user opened it, or else if it's shallower than the default depth and
  // the user hasn't closed it. Children of closed nodes aren't rendered at all (big files stay fast).
  const JSON_AUTO_EXPAND_LIMIT = 1500; // containers; bigger files start with only 2 levels open
  // Per document (each tab has its own; see "Tabs").
  const newJsonView = () => ({ tree: null, open: new Set(), closed: new Set(), depth: Infinity, fresh: true });
  let jsonView = newJsonView();

  const isContainer = (node) => node.type === 'object' || node.type === 'array';
  const childrenOf = (node) => (node.type === 'object'
    ? node.entries.map((e) => ({ key: e.key, node: e.value }))
    : node.items.map((n, i) => ({ index: i, node: n })));
  const childPath = (path, child) => `${path}/${child.key ?? child.index}`;
  const isOpen = (path, depth) => jsonView.open.has(path) || (!jsonView.closed.has(path) && depth < jsonView.depth);

  function countContainers(node) {
    if (!isContainer(node)) return 0;
    return 1 + childrenOf(node).reduce((n, c) => n + countContainers(c.node), 0);
  }

  function jsonRow(depth, line) {
    const row = make('div', 'json-row');
    row.style.setProperty('--depth', String(depth));
    row.dataset.line = String(line);
    return row;
  }

  function labelParts(child) {
    if (!child) return [];
    if (child.key !== undefined) return [make('span', 'json-key', child.key), make('span', 'json-punct', ': ')];
    if (child.index !== undefined) return [make('span', 'json-index', `${child.index}: `)];
    return [];
  }

  function buildJsonNode(node, path, depth, child) {
    if (!isContainer(node)) {
      const row = jsonRow(depth, node.line);
      row.append(make('span', 'json-spacer'), ...labelParts(child), make('span', `json-value json-${node.type}`, node.raw));
      return row;
    }
    const kids = childrenOf(node);
    const [openCh, closeCh] = node.type === 'object' ? ['{', '}'] : ['[', ']'];
    const wrap = make('div', 'json-node');
    wrap.dataset.path = path;
    const row = jsonRow(depth, node.line);
    if (!kids.length) {
      row.append(make('span', 'json-spacer'), ...labelParts(child), make('span', 'json-punct', openCh + closeCh));
      wrap.append(row);
      return wrap;
    }
    const open = isOpen(path, depth);
    const toggle = make('button', 'json-toggle');
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', String(open));
    toggle.title = `${open ? 'Collapse' : 'Expand'} · ⌥-click: ${open ? 'collapse' : 'expand'} everything inside`;
    toggle.append(make('span', 'json-chevron'), ...labelParts(child), make('span', 'json-punct', openCh));
    row.append(toggle);
    if (!open) {
      const noun = node.type === 'object' ? (kids.length === 1 ? 'key' : 'keys') : (kids.length === 1 ? 'item' : 'items');
      row.append(make('span', 'json-punct', ` … ${closeCh}`), make('span', 'json-count', ` ${kids.length} ${noun}`));
      wrap.append(row);
      return wrap;
    }
    const body = make('div', 'json-children');
    for (const kid of kids) body.append(buildJsonNode(kid.node, childPath(path, kid), depth + 1, kid));
    const closing = jsonRow(depth, node.endLine);
    closing.append(make('span', 'json-spacer'), make('span', 'json-punct', closeCh));
    wrap.append(row, body, closing);
    return wrap;
  }

  function renderJsonTree() {
    const focusedPath = preview.contains(document.activeElement)
      ? document.activeElement.closest('.json-node')?.dataset.path : null;
    const bar = make('div', 'json-toolbar');
    for (const [label, action] of [['Expand all', 'expand-all'], ['Collapse all', 'collapse-all']]) {
      const btn = make('button', 'tool-btn', label);
      btn.type = 'button';
      btn.dataset.jsonAction = action;
      bar.append(btn);
    }
    bar.append(make('span', 'json-hint', 'Option-click an arrow to open or close everything inside it'));
    const tree = make('div', 'json-tree');
    tree.append(buildJsonNode(jsonView.tree, '$', 0, null));
    preview.replaceChildren(bar, tree);
    if (focusedPath) {
      [...preview.querySelectorAll('.json-node')].find((n) => n.dataset.path === focusedPath)
        ?.querySelector(':scope > .json-row > .json-toggle')?.focus();
    }
    invalidateScrollMap();
  }

  /** Every container path at or below `node` (for ⌥-click). */
  function containerPaths(node, path, out = []) {
    if (!isContainer(node)) return out;
    out.push(path);
    for (const kid of childrenOf(node)) containerPaths(kid.node, childPath(path, kid), out);
    return out;
  }

  function findJsonNode(path) {
    let node = jsonView.tree;
    let at = '$';
    while (at !== path) {
      const next = childrenOf(node).find((kid) => path === childPath(at, kid) || path.startsWith(`${childPath(at, kid)}/`));
      if (!next) return null;
      at = childPath(at, next);
      node = next.node;
    }
    return node;
  }

  function setJsonOpen(path, open) {
    (open ? jsonView.open : jsonView.closed).add(path);
    (open ? jsonView.closed : jsonView.open).delete(path);
  }

  preview.addEventListener('click', (e) => {
    if (kind !== 'json' || !jsonView.tree) return;
    const action = e.target.closest('[data-json-action]')?.dataset.jsonAction;
    if (action) {
      jsonView.open.clear();
      jsonView.closed.clear();
      jsonView.depth = action === 'expand-all' ? Infinity : 1; // collapse all: keep the top level visible
      renderJsonTree();
      return;
    }
    const toggle = e.target.closest('.json-toggle');
    if (!toggle) return;
    const path = toggle.closest('.json-node').dataset.path;
    const open = toggle.getAttribute('aria-expanded') !== 'true';
    if (e.altKey) {
      for (const p of containerPaths(findJsonNode(path), path)) setJsonOpen(p, open);
    } else {
      setJsonOpen(path, open);
    }
    renderJsonTree();
  });

  function renderJson(source) {
    const result = window.DataPreview.checkJson(source);
    if (result.ok) {
      if (!result.pretty) { previewMessage('Nothing to show yet.'); return; }
      jsonView.tree = window.DataPreview.parseJsonTree(source);
      if (jsonView.fresh) {
        jsonView.fresh = false;
        jsonView.depth = countContainers(jsonView.tree) > JSON_AUTO_EXPAND_LIMIT ? 2 : Infinity;
      }
      renderJsonTree();
      return;
    }
    jsonView.tree = null;
    const box = make('div', 'json-error');
    box.append(make('strong', '', `Invalid JSON — line ${result.line}, column ${result.column}`));
    box.append(make('p', '', result.message));
    const lineText = source.split('\n')[result.line - 1] ?? '';
    const pre = make('pre');
    pre.append(make('code', '', `${lineText}\n${' '.repeat(Math.max(0, result.column - 1))}^`));
    box.append(pre);
    const jump = make('button', 'tool-btn', 'Show in editor');
    jump.type = 'button';
    jump.addEventListener('click', () => {
      const lines = editor.value.split('\n');
      const offset = lines.slice(0, result.line - 1).reduce((n, l) => n + l.length + 1, 0) + result.column - 1;
      editor.focus();
      editor.setSelectionRange(offset, Math.min(offset + 1, editor.value.length));
    });
    box.append(jump);
    preview.replaceChildren(box);
  }

  // SVG: shown as an image (an <img> never runs the SVG's scripts or loads external files).
  const svgImage = new Image();
  svgImage.alt = '';
  svgImage.addEventListener('load', () => preview.classList.remove('svg-broken'));
  svgImage.addEventListener('error', () => preview.classList.add('svg-broken'));
  function renderSvg(source) {
    if (!source.trim()) { previewMessage('Nothing to show yet.'); return; }
    if (!preview.querySelector('.svg-stage')) {
      const stage = make('div', 'svg-stage');
      stage.append(svgImage, make('p', 'preview-message svg-error', "This SVG can't be displayed — it may be incomplete or invalid."));
      preview.replaceChildren(stage);
    }
    svgImage.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(source)}`;
  }

  // ---------- Editing in the preview (Markdown & text) ----------
  // The preview is contenteditable. Chromium edits its DOM natively (typing, Enter, Delete,
  // Cmd+Z in the preview, Cmd+B/I via execCommand). After each edit, only the top-level blocks
  // that changed are turned back into Markdown (html-to-markdown.js) and spliced into the
  // source, so every block that wasn't touched keeps its exact original text.
  //
  // Every top-level element carries data-block = index of the marked token it came from.
  // Elements Chromium creates (Enter splits a paragraph) copy that attribute or have none;
  // either way they belong to the block before them. The preview isn't re-rendered while it's
  // being edited (that would lose the caret and the preview's undo history); it's re-rendered
  // from the source when the editor is used again.
  const { blocksToMarkdown, patchSource } = window.HtmlToMarkdown;
  // Per token: body = its current Markdown, trail = the newlines that belong to it (a code block
  // owns one), raw = body + trail ('' once deleted), canon = canonical Markdown of what it
  // renders to now; body0 / canon0 = the same as first rendered.
  let previewBlocks = [];
  let previewLinks = {};
  let leadBlock = null; // text typed before the first block (e.g. into an empty document)
  let lockedNodes = new WeakMap(); // non-editable node (diagram, raw HTML) → token index
  let lastGroups = new Map();
  let previewEdited = false; // preview DOM was edited since it was last rendered
  document.execCommand('defaultParagraphSeparator', false, 'p'); // Enter makes <p>, not <div>
  const previewObserver = new MutationObserver(() => {});
  previewObserver.observe(preview, { subtree: true, childList: true, characterData: true });

  const isPreviewEditable = () => kind === 'markdown' || kind === 'text';

  function resetPreviewBlocks(tokens) {
    previewLinks = tokens.links;
    previewBlocks = tokens.map((token) => {
      const body = token.raw.replace(/\s+$/, '');
      const bullet = token.type === 'list' ? (token.raw.match(/^\s*([-*+])\s/) || [])[1] : undefined;
      return { token, raw: token.raw, body, body0: body, trail: token.raw.slice(body.length), editable: true, bullet };
    });
    leadBlock = { raw: '', body: '', body0: '', trail: '', editable: true, canon0: '', canon: '' };
    lockedNodes = new WeakMap();
  }

  function lockPreviewBlock(index, nodes) {
    previewBlocks[index].editable = false;
    for (const node of nodes) {
      if (node.nodeType === 1) node.contentEditable = 'false';
      lockedNodes.set(node, index);
    }
  }

  function previewRendered() {
    previewObserver.takeRecords(); // our own rendering isn't an edit
    lastGroups = groupPreviewNodes().groups;
    previewEdited = false;
  }

  /** Top-level preview nodes by the token they belong to (-1: before the first block). */
  function groupPreviewNodes() {
    const groups = new Map();
    const owner = new Map();
    let current = -1;
    for (const node of preview.childNodes) {
      if (node.nodeType === 3 && !node.nodeValue.trim()) continue;
      if (node.nodeType !== 1 && node.nodeType !== 3) continue;
      const index = node.nodeType === 1 && node.dataset.block !== undefined ? Number(node.dataset.block) : NaN;
      if (index > current) current = index; // copied attributes that go backwards don't count
      if (!groups.has(current)) groups.set(current, []);
      groups.get(current).push(node);
      owner.set(node, current);
    }
    return { groups, owner };
  }

  const blockInfo = (index) => (index === -1 ? leadBlock : previewBlocks[index]);

  /** Canonical Markdown of a token as rendered (what html-to-markdown makes of it). */
  function canonOf(info) {
    if (info.canon === undefined) {
      if (!info.editable) info.canon = info.body0;
      else {
        const html = DOMPurify.sanitize(marked.parser(tokenList(info.token, previewLinks)), { RETURN_DOM_FRAGMENT: true });
        info.canon = blocksToMarkdown(html.childNodes, { bullet: info.bullet });
      }
      info.canon0 = info.canon;
    }
    return info.canon;
  }

  function updateBlock(index, nodes) {
    const info = blockInfo(index);
    if (!info) return;
    const emitted = new Set();
    // Diagrams and raw HTML: their original source, once per block (or '' for the rest).
    const rawOf = (node) => {
      if (!lockedNodes.has(node)) return undefined;
      const owner = lockedNodes.get(node);
      if (emitted.has(owner)) return '';
      emitted.add(owner);
      return previewBlocks[owner].body0;
    };
    const markdown = nodes.length ? blocksToMarkdown(nodes, { rawOf, bullet: info.bullet }) : '';
    const before = canonOf(info);
    let body;
    if (!markdown) body = '';
    else if (markdown === info.canon0) body = info.body0; // back to how it was (e.g. undo)
    else body = patchSource(info.body, before, markdown);
    info.body = body;
    info.canon = markdown;
    info.removed = !body && !!info.body0;
    const trail = index === -1 && previewBlocks.length ? '\n\n' : info.trail;
    info.raw = body ? body + trail : '';
  }

  function assembleSource() {
    let out = leadBlock.raw;
    let skipSpace = false;
    for (const b of previewBlocks) {
      if (b.token.type === 'space') {
        if (!skipSpace) out += b.raw; // a deleted block takes its blank line with it
        skipSpace = false;
        continue;
      }
      out += b.raw;
      skipSpace = !!b.removed;
    }
    return out;
  }

  /** Writes the source without moving focus out of the preview (and without an undo step). */
  function writeEditorQuietly(text) {
    const old = editor.value;
    if (old === text) return;
    let start = 0;
    const max = Math.min(old.length, text.length);
    while (start < max && old[start] === text[start]) start += 1;
    let tail = 0;
    while (tail < max - start && old[old.length - 1 - tail] === text[text.length - 1 - tail]) tail += 1;
    editor.setRangeText(text.slice(start, text.length - tail), start, old.length - tail, 'preserve');
    if (flashNextChange) {
      flashNextChange = false;
      // What was added, minus table re-padding (text-diff.js); a pure removal shows its line.
      flashEditorRanges(window.TextDiff.changedRanges(old, text), start);
    }
  }

  /** Keeps data-line (sync scroll) roughly right while the preview is being edited. */
  function retagPreviewLines(groups) {
    let line = (leadBlock.raw.match(/\n/g) || []).length;
    const starts = previewBlocks.map((b) => {
      const start = line;
      line += (b.raw.match(/\n/g) || []).length;
      return start;
    });
    for (const [index, nodes] of groups) {
      for (const node of nodes) {
        if (node.nodeType === 1) node.dataset.line = String(index === -1 ? 0 : starts[index]);
      }
    }
  }

  function syncFromPreview(target, inputType) {
    if (!isPreviewEditable()) return;
    const records = previewObserver.takeRecords();
    const { groups, owner } = groupPreviewNodes();
    const dirty = new Set();
    const topOf = (node) => {
      let n = node;
      while (n && n.parentNode !== preview) n = n.parentNode;
      return n;
    };
    for (const node of [...records.map((r) => r.target), target]) {
      const top = node && node !== preview ? topOf(node) : null;
      if (top && owner.has(top)) dirty.add(owner.get(top));
    }
    for (const index of new Set([...groups.keys(), ...lastGroups.keys()])) {
      const now = groups.get(index) || [];
      const was = lastGroups.get(index) || [];
      if (now.length !== was.length || now.some((n, i) => n !== was[i])) dirty.add(index);
    }
    lastGroups = groups;
    if (!dirty.size) return;
    for (const index of dirty) updateBlock(index, groups.get(index) || []);
    previewEdited = true;
    flashNextChange = teachPending;
    teachPending = false;
    writeEditorQuietly(assembleSource());
    history.record(editor.value, editorSelection(), inputGroup('preview', inputType));
    retagPreviewLines(groups);
    updateStats(editor.value);
    updateDirty();
    invalidateScrollMap();
  }

  preview.addEventListener('input', (e) => {
    if (isDataTable()) csvCellEdited(e.target, e.inputType);
    else syncFromPreview(e.target, e.inputType);
  });
  // Task-list checkboxes can be ticked in the preview.
  preview.addEventListener('change', (e) => {
    if (!e.target.matches?.('input[type="checkbox"]')) return;
    e.target.toggleAttribute('checked', e.target.checked); // Copy clones attributes, not state
    syncFromPreview(e.target);
  });

  // ---------- Formatting in the preview: shortcuts and the right-click menu ----------
  // Formats are applied to the preview DOM with execCommand (the input event then updates the
  // source like any edit). The Markdown that changed lights up in the editor ("teaching" flash),
  // so people who don't know Markdown see what e.g. bold looks like there.
  let teachPending = false; // the next preview sync came from a format command: flash it
  let flashNextChange = false;
  let applyingFormat = false; // our own commands may use input types we otherwise block

  const PREVIEW_SHORTCUTS = { b: 'bold', i: 'italic', e: 'code', 'shift+x': 'strike' };
  preview.addEventListener('keydown', (e) => {
    if (!isPreviewEditable() || !e.metaKey || e.ctrlKey || e.altKey) return;
    const key = (e.shiftKey ? 'shift+' : '') + e.key.toLowerCase();
    if (PREVIEW_SHORTCUTS[key]) {
      e.preventDefault();
      applyPreviewFormat(PREVIEW_SHORTCUTS[key]);
    } else if (key === 'u') {
      e.preventDefault(); // Markdown has no underline
    }
  });

  /** The element the cursor / selection start is in. */
  function selectionElement() {
    const node = getSelection().anchorNode;
    if (!node || !preview.contains(node)) return null;
    return node.nodeType === 1 ? node : node.parentElement;
  }

  /** What the right-click menu shows as checked. */
  function previewFormatState() {
    const el = selectionElement();
    if (!el || !el.isContentEditable) return { editable: false };
    const inPre = !!el.closest('pre');
    const heading = el.closest('h1, h2, h3, h4, h5, h6');
    const li = el.closest('li');
    let block = 'p';
    if (inPre) block = 'pre';
    else if (heading) block = heading.tagName.toLowerCase().replace(/^h[4-6]$/, 'h3');
    else if (li) block = li.parentElement.tagName === 'OL' ? 'ol' : 'ul';
    else if (el.closest('blockquote')) block = 'blockquote';
    const cell = el.closest('td, th');
    let table = null;
    if (cell && preview.contains(cell)) {
      const head = cell.closest('table').rows[0];
      table = { align: head.cells[cell.cellIndex]?.getAttribute('align') || '', header: cell.parentElement === head };
    }
    return {
      editable: true,
      bold: document.queryCommandState('bold'),
      italic: document.queryCommandState('italic'),
      strike: document.queryCommandState('strikeThrough'),
      code: !inPre && !!el.closest('code'),
      block,
      codeLanguage: inPre ? codeLanguageOf(el.closest('pre')) : null,
      table,
    };
  }

  // ---------- Table editing (right-click menu inside a table, Tab between cells) ----------
  // The table in the preview is changed directly; syncFromPreview then rewrites the Markdown
  // table (always aligned, see html-to-markdown.js). Column alignment = the align attribute
  // marked puts on every cell of the column.

  function cellAtCursor() {
    const cell = selectionElement()?.closest('td, th');
    return cell && preview.contains(cell) && cell.isContentEditable ? cell : null;
  }

  function putCaretIn(node, atEnd = true) {
    const range = document.createRange();
    range.selectNodeContents(node);
    range.collapse(!atEnd);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  }

  function emptyCell(tag, align) {
    const cell = make(tag);
    if (align) cell.setAttribute('align', align);
    cell.append(make('br')); // keeps an empty cell clickable; written as an empty Markdown cell
    return cell;
  }

  /** A copy of `row` with every cell turned into `tag` (th for the header, td for the body). */
  function retagRow(row, tag) {
    const tr = make('tr');
    for (const old of row.cells) {
      const cell = make(tag);
      if (old.getAttribute('align')) cell.setAttribute('align', old.getAttribute('align'));
      cell.append(...old.childNodes);
      tr.append(cell);
    }
    return tr;
  }

  function tableCommand(command) {
    const cell = cellAtCursor();
    if (!cell) return;
    const table = cell.closest('table');
    const rows = [...table.rows];
    const row = cell.parentElement;
    const r = rows.indexOf(row);
    const c = cell.cellIndex;
    const columns = Math.max(...rows.map((tr) => tr.cells.length));
    const head = table.tHead || table.createTHead();
    const body = table.tBodies[0] || table.appendChild(make('tbody'));
    const alignOf = (i) => rows[0].cells[i]?.getAttribute('align') || '';
    const newRow = (tag) => {
      const tr = make('tr');
      for (let i = 0; i < columns; i += 1) tr.append(emptyCell(tag, alignOf(i)));
      return tr;
    };
    let focus = null;
    let target = table;

    switch (command) {
      case 'table-row-above':
        if (r === 0) { // a new header; the old one becomes the first body row
          const tr = newRow('th');
          body.prepend(retagRow(row, 'td'));
          head.replaceChildren(tr);
          focus = tr.cells[c];
        } else {
          const tr = newRow('td');
          row.before(tr);
          focus = tr.cells[c];
        }
        break;
      case 'table-row-below': {
        const tr = newRow('td');
        if (r === 0) body.prepend(tr); else row.after(tr);
        focus = tr.cells[c];
        break;
      }
      case 'table-col-left':
      case 'table-col-right':
        for (const tr of rows) {
          const added = emptyCell(tr.parentElement === head ? 'th' : 'td', '');
          const ref = tr.cells[c];
          if (!ref) tr.append(added);
          else if (command === 'table-col-left') ref.before(added);
          else ref.after(added);
          if (tr === row) focus = added;
        }
        break;
      case 'table-delete-row':
        if (rows.length === 1) {
          target = preview;
          table.remove();
        } else if (r === 0) { // the next row becomes the header
          const promoted = retagRow(rows[1], 'th');
          rows[1].remove();
          head.replaceChildren(promoted);
          focus = promoted.cells[Math.min(c, promoted.cells.length - 1)];
        } else {
          const next = rows[r + 1] || rows[r - 1];
          row.remove();
          focus = next.cells[Math.min(c, next.cells.length - 1)];
        }
        break;
      case 'table-delete-col':
        if (columns <= 1) {
          target = preview;
          table.remove();
        } else {
          for (const tr of rows) tr.cells[c]?.remove();
          focus = row.cells[Math.min(c, row.cells.length - 1)];
        }
        break;
      case 'table-delete':
        target = preview;
        table.remove();
        break;
      case 'table-align-left':
      case 'table-align-center':
      case 'table-align-right': {
        const want = command.slice('table-align-'.length);
        const align = alignOf(c) === want ? '' : want; // picking the current one again: no alignment
        for (const tr of rows) {
          const td = tr.cells[c];
          if (!td) continue;
          if (align) td.setAttribute('align', align); else td.removeAttribute('align');
        }
        break;
      }
      default:
        return;
    }
    if (focus) putCaretIn(focus);
    else if (target === preview) preview.focus();
    syncFromPreview(target, 'formatTable'); // direct DOM changes: no input event
  }

  /**
   * Insert Table: a "Column 1 … 3" header and two empty rows, after the block the cursor is in
   * (or in place of an empty paragraph), with "Column 1" selected to type over.
   */
  function insertPreviewTable(columns = 3, rows = 2) {
    let block = selectionElement();
    while (block && block.parentNode !== preview) block = block.parentNode;
    const table = make('table');
    const head = make('thead');
    const headRow = make('tr');
    for (let c = 1; c <= columns; c += 1) headRow.append(make('th', '', `Column ${c}`));
    head.append(headRow);
    const body = make('tbody');
    for (let r = 0; r < rows; r += 1) {
      const tr = make('tr');
      for (let c = 0; c < columns; c += 1) tr.append(emptyCell('td', ''));
      body.append(tr);
    }
    table.append(head, body);
    if (block && block.isContentEditable && !block.textContent.trim() && block.tagName === 'P') block.replaceWith(table);
    else if (block) block.after(table);
    else preview.append(table);
    const range = document.createRange();
    range.selectNodeContents(headRow.cells[0]);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    syncFromPreview(table, 'formatTable'); // a direct DOM change: no input event
  }

  // Tab / Shift+Tab move between cells; Tab in the last cell adds a row.
  preview.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab' || e.metaKey || e.ctrlKey || e.altKey || !isPreviewEditable()) return;
    const cell = cellAtCursor();
    if (!cell) return;
    e.preventDefault();
    const cells = [...cell.closest('table').querySelectorAll('th, td')];
    const next = cells[cells.indexOf(cell) + (e.shiftKey ? -1 : 1)];
    if (next) putCaretIn(next);
    else if (!e.shiftKey) applyPreviewFormat('table-row-below');
  });

  // Getting out of a table (or past a code block / diagram at the end) in the preview:
  // contenteditable gives the cursor no place below the last block, so we make one. An empty
  // paragraph is added only when needed; it changes the Markdown once something is typed in it.
  function paragraphAfter(block) {
    const p = make('p');
    p.append(make('br')); // an empty paragraph needs something to hold the cursor
    block.after(p);
    putCaretIn(p, false);
    p.scrollIntoView({ block: 'nearest' });
    return p;
  }

  const topBlockOf = (node) => {
    let n = node;
    while (n && n.parentNode !== preview) n = n.parentNode;
    return n;
  };

  // Enter in a cell: the cell below; in the last row, a new paragraph under the table.
  // ↓ in the last row: the block after the table (or a new paragraph if there is none).
  preview.addEventListener('keydown', (e) => {
    if ((e.key !== 'Enter' && e.key !== 'ArrowDown') || e.metaKey || e.ctrlKey || e.altKey || !isPreviewEditable()) return;
    const cell = cellAtCursor();
    if (!cell) return;
    const table = cell.closest('table');
    const rows = [...table.rows];
    const lastRow = cell.parentElement === rows[rows.length - 1];
    if (e.key === 'Enter') {
      e.preventDefault(); // (a Markdown table cell can't hold a line break)
      if (e.shiftKey) return;
      if (!lastRow) {
        const below = rows[rows.indexOf(cell.parentElement) + 1];
        putCaretIn(below.cells[Math.min(cell.cellIndex, below.cells.length - 1)]);
        return;
      }
      paragraphAfter(topBlockOf(table));
      return;
    }
    if (!lastRow || e.shiftKey) return; // ↓ inside the table: the browser moves between rows
    e.preventDefault();
    const top = topBlockOf(table);
    const next = top.nextElementSibling;
    if (next && next.isContentEditable) putCaretIn(next, false);
    else paragraphAfter(top);
  });

  // A click in the empty space below the last block: put the cursor in a new paragraph there
  // (instead of the browser putting it back into the last table cell or code block).
  preview.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || e.target !== preview || !isPreviewEditable()) return;
    const last = preview.lastElementChild;
    if (!last || e.clientY <= last.getBoundingClientRect().bottom) return;
    e.preventDefault();
    preview.focus({ preventScroll: true });
    if (last.tagName === 'P' && !last.textContent.trim()) putCaretIn(last, false); // one is already there
    else if (last.tagName === 'P' || /^H[1-6]$/.test(last.tagName)) putCaretIn(last); // text: its end
    else paragraphAfter(last);
  });

  const escapeHtml = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  function toggleInlineCode() {
    const el = selectionElement();
    const code = el?.closest('code');
    const sel = getSelection();
    if (code && !code.closest('pre')) {
      // Unwrap directly: execCommand re-creates the <code> around re-inserted text.
      const text = document.createTextNode(code.textContent);
      code.replaceWith(text);
      const range = document.createRange();
      range.selectNodeContents(text);
      sel.removeAllRanges();
      sel.addRange(range);
      syncFromPreview(text, 'formatRemove'); // no input event for a direct DOM change
    } else if (!sel.isCollapsed) {
      document.execCommand('insertHTML', false, `<code>${escapeHtml(sel.toString().replace(/\s*\n\s*/g, ' '))}</code>`);
    }
  }

  // ---------- Paragraph types in the preview (Normal Text, Headings, Lists, Quote, Code Block) ----------
  // Done by hand, not with Chromium's formatBlock / insertUnorderedList: those mangle selections
  // across several paragraphs (three paragraphs → one heading joined by <br>s, a list inside a
  // <p>, a quote of <br>-separated lines). Here every selected "line" (a paragraph, heading,
  // list item, a quote's paragraph, a code block's line) becomes one line of the new type, inline
  // formatting kept; a list or quote that's only partly selected is split around the selection.
  const BLOCK_TYPES = new Set(['P', 'DIV', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'BLOCKQUOTE', 'PRE']);

  /** The lines of a top-level block: { el, type, container }. */
  function linesOf(el) {
    const tag = el.tagName;
    if (tag === 'UL' || tag === 'OL') {
      return [...el.children].filter((c) => c.tagName === 'LI').map((li) => ({ el: li, type: tag.toLowerCase(), container: el }));
    }
    if (tag === 'BLOCKQUOTE') return [...el.children].map((c) => ({ el: c, type: 'blockquote', container: el }));
    if (tag === 'PRE') return [{ el, type: 'pre', container: null }];
    const type = tag === 'P' || tag === 'DIV' ? 'p' : tag.toLowerCase().replace(/^h[4-6]$/, 'h3');
    return [{ el, type, container: null }];
  }

  /** Lines that stay as they were, back in (copies of) their own list or quote. */
  function regroup(lines) {
    const out = [];
    for (const line of lines) {
      if (!line.container) { out.push(line.el); continue; }
      const last = out[out.length - 1];
      if (last?.__from === line.container) last.append(line.el);
      else {
        const copy = line.container.cloneNode(false); // keeps the tag, start=…, data-block
        copy.__from = line.container;
        copy.append(line.el);
        out.push(copy);
      }
    }
    return out;
  }

  /** A preview code block's language ('' = none), from marked's <code class="language-x">. */
  const codeLanguageOf = (pre) => (pre?.querySelector('code')?.className.match(/(?:^|\s)language-(\S+)/) || [])[1] || '';
  const languageClass = (language) => {
    const clean = String(language || '').trim().split(/\s+/)[0].replace(/`/g, '');
    return clean ? `language-${clean}` : '';
  };

  /** New elements of `type` holding the given lines' contents. */
  function buildLines(type, lines, language = '') {
    if (type === 'pre') {
      const pre = make('pre');
      pre.append(make('code', languageClass(language), lines.map((l) => l.el.innerText.replace(/\n$/, '')).join('\n')));
      return [pre];
    }
    // A code block's lines each become a line of their own (as plain text).
    const contents = lines.flatMap((l) => (l.type === 'pre'
      ? l.el.textContent.replace(/^\n/, '').replace(/\n$/, '').split('\n').map((t) => [document.createTextNode(t)])
      : [[...l.el.childNodes]]));
    const wrap = (tag, nodes) => {
      const el = make(tag);
      el.append(...(nodes.length ? nodes : [make('br')]));
      return el;
    };
    if (type === 'ul' || type === 'ol') return [wrap(type, contents.map((c) => wrap('li', c)))];
    if (type === 'blockquote') return [wrap('blockquote', contents.map((c) => wrap('p', c)))];
    return contents.map((c) => wrap(type, c)); // p, h1–h3
  }

  /**
   * Makes the selected lines (or the line at the cursor) `target`: 'p' | 'h1'–'h3' | 'ul' | 'ol' |
   * 'blockquote' | 'pre'. If they all already are, they become normal text instead.
   */
  function setPreviewBlockType(target, { language } = {}) {
    const sel = getSelection();
    if (!sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    // Code Block ▸ a language inside a code block: only relabel it.
    const inPre = language !== undefined && selectionElement()?.closest('pre');
    if (inPre && preview.contains(inPre) && inPre.isContentEditable) {
      const code = inPre.querySelector('code') || inPre;
      if (code === inPre) return;
      const cls = languageClass(language);
      if (code.className === cls) return;
      code.className = cls;
      if (!cls) code.removeAttribute('class');
      syncFromPreview(inPre, 'formatBlock');
      return;
    }
    // Runs of convertible top-level blocks in the selection (tables, rules, diagrams split runs).
    const runs = [];
    let run = [];
    for (const el of preview.children) {
      if (!range.intersectsNode(el)) continue;
      if (BLOCK_TYPES.has(el.tagName) && el.isContentEditable) run.push(el);
      else if (run.length) { runs.push(run); run = []; }
    }
    if (run.length) runs.push(run);
    const runLines = runs.map((blocks) => blocks.flatMap(linesOf));
    const picked = runLines.flat().filter((l) => range.intersectsNode(l.el));
    if (!picked.length) return;
    const type = language === undefined && picked.every((l) => l.type === target) ? 'p' : target; // again = off
    const created = [];
    runs.forEach((blocks, i) => {
      const lines = runLines[i];
      const mine = lines.filter((l) => picked.includes(l));
      if (!mine.length) return;
      const first = lines.indexOf(mine[0]);
      const last = lines.indexOf(mine[mine.length - 1]);
      const made = buildLines(type, mine, language);
      created.push(...made);
      blocks[0].before(...regroup(lines.slice(0, first)), ...made, ...regroup(lines.slice(last + 1)));
      for (const el of blocks) el.remove();
    });
    // Select what changed (with the cursor at its end if there was no selection).
    const r = document.createRange();
    r.setStartBefore(created[0]);
    r.setEndAfter(created[created.length - 1]);
    if (sel.isCollapsed) r.collapse(false);
    sel.removeAllRanges();
    sel.addRange(r);
    syncFromPreview(created[0], 'formatBlock'); // direct DOM changes: no input event
  }

  function applyPreviewFormat(command) {
    if (isDataTable()) { dataTableCommand(command); return; }
    if (!isPreviewEditable()) return;
    const state = previewFormatState();
    if (!state.editable) return;
    preview.focus();
    teachPending = true;
    applyingFormat = true;
    try {
      if (command === 'table-insert') {
        // Pick the size first; the selection is put back before inserting.
        const sel = getSelection();
        const range = sel.rangeCount && preview.contains(sel.anchorNode) ? sel.getRangeAt(0).cloneRange() : null;
        openTablePicker((columns, rows) => {
          preview.focus();
          if (range) { sel.removeAllRanges(); sel.addRange(range); }
          teachPending = true;
          applyingFormat = true;
          try { insertPreviewTable(columns, rows); } finally { applyingFormat = false; teachPending = false; }
        });
        return;
      }
      if (command === 'table-copy-csv' || command === 'table-save-csv') {
        const table = (dataMenuCell?.isConnected ? dataMenuCell : selectionElement())?.closest('table');
        if (table) exportMarkdownTableCsv(tableElementToCsv(table), command === 'table-save-csv');
        return;
      }
      if (command.startsWith('table-')) {
        tableCommand(command);
        return;
      }
      switch (command) {
        case 'bold': document.execCommand('bold'); break;
        case 'italic': document.execCommand('italic'); break;
        case 'strike': document.execCommand('strikeThrough'); break;
        case 'code': toggleInlineCode(); break;
        default:
          if (command.startsWith('pre-lang:')) setPreviewBlockType('pre', { language: command.slice(9) });
          else setPreviewBlockType(command); // p, h1–h3, ul, ol, blockquote, pre
      }
    } finally {
      applyingFormat = false;
      teachPending = false; // already used by the input event(s) above, if anything changed
    }
  }

  preview.addEventListener('contextmenu', (e) => {
    const dataCell = isDataTable() && e.target.closest?.('.data-table td, .data-table th');
    if (dataCell && bridge.showPreviewMenu) {
      e.preventDefault();
      dataMenuCell = dataCell;
      bridge.showPreviewMenu({ x: e.clientX, y: e.clientY, state: { dataTable: true, header: dataCell.tagName === 'TH' } });
      return;
    }
    if (!isPreviewEditable() || !bridge.showPreviewMenu) return;
    e.preventDefault();
    dataMenuCell = e.target.closest?.('td, th') || null;
    // Nothing selected: right-clicking a word selects it, so Bold & co. apply to that word.
    const sel = getSelection();
    if (sel.isCollapsed || !preview.contains(sel.anchorNode)) {
      const hit = document.caretRangeFromPoint(e.clientX, e.clientY);
      if (hit && preview.contains(hit.startContainer)) {
        sel.removeAllRanges();
        sel.addRange(hit);
        const node = hit.startContainer;
        const around = node.nodeType === 3 ? node.nodeValue.slice(Math.max(0, hit.startOffset - 1), hit.startOffset + 1) : '';
        if (/[\p{L}\p{N}]/u.test(around)) {
          sel.modify('move', 'backward', 'word');
          sel.modify('extend', 'forward', 'word');
          // A word selection may include the space after it; leave that out.
          const extra = sel.toString().match(/\s+$/)?.[0].length || 0;
          for (let i = 0; i < extra; i += 1) sel.modify('extend', 'backward', 'character');
        }
      }
    }
    menuAnchor = { x: e.clientX, y: e.clientY };
    bridge.showPreviewMenu({ ...menuAnchor, state: previewFormatState() });
  });

  // Formatting Markdown can't express isn't applied in the first place.
  const PREVIEW_BLOCKED_INPUT = /^format(Underline|Superscript|Subscript|Justify|Indent|Outdent|FontColor|FontName|BackColor|SetBlockTextDirection|SetInlineTextDirection)/;
  preview.addEventListener('beforeinput', (e) => {
    if (isPreviewEditable() && !applyingFormat && PREVIEW_BLOCKED_INPUT.test(e.inputType)) e.preventDefault();
  });

  // The teaching flash: an overlay laid out exactly like the editor (same styles as
  // .editor-mirror) with the changed text marked; it fades out on its own.
  const flash = document.createElement('div');
  flash.className = 'editor-flash';
  flash.setAttribute('aria-hidden', 'true');
  editor.parentElement.appendChild(flash);
  let flashTimer = 0;

  function flashEditorRanges(ranges, at) {
    const text = editor.value;
    if (!ranges.length) { // something was only removed: show the line it was on
      const start = text.lastIndexOf('\n', at - 1) + 1;
      const end = text.indexOf('\n', start);
      ranges = [[start, end === -1 ? text.length : end]];
    }
    const parts = [];
    let pos = 0;
    for (const [start, end] of ranges) {
      const mark = document.createElement('mark');
      mark.textContent = text.slice(start, end) || ' ';
      parts.push(text.slice(pos, start), mark);
      pos = end;
    }
    parts.push(`${text.slice(pos)}\n`);
    flash.replaceChildren(...parts);
    const mark = flash.querySelector('mark');
    Object.assign(flash.style, {
      top: `${editor.offsetTop}px`,
      left: `${editor.offsetLeft}px`,
      width: `${editor.clientWidth}px`,
      height: `${editor.clientHeight}px`,
    });
    flash.hidden = false;
    // Make sure the change is in view in the editor.
    const top = mark.offsetTop;
    if (top < editor.scrollTop || top + mark.offsetHeight > editor.scrollTop + editor.clientHeight) {
      echoTarget = editor; // don't drag the preview along
      clearTimeout(echoTimer);
      echoTimer = setTimeout(() => { echoTarget = null; }, 100);
      editor.scrollTop = Math.max(0, top - editor.clientHeight / 3);
    }
    flash.scrollTop = editor.scrollTop;
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => { flash.hidden = true; flash.replaceChildren(); }, 2000);
  }
  editor.addEventListener('scroll', () => { if (!flash.hidden) flash.scrollTop = editor.scrollTop; });

  // Paste plain text only: arbitrary styled HTML from elsewhere has no Markdown equivalent.
  preview.addEventListener('paste', (e) => {
    if (!isPreviewEditable()) return;
    e.preventDefault();
    const text = e.clipboardData?.getData('text/plain');
    if (text) document.execCommand('insertText', false, text.replace(/\r\n?/g, '\n'));
  });

  // Clicking a link puts the cursor in it (it's editable); Cmd+click opens it.
  preview.addEventListener('click', (e) => {
    const a = e.target.closest?.('a[href]');
    if (!a || !isPreviewEditable()) return;
    e.preventDefault();
    if (!e.metaKey) return;
    const href = a.getAttribute('href');
    if (a.dataset.wikilink) followWikilink(a.dataset.wikilink);
    else if (href.startsWith('#')) preview.querySelector(`[id="${CSS.escape(decodeURIComponent(href.slice(1)))}"]`)?.scrollIntoView();
    else if (/^https?:/i.test(a.href)) window.open(a.href);
    else if (!/^[a-z][a-z0-9+.-]*:/i.test(href)) followFileLink(href);
  });

  /** Scrolls the preview to the heading whose text is `heading` (case-insensitive), if any. */
  function scrollToHeading(heading) {
    if (!heading) return;
    const want = heading.replace(/^\^/, '').trim().toLowerCase();
    const el = [...preview.querySelectorAll('h1, h2, h3, h4, h5, h6')].find((h) => h.textContent.trim().toLowerCase() === want);
    el?.scrollIntoView({ block: 'start' });
  }

  // Opens the note a [[wikilink]] points at. A missing note is created (as Obsidian does): next
  // to the linking note if the link names a folder-less note, else at that path in the folder.
  async function followWikilink(inner) {
    const { target, heading } = LinkIndex.parseWikilink(inner);
    if (!target) { scrollToHeading(heading); return; }
    const from = doc.filePath;
    if (!vault) {
      // No folder open: look next to the document only.
      if (!from) { reportError('follow the link', new Error('Open a folder to follow links between notes.')); return; }
      const dir = from.slice(0, Math.max(from.lastIndexOf('/'), from.lastIndexOf('\\')) + 1);
      await openFile(dir + (/\.[a-z0-9]+$/i.test(target) ? target : `${target}.md`));
      if (doc.filePath !== from) scrollToHeading(heading);
      return;
    }
    let rel = resolveWikilink(target);
    if (!rel) {
      const name = /\.[a-z0-9]+$/i.test(target) ? target : `${target}.md`;
      const clean = LinkIndex.normalizePath(name.replace(/\\/g, '/').replace(/^\/+/, ''));
      if (!clean || !(await confirmCreateNote(clean))) return;
      try {
        const parts = clean.split('/');
        let dir = vault.root;
        for (const part of parts.slice(0, -1)) {
          const next = dir.replace(/[\\/]$/, '') + vault.sep + part;
          if (!(await bridge.isFolder(next))) await bridge.createEntry(dir, part, 'folder');
          dir = next;
        }
        await bridge.createEntry(dir, parts[parts.length - 1], 'file');
        rel = clean;
        vault.files = [...vault.files, clean].sort();
        vault.resolver = LinkIndex.createResolver(vault.files);
      } catch (err) {
        reportError('create the note', err);
        return;
      }
    }
    await openFile(absoluteOf(rel));
    scrollToHeading(heading);
  }

  const confirmCreateNote = async (rel) => (bridge.confirmCreateNote ? bridge.confirmCreateNote(rel) : false);

  // [text](other.md#Heading): opens the file, relative to the document's folder.
  async function followFileLink(href) {
    const from = doc.filePath;
    if (!from) return;
    let dest = href;
    try { dest = decodeURIComponent(href); } catch { /* keep as written */ }
    const hash = dest.indexOf('#');
    const heading = hash < 0 ? null : dest.slice(hash + 1);
    const file = hash < 0 ? dest : dest.slice(0, hash);
    if (!file) { scrollToHeading(heading); return; }
    const dir = from.slice(0, Math.max(from.lastIndexOf('/'), from.lastIndexOf('\\')));
    const rel = LinkIndex.normalizePath(`${dir.replace(/\\/g, '/')}/${file}`.replace(/^\//, ''));
    if (!rel) return;
    await openFile((from.startsWith('/') ? '/' : '') + rel);
    scrollToHeading(heading);
  }

  // Back in the editor: redraw the preview from the source (Chromium's edited DOM is close to,
  // but not exactly, what the Markdown renders to).
  editor.addEventListener('focus', () => {
    if (previewEdited) render();
  });

  // ---------- Undo / redo: one history for both panes (see undo-history.js) ----------
  let history = window.UndoHistory.createHistory(); // the active tab's (see "Tabs")
  const editorSelection = () => [editor.selectionStart, editor.selectionEnd];
  let toolEdit = false; // replaceRange() is running: a step of its own, never merged with typing
  const INPUT_GROUPS = {
    insertText: 'type',
    deleteContentBackward: 'delete',
    deleteContentForward: 'delete',
    deleteWordBackward: 'delete',
    deleteWordForward: 'delete',
  };
  const inputGroup = (pane, inputType) => (INPUT_GROUPS[inputType] ? `${pane}-${INPUT_GROUPS[inputType]}` : null);

  editor.addEventListener('input', (e) => {
    history.record(editor.value, editorSelection(), toolEdit ? null : inputGroup('editor', e.inputType));
  });
  // Moving the cursor ends a typing step, as in native text fields.
  const NAV_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown', 'Enter']);
  for (const pane of [editor, preview]) {
    pane.addEventListener('mousedown', () => history.breakGroup());
    pane.addEventListener('keydown', (e) => { if (NAV_KEYS.has(e.key)) history.breakGroup(); });
  }

  /** Puts the preview's cursor at the end of the block that shows source line `line`. */
  function placePreviewCaret(line) {
    let target = null;
    for (const el of preview.querySelectorAll(':scope > [data-line]')) {
      if (Number(el.dataset.line) <= line) target = el; else break;
    }
    preview.focus({ preventScroll: true });
    if (!target || !target.isContentEditable) return;
    const range = document.createRange();
    range.selectNodeContents(target);
    range.collapse(false);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    target.scrollIntoView({ block: 'nearest' });
  }

  function applyHistory(state) {
    if (!state) return;
    const inPreview = isPreviewEditable() && preview.contains(document.activeElement);
    const old = editor.value;
    const { text } = state;
    let start = 0;
    const max = Math.min(old.length, text.length);
    while (start < max && old[start] === text[start]) start += 1;
    let tail = 0;
    while (tail < max - start && old[old.length - 1 - tail] === text[text.length - 1 - tail]) tail += 1;
    writeEditorQuietly(text);
    render(); // the preview, redrawn from the restored source
    updateDirty();
    if (inPreview) {
      placePreviewCaret(text.slice(0, start).split('\n').length - 1);
    } else {
      // Select what came back (or put the cursor where text went away), like native undo.
      editor.focus();
      editor.setSelectionRange(start, text.length - tail);
    }
  }
  const undo = () => applyHistory(history.undo());
  const redo = () => applyHistory(history.redo());
  // Chromium's own undo (e.g. from a context menu) would replay steps that no longer fit.
  document.addEventListener('beforeinput', (e) => {
    if (e.inputType !== 'historyUndo' && e.inputType !== 'historyRedo') return;
    e.preventDefault();
    if (e.inputType === 'historyUndo') undo(); else redo();
  }, true);

  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(render);
  }
  editor.addEventListener('input', scheduleRender);

  // ---------- Preview kinds (see ../file-types.js) ----------
  // markdown / text: rendered Markdown in #preview. csv / tsv / json / svg: rendered into #preview
  // too. html: the page itself in a sandboxed iframe (no scripts, forms or popups; relative CSS and
  // images resolve against the file's folder). code: nothing to preview.
  const { fileInfo } = window.FileTypes;
  const previewFrame = document.getElementById('preview-frame');
  const previewNone = document.getElementById('preview-none');
  const editorTitle = document.getElementById('editor-title');
  let markdownTools = true; // Quick Scrub / Format tables only make sense for Markdown & text
  let caseMode = 'markdown'; // Text format: Markdown-aware, or 'literal' for code and data files
  let kind = null; // set by applyKind() when a document loads
  let htmlFresh = true; // next HTML render is a newly opened document: no delay, start at the top

  /** The element that scrolls on the preview side (null when there's no preview). */
  function previewScroller() {
    if (kind === 'html') return previewFrame.contentDocument?.scrollingElement || null;
    return kind === 'code' ? null : preview;
  }

  /** Sets up the panes for the document's type: editor title, preview, which controls apply. */
  function applyKind(filePath) {
    const info = fileInfo(filePath) || fileInfo(null);
    kind = info.kind;
    editorTitle.textContent = info.label;
    preview.hidden = kind === 'html' || kind === 'code';
    previewFrame.hidden = kind !== 'html';
    previewNone.hidden = kind !== 'code';
    previewNone.textContent = kind === 'code' ? `No preview for ${info.label} files.` : '';
    if (kind !== 'html') previewFrame.removeAttribute('srcdoc');
    preview.replaceChildren();
    preview.classList.remove('svg-broken');

    markdownTools = kind === 'markdown' || kind === 'text';
    preview.contentEditable = markdownTools ? 'true' : 'false'; // see "Editing in the preview"
    preview.spellcheck = false;
    caseMode = markdownTools ? 'markdown' : 'literal';
    // A single image has nothing to scroll in step with, and an image or code can't be pasted as text.
    syncToggle.disabled = kind === 'code' || kind === 'svg' || kind === 'mermaid';
    copyBtn.disabled = kind === 'code' || kind === 'svg';
    clearTimeout(copyResetTimer);
    copyBtn.textContent = 'Copy';
    copyBtn.classList.remove('is-done');
    invalidateScrollMap();
  }

  // Re-rendering an iframe reloads it, so HTML is debounced and keeps its scroll position.
  let htmlTimer = 0;
  function scheduleHtmlRender(source) {
    clearTimeout(htmlTimer);
    const fresh = htmlFresh;
    htmlFresh = false;
    htmlTimer = setTimeout(() => renderHtml(source, fresh), fresh ? 0 : 250);
  }

  function folderUrl(filePath) {
    const dir = filePath.split(/[\\/]/).slice(0, -1);
    return `file://${dir.map(encodeURIComponent).join('/')}/`;
  }

  /** Adds <base> so relative links, stylesheets and images resolve next to the file. */
  function withBase(source, filePath) {
    if (!filePath) return source;
    const base = `<base href="${folderUrl(filePath).replace(/"/g, '&quot;')}">`;
    const head = source.match(/<head(\s[^>]*)?>/i);
    if (head) return source.slice(0, head.index + head[0].length) + base + source.slice(head.index + head[0].length);
    const doctype = source.match(/^\s*<!doctype[^>]*>/i);
    if (doctype) return doctype[0] + base + source.slice(doctype[0].length);
    return base + source;
  }

  function renderHtml(source, fresh) {
    if (kind !== 'html') return;
    const scroller = previewScroller();
    const keepY = scroller && !fresh ? scroller.scrollTop : 0;
    previewFrame.onload = () => {
      const frameDoc = previewFrame.contentDocument;
      const frameScroller = frameDoc?.scrollingElement;
      if (!frameDoc || !frameScroller) return;
      frameScroller.scrollTop = keepY;
      frameDoc.addEventListener('scroll', () => {
        if (echoTarget !== frameScroller) syncScroll(frameScroller);
      });
      // Links: web links open in the browser, #anchors scroll within the page, others do nothing.
      frameDoc.addEventListener('click', (e) => {
        const a = e.target.closest?.('a[href]');
        if (!a) return;
        e.preventDefault();
        const href = a.getAttribute('href');
        if (href.startsWith('#')) frameDoc.getElementById(decodeURIComponent(href.slice(1)))?.scrollIntoView();
        else if (/^https?:/i.test(a.href)) window.open(a.href);
      });
      invalidateScrollMap();
      if (syncEnabled) syncScroll(editor);
    };
    previewFrame.srcdoc = withBase(source, doc.filePath);
  }

  // ---------- Synchronized scrolling ----------
  const SYNC_KEY = 'markdown-helper:sync-scroll';
  const syncToggle = document.getElementById('sync-toggle');
  let syncEnabled = true;
  try { syncEnabled = localStorage.getItem(SYNC_KEY) !== 'off'; } catch { /* default on */ }

  // Hidden twin of the editor, used to measure where each source line sits (soft wraps included).
  const mirror = document.createElement('div');
  mirror.className = 'editor-mirror';
  mirror.setAttribute('aria-hidden', 'true');
  editor.parentElement.appendChild(mirror);

  let scrollMap = null; // built lazily, thrown away whenever text or layout changes
  function invalidateScrollMap() { scrollMap = null; }

  function measureLineTops() {
    mirror.style.width = `${editor.clientWidth}px`;
    const lines = editor.value.split('\n');
    mirror.replaceChildren(...lines.map((line) => {
      const div = document.createElement('div');
      div.textContent = line || '​'; // keep empty lines one line tall
      return div;
    }));
    const tops = Array.from(mirror.children, (div) => div.offsetTop);
    mirror.replaceChildren();
    return tops;
  }

  function getScrollMap() {
    if (scrollMap) return scrollMap;
    const scroller = previewScroller();
    const pairs = [];
    // Markdown blocks and table rows know their source line (data-line); anything else (an HTML
    // page, JSON) just scrolls proportionally.
    if (scroller === preview) {
      const anchors = preview.querySelectorAll('[data-line]');
      if (anchors.length) {
        const lineTops = measureLineTops();
        const origin = preview.getBoundingClientRect().top - preview.scrollTop;
        for (const node of anchors) {
          const top = lineTops[Number(node.dataset.line)];
          if (top !== undefined) pairs.push([top, node.getBoundingClientRect().top - origin]);
        }
      }
    }
    scrollMap = createScrollMap(
      pairs,
      editor.scrollHeight - editor.clientHeight,
      scroller.scrollHeight - scroller.clientHeight,
    );
    return scrollMap;
  }

  // Setting one pane's scrollTop fires a scroll event on it; ignore that echo briefly.
  let echoTarget = null;
  let echoTimer = 0;
  function syncScroll(source) {
    const scroller = previewScroller();
    if (!syncEnabled || !scroller) return;
    const target = source === editor ? scroller : editor;
    const y = interpolate(getScrollMap(), source.scrollTop, source === editor ? 0 : 1);
    if (Math.abs(target.scrollTop - y) < 1) return;
    echoTarget = target;
    clearTimeout(echoTimer);
    echoTimer = setTimeout(() => { echoTarget = null; }, 100);
    target.scrollTop = y;
  }
  editor.addEventListener('scroll', () => { if (echoTarget !== editor) syncScroll(editor); });
  preview.addEventListener('scroll', () => { if (echoTarget !== preview) syncScroll(preview); });

  // Layout changes (window resize, images finishing loading) move things around.
  new ResizeObserver(invalidateScrollMap).observe(editor);
  new ResizeObserver(invalidateScrollMap).observe(preview);
  new ResizeObserver(invalidateScrollMap).observe(document.getElementById('preview-frame'));
  preview.addEventListener('load', invalidateScrollMap, true);

  function applySync(enabled, persist) {
    syncEnabled = enabled;
    syncToggle.setAttribute('aria-checked', String(enabled));
    if (persist) {
      try { localStorage.setItem(SYNC_KEY, enabled ? 'on' : 'off'); } catch { /* ignore */ }
    }
    if (enabled) syncScroll(editor);
  }
  applySync(syncEnabled, false);
  syncToggle.addEventListener('click', () => applySync(!syncEnabled, true));

  // ---------- Resizable panes ----------
  const SPLIT_KEY = 'markdown-helper:split';
  const DEFAULT_SPLIT = 0.5;
  const workspace = document.querySelector('.panes'); // editor + divider + preview (not the sidebar)
  const divider = document.getElementById('divider');
  const paneMinWidth = () =>
    parseFloat(getComputedStyle(editor.parentElement).minWidth) || 0;

  let split = DEFAULT_SPLIT;
  try {
    const saved = parseFloat(localStorage.getItem(SPLIT_KEY));
    if (saved > 0 && saved < 1) split = saved;
  } catch { /* default */ }

  /** Editor share of the workspace, clamped so both panes keep their minimum width. */
  function clampSplit(ratio) {
    const total = workspace.clientWidth - divider.offsetWidth;
    if (total <= 0) return ratio;
    const min = Math.min(0.5, paneMinWidth() / total);
    return Math.min(1 - min, Math.max(min, ratio));
  }

  // `split` is what the user chose; the applied value may be clamped tighter in a narrow window.
  function applySplit(ratio, persist) {
    const applied = clampSplit(ratio);
    split = ratio === split ? split : applied;
    workspace.style.setProperty('--split', `${(applied * 100).toFixed(3)}%`);
    divider.setAttribute('aria-valuenow', String(Math.round(applied * 100)));
    if (persist) {
      try { localStorage.setItem(SPLIT_KEY, String(split)); } catch { /* ignore */ }
    }
  }
  applySplit(split, false);

  divider.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    divider.setPointerCapture(e.pointerId);
    document.body.classList.add('is-resizing');
    const rect = workspace.getBoundingClientRect();
    // Keep the grab point under the cursor instead of snapping the divider to it.
    const grabOffset = e.clientX - divider.getBoundingClientRect().left;
    let frame = 0;
    let lastX = e.clientX;
    const onMove = (ev) => {
      lastX = ev.clientX;
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const total = rect.width - divider.offsetWidth;
        applySplit((lastX - grabOffset - rect.left) / total, false);
      });
    };
    const onUp = () => {
      cancelAnimationFrame(frame);
      divider.removeEventListener('pointermove', onMove);
      divider.removeEventListener('pointerup', onUp);
      divider.removeEventListener('pointercancel', onUp);
      document.body.classList.remove('is-resizing');
      applySplit((lastX - grabOffset - rect.left) / (rect.width - divider.offsetWidth), true);
      // Text reflowed in both panes; line the preview back up with the editor.
      syncScroll(editor);
    };
    divider.addEventListener('pointermove', onMove);
    divider.addEventListener('pointerup', onUp);
    divider.addEventListener('pointercancel', onUp);
  });

  divider.addEventListener('dblclick', () => {
    applySplit(DEFAULT_SPLIT, true);
    syncScroll(editor);
  });

  divider.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 0.1 : 0.02;
    const current = clampSplit(split);
    let next;
    if (e.key === 'ArrowLeft') next = current - step;
    else if (e.key === 'ArrowRight') next = current + step;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = 1;
    else if (e.key === 'Enter') next = DEFAULT_SPLIT;
    else return;
    e.preventDefault();
    applySplit(next, true);
    syncScroll(editor);
  });

  // The saved ratio is kept as the window resizes; only re-clamp to the minimum widths.
  window.addEventListener('resize', () => applySplit(split, false));

  // ---------- View mode: Markdown only / both panes / Preview only ----------
  // The buttons in the header and View ▸ (⌘1 / ⌘2 / ⌘3). data-view on .panes hides the other pane
  // and the divider (styles.css); the choice is remembered. Both panes keep working while hidden
  // (the preview still renders, so switching back is instant and Copy works from either mode).
  const VIEW_KEY = 'markdown-helper:view';
  const VIEW_MODES = ['editor', 'split', 'preview'];
  const viewButtons = [...document.querySelectorAll('#view-switch .view-btn')];
  let viewMode = 'split';

  function applyView(mode, persist) {
    viewMode = VIEW_MODES.includes(mode) ? mode : 'split';
    workspace.dataset.view = viewMode;
    for (const btn of viewButtons) btn.setAttribute('aria-pressed', String(btn.dataset.view === viewMode));
    if (persist) {
      try { localStorage.setItem(VIEW_KEY, viewMode); } catch { /* ignore */ }
    }
    // Keep the keyboard in a pane that's still visible.
    if (viewMode === 'preview' && document.activeElement === editor) preview.focus();
    if (viewMode === 'editor' && preview.contains(document.activeElement)) editor.focus();
    invalidateScrollMap();
    if (viewMode === 'split') {
      applySplit(split, false);
      syncScroll(editor);
    }
  }

  for (const btn of viewButtons) {
    btn.addEventListener('mousedown', (e) => e.preventDefault()); // don't take focus from the text
    btn.addEventListener('click', () => applyView(btn.dataset.view, true));
  }
  try { applyView(localStorage.getItem(VIEW_KEY) || 'split', false); } catch { applyView('split', false); }

  // ---------- Copy formatted ----------
  const copyBtn = document.getElementById('btn-copy');
  let copyResetTimer = 0;
  async function copyFormatted() {
    if (kind === 'code' || kind === 'svg') return;
    let source = kind === 'html' ? previewFrame.contentDocument?.body : preview;
    if (kind === 'json') {
      // Copy the JSON itself (pretty-printed when valid) as a code block, not the tree widget.
      const checked = window.DataPreview.checkJson(editor.value);
      const pre = make('pre');
      pre.append(make('code', '', checked.ok ? checked.pretty : editor.value));
      source = make('div');
      source.append(pre);
    }
    if (!source) return;
    if (source === preview) await prepareDiagramsForCopy();
    const { html, text } = window.ExportHtml.buildExport(source);
    let ok = false;
    try { ok = await bridge.copyRich(html, text); } catch (err) { console.error(err); }
    copyBtn.textContent = ok ? 'Copied ✓' : 'Copy failed';
    copyBtn.classList.toggle('is-done', ok);
    clearTimeout(copyResetTimer);
    copyResetTimer = setTimeout(() => {
      copyBtn.textContent = 'Copy';
      copyBtn.classList.remove('is-done');
    }, 1600);
  }
  copyBtn.addEventListener('click', copyFormatted);

  // Tab indents instead of moving focus: a real tab where the format needs one (Makefile, Go, TSV)
  // or the file is already tab-indented, otherwise two spaces. Set per document (makeTab()).
  // Tab / Shift+Tab on a Markdown list item nest it / bring it up a level, and with several lines
  // selected indent / outdent them all. Enter continues a Markdown list or quote; on an empty
  // item it ends the list (tools.js continueList / indentLines). Shift+Enter: a plain newline.
  let indentUnit = '  ';
  editor.addEventListener('keydown', (e) => {
    if (e.isComposing) return; // (an input method is composing text)
    const plainKey = !e.metaKey && !e.ctrlKey && !e.altKey;
    if (e.key === 'Tab' && plainKey) {
      e.preventDefault();
      const r = T.indentLines(editor.value, editor.selectionStart, editor.selectionEnd, indentUnit,
        e.shiftKey, { lists: markdownTools });
      if (r) applyEdit(r);
      else if (!e.shiftKey) document.execCommand('insertText', false, indentUnit);
      return;
    }
    if (e.key === 'Enter' && plainKey && !e.shiftKey && markdownTools) {
      const r = T.continueList(editor.value, editor.selectionStart, editor.selectionEnd);
      if (r) {
        e.preventDefault();
        applyEdit(r);
      }
      return;
    }
    // Same shortcuts as the preview (Markdown & text only): bold, italic, strikethrough, code.
    const shortcut = EDITOR_SHORTCUTS[(e.shiftKey ? 'shift+' : '') + e.key.toLowerCase()];
    if (e.metaKey && !e.ctrlKey && !e.altKey && shortcut && markdownTools) {
      e.preventDefault();
      runFormatCommand(shortcut);
    }
  });
  const EDITOR_SHORTCUTS = { b: 'bold', i: 'italic', e: 'code', 'shift+x': 'strike' };

  // ---------- Theme ----------
  const THEME_KEY = 'markdown-helper:theme';
  function readSavedTheme() {
    try { return localStorage.getItem(THEME_KEY); } catch { return null; }
  }
  function applyTheme(mode, persist) {
    const dark = mode === 'dark';
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    if (preview.querySelector('.mermaid-diagram')) scheduleRender(); // redraw in the new theme
    refreshZoomTheme();
    themeToggle.setAttribute('aria-checked', String(dark));
    if (bridge.setTheme) bridge.setTheme(dark ? 'dark' : 'light');
    if (persist) {
      try { localStorage.setItem(THEME_KEY, dark ? 'dark' : 'light'); } catch { /* ignore */ }
    }
  }
  const initialTheme = readSavedTheme()
    || (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  applyTheme(initialTheme, false);
  themeToggle.addEventListener('click', () => {
    applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark', true);
  });

  // ---------- Tools ----------
  const {
    quickScrub, formatTables, changeCase, cleanUpText, toTable,
  } = window.MarkdownTools;

  // Replace text through execCommand, like typing: the textarea keeps its scroll position and
  // fires a normal input event (which records the undo step, see "Undo / redo"). Only the span
  // that actually differs is replaced, so the cursor and scroll position stay put.
  function replaceRange(start, end, text) {
    const original = editor.value.slice(start, end);
    if (original === text) return;
    let prefix = 0;
    const maxPrefix = Math.min(original.length, text.length);
    while (prefix < maxPrefix && original[prefix] === text[prefix]) prefix += 1;
    let suffix = 0;
    const maxSuffix = maxPrefix - prefix;
    while (suffix < maxSuffix
      && original[original.length - 1 - suffix] === text[text.length - 1 - suffix]) suffix += 1;

    editor.focus();
    editor.setSelectionRange(start + prefix, end - suffix);
    const insert = text.slice(prefix, text.length - suffix);
    toolEdit = true;
    history.breakGroup();
    try {
      if (insert) document.execCommand('insertText', false, insert);
      else document.execCommand('delete');
    } finally {
      toolEdit = false;
    }
  }

  /**
   * Runs a text transform on the selection, or on the whole document when nothing is selected.
   * With `wholeLines`, a selection is widened to full lines first (needed for line-based tools).
   * With `block`, no selection means the paragraph around the cursor (lines up to the nearest
   * blank lines) instead of the whole document.
   * The transform gets `{ wholeDocument }` as its second argument.
   */
  function applyTool(transform, { wholeLines = false, block = false, selectionOnly = false } = {}) {
    const { value } = editor;
    let { selectionStart: s, selectionEnd: e } = editor;
    if (s === e && selectionOnly) return; // e.g. Quick Scrub: never the whole document
    if (s === e && block) {
      const lines = value.split('\n');
      let row = value.slice(0, s).split('\n').length - 1;
      if (!lines[row].trim()) return; // cursor on a blank line: nothing to convert
      let first = row;
      while (first > 0 && lines[first - 1].trim()) first -= 1;
      while (row < lines.length - 1 && lines[row + 1].trim()) row += 1;
      s = lines.slice(0, first).join('\n').length + (first ? 1 : 0);
      e = s + lines.slice(first, row + 1).join('\n').length;
    }
    if (s === e) {
      replaceRange(0, value.length, transform(value, { wholeDocument: true }));
    } else {
      if (wholeLines) {
        s = value.lastIndexOf('\n', s - 1) + 1;
        const lineEnd = value.indexOf('\n', e > s && value[e - 1] === '\n' ? e - 1 : e);
        e = lineEnd === -1 ? value.length : lineEnd;
      }
      const out = transform(value.slice(s, e), { wholeDocument: false });
      replaceRange(s, e, out);
      editor.setSelectionRange(s, s + out.length);
    }
    scheduleRender();
  }

  // Case changes: Markdown-aware for Markdown & text (code, URLs, tags untouched), every word
  // for everything else.
  const caseTool = (mode) => (text, opts) => changeCase(text, mode, { ...opts, markdown: caseMode !== 'literal' });

  /** Applies a { text, start, end } result from tools.js to the editor (one undo step). */
  function applyEdit(result) {
    if (!result) return;
    replaceRange(0, editor.value.length, result.text);
    editor.setSelectionRange(result.start, result.end);
    scheduleRender();
  }
  const T = window.MarkdownTools;
  const inlineCommand = (style) => () => markdownTools
    && applyEdit(T.toggleInline(editor.value, editor.selectionStart, editor.selectionEnd, style));
  const blockCommand = (type) => () => markdownTools
    && applyEdit(T.setBlockType(editor.value, editor.selectionStart, editor.selectionEnd, type));
  const tableCommandAt = (command) => () => markdownTools
    && applyEdit(T.tableEdit(editor.value, editor.selectionStart, command));

  /** What the Markdown pane's menu shows as checked (see formatMenuTemplate in main.js). */
  function editorFormatState() {
    if (!markdownTools) return { markdownTools, dataTable: isDataTable() };
    const { value, selectionStart: s, selectionEnd: e } = editor;
    const block = T.blockTypeAt(value, s);
    const table = block === 'table' ? T.tableAt(value, s) : null;
    return {
      markdownTools,
      hasSelection: s !== e,
      ...T.inlineStylesAt(value, s, e),
      block,
      codeLanguage: block === 'pre' ? T.codeLanguageAt(value, s) : null,
      table: table && { align: table.align, header: table.header },
    };
  }

  const FORMAT_COMMANDS = {
    bold: inlineCommand('bold'),
    italic: inlineCommand('italic'),
    strike: inlineCommand('strike'),
    code: inlineCommand('code'),
    ...Object.fromEntries(['p', 'h1', 'h2', 'h3', 'ul', 'ol', 'blockquote', 'pre'].map((t) => [t, blockCommand(t)])),
    'table-insert': () => markdownTools && openTablePicker((columns, rows) => runFormatCommand(null,
      () => applyEdit(T.insertTable(editor.value, editor.selectionStart, columns, rows)))),
    'table-copy-csv': () => markdownTools && exportMarkdownTableCsv(T.markdownTableToCsv(editor.value, editor.selectionStart), false),
    'table-save-csv': () => markdownTools && exportMarkdownTableCsv(T.markdownTableToCsv(editor.value, editor.selectionStart), true),
    'copy-markdown': () => isDataTable() && copyAsMarkdown(),
    'save-markdown': () => isDataTable() && saveAsMarkdown(),
    ...Object.fromEntries(['table-row-above', 'table-row-below', 'table-col-left', 'table-col-right',
      'table-delete-row', 'table-delete-col', 'table-delete', 'table-align-left', 'table-align-center',
      'table-align-right'].map((c) => [c, tableCommandAt(c)])),
    'clean-up': () => markdownTools && applyTool(cleanUpText),
    'quick-scrub': () => markdownTools && applyTool(quickScrub, { selectionOnly: true }),
    'format-tables': () => markdownTools && applyTool(formatTables, { wholeLines: true }),
    'convert-table': () => markdownTools && applyTool(toTable, { wholeLines: true, block: true }),
    'convert-aligned-table': () => markdownTools && applyTool(T.alignedToTable, { wholeLines: true, block: true }),
    uppercase: () => applyTool(caseTool('upper')),
    lowercase: () => applyTool(caseTool('lower')),
    'title-case': () => applyTool(caseTool('title')),
    'sentence-case': () => applyTool(caseTool('sentence')),
  };
  /** Runs a menu / shortcut command; what it changed lights up briefly, as in the preview. */
  /** Code Block ▸ a language ('pre-lang:css'; 'pre-lang:' = none): new block, or relabels this one. */
  const codeBlockCommand = (language) => () => markdownTools
    && applyEdit(T.setBlockType(editor.value, editor.selectionStart, editor.selectionEnd, 'pre', { language }));

  function runFormatCommand(command, run = FORMAT_COMMANDS[command]
    ?? (command?.startsWith('pre-lang:') ? codeBlockCommand(command.slice(9)) : undefined)) {
    const before = editor.value;
    const at = editor.selectionStart;
    run?.();
    if (editor.value !== before) flashEditorRanges(window.TextDiff.changedRanges(before, editor.value), at);
  }

  // The Edit button (#btn-format) opens a native menu just below itself; right-clicking in the
  // editor opens the same menu (plus Cut / Copy / Paste). Picks come back as 'format' commands.
  // The editor keeps focus the whole time: a textarea that loses focus stops painting its
  // selection, and the user needs to see what the format will apply to.
  const formatBtn = document.getElementById('btn-format');
  formatBtn.addEventListener('mousedown', (e) => e.preventDefault()); // don't take focus on click
  formatBtn.addEventListener('click', () => {
    editor.focus(); // also when opened from the keyboard (Tab + Space); keeps the selection as-is
    const r = formatBtn.getBoundingClientRect();
    formatBtn.setAttribute('aria-expanded', 'true');
    menuAnchor = { x: r.left, y: r.bottom + 4 };
    bridge.showFormatMenu?.({ ...menuAnchor, ...editorFormatState() })
      .finally(() => formatBtn.setAttribute('aria-expanded', 'false'));
  });
  editor.addEventListener('contextmenu', (e) => {
    if (!bridge.showFormatMenu) return;
    e.preventDefault();
    menuAnchor = { x: e.clientX, y: e.clientY };
    bridge.showFormatMenu({ ...menuAnchor, context: true, ...editorFormatState() });
  });

  // ---------- Table size picker (Edit ▸ Table ▸ Insert Table…) ----------
  // A grid of cells: hover (or arrow keys) to pick columns × rows, click (or Enter) to insert;
  // Escape, a click elsewhere or leaving the window closes it. The first grid row is the header
  // row, so "3 × 4" is a header and three rows. The grid grows as the pointer nears its edge.
  // It opens where the menu was (native menus can't hold a grid). The focus stays in the pane the
  // table goes into, so the caret or selection there is kept: keys are caught on the window.
  const tablePicker = document.getElementById('table-picker');
  const pickerGrid = tablePicker.querySelector('.table-picker-grid');
  const pickerSize = tablePicker.querySelector('.table-picker-size');
  const PICKER_MIN = { columns: 8, rows: 8 };
  const PICKER_MAX = { columns: 12, rows: 16 };
  // armed: the pointer has moved since the picker opened. It opens where the menu was, i.e. under
  // the pointer, and a pointer that's just resting there must not pick a size yet.
  const picker = { onPick: null, columns: 0, rows: 0, armed: false, from: null };
  let menuAnchor = null; // where the last Edit / right-click menu opened

  function paintPicker() {
    const shownColumns = Math.min(PICKER_MAX.columns, Math.max(PICKER_MIN.columns, picker.columns + 1));
    const shownRows = Math.min(PICKER_MAX.rows, Math.max(PICKER_MIN.rows, picker.rows + 1));
    if (pickerGrid.childElementCount !== shownColumns * shownRows) {
      pickerGrid.style.setProperty('--cols', shownColumns);
      const cells = [];
      for (let r = 1; r <= shownRows; r += 1) {
        for (let c = 1; c <= shownColumns; c += 1) {
          const cell = make('div', `table-picker-cell${r === 1 ? ' is-header' : ''}`);
          cell.dataset.c = c;
          cell.dataset.r = r;
          cells.push(cell);
        }
      }
      pickerGrid.replaceChildren(...cells);
    }
    for (const cell of pickerGrid.children) {
      cell.classList.toggle('is-on', Number(cell.dataset.c) <= picker.columns && Number(cell.dataset.r) <= picker.rows);
    }
    if (!picker.columns) {
      pickerSize.textContent = 'Point to a size';
      return;
    }
    const body = picker.rows - 1;
    pickerSize.replaceChildren(
      `${picker.columns} × ${picker.rows}`,
      make('span', 'table-picker-note', body ? `  header + ${body} row${body === 1 ? '' : 's'}` : '  header only'),
    );
  }

  function setPickerSize(columns, rows) {
    picker.columns = Math.max(1, Math.min(PICKER_MAX.columns, columns));
    picker.rows = Math.max(1, Math.min(PICKER_MAX.rows, rows));
    paintPicker();
  }

  /** Opens the picker at the last menu's spot; onPick(columns, bodyRows) inserts the table. */
  function openTablePicker(onPick) {
    picker.onPick = onPick;
    picker.columns = 0;
    picker.rows = 0;
    picker.armed = false;
    picker.from = null;
    paintPicker();
    tablePicker.hidden = false;
    const { x, y } = menuAnchor || { x: window.innerWidth / 2, y: window.innerHeight / 3 };
    const box = tablePicker.getBoundingClientRect();
    tablePicker.style.left = `${Math.max(8, Math.min(x, window.innerWidth - box.width - 8))}px`;
    tablePicker.style.top = `${Math.max(8, Math.min(y, window.innerHeight - box.height - 8))}px`;
  }

  function closeTablePicker() {
    tablePicker.hidden = true;
    picker.onPick = null;
  }

  function pickTable() {
    const { onPick, columns, rows } = picker;
    closeTablePicker();
    if (onPick && columns) onPick(columns, rows - 1);
  }

  tablePicker.addEventListener('mousedown', (e) => e.preventDefault()); // keep the focus in the pane
  pickerGrid.addEventListener('mousemove', (e) => {
    if (!picker.armed) {
      const at = `${e.clientX},${e.clientY}`;
      if (picker.from === null) picker.from = at; // first event: the pointer may be resting here
      if (at === picker.from) return;
      picker.armed = true;
    }
    const cell = e.target.closest('.table-picker-cell');
    if (cell) setPickerSize(Number(cell.dataset.c), Number(cell.dataset.r));
  });
  pickerGrid.addEventListener('click', (e) => {
    const cell = e.target.closest('.table-picker-cell');
    if (!cell) return;
    setPickerSize(Number(cell.dataset.c), Number(cell.dataset.r)); // (also a click without a move first)
    pickTable();
  });
  window.addEventListener('keydown', (e) => {
    if (tablePicker.hidden) return;
    const moves = { ArrowRight: [1, 0], ArrowLeft: [-1, 0], ArrowDown: [0, 1], ArrowUp: [0, -1] };
    if (e.key === 'Escape') closeTablePicker();
    else if (e.key === 'Enter') pickTable();
    else if (moves[e.key]) {
      const [dc, dr] = moves[e.key];
      if (!picker.columns) setPickerSize(3, 3); // the arrow keys start from a 3 × 3 table
      else setPickerSize(picker.columns + dc, picker.rows + dr);
    } else return;
    e.preventDefault();
    e.stopPropagation();
  }, true);
  document.addEventListener('mousedown', (e) => { if (!tablePicker.hidden && !tablePicker.contains(e.target)) closeTablePicker(); }, true);
  window.addEventListener('blur', closeTablePicker);
  window.addEventListener('resize', closeTablePicker);

  // ---------- Editing a CSV / TSV table in the preview, and CSV ↔ Markdown ----------
  // Each cell is its own plain-text editable field (renderTable). Typing rewrites just that row of
  // the source (DataPreview.editDelimited keeps the other fields exactly as written); row and
  // column commands (right-click) rewrite the table and redraw it. Enter moves down, Tab / Shift+Tab
  // move across (Tab in the last cell adds a row).
  const isDataTable = () => kind === 'csv' || kind === 'tsv';
  const delimiterOf = () => (kind === 'tsv' ? '\t' : ',');
  let dataMenuCell = null; // the cell the CSV right-click menu was opened on

  /** Replaces the whole source with `text` from a preview action: one undo step, marked Edited. */
  function setSourceFromPreview(text, group = null) {
    writeEditorQuietly(text);
    history.record(editor.value, editorSelection(), group);
    previewEdited = true;
    updateDirty();
  }

  function csvCellEdited(target, inputType) {
    const cell = target.closest?.('td, th');
    const tr = cell?.parentElement;
    if (!cell || tr?.dataset.row === undefined) return;
    const text = window.DataPreview.editDelimited(editor.value, delimiterOf(), {
      type: 'set', row: Number(tr.dataset.row), col: cell.cellIndex, value: cell.textContent,
    });
    setSourceFromPreview(text, inputGroup('preview', inputType));
  }

  function focusDataCell(row, col, atEnd = true) {
    const tr = preview.querySelector(`.data-table tr[data-row="${row}"]`);
    const cell = tr?.cells[Math.min(col, tr.cells.length - 1)];
    if (cell) putCaretIn(cell, atEnd);
  }

  const DATA_OPS = {
    'table-row-above': (r) => ({ op: { type: 'insert-row', at: r }, focus: [r, null] }),
    'table-row-below': (r) => ({ op: { type: 'insert-row', at: r + 1 }, focus: [r + 1, null] }),
    'table-col-left': (r, c) => ({ op: { type: 'insert-col', at: c }, focus: [r, c] }),
    'table-col-right': (r, c) => ({ op: { type: 'insert-col', at: c + 1 }, focus: [r, c + 1] }),
    'table-delete-row': (r) => ({ op: { type: 'delete-row', row: r }, focus: [Math.max(0, r - 1), null] }),
    'table-delete-col': (r, c) => ({ op: { type: 'delete-col', col: c }, focus: [r, Math.max(0, c - 1)] }),
  };

  function dataTableCommand(command) {
    if (command === 'copy-markdown') return copyAsMarkdown();
    if (command === 'save-markdown') return saveAsMarkdown();
    const cell = dataMenuCell?.isConnected ? dataMenuCell : selectionElement()?.closest('td, th');
    const planOp = DATA_OPS[command];
    if (!planOp) return undefined;
    const r = cell ? Number(cell.parentElement.dataset.row) : 0;
    const c = cell ? cell.cellIndex : 0;
    const { op, focus } = planOp(r, c);
    setSourceFromPreview(window.DataPreview.editDelimited(editor.value, delimiterOf(), op));
    render();
    focusDataCell(focus[0], focus[1] ?? c);
    return undefined;
  }

  preview.addEventListener('keydown', (e) => {
    if (!isDataTable() || e.metaKey || e.ctrlKey || e.altKey) return;
    const cell = e.target.closest?.('td, th');
    if (!cell) return;
    const row = Number(cell.parentElement.dataset.row);
    if (e.key === 'Enter') { // down a row (a CSV cell can't hold a line break here)
      e.preventDefault();
      focusDataCell(e.shiftKey ? Math.max(0, row - 1) : row + 1, cell.cellIndex);
    } else if (e.key === 'Tab') {
      e.preventDefault();
      const cells = [...preview.querySelectorAll('.data-table th, .data-table td')];
      const next = cells[cells.indexOf(cell) + (e.shiftKey ? -1 : 1)];
      if (next) putCaretIn(next);
      else if (!e.shiftKey) { dataMenuCell = cell; dataTableCommand('table-row-below'); focusDataCell(row + 1, 0); }
    }
  });

  // Small confirmations ("Copied …", "Saved …") in the preview header, where the stats are.
  let statusTimer = 0;
  let statusRestore = null;
  function noteStatus(message) {
    if (statusRestore === null) statusRestore = stats.textContent;
    stats.textContent = message;
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => { stats.textContent = statusRestore; statusRestore = null; }, 2500);
  }

  const exportDir = () => (doc.filePath ? parentDir(doc.filePath) : folder?.path) || undefined;
  const baseStem = (fallback) => (doc.filePath ? baseName(doc.filePath).replace(/\.[^.]+$/, '') : fallback);

  async function copyAsMarkdown() {
    const md = T.delimitedToMarkdown(editor.value, delimiterOf());
    if (!md) return;
    await bridge.copyText(md);
    noteStatus('Copied as a Markdown table ✓');
  }

  async function saveAsMarkdown() {
    const md = T.delimitedToMarkdown(editor.value, delimiterOf());
    if (!md) return;
    try {
      const saved = await bridge.exportFile(`${md}\n`, { defaultName: `${baseStem('Table')}.md`, defaultDir: exportDir(), kind: 'markdown' });
      if (saved) noteStatus(`Saved ${baseName(saved)} ✓`);
    } catch (err) { reportError('save the Markdown file', err); }
  }

  /** CSV text of a rendered table (cell text as shown, so no Markdown markup). */
  function tableElementToCsv(table) {
    const field = (cell) => window.DataPreview.formatField(cell.innerText.replace(/\n$/, ''), ',');
    return `${[...table.rows].map((tr) => [...tr.cells].map(field).join(',')).join('\n')}\n`;
  }

  async function exportMarkdownTableCsv(csv, save) {
    if (!csv) return;
    if (!save) {
      await bridge.copyText(csv);
      noteStatus('Copied the table as CSV ✓');
      return;
    }
    try {
      const saved = await bridge.exportFile(csv, { defaultName: `${baseStem('table')}-table.csv`, defaultDir: exportDir(), kind: 'csv' });
      if (saved) noteStatus(`Saved ${baseName(saved)} ✓`);
    } catch (err) { reportError('save the CSV file', err); }
  }

  // ---------- Find & Replace (Cmd+F, Option+Cmd+F, Cmd+G / Shift+Cmd+G; Edit ▸ Find) ----------
  // Searches the Markdown text (find.js). Matches are painted on an overlay laid out like the
  // editor (.editor-find, same styles as .editor-mirror): a textarea doesn't show its selection
  // while the find field has focus. The current match is also the editor's selection, so Escape
  // leaves it selected. Replacements go through replaceRange (Replace All is one undo step).
  const findBar = document.getElementById('find-bar');
  const findInput = document.getElementById('find-input');
  const findCount = document.getElementById('find-count');
  const findCaseBtn = document.getElementById('find-case');
  const findWordBtn = document.getElementById('find-word');
  const replaceRow = document.getElementById('replace-row');
  const replaceInput = document.getElementById('replace-input');
  const replaceToggle = document.getElementById('find-toggle-replace');
  const findLayer = make('div', 'editor-find');
  findLayer.setAttribute('aria-hidden', 'true');
  findLayer.hidden = true;
  editor.parentElement.append(findLayer);
  const findState = { matches: [], current: -1, origin: 0, note: '', noteFor: null };
  const findOpen = () => !findBar.hidden;

  function paintFind() {
    const { matches, current } = findState;
    if (!findOpen() || !matches.length) {
      findLayer.hidden = true;
      findLayer.replaceChildren();
      return;
    }
    const text = editor.value;
    const parts = [];
    let at = 0;
    matches.forEach(([start, end], i) => {
      const mark = document.createElement('mark');
      if (i === current) mark.className = 'is-current';
      mark.textContent = text.slice(start, end);
      parts.push(text.slice(at, start), mark);
      at = end;
    });
    parts.push(`${text.slice(at)}\n`);
    findLayer.replaceChildren(...parts);
    Object.assign(findLayer.style, {
      top: `${editor.offsetTop}px`,
      left: `${editor.offsetLeft}px`,
      width: `${editor.clientWidth}px`,
      height: `${editor.clientHeight}px`,
    });
    findLayer.hidden = false;
    findLayer.scrollTop = editor.scrollTop;
  }

  function showFindCount() {
    const n = findState.matches.length;
    findCount.classList.toggle('is-none', !!findInput.value && !n && !findState.note);
    if (findState.note) findCount.textContent = findState.note;
    else if (!findInput.value) findCount.textContent = '';
    else if (!n) findCount.textContent = 'No results';
    else findCount.textContent = `${findState.current + 1} of ${n}${n >= window.Find.MAX_MATCHES ? '+' : ''}`;
  }

  /** Searches again; the current match is the first one at or after `from`. */
  function runFind(from = editor.selectionStart) {
    if (editor.value !== findState.noteFor) findState.note = ''; // "Replaced 3": until the text changes
    findState.matches = window.Find.findMatches(editor.value, findInput.value, {
      matchCase: findCaseBtn.getAttribute('aria-pressed') === 'true',
      wholeWord: findWordBtn.getAttribute('aria-pressed') === 'true',
    });
    findState.current = window.Find.matchAfter(findState.matches, from);
    paintFind();
    showFindCount();
  }

  /** Makes match i current: selects it in the editor and scrolls it into view. */
  function goToMatch(i) {
    findState.current = i;
    findState.note = '';
    if (i < 0) { paintFind(); showFindCount(); return; }
    const [start, end] = findState.matches[i];
    editor.setSelectionRange(start, end);
    paintFind();
    showFindCount();
    const mark = findLayer.querySelector('mark.is-current');
    if (mark && (mark.offsetTop < editor.scrollTop || mark.offsetTop + mark.offsetHeight > editor.scrollTop + editor.clientHeight)) {
      editor.scrollTop = Math.max(0, mark.offsetTop - editor.clientHeight / 3); // the preview follows (sync scroll)
      findLayer.scrollTop = editor.scrollTop;
    }
  }

  function setReplaceShown(shown) {
    replaceRow.hidden = !shown;
    replaceToggle.setAttribute('aria-expanded', String(shown));
    replaceToggle.title = shown ? 'Hide Replace' : 'Show Replace (⌥⌘F)';
  }

  function openFind(withReplace) {
    if (viewMode === 'preview') applyView('split', true); // the find bar is in the Markdown pane
    // Start from the selected text (in either pane), if it's on one line.
    const selected = preview.contains(document.activeElement)
      ? String(getSelection())
      : editor.value.slice(editor.selectionStart, editor.selectionEnd);
    if (selected && !selected.includes('\n') && selected.length < 200) findInput.value = selected;
    findBar.hidden = false;
    if (withReplace) setReplaceShown(true);
    findState.origin = editor.selectionStart;
    findState.note = '';
    runFind(findState.origin);
    if (findState.current >= 0) goToMatch(findState.current);
    const field = withReplace && findInput.value ? replaceInput : findInput;
    field.focus();
    field.select();
  }

  function findNext(backwards) {
    if (!findOpen() && !findInput.value) { openFind(false); return; }
    if (!findOpen()) runFind();
    const { matches, current } = findState;
    if (!matches.length) { showFindCount(); return; }
    const next = current < 0
      ? window.Find.matchAfter(matches, editor.selectionStart, backwards)
      : (current + (backwards ? -1 : 1) + matches.length) % matches.length;
    goToMatch(next);
  }

  function closeFind() {
    findBar.hidden = true;
    findState.note = '';
    paintFind();
    editor.focus(); // the current match stays selected
  }

  function replaceCurrent() {
    const { matches, current } = findState;
    if (current < 0) return;
    const [start, end] = matches[current];
    const replacement = replaceInput.value;
    replaceRange(start, end, replacement);
    runFind(start + replacement.length);
    if (findState.current >= 0) goToMatch(findState.current);
    replaceInput.focus();
  }

  function replaceAll() {
    const n = findState.matches.length;
    if (!n) return;
    const text = window.Find.replaceMatches(editor.value, findState.matches, replaceInput.value);
    replaceRange(0, editor.value.length, text); // one undo step
    findState.note = `Replaced ${n}`;
    findState.noteFor = editor.value;
    runFind(0);
    showFindCount();
    replaceInput.focus();
  }

  // The text changed (typing, the preview, undo, a tool …): search again, without jumping.
  let findQueued = false;
  function refreshFind() {
    if (!findOpen() || findQueued) return;
    findQueued = true;
    requestAnimationFrame(() => {
      findQueued = false;
      const at = findState.current >= 0 ? findState.matches[findState.current][0] : editor.selectionStart;
      runFind(Math.min(at, editor.value.length));
    });
  }

  findInput.addEventListener('input', () => {
    findState.note = '';
    runFind(findState.origin);
    if (findState.current >= 0) goToMatch(findState.current);
  });
  for (const btn of [findCaseBtn, findWordBtn]) {
    btn.addEventListener('mousedown', (e) => e.preventDefault()); // keep focus in the field
    btn.addEventListener('click', () => {
      btn.setAttribute('aria-pressed', String(btn.getAttribute('aria-pressed') !== 'true'));
      runFind(findState.origin);
      if (findState.current >= 0) goToMatch(findState.current);
    });
  }
  findInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); findNext(e.shiftKey); }
  });
  replaceInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); replaceCurrent(); }
  });
  findBar.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); closeFind(); }
  });
  document.getElementById('find-next').addEventListener('click', () => findNext(false));
  document.getElementById('find-prev').addEventListener('click', () => findNext(true));
  document.getElementById('find-close').addEventListener('click', closeFind);
  document.getElementById('replace-one').addEventListener('click', replaceCurrent);
  document.getElementById('replace-all').addEventListener('click', replaceAll);
  replaceToggle.addEventListener('click', () => {
    setReplaceShown(replaceRow.hidden);
    (replaceRow.hidden ? findInput : replaceInput).focus();
  });
  editor.addEventListener('scroll', () => { if (!findLayer.hidden) findLayer.scrollTop = editor.scrollTop; });
  new ResizeObserver(() => { if (findOpen()) paintFind(); }).observe(editor);

  // ---------- Document (open / save / dirty tracking) ----------
  const docNameEl = document.getElementById('doc-name');
  const docDirtyEl = document.getElementById('doc-dirty');
  // The active tab's document (see "Tabs" below for what a tab holds). eol: the file's line
  // ending, restored on save (the textarea itself only ever holds \n).
  let doc = null;

  const baseName = (p) => (p ? p.split(/[\\/]/).pop() : 'Untitled');

  function updateDirty() {
    const dirty = editor.value !== doc.savedContent;
    noteRecovery(doc, dirty);
    refreshFind();
    const kept = dirty && doc.transient; // an edited browsing tab stays open (see tab-list.js)
    if (kept) doc.transient = false;
    if (!kept && dirty === doc.dirty && docNameEl.textContent === baseName(doc.filePath)) return;
    doc.dirty = dirty;
    docNameEl.textContent = baseName(doc.filePath);
    docNameEl.title = doc.filePath || '';
    docDirtyEl.hidden = !dirty;
    renderTabs();
    if (doc.diskChange) renderDiskBar(); // its wording depends on unsaved changes
    reportState();
  }
  editor.addEventListener('input', updateDirty);

  /** Tells main the window's file (title bar, proxy icon) and whether any tab has unsaved changes. */
  function reportState() {
    bridge.reportState?.(doc.filePath, tabs.some((t) => t.dirty));
  }

  // ---------- Recovering unsaved text (storage in main.js, "Recovering unsaved text") ----------
  // While a document has unsaved changes, a copy of its text is kept (a second after the last
  // change), one per tab. Saving deletes it. "Don't Save" (closing a tab or the window, quitting)
  // keeps it: the copy is written right away then, and the next launch offers it in the
  // recovery bar.
  const RECOVERY_DELAY = 1000;
  const newDocId = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);

  function noteRecovery(tab, dirty) {
    clearTimeout(tab.recoveryTimer);
    tab.recoveryTimer = 0;
    if (dirty) {
      tab.recoveryTimer = setTimeout(() => saveRecovery(tab), RECOVERY_DELAY);
    } else if (tab.recoveryStored) {
      tab.recoveryStored = false;
      bridge.deleteRecovery?.(tab.id).catch(console.error);
    }
  }

  async function saveRecovery(tab) {
    tab.recoveryTimer = 0;
    const text = textOf(tab);
    if (text === tab.savedContent || !bridge.saveRecovery) return;
    tab.recoveryStored = true;
    try { await bridge.saveRecovery(tab.id, tab.filePath, text); } catch (err) { console.error(err); }
  }

  /** Writes a pending copy now (before the document is closed without saving). */
  async function flushRecovery(tab) {
    if (!tab.recoveryTimer) return;
    clearTimeout(tab.recoveryTimer);
    await saveRecovery(tab);
  }

  const recoveryBar = document.getElementById('recovery-bar');

  function whenText(time) {
    const d = new Date(time);
    const today = new Date();
    const clock = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    if (d.toDateString() === today.toDateString()) return `today at ${clock}`;
    return `${d.toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' })} at ${clock}`;
  }

  /** The bar under the header listing recovered text (from earlier sessions). */
  function showRecoveryBar(entries) {
    if (!entries?.length) { recoveryBar.hidden = true; return; }
    const head = make('div', 'recovery-head');
    head.append(
      make('strong', '', entries.length === 1 ? 'Unsaved text was recovered' : `${entries.length} unsaved documents were recovered`),
      make('span', 'recovery-note', ' — from when Markdown Helper was last closed. Kept for 7 days.'),
    );
    const hide = make('button', 'icon-btn recovery-hide', '×');
    hide.type = 'button';
    hide.title = 'Hide (the recovered text is kept)';
    hide.setAttribute('aria-label', hide.title);
    hide.addEventListener('click', () => { recoveryBar.hidden = true; });
    head.append(hide);
    const list = make('ul', 'recovery-list');
    for (const entry of entries) {
      const li = make('li');
      li.append(make('span', 'recovery-name', entry.name));
      li.append(make('span', 'recovery-meta', ` · ${whenText(entry.updatedAt)}${entry.preview ? ` · “${entry.preview}”` : ''}`));
      const open = make('button', 'tool-btn', 'Open');
      open.type = 'button';
      open.addEventListener('click', () => openRecovered(entry, li));
      const remove = make('button', 'tool-btn', 'Delete');
      remove.type = 'button';
      remove.addEventListener('click', async () => {
        await bridge.deleteRecovery(entry.id).catch(console.error);
        dropRecoveryRow(li);
      });
      li.append(open, remove);
      list.append(li);
    }
    recoveryBar.replaceChildren(head, list);
    recoveryBar.hidden = false;
  }

  function dropRecoveryRow(li) {
    li.remove();
    if (!recoveryBar.querySelector('li')) recoveryBar.hidden = true;
  }

  /**
   * Opens recovered text in a tab as the file it belonged to (Edited; Save writes there, Cmd+Z
   * goes back to what's on disk), or as an Untitled document if that file is gone.
   */
  async function openRecovered(entry, li) {
    try {
      const { filePath, content } = await bridge.readRecovery(entry.id);
      let disk = null;
      if (filePath) {
        try { disk = await bridge.openPath(filePath); } catch { disk = null; } // moved or deleted
      }
      if (disk) openDocument(disk.filePath, disk.content, disk.eol, { mtime: disk.mtimeMs });
      else openDocument(null, '', '\n');
      replaceRange(0, editor.value.length, content); // an undo step back to the saved text
      editor.setSelectionRange(0, 0);
      editor.scrollTop = 0;
      render();
      updateDirty();
      await bridge.deleteRecovery(entry.id); // the open document has its own copy from now on
      dropRecoveryRow(li);
    } catch (err) {
      reportError('open the recovered text', err);
    }
  }

  // ---------- Tabs: several documents open in one window ----------
  // One editor and one preview are shared; each tab keeps its document's state while another
  // is shown (text, selection, scroll positions, undo history, JSON tree, recovery copy) and
  // gets it back in activateTab(). The tab row shows once two or more are open. Where a file
  // opens (its own tab, a new one, or a blank / browsing tab it replaces) is in tab-list.js.
  const TabList = window.TabList;
  const tabBar = document.getElementById('tab-bar');
  const tabs = [];
  const textOf = (tab) => (tab === doc ? editor.value : tab.text);

  function makeTab(filePath, content, eol = '\n', { transient = false, mtime = null } = {}) {
    const tabHistory = window.UndoHistory.createHistory();
    tabHistory.reset(content, [0, 0]);
    const needsTabs = fileInfo(filePath)?.tabs;
    return {
      id: newDocId(), // also names its recovery copy
      filePath,
      eol,
      savedContent: content,
      dirty: false,
      transient,
      text: content, // the text while another tab is shown (the editor holds the active one's)
      selection: [0, 0],
      editorScroll: 0,
      previewScroll: 0,
      history: tabHistory,
      jsonView: newJsonView(),
      indentUnit: needsTabs || window.TextFormat.detectIndent(content) === 'tab' ? '\t' : '  ',
      recoveryTimer: 0,
      recoveryStored: false,
      diskMtime: mtime, // the file's modification time when last read or saved ("Changed on disk")
      diskChange: null, // 'changed' | 'missing' while the notice bar is up for this tab
      missingSeen: false, // the "deleted or moved" notice was dismissed
    };
  }

  /** Shows `tab` in the editor and preview, keeping the state of the one shown before. */
  function activateTab(tab, { focusEditor = true } = {}) {
    if (doc && doc !== tab && tabs.includes(doc)) {
      doc.text = editor.value;
      doc.selection = [editor.selectionStart, editor.selectionEnd];
      doc.editorScroll = editor.scrollTop;
      doc.previewScroll = previewScroller()?.scrollTop || 0;
    }
    if (doc !== tab) {
      clearTimeout(htmlTimer); // a pending render of the previous tab's HTML
      closeZoom();
      closeTablePicker();
      hideDiagramActions();
      doc = tab;
      history = tab.history;
      jsonView = tab.jsonView;
      indentUnit = tab.indentUnit;
      applyKind(tab.filePath);
      htmlFresh = true;
      editor.value = tab.text;
      tab.text = null;
      editor.setSelectionRange(...tab.selection);
      editor.scrollTop = tab.editorScroll;
      render(); // with Sync scroll on, this also scrolls the preview to match the editor
      if (!syncEnabled && kind !== 'html') {
        const scroller = previewScroller();
        if (scroller) scroller.scrollTop = tab.previewScroll;
      }
      doc.dirty = null; // force a state report (title, Edited, tab row)
    }
    updateDirty();
    markActiveFile();
    renderDiskBar();
    checkDisk();
    tabBar.querySelector('.tab.is-active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    refreshBacklinks(); // (defined with the folder sidebar below)
    if (focusEditor) editor.focus();
  }

  /** Shows the file in its tab, a new tab, or one it may replace (TabList.placeOpen). */
  function openDocument(filePath, content, eol, { focusEditor = true, transient = false, mtime = null } = {}) {
    const place = TabList.placeOpen(tabs, tabs.indexOf(doc), filePath, { transient });
    if (place.action === 'activate') {
      const open = tabs[place.index];
      if (!transient) open.transient = false;
      activateTab(open, { focusEditor });
      renderTabs();
      return open;
    }
    const tab = makeTab(filePath, content, eol, { transient, mtime });
    if (place.action === 'replace') {
      const old = tabs[place.index]; // clean: nothing to save or recover
      clearTimeout(old.recoveryTimer);
      tabs[place.index] = tab;
    } else {
      tabs.splice(place.index, 0, tab);
    }
    activateTab(tab, { focusEditor });
    return tab;
  }

  /** Asks Save / Don't Save / Cancel for a tab with changes. Resolves true if it may close. */
  async function confirmTab(tab) {
    if (!tab.dirty) return true;
    if (tab !== doc) activateTab(tab);
    const choice = await bridge.confirmUnsaved(baseName(tab.filePath));
    if (choice === 'save') return save();
    if (choice !== 'discard') return false;
    await flushRecovery(tab); // "Don't Save": the text stays recoverable
    return true;
  }

  /** Closes a tab (Cmd+W, its ×, middle-click). Closing the last one closes the window. */
  async function closeTab(tab = doc) {
    const shown = doc; // confirmTab() shows the tab it asks about; come back here afterwards
    if (!(await confirmTab(tab))) return;
    const i = tabs.indexOf(tab);
    if (i === -1) return;
    if (tabs.length === 1) {
      bridge.respondToClose?.(true); // main closes the window (nothing left unsaved)
      return;
    }
    clearTimeout(tab.recoveryTimer);
    const next = TabList.indexAfterClose(tabs.length, i, tabs.indexOf(doc));
    tabs.splice(i, 1);
    if (shown !== tab && tabs.includes(shown)) activateTab(shown);
    else if (tab === doc) activateTab(tabs[next]);
    else { renderTabs(); reportState(); }
  }

  function showTab(delta) {
    if (tabs.length > 1) activateTab(tabs[TabList.cycle(tabs.length, tabs.indexOf(doc), delta)]);
  }

  /**
   * Closing the window or quitting: every tab with changes gets Save / Don't Save / Cancel
   * (after "Review Changes…" when there are several, as macOS apps do).
   */
  async function confirmCloseAll() {
    const dirty = tabs.filter((t) => t.dirty);
    if (dirty.length > 1) {
      const choice = await bridge.confirmUnsavedMany(dirty.length);
      if (choice === 'cancel') return false;
      if (choice === 'discard') {
        await Promise.all(dirty.map(flushRecovery));
        return true;
      }
    }
    for (const tab of dirty) {
      if (!(await confirmTab(tab))) return false;
    }
    return true;
  }

  function renderTabs() {
    const shown = tabs.length > 1;
    if (tabBar.hidden === shown) invalidateScrollMap(); // the panes got shorter / taller
    tabBar.hidden = !shown;
    if (!shown) { tabBar.replaceChildren(); return; }
    // Two tabs with the same file name also show their folder.
    const names = tabs.map((t) => baseName(t.filePath));
    tabBar.replaceChildren(...tabs.map((t, i) => {
      const el = make('div', 'tab');
      el.dataset.id = t.id;
      el.setAttribute('role', 'tab');
      el.setAttribute('aria-selected', String(t === doc));
      el.classList.toggle('is-active', t === doc);
      el.classList.toggle('is-transient', t.transient);
      el.classList.toggle('is-dirty', !!t.dirty);
      el.title = (t.filePath || 'Untitled') + (t.dirty ? ' — Edited' : '');
      const label = make('span', 'tab-label', names[i]);
      if (t.filePath && names.filter((n) => n === names[i]).length > 1) {
        label.append(make('span', 'tab-folder', ` — ${baseName(parentDir(t.filePath))}`));
      }
      const close = make('button', 'tab-close');
      close.type = 'button';
      close.tabIndex = -1;
      close.title = 'Close Tab (⌘W)';
      close.setAttribute('aria-label', `Close ${names[i]}`);
      el.append(label, close);
      return el;
    }));
  }

  const tabOf = (el) => tabs.find((t) => t.id === el?.closest('.tab')?.dataset.id);
  tabBar.addEventListener('mousedown', (e) => {
    e.preventDefault(); // tabs never take the focus: it stays in (or goes back to) the editor
    const tab = tabOf(e.target);
    if (tab && e.button === 0 && !e.target.closest('.tab-close') && tab !== doc) activateTab(tab);
  });
  tabBar.addEventListener('click', (e) => {
    const tab = tabOf(e.target);
    if (tab && e.target.closest('.tab-close')) closeTab(tab);
  });
  tabBar.addEventListener('auxclick', (e) => {
    const tab = tabOf(e.target);
    if (tab && e.button === 1) closeTab(tab);
  });
  tabBar.addEventListener('dblclick', (e) => { // keep a browsing tab
    const tab = tabOf(e.target);
    if (tab?.transient && !e.target.closest('.tab-close')) { tab.transient = false; renderTabs(); }
  });

  // Ctrl+Tab / Ctrl+Shift+Tab and Shift+Cmd+] / [ (also in the Window menu, display only there).
  window.addEventListener('keydown', (e) => {
    let delta = 0;
    if (e.ctrlKey && !e.metaKey && !e.altKey && e.key === 'Tab') delta = e.shiftKey ? -1 : 1;
    else if (e.metaKey && e.shiftKey && !e.ctrlKey && !e.altKey && (e.code === 'BracketRight' || e.code === 'BracketLeft')) {
      delta = e.code === 'BracketRight' ? 1 : -1;
    }
    if (!delta) return;
    e.preventDefault();
    e.stopPropagation();
    showTab(delta);
  }, true);

  function reportError(action, err) {
    console.error(err);
    // Errors from the main process arrive as "Error invoking remote method 'x': Error: message".
    const message = String(err?.message || err).replace(/^Error invoking remote method '[^']*': (\w*Error: )?/, '');
    window.alert(`Could not ${action}.\n\n${message}`);
  }

  async function save(saveAs = false) {
    try {
      const content = editor.value;
      const result = await bridge.saveFile(doc.filePath, content, { saveAs, defaultDir: folder?.path, eol: doc.eol });
      if (!result) return false; // user cancelled the save dialog
      const moved = result.filePath !== doc.filePath;
      doc.filePath = result.filePath;
      doc.savedContent = content;
      doc.diskMtime = result.mtimeMs ?? null;
      doc.diskChange = null; // saving keeps this version
      doc.missingSeen = false;
      renderDiskBar();
      doc.transient = false;
      doc.dirty = null;
      updateDirty();
      if (moved) {
        applyKind(doc.filePath); // Save As may change the type (e.g. Untitled → page.html)
        render(); // applyKind() cleared the preview; for HTML, <base> also follows a new folder
      }
      // (A plain Save leaves the preview alone, so editing in it can go on undisturbed.)
      if (folder && isInFolder(result.filePath)) refreshFolder();
      else markActiveFile();
      return true;
    } catch (err) {
      reportError('save the file', err);
      return false;
    }
  }

  // `focusEditor: false` keeps the focus where it is (the folder sidebar, so arrow keys keep
  // walking the files). `transient`: browsing the sidebar (see tab-list.js). If several browsing
  // opens overlap (holding an arrow key), only the last one is shown.
  let openSeq = 0;
  async function openFile(filePath, { focusEditor = true, transient = false } = {}) {
    const seq = ++openSeq;
    const open = filePath && tabs.find((t) => t.filePath === filePath);
    if (open) {
      openDocument(filePath, null, null, { focusEditor, transient });
      return;
    }
    try {
      const result = filePath ? await bridge.openPath(filePath) : await bridge.openFile();
      if (!result || (transient && seq !== openSeq)) return;
      openDocument(result.filePath, result.content, result.eol, { focusEditor, transient, mtime: result.mtimeMs });
    } catch (err) {
      reportError('open the file', err);
    }
  }

  /**
   * Reload from Disk (header button, File ▸ Reload from Disk, ⌘R): reads the active tab's file
   * again, for when another program changed it. Unsaved changes are only replaced after asking,
   * and the reload is one undo step, so ⌘Z brings back what was in the editor. Also refreshes
   * the folder sidebar. An Untitled document has nothing to reload; its preview is redrawn.
   */
  const reloadButton = document.getElementById('btn-reload');
  let reloading = false;
  async function reloadFromDisk({ confirm = true } = {}) {
    if (reloading) return;
    reloading = true;
    reloadButton.classList.remove('is-spinning');
    void reloadButton.offsetWidth; // restart the animation
    reloadButton.classList.add('is-spinning');
    try {
      if (folder) refreshFolder();
      const tab = doc;
      if (!tab.filePath) {
        render();
        return;
      }
      if (confirm && tab.dirty && !(await bridge.confirmReload(baseName(tab.filePath)))) return;
      let disk;
      try {
        disk = await bridge.openPath(tab.filePath);
      } catch (err) {
        reportError('reload the file', err); // deleted or moved, unreadable, too large
        return;
      }
      if (doc !== tab) return; // switched tabs while it was read
      const [start, end] = [editor.selectionStart, editor.selectionEnd];
      const editorTop = editor.scrollTop;
      const previewTop = previewScroller()?.scrollTop || 0;
      tab.eol = disk.eol;
      tab.diskMtime = disk.mtimeMs;
      tab.diskChange = null;
      tab.missingSeen = false;
      renderDiskBar();
      tab.savedContent = disk.content; // before the edit: its input event then finds it clean
      replaceRange(0, editor.value.length, disk.content);
      const length = editor.value.length;
      editor.setSelectionRange(Math.min(start, length), Math.min(end, length));
      editor.scrollTop = editorTop;
      tab.dirty = null; // force a state report even if nothing changed
      updateDirty();
      render(); // also re-renders a preview that was being edited
      if (!syncEnabled && kind !== 'html') {
        const scroller = previewScroller();
        if (scroller) scroller.scrollTop = previewTop;
      }
    } finally {
      reloading = false;
    }
  }
  reloadButton.addEventListener('mousedown', (e) => e.preventDefault()); // keep the editor's selection
  reloadButton.addEventListener('click', reloadFromDisk);
  reloadButton.addEventListener('animationend', () => reloadButton.classList.remove('is-spinning'));

  // ---------- Changed on disk ----------
  // The active tab's file is checked every couple of seconds (and on window focus / tab switch):
  // a cheap stat, and a read only when its modification time moved. A real change shows the
  // notice bar (Reload / keep this version); a touch that left the text alone, or a write of the
  // very text in the editor (our own Save racing the check), doesn't.
  const diskBar = document.getElementById('disk-bar');
  const DISK_POLL_MS = 2000;
  let diskChecking = false;

  async function checkDisk() {
    const tab = doc;
    const filePath = tab?.filePath;
    if (!filePath || diskChecking) return;
    diskChecking = true;
    try {
      const stat = await bridge.statFile(filePath).catch(() => undefined);
      if (stat === undefined || tab.filePath !== filePath || !tabs.includes(tab)) return;
      if (!stat) {
        if (!tab.missingSeen && tab.diskChange !== 'missing') setDiskChange(tab, 'missing');
        return;
      }
      tab.missingSeen = false;
      if (tab.diskChange === 'missing') setDiskChange(tab, null); // it's back (e.g. replaced by a rename)
      if (tab.diskMtime == null) { tab.diskMtime = stat.mtimeMs; return; }
      if (stat.mtimeMs === tab.diskMtime) return;
      let disk;
      try {
        disk = await bridge.openPath(filePath);
      } catch {
        tab.diskMtime = stat.mtimeMs; // unreadable for now (too large, mid-write): wait for the next change
        return;
      }
      if (tab.filePath !== filePath || !tabs.includes(tab)) return;
      tab.diskMtime = disk.mtimeMs;
      if (disk.content === tab.savedContent) {
        setDiskChange(tab, null);
      } else if (disk.content === textOf(tab)) {
        // The file now holds exactly what's in the editor: nothing to reload, nothing unsaved.
        tab.savedContent = disk.content;
        tab.eol = disk.eol;
        setDiskChange(tab, null);
        if (tab === doc) { doc.dirty = null; updateDirty(); } else { tab.dirty = false; renderTabs(); reportState(); }
      } else {
        setDiskChange(tab, 'changed');
      }
    } finally {
      diskChecking = false;
    }
  }

  function setDiskChange(tab, change) {
    if (tab.diskChange === change) return;
    tab.diskChange = change;
    if (tab === doc) renderDiskBar();
  }

  function renderDiskBar() {
    const change = doc?.filePath ? doc.diskChange : null; // (a trashed file's tab is Untitled)
    if (!change) {
      diskBar.hidden = true;
      diskBar.replaceChildren();
      return;
    }
    const button = (label, onClick, title = '') => {
      const b = make('button', 'tool-btn', label);
      b.type = 'button';
      if (title) b.title = title;
      b.addEventListener('mousedown', (e) => e.preventDefault()); // keep the editor's selection
      b.addEventListener('click', onClick);
      return b;
    };
    const text = make('span', 'disk-text');
    const name = make('strong', '', baseName(doc.filePath));
    const tab = doc;
    if (change === 'missing') {
      text.append(name, ' was deleted or moved by another program.',
        make('span', 'disk-note', ' Save writes it back.'));
      diskBar.replaceChildren(text, button('Dismiss', () => {
        tab.missingSeen = true;
        setDiskChange(tab, null);
      }));
    } else {
      text.append(name, ' was changed by another program.');
      if (doc.dirty) text.append(make('span', 'disk-note', ' Reloading replaces your unsaved changes (Undo brings them back).'));
      diskBar.replaceChildren(text,
        button('Reload', () => reloadFromDisk({ confirm: false }), 'Show the version on disk (⌘R)'),
        button(doc.dirty ? 'Keep My Changes' : 'Ignore', () => setDiskChange(tab, null),
          'Keep what is in the editor; saving will overwrite the file'));
    }
    diskBar.hidden = false;
  }

  setInterval(() => { if (document.visibilityState === 'visible') checkDisk(); }, DISK_POLL_MS);
  window.addEventListener('focus', () => checkDisk());

  // ---------- Export as PDF (File ▸ Export as PDF ▸ Portrait / Landscape) ----------
  // A standalone HTML document of what the preview shows, always in the light theme (paper is
  // white): the app's own stylesheets by absolute URL, print-only CSS on top, Mermaid diagrams
  // redrawn light, relative images resolved next to the file (<base>). main.js prints it with
  // Chromium (printToPDF). HTML documents print as themselves (no scripts); code and JSON as text.
  const PRINT_CSS = `
    html, body { height: auto; overflow: visible; background: #fff; }
    body { display: block; margin: 0; }
    .markdown-body { padding: 0; font-size: 10.5pt; line-height: 1.6; }
    .markdown-body pre { overflow: visible; white-space: pre-wrap; overflow-wrap: anywhere; }
    .markdown-body table { display: table; overflow: visible; }
    .markdown-body thead { display: table-header-group; }
    .markdown-body .data-table th { position: static; }
    .markdown-body h1, .markdown-body h2, .markdown-body h3, .markdown-body h4 { break-after: avoid; break-inside: avoid; }
    .markdown-body tr, .markdown-body img, .markdown-body li, .markdown-body blockquote, .mermaid-diagram { break-inside: avoid; }
    .mermaid-diagram img { cursor: auto; }
    .json-toolbar { display: none; }
  `;
  const escapeAttr = escapeHtml; // (escapes " too)

  /** The preview's content for printing: a detached copy, diagrams redrawn in the light theme. */
  async function printBody() {
    if (kind === 'json') {
      const checked = window.DataPreview.checkJson(editor.value);
      return `<pre><code>${escapeHtml(checked.ok ? checked.pretty : editor.value)}</code></pre>`;
    }
    if (kind === 'code' || !preview.childElementCount) {
      const ext = (doc.filePath || '').split('.').pop().toLowerCase();
      const code = make('code', '', editor.value);
      const holder = make('pre');
      holder.append(code);
      if (window.hljs?.getLanguage(ext)) {
        code.className = `language-${ext}`;
        const wrap = make('div');
        wrap.append(holder);
        highlightCode(wrap);
      }
      return holder.outerHTML;
    }
    const copy = preview.cloneNode(true);
    const originals = [...preview.querySelectorAll('.mermaid-diagram')];
    const copies = [...copy.querySelectorAll('.mermaid-diagram')];
    for (let i = 0; i < originals.length; i += 1) {
      const result = await window.MermaidRender.render(mermaidSources.get(originals[i]), 'light');
      const img = copies[i].querySelector('img');
      copies[i].classList.remove('is-stale');
      if (result.svg && img) {
        img.src = window.MermaidRender.svgUrl(result.svg);
        img.style.width = `${result.width}px`;
      }
    }
    for (const el of copy.querySelectorAll('[contenteditable]')) el.removeAttribute('contenteditable');
    return copy.innerHTML;
  }

  async function printDocument(title) {
    const here = (file) => escapeAttr(new URL(file, location.href).href);
    const base = doc.filePath ? `<base href="${escapeAttr(folderUrl(doc.filePath))}">` : '';
    return `<!DOCTYPE html><html lang="en" data-theme="light"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src file: 'unsafe-inline'; font-src file: data:; img-src file: data: https:;">
${base}<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="${here('fonts/fonts.css')}"><link rel="stylesheet" href="${here('styles.css')}">
<style>${PRINT_CSS}</style></head>
<body><article class="markdown-body">${await printBody()}</article></body></html>`;
  }

  /** An HTML page with a policy that blocks its scripts, placed where the parser still reads it. */
  function withoutScripts(source) {
    const csp = `<meta http-equiv="Content-Security-Policy" content="script-src 'none'; object-src 'none'">`;
    const head = source.match(/<head(\s[^>]*)?>/i);
    if (head) return source.slice(0, head.index + head[0].length) + csp + source.slice(head.index + head[0].length);
    const doctype = source.match(/^\s*<!doctype[^>]*>/i);
    if (doctype) return doctype[0] + csp + source.slice(doctype[0].length);
    return csp + source;
  }

  /** The document to print or export: the preview as described above, or an HTML page as itself. */
  async function documentForPrint() {
    const title = doc.filePath ? baseName(doc.filePath).replace(/\.[^.]+$/, '') : 'Untitled';
    const html = kind === 'html' ? withoutScripts(withBase(editor.value, doc.filePath)) : await printDocument(title);
    return { html, title };
  }

  /** File ▸ Print… (⌘P) and the preview's Print button: the system print dialog. */
  async function printDoc() {
    try {
      await bridge.printDocument({ html: (await documentForPrint()).html });
    } catch (err) {
      reportError('print', err);
    }
  }

  const printBtn = document.getElementById('btn-print');
  printBtn.addEventListener('mousedown', (e) => e.preventDefault()); // keep the editor's selection
  printBtn.addEventListener('click', async () => {
    printBtn.disabled = true; // building the pages and opening the dialog takes a moment
    try { await printDoc(); } finally { printBtn.disabled = false; }
  });

  async function exportPdf(landscape) {
    try {
      const { html, title } = await documentForPrint();
      const dir = doc.filePath ? doc.filePath.split(/[\\/]/).slice(0, -1).join('/') : folder?.path;
      await bridge.exportPdf({ html, title, landscape, defaultDir: dir || null });
    } catch (err) {
      reportError('export the PDF', err);
    }
  }

  /** A new, empty Untitled tab (File ▸ New Tab, ⌘T). */
  function newFile() {
    const tab = makeTab(null, '');
    tabs.splice(tabs.indexOf(doc) + 1, 0, tab);
    activateTab(tab);
  }

  bridge.onCommand?.(async (command, arg) => {
    switch (command) {
      case 'new': return newFile();
      case 'open': return openFile();
      case 'open-path': return openFile(arg);
      case 'open-folder': return openFolder();
      case 'open-folder-path': return openFolder(arg);
      case 'save': return save(false);
      case 'save-as': return save(true);
      case 'reload': return reloadFromDisk();
      case 'export-pdf-portrait': return exportPdf(false);
      case 'export-pdf-landscape': return exportPdf(true);
      case 'print': return printDoc();
      case 'graph': return openGraph();
      case 'git-sync': return runGitSync();
      case 'close-tab': return closeTab();
      case 'next-tab': return showTab(1);
      case 'previous-tab': return showTab(-1);
      case 'copy-formatted': return copyFormatted();
      case 'undo': return undo();
      case 'redo': return redo();
      case 'format': return runFormatCommand(arg);
      case 'preview-format': return applyPreviewFormat(arg);
      case 'folder-action': return runFolderAction(arg);
      case 'view': return applyView(arg, true);
      case 'vault-changed': return vaultChanged();
      case 'find':
        if (arg === 'folder') return focusFolderSearch();
        if (arg === 'open' || arg === 'replace') return openFind(arg === 'replace');
        return findNext(arg === 'previous');
      case 'request-close':
        return bridge.respondToClose(await confirmCloseAll());
      default: return undefined;
    }
  });

  // Drag files from Finder onto the window to open them (each in its tab), or a folder.
  let dragDepth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    dragDepth += 1;
    document.body.classList.add('drop-target');
  });
  window.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) document.body.classList.remove('drop-target');
  });
  window.addEventListener('dragover', (e) => {
    if (hasFiles(e)) e.preventDefault();
  });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    document.body.classList.remove('drop-target');
    const paths = [...e.dataTransfer.files].map((file) => bridge.getPathForFile?.(file)).filter(Boolean);
    (async () => {
      for (const filePath of paths) {
        if (await bridge.isFolder(filePath)) await openFolder(filePath); else await openFile(filePath);
      }
    })();
  });

  // ---------- Folder sidebar ----------
  // `mdh some/folder`, File → Open Folder… or dropping a folder lists its .md / .txt files here.
  const sidebar = document.getElementById('sidebar');
  const fileTree = document.getElementById('file-tree');
  const folderNameEl = document.getElementById('folder-name');
  let folder = null; // { name, path, children } from the main process
  const expanded = new Set(); // folder paths the user has opened in the tree

  const SEP = bridge.platform === 'win32' ? '\\' : '/';
  const isInFolder = (p) => !!(folder && p && p.startsWith(folder.path.replace(/[\\/]$/, '') + SEP));

  const CHEVRON = '<svg class="tree-icon" viewBox="0 0 12 12" aria-hidden="true"><path d="M4.5 2.5L8 6l-3.5 3.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const DOC_ICON = '<svg class="tree-icon" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 1.5h4l2.5 2.5v6.5h-6.5z M7 1.5v2.5h2.5" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round"/></svg>';

  function treeButton(node, depth) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `tree-item ${node.type === 'dir' ? 'tree-dir' : 'tree-file'}`;
    btn.style.setProperty('--depth', String(depth));
    btn.dataset.path = node.path;
    btn.title = node.path;
    if (node.type === 'file' && !node.supported) {
      // Shown so the folder's contents are complete, but Markdown Helper can't open it.
      btn.classList.add('is-unsupported');
      btn.setAttribute('aria-disabled', 'true');
      btn.title = `${node.name} — Markdown Helper can't open this type of file`;
    }
    btn.innerHTML = node.type === 'dir' ? CHEVRON : DOC_ICON;
    const label = document.createElement('span');
    label.className = 'tree-label';
    if (node.type === 'file') {
      const dot = node.name.lastIndexOf('.');
      if (dot > 0) {
        label.append(node.name.slice(0, dot));
        const ext = document.createElement('span');
        ext.className = 'tree-ext';
        ext.textContent = node.name.slice(dot);
        label.append(ext);
      } else {
        label.textContent = node.name;
      }
    } else {
      label.textContent = node.name;
    }
    btn.append(label);
    return btn;
  }

  function buildList(nodes, depth) {
    const ul = document.createElement('ul');
    if (depth === 0) ul.setAttribute('role', 'list');
    for (const node of nodes) {
      const li = document.createElement('li');
      const btn = treeButton(node, depth);
      li.append(btn);
      if (node.type === 'dir') {
        const open = expanded.has(node.path);
        btn.setAttribute('aria-expanded', String(open));
        const children = buildList(node.children, depth + 1);
        children.hidden = !open;
        li.append(children);
      }
      ul.append(li);
    }
    return ul;
  }

  function renderTree() {
    if (!folder) return;
    folderNameEl.textContent = folder.name;
    folderNameEl.title = folder.path;
    const focusedPath = fileTree.contains(document.activeElement) ? document.activeElement.dataset.path : null;
    if (!folder.children.length) {
      const empty = document.createElement('p');
      empty.className = 'file-tree-empty';
      empty.textContent = 'This folder is empty.';
      fileTree.replaceChildren(empty);
    } else {
      fileTree.replaceChildren(buildList(folder.children, 0));
    }
    if (folder.truncated) {
      const note = document.createElement('p');
      note.className = 'file-tree-empty';
      note.textContent = 'Too many files to list them all.';
      fileTree.append(note);
    }
    markActiveFile();
    if (focusedPath) {
      [...fileTree.querySelectorAll('.tree-item')].find((b) => b.dataset.path === focusedPath)?.focus();
    }
  }

  // Highlight the open document in the tree and make sure its parent folders are expanded.
  function markActiveFile() {
    if (!folder) return;
    let active = null;
    for (const btn of fileTree.querySelectorAll('.tree-file')) {
      const on = btn.dataset.path === doc.filePath;
      btn.classList.toggle('is-active', on);
      if (on) { btn.setAttribute('aria-current', 'page'); active = btn; } else btn.removeAttribute('aria-current');
    }
    for (let li = active?.parentElement; li && li !== fileTree; li = li.parentElement) {
      const dirBtn = li.tagName === 'LI' && li.firstElementChild?.classList.contains('tree-dir') ? li.firstElementChild : null;
      if (dirBtn && dirBtn.getAttribute('aria-expanded') !== 'true') toggleDir(dirBtn, true);
    }
    active?.scrollIntoView({ block: 'nearest' });
  }

  function toggleDir(btn, open = btn.getAttribute('aria-expanded') !== 'true') {
    btn.setAttribute('aria-expanded', String(open));
    btn.nextElementSibling.hidden = !open;
    if (open) expanded.add(btn.dataset.path); else expanded.delete(btn.dataset.path);
  }

  function showFolder(tree) {
    if (!tree) return;
    if (tree.path !== folder?.path) expanded.clear();
    folder = tree;
    sidebar.hidden = false;
    renderTree();
    applySplit(split, false); // the panes just got narrower
    invalidateScrollMap();
  }

  async function openFolder(folderPath) {
    try {
      showFolder(folderPath ? await bridge.listFolder(folderPath) : await bridge.openFolder());
      await loadVault();
    } catch (err) {
      reportError('open the folder', err);
    }
  }

  // ---------- Vault: every file in the folder, for resolving [[links]] ----------
  // main watches the folder (vault.js) and sends 'vault-changed' when anything in it changes on
  // disk, whoever changed it: the file list, the sidebar and links are then brought up to date.
  // `onVaultUpdate` callbacks (backlinks, graph …) run after every update.
  const onVaultUpdate = [];
  async function loadVault() {
    const state = folder ? await bridge.vaultState?.() : null;
    const before = vault?.files;
    vault = state && folder ? { ...state, resolver: LinkIndex.createResolver(state.files) } : null;
    const filesChanged = !before || !vault || before.length !== vault.files.length || before.some((f, i) => f !== vault.files[i]);
    // Links may now resolve differently. Not while the preview is being edited (the caret would
    // be lost); it's redrawn anyway when the editor gets the focus back.
    if (filesChanged && (kind === 'markdown' || kind === 'text') && !preview.contains(document.activeElement)) render();
    for (const fn of onVaultUpdate) fn();
  }

  // ---------- Backlinks: notes that link to the active one (under the preview) ----------
  // Shown for a Markdown or text note inside the open folder. The list comes from main's index
  // (vault:backlinks), so it includes notes that aren't open. Click a note to open it, or one of
  // its lines to open it there. Open/closed is remembered.
  const BACKLINKS_KEY = 'markdown-helper:backlinks-open';
  const backlinksBox = document.getElementById('backlinks');
  const backlinksToggle = document.getElementById('backlinks-toggle');
  const backlinksCount = document.getElementById('backlinks-count');
  const backlinksList = document.getElementById('backlinks-list');
  let backlinksOpen = false;
  try { backlinksOpen = localStorage.getItem(BACKLINKS_KEY) === 'open'; } catch { /* default closed */ }
  let backlinksSeq = 0;

  function applyBacklinksOpen() {
    backlinksToggle.setAttribute('aria-expanded', String(backlinksOpen));
    backlinksList.hidden = !backlinksOpen;
  }

  async function refreshBacklinks() {
    const rel = vaultPathOf(doc?.filePath);
    const show = !!(rel && bridge.vaultBacklinks && (kind === 'markdown' || kind === 'text'));
    backlinksBox.hidden = !show;
    if (!show) return;
    const seq = ++backlinksSeq;
    let items = [];
    try { items = await bridge.vaultBacklinks(doc.filePath); } catch (err) { console.error('Backlinks failed:', err); }
    if (seq !== backlinksSeq) return; // a newer refresh (tab switch) is on its way
    const mentions = items.reduce((n, item) => n + item.count, 0);
    backlinksCount.textContent = items.length
      ? `${mentions} in ${items.length} note${items.length === 1 ? '' : 's'}` : 'none';
    backlinksList.replaceChildren(...items.map((item) => {
      const li = document.createElement('li');
      const note = make('button', 'backlink-note', LinkIndex.stripMd(item.from));
      note.type = 'button';
      note.dataset.path = item.path;
      note.title = `Open ${item.from}`;
      const lines = document.createElement('ul');
      for (const mention of item.mentions) {
        const line = make('button', 'backlink-line', mention.context || '(empty line)');
        line.type = 'button';
        line.dataset.path = item.path;
        line.dataset.line = String(mention.line);
        line.title = `${item.from}, line ${mention.line + 1}`;
        const row = document.createElement('li');
        row.append(line);
        lines.append(row);
      }
      li.append(note, lines);
      return li;
    }));
    if (!items.length) backlinksList.append(make('li', 'backlinks-empty', 'No other notes link here yet.'));
    applyBacklinksOpen();
  }

  backlinksToggle.addEventListener('click', () => {
    backlinksOpen = !backlinksOpen;
    try { localStorage.setItem(BACKLINKS_KEY, backlinksOpen ? 'open' : 'closed'); } catch { /* not remembered */ }
    applyBacklinksOpen();
  });

  backlinksList.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-path]');
    if (!btn) return;
    await openFile(btn.dataset.path);
    if (btn.dataset.line != null && doc.filePath === btn.dataset.path) goToLine(Number(btn.dataset.line));
  });

  /** Puts the cursor at the start of source line `line` (0-based) and scrolls it into view. */
  function goToLine(line) {
    const lines = editor.value.split('\n');
    const n = Math.max(0, Math.min(line, lines.length - 1));
    const offset = lines.slice(0, n).reduce((sum, l) => sum + l.length + 1, 0);
    editor.focus();
    editor.setSelectionRange(offset, offset);
    const top = measureLineTops()[n];
    if (top !== undefined) editor.scrollTop = Math.max(0, top - editor.clientHeight / 3);
  }

  onVaultUpdate.push(refreshBacklinks);

  // ---------- Search Folder (⇧⌘F, the field at the top of the sidebar) ----------
  // Searches every note in the folder (main's index: vault:search, see vault-search.js); open
  // notes with unsaved changes are searched as they are in the editor. While there's a query the
  // results replace the file tree; Esc (or emptying the field) brings the tree back. Clicking a
  // line opens the note with that match selected.
  const searchInput = document.getElementById('folder-search');
  const searchCase = document.getElementById('folder-search-case');
  const searchWord = document.getElementById('folder-search-word');
  const searchResults = document.getElementById('search-results');
  let searchTimer = null;
  let searchSeq = 0;

  async function focusFolderSearch() {
    if (!folder) await openFolder();
    if (!folder) return;
    searchInput.focus();
    searchInput.select();
  }

  function scheduleSearch(delay = 150) {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(runSearch, delay);
  }

  async function runSearch() {
    const query = searchInput.value;
    const active = !!(folder && query.trim());
    searchResults.hidden = !active;
    fileTree.hidden = active;
    if (!active) { searchResults.replaceChildren(); return; }
    const seq = ++searchSeq;
    const unsaved = tabs.filter((t) => t.dirty && t.filePath).map((t) => [t.filePath, textOf(t)]);
    let result = null;
    try {
      result = await bridge.vaultSearch({ query, matchCase: isPressed(searchCase), wholeWord: isPressed(searchWord), unsaved });
    } catch (err) {
      console.error('Search failed:', err);
    }
    if (seq !== searchSeq || !result) return;
    const summary = make('div', 'search-summary', result.totalFiles
      ? `${result.totalMatches} match${result.totalMatches === 1 ? '' : 'es'} in ${result.totalFiles} note${result.totalFiles === 1 ? '' : 's'}${result.truncated ? ` (first ${result.files.length} shown)` : ''}`
      : 'No matches');
    const list = document.createElement('ul');
    for (const file of result.files) {
      const li = document.createElement('li');
      const head = make('button', 'search-file');
      head.type = 'button';
      head.dataset.path = file.abs;
      const slash = file.path.lastIndexOf('/');
      head.append(make('span', 'search-name', file.path.slice(slash + 1)));
      if (slash > 0) head.append(make('span', 'search-dir', file.path.slice(0, slash)));
      if (file.count) head.append(make('span', 'search-count', String(file.count)));
      head.title = file.path;
      const lines = document.createElement('ul');
      for (const hit of file.lines) {
        const btn = make('button', 'search-line');
        btn.type = 'button';
        btn.dataset.path = file.abs;
        btn.dataset.start = String(hit.start);
        btn.dataset.end = String(hit.end);
        btn.dataset.line = String(hit.line);
        let at = 0;
        for (const [from, to] of hit.ranges) {
          btn.append(hit.text.slice(at, from), make('mark', '', hit.text.slice(from, to)));
          at = to;
        }
        btn.append(hit.text.slice(at));
        btn.title = `${file.path}, line ${hit.line + 1}`;
        const row = document.createElement('li');
        row.append(btn);
        lines.append(row);
      }
      li.append(head, lines);
      list.append(li);
    }
    searchResults.replaceChildren(summary, list);
  }

  const isPressed = (btn) => btn.getAttribute('aria-pressed') === 'true';
  for (const btn of [searchCase, searchWord]) {
    btn.addEventListener('mousedown', (e) => e.preventDefault()); // keep the focus in the field
    btn.addEventListener('click', () => {
      btn.setAttribute('aria-pressed', String(!isPressed(btn)));
      scheduleSearch(0);
    });
  }
  searchInput.addEventListener('input', () => scheduleSearch());
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      searchInput.value = '';
      runSearch();
    } else if (e.key === 'Enter' || e.key === 'ArrowDown') {
      e.preventDefault();
      searchResults.querySelector('.search-line, .search-file')?.focus();
    }
  });
  searchResults.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const all = [...searchResults.querySelectorAll('button')];
    const i = all.indexOf(document.activeElement);
    if (e.key === 'ArrowUp' && i <= 0) { searchInput.focus(); return; }
    all[Math.min(all.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1))]?.focus();
  });
  searchResults.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-path]');
    if (!btn) return;
    await openFile(btn.dataset.path);
    if (doc.filePath !== btn.dataset.path || btn.dataset.start == null) return;
    goToLine(Number(btn.dataset.line));
    const start = Number(btn.dataset.start);
    const end = Number(btn.dataset.end);
    if (editor.value.length >= end) editor.setSelectionRange(start, end);
  });
  onVaultUpdate.push(() => { if (folder && searchInput.value.trim()) scheduleSearch(); else if (!folder) runSearch(); });

  // ---------- Graph view (View ▸ Graph of Linked Notes, ⌥⌘G) ----------
  // Every note in the folder as a dot, every link as a line (main's index: vault:graph), laid out
  // by graph-layout.js and drawn on a canvas. Drag the background to pan, scroll or pinch to zoom,
  // drag a dot to move it; hover shows a note's links, a click opens it (a missing note: offers to
  // create it). "This Note" shows the open note and the notes up to two links away. Esc closes.
  const graphView = document.getElementById('graph-view');
  const graphCanvas = document.getElementById('graph-canvas');
  const graphStats = document.getElementById('graph-stats');
  const graphEmpty = document.getElementById('graph-empty');
  const graphUnresolved = document.getElementById('graph-unresolved');
  const GRAPH_KEY = 'markdown-helper:graph';
  const graph = {
    data: null, // from main
    layout: null,
    scope: 'all',
    showUnresolved: false,
    view: { scale: 1, x: 0, y: 0 }, // screen = world * scale + (x, y)
    hover: null,
    drag: null, // { kind: 'pan' | 'node', node, startX, startY, moved }
    alpha: 0,
    frame: 0,
    neighbors: new Map(),
  };
  try {
    const saved = JSON.parse(localStorage.getItem(GRAPH_KEY) || '{}');
    if (saved.scope === 'local') graph.scope = 'local';
    graph.showUnresolved = !!saved.unresolved;
  } catch { /* defaults */ }
  const saveGraphPrefs = () => {
    try { localStorage.setItem(GRAPH_KEY, JSON.stringify({ scope: graph.scope, unresolved: graph.showUnresolved })); } catch { /* not kept */ }
  };

  async function openGraph() {
    if (!folder) await openFolder();
    if (!folder) return;
    graphView.hidden = false;
    graphView.focus();
    await loadGraph({ fit: true });
  }

  function closeGraph() {
    graphView.hidden = true;
    cancelAnimationFrame(graph.frame);
    graph.frame = 0;
    if (editor.offsetParent) editor.focus();
  }

  /** Fetches the graph and lays it out; nodes that were already placed keep their positions. */
  async function loadGraph({ fit = false } = {}) {
    let data = null;
    try { data = await bridge.vaultGraph?.(); } catch (err) { console.error('Graph failed:', err); }
    if (!data || graphView.hidden) return;
    graph.data = data;
    buildGraph({ fit });
  }

  function buildGraph({ fit = false } = {}) {
    const { data } = graph;
    if (!data) return;
    const current = vaultPathOf(doc?.filePath);
    let nodes = data.nodes.filter((n) => graph.showUnresolved || !n.unresolved);
    const keep = new Set(nodes.map((n) => n.id));
    let edges = data.edges.filter((e) => keep.has(e.source) && keep.has(e.target));
    if (graph.scope === 'local') {
      const near = current ? GraphLayout.neighborhood(edges, current, 2) : new Set();
      nodes = nodes.filter((n) => near.has(n.id));
      edges = edges.filter((e) => near.has(e.source) && near.has(e.target));
    }
    const old = new Map((graph.layout?.nodes || []).map((n) => [n.id, n]));
    graph.layout = GraphLayout.createLayout(nodes, edges);
    const meta = new Map(nodes.map((n) => [n.id, n]));
    let placed = 0;
    for (const n of graph.layout.nodes) {
      Object.assign(n, { note: meta.get(n.id).note, unresolved: meta.get(n.id).unresolved });
      const was = old.get(n.id);
      if (was) { n.x = was.x; n.y = was.y; placed += 1; }
    }
    graph.neighbors = new Map(graph.layout.nodes.map((n) => [n.id, new Set()]));
    for (const e of edges) {
      graph.neighbors.get(e.source)?.add(e.target);
      graph.neighbors.get(e.target)?.add(e.source);
    }
    graph.current = current;
    graph.hover = null;
    const links = edges.length;
    graphStats.textContent = `${nodes.length} note${nodes.length === 1 ? '' : 's'} · ${links} link${links === 1 ? '' : 's'}`;
    graphEmpty.hidden = nodes.length > 0;
    graphEmpty.textContent = graph.scope === 'local' && !current
      ? 'Open a note from this folder to see its links.'
      : 'No notes to show.';
    for (const btn of graphView.querySelectorAll('[data-scope]')) btn.setAttribute('aria-pressed', String(btn.dataset.scope === graph.scope));
    graphUnresolved.checked = graph.showUnresolved;
    // A fresh layout settles a little before it's shown, then keeps settling on screen.
    if (placed < nodes.length / 2) graph.layout.run(Math.min(120, 40000 / Math.max(1, nodes.length)));
    graph.alpha = placed < nodes.length / 2 ? 0.6 : 0.3;
    if (fit || !placed) { fitGraph(); graph.fitPending = true; }
    animateGraph();
  }

  function fitGraph() {
    const box = graph.layout?.bounds();
    if (!box) return;
    const w = graphCanvas.clientWidth || 1;
    const h = graphCanvas.clientHeight || 1;
    const pad = 60;
    const scale = Math.min(2, Math.max(0.05, Math.min((w - pad * 2) / Math.max(1, box.maxX - box.minX), (h - pad * 2) / Math.max(1, box.maxY - box.minY))));
    graph.view = {
      scale,
      x: w / 2 - ((box.minX + box.maxX) / 2) * scale,
      y: h / 2 - ((box.minY + box.maxY) / 2) * scale,
    };
    drawGraph();
  }

  function animateGraph() {
    if (graph.frame) return;
    const step = () => {
      graph.frame = 0;
      if (graphView.hidden || !graph.layout) return;
      if (graph.alpha > 0.02) {
        graph.layout.tick(graph.alpha);
        graph.alpha *= 0.985;
        graph.frame = requestAnimationFrame(step);
      } else if (graph.fitPending) {
        graph.fitPending = false;
        fitGraph(); // once settled: the layout has spread out since the first fit
      }
      drawGraph();
    };
    graph.frame = requestAnimationFrame(step);
  }

  const nodeRadius = (n) => 3 + Math.min(9, Math.sqrt(n.degree) * 1.6);
  const graphLabel = (id) => (id.startsWith('?') ? id.slice(1) : LinkIndex.stripMd(LinkIndex.baseOf(id)));

  function drawGraph() {
    const { layout, view } = graph;
    const ctx = graphCanvas.getContext('2d');
    const dpr = window.devicePixelRatio || 1;
    const w = graphCanvas.clientWidth;
    const h = graphCanvas.clientHeight;
    if (graphCanvas.width !== Math.round(w * dpr) || graphCanvas.height !== Math.round(h * dpr)) {
      graphCanvas.width = Math.round(w * dpr);
      graphCanvas.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    if (!layout) return;
    const css = getComputedStyle(document.documentElement);
    const color = (name) => css.getPropertyValue(name).trim();
    const [text, muted, accent, line, bg] = [color('--text'), color('--text-muted'), color('--accent'), color('--border'), color('--bg')];
    const focus = graph.hover;
    const near = focus ? graph.neighbors.get(focus.id) : null;
    const lit = (id) => !focus || id === focus.id || near.has(id);
    ctx.save();
    ctx.translate(view.x, view.y);
    ctx.scale(view.scale, view.scale);
    ctx.lineWidth = 1 / view.scale;
    for (const [i, j] of layout.edges) {
      const a = layout.nodes[i];
      const b = layout.nodes[j];
      const on = focus && (a === focus || b === focus);
      ctx.strokeStyle = on ? accent : line;
      ctx.globalAlpha = focus && !on ? 0.25 : 1;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }
    for (const n of layout.nodes) {
      const r = nodeRadius(n);
      ctx.globalAlpha = lit(n.id) ? 1 : 0.25;
      ctx.beginPath();
      ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
      if (n.unresolved) {
        ctx.fillStyle = bg;
        ctx.fill();
        ctx.strokeStyle = muted;
        ctx.lineWidth = 1.5 / view.scale;
        ctx.stroke();
        ctx.lineWidth = 1 / view.scale;
      } else {
        ctx.fillStyle = n.id === graph.current || n === focus ? accent : muted;
        ctx.fill();
      }
    }
    // Labels: all of them once zoomed in enough, else only the hovered note, its neighbors and the open one.
    const fontSize = 12 / view.scale;
    ctx.font = `${fontSize}px ${color('--font-ui') || 'sans-serif'}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (const n of layout.nodes) {
      const show = view.scale > 0.9 || n === focus || n.id === graph.current || (near && near.has(n.id));
      if (!show) continue;
      ctx.globalAlpha = lit(n.id) ? 1 : 0.3;
      ctx.fillStyle = n === focus || n.id === graph.current ? text : muted;
      ctx.fillText(graphLabel(n.id), n.x, n.y + nodeRadius(n) + 3 / view.scale);
    }
    ctx.restore();
  }

  const graphPoint = (e) => {
    const rect = graphCanvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    return { sx, sy, x: (sx - graph.view.x) / graph.view.scale, y: (sy - graph.view.y) / graph.view.scale };
  };
  const graphNodeAt = (p) => graph.layout?.nodeAt(p.x, p.y, Math.max(8, 14 / graph.view.scale)) || null;

  graphCanvas.addEventListener('pointerdown', (e) => {
    if (!graph.layout || e.button !== 0) return;
    const p = graphPoint(e);
    const node = graphNodeAt(p);
    graph.drag = { kind: node ? 'node' : 'pan', node, startX: p.sx, startY: p.sy, viewX: graph.view.x, viewY: graph.view.y, moved: false };
    graphCanvas.setPointerCapture(e.pointerId);
    if (!node) graphCanvas.classList.add('is-panning');
  });
  graphCanvas.addEventListener('pointermove', (e) => {
    if (!graph.layout) return;
    const p = graphPoint(e);
    const { drag } = graph;
    if (drag) {
      if (Math.hypot(p.sx - drag.startX, p.sy - drag.startY) > 3) { drag.moved = true; graph.fitPending = false; }
      if (drag.kind === 'pan') {
        graph.view.x = drag.viewX + (p.sx - drag.startX);
        graph.view.y = drag.viewY + (p.sy - drag.startY);
        drawGraph();
      } else if (drag.moved) {
        drag.node.fixed = true;
        drag.node.x = p.x;
        drag.node.y = p.y;
        graph.alpha = Math.max(graph.alpha, 0.25);
        animateGraph();
      }
      return;
    }
    const node = graphNodeAt(p);
    if (node !== graph.hover) {
      graph.hover = node;
      graphCanvas.classList.toggle('on-node', !!node);
      graphCanvas.title = node ? (node.unresolved ? `${graphLabel(node.id)} (doesn't exist yet)` : node.id) : '';
      drawGraph();
    }
  });
  graphCanvas.addEventListener('pointerup', (e) => {
    const { drag } = graph;
    graph.drag = null;
    graphCanvas.classList.remove('is-panning');
    if (graphCanvas.hasPointerCapture(e.pointerId)) graphCanvas.releasePointerCapture(e.pointerId);
    if (!drag) return;
    if (drag.node) drag.node.fixed = false;
    if (drag.kind === 'node' && !drag.moved) openGraphNode(drag.node);
  });
  graphCanvas.addEventListener('pointerleave', () => {
    if (graph.drag || !graph.hover) return;
    graph.hover = null;
    drawGraph();
  });
  graphCanvas.addEventListener('wheel', (e) => {
    if (!graph.layout) return;
    e.preventDefault();
    const p = graphPoint(e);
    if (e.ctrlKey || e.metaKey || Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      // Pinch (ctrlKey) or scroll wheel: zoom around the pointer.
      const factor = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.002));
      const scale = Math.min(6, Math.max(0.03, graph.view.scale * factor));
      graph.view.x = p.sx - p.x * scale;
      graph.view.y = p.sy - p.y * scale;
      graph.view.scale = scale;
    } else {
      graph.view.x -= e.deltaX;
    }
    drawGraph();
  }, { passive: false });

  async function openGraphNode(node) {
    if (node.unresolved) {
      closeGraph();
      await followWikilink(node.id.slice(1));
      return;
    }
    closeGraph();
    await openFile(absoluteOf(node.id));
  }

  graphView.addEventListener('click', (e) => {
    const scope = e.target.closest('[data-scope]')?.dataset.scope;
    if (scope && scope !== graph.scope) {
      graph.scope = scope;
      saveGraphPrefs();
      graph.layout = null;
      buildGraph({ fit: true });
      return;
    }
    const action = e.target.closest('[data-graph]')?.dataset.graph;
    if (action === 'fit') { graph.fitPending = false; fitGraph(); }
    else if (action === 'close') closeGraph();
  });
  graphUnresolved.addEventListener('change', () => {
    graph.showUnresolved = graphUnresolved.checked;
    saveGraphPrefs();
    buildGraph();
  });
  graphView.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); closeGraph(); } else if (e.key === '0') fitGraph();
  });
  window.addEventListener('resize', () => { if (!graphView.hidden) drawGraph(); });
  onVaultUpdate.push(() => {
    if (graphView.hidden) return;
    if (!folder) closeGraph(); else loadGraph();
  });

  // ---------- Git sync (bottom of the sidebar, File ▸ Sync Folder with Git ⌃⌘S) ----------
  // Shown when the open folder is in a Git repository: the branch, how many files changed, and
  // commits not yet pushed (↑) or pulled (↓). Sync commits the folder, pulls and pushes (main:
  // git-sync.js); problems (no git, conflicts, no network) come up as a dialog from main.
  const gitBar = document.getElementById('git-bar');
  const gitStatusEl = document.getElementById('git-status');
  const gitSyncBtn = document.getElementById('git-sync');
  let gitBusy = false;
  let gitSeq = 0;

  async function refreshGitStatus() {
    if (!folder || !bridge.gitStatus) { gitBar.hidden = true; return; }
    const seq = ++gitSeq;
    let st = null;
    try { st = await bridge.gitStatus(); } catch (err) { console.error('Git status failed:', err); }
    if (seq !== gitSeq) return;
    gitBar.hidden = !st?.repo;
    if (!st?.repo || gitBusy) return;
    const parts = [st.branch || 'detached'];
    parts.push(st.changed ? `${st.changed} changed` : 'no changes');
    if (st.ahead) parts.push(`↑${st.ahead}`);
    if (st.behind) parts.push(`↓${st.behind}`);
    if (!st.remote) parts.push('no remote');
    gitStatusEl.textContent = st.conflicts ? `${st.conflicts} conflict${st.conflicts === 1 ? '' : 's'}` : parts.join(' · ');
    gitStatusEl.classList.toggle('is-problem', !!st.conflicts);
    gitStatusEl.title = st.upstream ? `${st.branch} → ${st.upstream}` : (st.remote ? `${st.branch} (not pushed yet)` : 'This repository has no remote: Sync only commits.');
  }

  async function runGitSync() {
    if (!folder || gitBusy || !bridge.gitSync) return;
    const unsaved = tabs.filter((t) => t.dirty && vaultPathOf(t.filePath)).length;
    gitBusy = true;
    gitSyncBtn.disabled = true;
    gitStatusEl.textContent = 'Syncing…';
    gitStatusEl.classList.remove('is-problem');
    let result = null;
    try {
      result = await bridge.gitSync(unsaved);
    } catch (err) {
      reportError('sync the folder', err);
    } finally {
      gitBusy = false;
      gitSyncBtn.disabled = false;
    }
    await refreshGitStatus();
    if (result?.ok) {
      const did = [result.committed && 'committed', result.pulled && 'pulled', result.pushed && 'pushed'].filter(Boolean);
      gitStatusEl.textContent = did.length ? `Synced: ${did.join(', ')}` : 'Already in sync';
      setTimeout(refreshGitStatus, 4000);
      refreshFolder();
      if (doc.filePath && !doc.dirty) checkDisk(); // pulled changes to the open note
    }
  }

  gitSyncBtn.addEventListener('click', runGitSync);
  onVaultUpdate.push(refreshGitStatus);
  window.addEventListener('focus', () => { if (folder) refreshGitStatus(); });

  let vaultTimer = null;
  function vaultChanged() {
    clearTimeout(vaultTimer);
    vaultTimer = setTimeout(() => {
      loadVault().catch((err) => console.error('Vault update failed:', err));
      refreshFolder();
    }, 250);
  }

  let refreshing = null;
  async function refreshFolder() {
    if (treeEditing) return null; // don't redraw the tree under an open name field
    if (!folder || refreshing) return refreshing;
    refreshing = bridge.listFolder(folder.path)
      .then(showFolder)
      .catch((err) => console.error('Folder refresh failed:', err)) // e.g. folder deleted
      .finally(() => { refreshing = null; });
    return refreshing;
  }

  function closeFolder() {
    folder = null;
    loadVault();
    expanded.clear();
    sidebar.hidden = true;
    fileTree.replaceChildren();
    bridge.closeFolder?.();
    applySplit(split, false);
    invalidateScrollMap();
  }

  fileTree.addEventListener('click', (e) => {
    const btn = e.target.closest('.tree-item');
    if (!btn) return;
    if (btn.classList.contains('tree-dir')) toggleDir(btn);
    else if (btn.getAttribute('aria-disabled') === 'true') return;
    else if (btn.dataset.path !== doc.filePath) openFile(btn.dataset.path, { focusEditor: false, transient: true });
  });
  // Double-click: open it for real (a click only browses: see tab-list.js).
  fileTree.addEventListener('dblclick', (e) => {
    const btn = e.target.closest('.tree-file');
    if (canOpen(btn)) openFile(btn.dataset.path, { focusEditor: false });
  });

  const canOpen = (btn) => btn?.classList.contains('tree-file') && btn.getAttribute('aria-disabled') !== 'true';

  // Up/Down open the file they land on (like Finder's preview), after a short pause so holding
  // the key doesn't read every file on the way. They browse: one tab is reused for that, and a
  // tab with changes is never replaced (see tab-list.js). Enter opens the file for real.
  let arrowOpenTimer = null;
  function openOnArrow(btn) {
    clearTimeout(arrowOpenTimer);
    if (!canOpen(btn)) return;
    arrowOpenTimer = setTimeout(() => {
      if (document.activeElement === btn && btn.dataset.path !== doc.filePath) {
        openFile(btn.dataset.path, { focusEditor: false, transient: true });
      }
    }, 120);
  }

  // Arrow keys walk the visible items (Up/Down also open files); Left/Right collapse/expand
  // folders; Enter opens a file and moves into the editor.
  fileTree.addEventListener('keydown', (e) => {
    const btn = e.target.closest('.tree-item');
    if (!btn) return;
    const visible = [...fileTree.querySelectorAll('.tree-item')].filter((b) => b.offsetParent !== null);
    const i = visible.indexOf(btn);
    const isDir = btn.classList.contains('tree-dir');
    const isOpen = btn.getAttribute('aria-expanded') === 'true';
    let next = null;
    if (e.key === 'Enter' && canOpen(btn)) {
      e.preventDefault(); // not the button's own click
      clearTimeout(arrowOpenTimer);
      openFile(btn.dataset.path); // (already open: keeps its tab and moves into the editor)
      return;
    }
    if (e.key === 'ArrowDown') next = visible[i + 1];
    else if (e.key === 'ArrowUp') next = visible[i - 1];
    else if (e.key === 'Home') next = visible[0];
    else if (e.key === 'End') next = visible[visible.length - 1];
    else if (e.key === 'ArrowRight' && isDir) {
      if (isOpen) next = visible[i + 1]; else toggleDir(btn, true);
    } else if (e.key === 'ArrowLeft') {
      if (isDir && isOpen) toggleDir(btn, false);
      else next = btn.closest('ul')?.previousElementSibling; // parent folder
    } else return;
    e.preventDefault();
    if (!next) return;
    next.focus();
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') openOnArrow(next);
  });

  document.getElementById('btn-refresh-folder').addEventListener('click', refreshFolder);
  document.getElementById('btn-close-folder').addEventListener('click', closeFolder);

  // ---------- Folder sidebar: right-click menu (new file / folder, rename, trash, …) ----------
  // The menu is built in main (folderMenuTemplate); picks come back as 'folder-action'. Names
  // are typed into a field inside the tree, like Finder and VS Code. The file operations run in
  // main, which refuses anything outside the open folder.
  let treeEditing = null; // the open name field, if any

  const parentDir = (p) => p.slice(0, Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\')));
  const treeItemFor = (p) => [...fileTree.querySelectorAll('.tree-item')].find((b) => b.dataset.path === p);
  /** Tabs whose file is `p`, or is in the folder `p`. */
  const tabsUnder = (p) => tabs.filter((t) => t.filePath && (t.filePath === p || t.filePath.startsWith(p + SEP)));

  sidebar.addEventListener('contextmenu', (e) => {
    if (!folder || !bridge.showFolderMenu || e.target.closest('.tree-name-row')) return;
    e.preventDefault();
    const btn = e.target.closest('.tree-item');
    const target = btn
      ? {
        path: btn.dataset.path,
        type: btn.classList.contains('tree-dir') ? 'dir' : 'file',
        root: false,
        supported: btn.getAttribute('aria-disabled') !== 'true',
      }
      : { path: folder.path, type: 'dir', root: true };
    btn?.classList.add('is-context');
    bridge.showFolderMenu({ x: e.clientX, y: e.clientY, target })
      .finally(() => btn?.classList.remove('is-context'));
  });

  /**
   * An inline name field. Enter commits (onCommit may throw: the error is shown and the field
   * stays), Escape cancels, clicking elsewhere commits a changed name or cancels.
   */
  function nameField({ row, value = '', selectTo, onCommit }) {
    const input = make('input', 'tree-name-input');
    input.type = 'text';
    input.value = value;
    input.spellcheck = false;
    input.setAttribute('aria-label', 'Name');
    row.append(input);
    let busy = false;
    const finish = () => {
      if (treeEditing !== input) return;
      treeEditing = null;
      row.remove();
      refreshFolder();
    };
    const commit = async () => {
      if (busy) return;
      const name = input.value.trim();
      if (!name || name === value) { finish(); return; }
      busy = true;
      try {
        await onCommit(name);
        finish();
      } catch (err) {
        reportError('do that', err);
        input.focus();
      } finally {
        busy = false;
      }
    };
    input.addEventListener('keydown', (e) => {
      e.stopPropagation(); // not the tree's arrow-key navigation
      if (e.key === 'Enter') { e.preventDefault(); commit(); }
      if (e.key === 'Escape') { e.preventDefault(); finish(); }
    });
    // Clicking elsewhere in the window commits (or cancels); switching apps leaves it open.
    input.addEventListener('blur', () => setTimeout(() => {
      if (treeEditing === input && document.hasFocus() && document.activeElement !== input && !busy) commit();
    }, 0));
    treeEditing = input;
    input.focus();
    input.setSelectionRange(0, selectTo ?? value.length);
    return input;
  }

  function treeRow(depth, icon) {
    const row = make('div', 'tree-name-row');
    row.style.setProperty('--depth', String(depth));
    row.innerHTML = icon;
    return row;
  }

  /** New file / folder: a name field at the top of folder `dir` (expanded first). */
  function askNewEntry(dir, kind) {
    let list;
    let depth = 0;
    if (dir === folder.path) {
      list = fileTree.querySelector(':scope > ul');
      if (!list) { // an empty folder shows a message instead of a list
        list = make('ul');
        fileTree.replaceChildren(list);
      }
    } else {
      const btn = treeItemFor(dir);
      if (!btn) return;
      toggleDir(btn, true);
      list = btn.nextElementSibling;
      depth = Number(btn.style.getPropertyValue('--depth')) + 1;
    }
    const li = make('li');
    const row = treeRow(depth, kind === 'folder' ? CHEVRON : DOC_ICON);
    li.append(row);
    list.prepend(li);
    row.scrollIntoView({ block: 'nearest' });
    nameField({
      row,
      onCommit: async (typed) => {
        // A file name without an extension becomes a Markdown file.
        const name = kind === 'file' && !/\.[^.]+$/.test(typed) ? `${typed}.md` : typed;
        const created = await bridge.createEntry(dir, name, kind);
        li.remove();
        if (kind === 'folder') expanded.add(created);
        treeEditing = null;
        await refreshFolder();
        if (kind === 'file') openFile(created);
        else treeItemFor(created)?.focus();
      },
    });
  }

  /** Rename: the item's label becomes a name field, the name selected without its extension. */
  function askRename(target) {
    const btn = treeItemFor(target);
    if (!btn) return;
    const name = btn.querySelector('.tree-label').textContent; // the full name, extension included
    const dot = btn.classList.contains('tree-file') ? name.lastIndexOf('.') : -1;
    const row = treeRow(Number(btn.style.getPropertyValue('--depth')), btn.classList.contains('tree-dir') ? CHEVRON : DOC_ICON);
    btn.hidden = true;
    btn.after(row);
    const input = nameField({
      row,
      value: name,
      selectTo: dot > 0 ? dot : name.length,
      onCommit: async (newName) => {
        // Links pointing at it (or into the folder) can be updated: main asks first.
        const decision = vault && bridge.vaultPrepareRename ? await bridge.vaultPrepareRename(target, newName) : 'keep';
        if (decision === 'cancel') return;
        const oldFiles = vault?.files;
        const renamed = await bridge.renameEntry(target, newName);
        movedOnDisk(target, renamed);
        if (decision === 'update') await updateLinksAfterRename(target, renamed, oldFiles);
      },
    });
    // Cancelled or done: show the item again (a refresh redraws it anyway).
    input.addEventListener('blur', () => setTimeout(() => { if (!row.isConnected) btn.hidden = false; }, 0));
    row.addEventListener('keydown', (e) => { if (e.key === 'Escape') btn.hidden = false; });
  }

  /**
   * After a rename with "Update Links": main rewrites the notes on disk, except notes open with
   * unsaved changes, which are updated here in their tab (still unsaved, one undo step). Open
   * notes main rewrote take the new text as saved. `oldFiles`: the vault's files before.
   */
  async function updateLinksAfterRename(from, to, oldFiles) {
    const dirty = tabs.filter((t) => t.filePath && t.dirty && vaultPathOf(t.filePath));
    let written = [];
    try {
      written = await bridge.vaultApplyRename(dirty.map((t) => t.filePath));
    } catch (err) {
      reportError('update the links', err);
    }
    const setText = (tab, text) => {
      if (tab === doc) {
        replaceRange(0, editor.value.length, text);
        render();
      } else {
        tab.text = text;
        tab.history.record(text, tab.selection);
      }
    };
    for (const w of written) {
      const tab = tabs.find((t) => t.filePath === w.path);
      if (!tab) continue;
      tab.savedContent = w.content; // before the edit, so it counts as saved
      tab.diskMtime = w.mtimeMs;
      setText(tab, w.content);
    }
    const fromRel = vaultPathOf(from);
    const toRel = vaultPathOf(to);
    if (dirty.length && oldFiles && fromRel && toRel) {
      const move = LinkIndex.renameMapper(fromRel, toRel);
      const oldR = LinkIndex.createResolver(oldFiles);
      const newR = LinkIndex.createResolver(oldFiles.map(move));
      for (const tab of dirty) {
        const newRel = vaultPathOf(tab.filePath);
        const oldRel = oldFiles.find((f) => move(f) === newRel) || newRel;
        const current = tab === doc ? editor.value : tab.text;
        const out = LinkIndex.rewriteForRename(current, oldRel, newRel, oldR, newR, move);
        if (out.count) setText(tab, out.text);
      }
    }
    doc.dirty = null;
    updateDirty();
  }

  /** A file or folder was renamed: follow it with the open document and the expanded folders. */
  function movedOnDisk(from, to) {
    for (const p of [...expanded]) {
      if (p === from || p.startsWith(from + SEP)) {
        expanded.delete(p);
        expanded.add(to + p.slice(from.length));
      }
    }
    const moved = tabsUnder(from);
    if (!moved.length) return;
    for (const tab of moved) tab.filePath = to + tab.filePath.slice(from.length);
    if (moved.includes(doc) && fileInfo(doc.filePath)?.kind !== kind) { // e.g. .md → .txt keeps, .md → .json changes
      applyKind(doc.filePath);
      render();
    }
    doc.dirty = null; // report the new names (title bar, tabs, Save)
    updateDirty();
  }

  async function runFolderAction({ action, path: target, type }) {
    if (!folder) return;
    try {
      switch (action) {
        case 'open': await openFile(target); break;
        case 'new-file':
        case 'new-folder':
          askNewEntry(type === 'dir' ? target : parentDir(target), action === 'new-file' ? 'file' : 'folder');
          break;
        case 'rename': askRename(target); break;
        case 'duplicate': {
          const copy = await bridge.duplicateEntry(target);
          await refreshFolder();
          treeItemFor(copy)?.focus();
          break;
        }
        case 'trash':
          if (await bridge.trashEntry(target)) {
            // Open documents keep their text, as unsaved Untitled documents.
            for (const tab of tabsUnder(target)) {
              tab.filePath = null;
              tab.savedContent = null;
              tab.transient = false;
              if (tab !== doc) {
                tab.dirty = true;
                noteRecovery(tab, true);
              }
            }
            doc.dirty = null;
            updateDirty();
            await refreshFolder();
          }
          break;
        case 'reveal': await bridge.revealEntry(target); break;
        case 'copy-path': await bridge.copyEntryPath(target, false); break;
        case 'copy-relative-path': await bridge.copyEntryPath(target, true); break;
        case 'refresh': await refreshFolder(); break;
        case 'close-folder': closeFolder(); break;
        default: break;
      }
    } catch (err) {
      reportError('do that', err);
    }
  }
  // Pick up files added, renamed or deleted elsewhere when coming back to the app.
  window.addEventListener('focus', () => { if (folder) refreshFolder(); });

  // ---------- Starter content ----------
  const welcome = `# Write Markdown. Paste it anywhere.

Type on the left, see the result on the right, then **Copy** it into Docs, Word or email.

## Features

- Live preview with GitHub-flavored Markdown
- Edit on **either side**: changes in the preview update the Markdown
- **Cmd+B** / *Cmd+I* for bold and italic
- **Mermaid diagrams** (see below)
- Dark mode toggle (top right)
- Text tools in the **Edit** menu above the editor (or right-click)

> Tip: select some text before using an **Edit** tool
> to change only your selection.

\`\`\`js
console.log('Hello, Markdown!');
\`\`\`

## Mermaid diagrams

Write a code block marked \`mermaid\` and it's drawn as a diagram:
flowcharts, sequence diagrams, pie charts, mind maps and more.
\`.mmd\` and \`.mermaid\` files open as diagrams too.
**Click a diagram** to zoom in on it (pinch or Cmd-scroll, drag to move, Esc to close).

\`\`\`mermaid
flowchart TD
  subgraph write [Write]
    direction LR
    paste([Paste from a PDF]) --> clean[Clean Up Pasted Text]
  end
  write --> edit[Edit in either pane]
  edit --> check{Looks right?}
  check -- Not yet --> edit
  check -- Yes --> copy[Copy]
  copy --> anywhere
  subgraph anywhere [Paste anywhere]
    docs(Google Docs)
    word(Word)
    mail(Email)
  end
\`\`\`

| Shortcut | Action |
| -------- | ------ |
| Cmd + Z  | Undo   |
| Tab      | Indent |
| Cmd + O  | Open   |
| Cmd + S  | Save   |
`;
  // The welcome text counts as "unchanged", so closing right away won't prompt, and the first
  // file opened takes its tab. Windows from File ▸ New Window (?blank) start empty instead.
  openDocument(null, new URLSearchParams(location.search).has('blank') ? '' : welcome, '\n');
  // Unsaved text left over from an earlier session (see "Recovering unsaved text").
  bridge.listRecovery?.().then(showRecoveryBar).catch(console.error);
})();
