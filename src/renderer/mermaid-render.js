/**
 * Mermaid diagrams for the preview (window.MermaidRender; DOM-dependent).
 *
 * - The 5 MB mermaid bundle (src/vendor/, copied by scripts/vendor.js) is only loaded the first
 *   time a diagram is shown.
 * - Diagrams render one at a time (mermaid uses a shared scratch element) and are cached by
 *   theme + source, so re-rendering the preview while typing elsewhere doesn't redraw them.
 * - Results are SVG strings meant for an <img> (data: URL): an image can't run scripts or leak
 *   styles into the app. An image can't load font files either, so the brand fonts (Inter for
 *   labels, Space Grotesk for titles) are embedded in each SVG as base64 @font-face rules.
 *   securityLevel 'strict' and htmlLabels off keep the SVG plain (no HTML in <foreignObject>),
 *   which also lets Copy turn it into a PNG through a canvas.
 */
(function (root) {
  const SCRIPT = '../vendor/mermaid.min.js';
  const CACHE_LIMIT = 100;

  let loading = null;
  function load() {
    if (root.mermaid) return Promise.resolve(root.mermaid);
    loading ??= new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = SCRIPT;
      script.onload = () => resolve(root.mermaid);
      script.onerror = () => { loading = null; reject(new Error('The Mermaid library could not be loaded.')); };
      document.head.append(script);
    });
    return loading;
  }

  const cache = new Map(); // `${theme}\n${source}` → { svg, width, height } | { error }
  let queue = Promise.resolve();
  let counter = 0;
  let configuredTheme = null;

  // Fonts. Mermaid sizes every box by measuring its label in this page (where fonts.css has
  // loaded Inter), so the same font must be embedded in the SVG, or the image would draw a
  // fallback at different widths (clipped labels). If the fonts can't be had, a system font
  // (the same in both places) is used instead.
  const SYSTEM_FONT = '-apple-system, BlinkMacSystemFont, "Helvetica Neue", Helvetica, Arial, sans-serif';
  const BRAND_FONT = `Inter, ${SYSTEM_FONT}`;
  const TITLE_FONT = `"Space Grotesk", ${BRAND_FONT}`;
  // Titles (pie, Gantt, front-matter `title:`) in the heading face, like the app's headings.
  const TITLE_CSS = `[class$="TitleText"], .titleText { font-family: ${TITLE_FONT}; font-weight: 600; }`;
  // Same split as fonts.css: Latin always, Latin Extended only when the diagram uses it.
  const LATIN = 'U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD';
  const LATIN_EXT = 'U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+0304, U+0308, U+0329, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C4, U+2113, U+2C60-2C7F, U+A720-A7FF';
  const USES_EXT = /[\u0100-\u02FF\u1D00-\u1DBF\u1E00-\u1EFF\u2C60-\u2C7F\uA720-\uA7FF\u20A0-\u20C4\u2113]/;
  const HAS_TITLE = /<text\b[^>]*class="[^"]*(?:TitleText|titleText)[^"]*"[^>]*>\s*[^<\s]/;

  let fonts = null; // { inter, interExt, grotesk, groteskExt } (base64), or false if unavailable
  async function loadFonts() {
    if (fonts !== null) return fonts;
    try {
      fonts = await root.markdownHelper.diagramFonts();
    } catch (err) {
      console.error('Diagram fonts unavailable, using a system font:', err);
      fonts = false;
    }
    return fonts;
  }

  const face = (family, data, range) => `@font-face { font-family: '${family}'; font-weight: 400 700; src: url(data:font/woff2;base64,${data}) format('woff2'); unicode-range: ${range}; }`;

  /** The SVG with @font-face rules for the faces it uses, right after the opening tag. */
  function embedFonts(svg, source) {
    const ext = USES_EXT.test(source);
    const rules = [face('Inter', fonts.inter, LATIN)];
    if (ext) rules.push(face('Inter', fonts.interExt, LATIN_EXT));
    if (HAS_TITLE.test(svg)) {
      rules.push(face('Space Grotesk', fonts.grotesk, LATIN));
      if (ext) rules.push(face('Space Grotesk', fonts.groteskExt, LATIN_EXT));
    }
    return svg.replace(/^<svg\b[^>]*>/, (tag) => `${tag}<style>${rules.join('')}</style>`);
  }

  // The diagram look: quiet surfaces, soft borders and shadows, rounded corners; brand color as
  // accents (decisions Amber, circles Signal, Gantt bars Signal / Amber). One palette per theme
  // feeds both mermaid's themeVariables and the extra CSS below (diagramCss).
  const PALETTES = {
    light: {
      dark: false,
      bg: '#ffffff',
      text: '#1b1f24', // Graphite
      muted: '#5b6470', // Slate
      surface: '#ffffff',
      border: '#d3d8df',
      edge: '#8a93a0',
      shadow: 'rgba(16, 24, 40, 0.07)',
      cluster: '#f8f7f4', clusterBorder: '#e6e3dc', // Paper
      decision: '#fff7e6', decisionBorder: '#f1c062', // Amber tint
      circle: '#eef1ff', circleBorder: '#a3b0ff', // Signal tint
      note: '#fff6dc', noteBorder: '#f0d48a',
      accent: '#3d5afe', // Signal
      task: '#e6ebff', taskBorder: '#a3b0ff',
      active: '#cdd5ff', activeBorder: '#3d5afe',
      done: '#f0f1f3', doneBorder: '#d3d8df',
      crit: '#ffedc9', critBorder: '#f59f00',
      grid: '#eceef1', band: '#fafaf8',
    },
    dark: {
      dark: true,
      bg: '#1b1f24', // Graphite
      text: '#f6f5f1', // Paper
      muted: '#b8bec7', // Mist
      surface: '#242930',
      border: '#3e4550',
      edge: '#8b95a3',
      shadow: 'rgba(0, 0, 0, 0.35)',
      cluster: '#1f2329', clusterBorder: '#333a44',
      decision: '#332b1b', decisionBorder: '#8f6f2c',
      circle: '#252c4a', circleBorder: '#5a6cdb',
      note: '#3a3220', noteBorder: '#5c4c22',
      accent: '#6b82ff', // Signal Light
      task: '#27305c', taskBorder: '#5a6cdb',
      active: '#34418f', activeBorder: '#8195ff',
      done: '#2a3038', doneBorder: '#3e4550',
      crit: '#3e3220', critBorder: '#f59f00',
      grid: '#2c323a', band: '#20252b',
    },
  };

  // Mid tones, so the labels (Graphite) read on every slice, in both themes.
  const PIE = {
    pie1: '#7088ff', pie2: '#f8b84a', pie3: '#a9b1bc', pie4: '#b3bfff', pie5: '#fdd88f', pie6: '#8e98a5',
    pie7: '#d9dfff', pie8: '#f3c877', pie9: '#d3d8df', pie10: '#95a6ff', pie11: '#e5a93f', pie12: '#c3c9d1',
    pieOpacity: '1', pieSectionTextColor: '#1b1f24',
  };

  /** mermaid themeVariables (theme 'base') for a palette. */
  function themeVariables(c) {
    return {
      darkMode: c.dark,
      fontSize: '15px',
      background: c.bg,
      textColor: c.text,
      primaryColor: c.surface,
      primaryBorderColor: c.border,
      primaryTextColor: c.text,
      gradientStart: c.border, gradientStop: c.border, // mermaid 12's "neo" look: one-color borders
      dropShadow: `drop-shadow(0 1px 2px ${c.shadow})`,
      secondaryColor: c.decision,
      secondaryBorderColor: c.decisionBorder,
      secondaryTextColor: c.text,
      tertiaryColor: c.cluster,
      tertiaryBorderColor: c.clusterBorder,
      tertiaryTextColor: c.text,
      lineColor: c.edge,
      edgeLabelBackground: c.bg,
      clusterBkg: c.cluster,
      clusterBorder: c.clusterBorder,
      titleColor: c.muted,
      noteBkgColor: c.note,
      noteBorderColor: c.noteBorder,
      noteTextColor: c.text,
      actorBkg: c.surface,
      actorBorder: c.border,
      actorTextColor: c.text,
      actorLineColor: c.border,
      signalColor: c.muted,
      signalTextColor: c.text,
      labelBoxBkgColor: c.cluster,
      labelBoxBorderColor: c.clusterBorder,
      labelTextColor: c.muted,
      loopTextColor: c.muted,
      activationBkgColor: c.circle,
      activationBorderColor: c.circleBorder,
      ...PIE,
      pieOuterStrokeColor: c.bg, pieStrokeColor: c.bg, pieStrokeWidth: '2px', pieOuterStrokeWidth: '0px',
      pieTitleTextColor: c.text, pieLegendTextColor: c.text,
      // Gantt
      taskBkgColor: c.task, taskBorderColor: c.taskBorder, taskTextColor: c.text, taskTextDarkColor: c.text,
      taskTextLightColor: c.text, taskTextOutsideColor: c.text, taskTextClickableColor: c.accent,
      activeTaskBkgColor: c.active, activeTaskBorderColor: c.activeBorder,
      doneTaskBkgColor: c.done, doneTaskBorderColor: c.doneBorder,
      critBkgColor: c.crit, critBorderColor: c.critBorder,
      sectionBkgColor: c.band, sectionBkgColor2: c.bg, altSectionBkgColor: c.bg,
      gridColor: c.grid, todayLineColor: c.critBorder,
      // State diagrams
      stateBkg: c.surface, stateBorder: c.border, transitionColor: c.edge, transitionLabelColor: c.muted,
      specialStateColor: c.text, innerEndBackground: c.text,
    };
  }

  /**
   * What themeVariables can't say (mermaid scopes it to the diagram): rounded corners, softer
   * strokes and shadows, muted secondary text. Geometry (rx) only: never font sizes or weights,
   * since mermaid has already sized every box to its label. A diagram's own `style` / classDef
   * (inline styles) still wins.
   */
  function diagramCss(c) {
    const shadow = `filter: drop-shadow(0 1px 2px ${c.shadow}) drop-shadow(0 2px 6px ${c.shadow});`;
    return `
      .node rect, .node polygon, .node circle, .node ellipse, .node path { stroke-width: 1.25px; ${shadow} }
      :where(rect) { rx: 5px; ry: 5px; }
      :where(path, polygon, polyline, line) { stroke-linejoin: round; stroke-linecap: round; }
      .node rect { rx: 10px; ry: 10px; }
      .node polygon, .node path.mdh-polygon { fill: ${c.decision}; stroke: ${c.decisionBorder}; }
      .node circle, .node ellipse { fill: ${c.circle}; stroke: ${c.circleBorder}; }
      .node .state-start, .node circle.state-start { fill: ${c.text}; stroke: ${c.text}; filter: none; }
      g[class="outer-path"] > g > path { fill: ${c.text}; stroke: ${c.text}; } /* a state diagram's end dot */
      .cluster rect { rx: 14px; ry: 14px; stroke-width: 1px; }
      .cluster-label text, .cluster-label tspan { fill: ${c.muted}; }
      .flowchart-link, .transition, .relation, .edgePaths path { stroke-width: 1.5px; stroke-linecap: round; stroke-linejoin: round; }
      .edgeLabel .label rect.background, .edgeLabel rect, .labelBkg { rx: 5px; ry: 5px; opacity: 1; fill: ${c.bg}; }
      .edgeLabel text, .edgeLabel tspan { fill: ${c.muted}; }
      .divider path, .divider line { stroke: ${c.border}; }
      rect.actor { rx: 10px; ry: 10px; stroke-width: 1.25px; ${shadow} }
      .actor-line { stroke-dasharray: 3 5; stroke-linecap: round; }
      .messageLine0, .messageLine1 { stroke-width: 1.5px; stroke-linecap: round; }
      rect.note { rx: 8px; ry: 8px; }
      .labelBox { rx: 4px; ry: 4px; }
      .loopLine { stroke: ${c.border}; stroke-dasharray: 4 4; }
      [class^="activation"] { rx: 3px; ry: 3px; }
      rect.task { rx: 6px; ry: 6px; stroke-width: 1px; }
      .grid .tick line { stroke: ${c.grid}; opacity: 1; }
      .grid .tick text { fill: ${c.muted}; }
      .grid path { stroke: none; }
      .sectionTitle { fill: ${c.muted}; }
      .pieCircle { stroke: ${c.bg}; stroke-width: 2px; }
      .pieOuterCircle { stroke: none; }
    `;
  }

  // No sharp corners anywhere: CSS rounds rects; polygons and straight-edged paths (diamonds,
  // hexagons, parallelograms, triangles, class boxes…) are redrawn with rounded corners
  // (round-corners.js). Arrowheads (markers, drawn in their own small units) get a small radius.
  const CORNER_RADIUS = 7;
  const MARKER_RADIUS = 1;
  const SKIP_INSIDE = 'pattern, symbol, clipPath, mask';
  const radiusFor = (el) => (el.closest('marker') ? MARKER_RADIUS : CORNER_RADIUS);
  // A fill-only path (rough.js draws a shape's fill and outline as two paths) is closed by its
  // fill; only those are closed for rounding: closing a stroked path would draw a new edge.
  const paint = (el, prop) => el.getAttribute(prop)
    ?? (el.getAttribute('style') || '').match(new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`))?.[1];
  const fillOnly = (el) => {
    const fill = paint(el, 'fill')?.trim(); const stroke = paint(el, 'stroke')?.trim();
    return !!fill && fill !== 'none' && (stroke === 'none' || paint(el, 'stroke-width')?.trim() === '0');
  };
  const SVG_NS = 'http://www.w3.org/2000/svg';

  function roundShapes(svg) {
    const RC = root.RoundCorners;
    if (!RC) return svg;
    try {
      const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
      const top = doc.documentElement;
      if (top.nodeName !== 'svg' || doc.querySelector('parsererror')) return svg;
      let changed = false;
      for (const poly of top.querySelectorAll('polygon')) {
        if (poly.closest(SKIP_INSIDE)) continue;
        const d = RC.roundPolygon(poly.getAttribute('points') || '', radiusFor(poly));
        if (!d) continue;
        const path = doc.createElementNS(SVG_NS, 'path');
        for (const { name, value } of [...poly.attributes]) if (name !== 'points') path.setAttribute(name, value);
        path.setAttribute('d', d);
        path.classList.add('mdh-polygon'); // keeps the `.node polygon` look (diagramCss)
        poly.replaceWith(path);
        changed = true;
      }
      for (const path of top.querySelectorAll('path')) {
        if (path.closest(SKIP_INSIDE) || path.classList.contains('mdh-polygon')) continue;
        const d = RC.roundPath(path.getAttribute('d') || '', radiusFor(path), { filled: fillOnly(path) });
        if (d) { path.setAttribute('d', d); changed = true; }
      }
      return changed ? new XMLSerializer().serializeToString(top) : svg;
    } catch (err) {
      console.error('Could not round diagram corners:', err);
      return svg;
    }
  }

  const THEMES = { light: themeVariables(PALETTES.light), dark: themeVariables(PALETTES.dark) };

  /** Reads the diagram's natural size from its viewBox. */
  function sizeOf(svg) {
    const box = svg.match(/viewBox="[-\d.]+\s+[-\d.]+\s+([\d.]+)\s+([\d.]+)"/);
    return box ? { width: Math.ceil(Number(box[1])), height: Math.ceil(Number(box[2])) } : { width: 600, height: 400 };
  }

  async function renderNow(mermaid, source, theme) {
    const brand = !!(await loadFonts());
    const fontFamily = brand ? BRAND_FONT : SYSTEM_FONT;
    if (brand) {
      // Measure with the real faces: load the ones this diagram's characters need first.
      await Promise.all([document.fonts.load('15px Inter', source), document.fonts.load('600 20px "Space Grotesk"', source)]);
    }
    if (configuredTheme !== theme) {
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        theme: 'base',
        themeVariables: { ...THEMES[theme === 'dark' ? 'dark' : 'light'], fontFamily },
        fontFamily,
        themeCSS: diagramCss(PALETTES[theme === 'dark' ? 'dark' : 'light']) + (brand ? TITLE_CSS : ''),
        htmlLabels: false,
        flowchart: { htmlLabels: false, curve: 'basis', padding: 14, nodeSpacing: 46, rankSpacing: 52 },
        // No second row of participants at the bottom; a little more air between messages.
        sequence: { mirrorActors: false, actorMargin: 60, boxMargin: 12, noteMargin: 12, messageMargin: 40 },
        gantt: { fontSize: 13, sectionFontSize: 13, barHeight: 24, barGap: 8, leftPadding: 80, axisFormat: '%b %d' },
      });
      configuredTheme = theme;
    }
    const id = `mdh-mermaid-${(counter += 1)}`;
    try {
      await mermaid.parse(source); // throws a readable error; render() would also add an error SVG to the page
      const { svg: drawn } = await mermaid.render(id, source);
      const svg = roundShapes(drawn);
      return { svg: brand ? embedFonts(svg, source) : svg, ...sizeOf(svg) };
    } catch (err) {
      const message = String(err?.message || err).trim();
      return { error: message || 'This diagram has a syntax error.' };
    } finally {
      // render() leaves scratch elements behind when it fails.
      for (const leftover of [document.getElementById(id), document.getElementById(`d${id}`)]) leftover?.remove();
    }
  }

  /** Resolves to { svg, width, height } or { error } for one diagram. Never rejects. */
  function render(source, theme = 'light') {
    const key = `${theme}\n${source}`;
    if (cache.has(key)) return Promise.resolve(cache.get(key));
    const job = queue.then(async () => {
      if (cache.has(key)) return cache.get(key);
      let result;
      try {
        result = await renderNow(await load(), source, theme);
      } catch (err) {
        result = { error: String(err?.message || err) };
      }
      cache.set(key, result);
      if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
      return result;
    });
    queue = job;
    return job;
  }

  /** The cached result, if this diagram was already rendered with this theme. */
  const cached = (source, theme = 'light') => cache.get(`${theme}\n${source}`) || null;

  const svgUrl = (svg) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

  /** PNG data URL of an SVG (for pasting into apps that don't take SVG), at `scale`× size. */
  function toPng({ svg, width, height }, scale = 2) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(width * scale);
        canvas.height = Math.round(height * scale);
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff'; // documents and e-mails are white; a transparent PNG can vanish
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        try { resolve(canvas.toDataURL('image/png')); } catch (err) { reject(err); }
      };
      img.onerror = () => reject(new Error('Could not convert the diagram to an image.'));
      img.src = svgUrl(svg);
    });
  }

  /**
   * The SVG as a file of its own (Copy SVG): mermaid sizes the root as width="100%" with a
   * max-width style, which design apps read as "as wide as the page". Give it its real size.
   */
  function standaloneSvg({ svg, width, height }) {
    return svg.replace(/^<svg\b[^>]*>/, (tag) => tag
      .replace(/\swidth="[^"]*"/, '')
      .replace(/\sheight="[^"]*"/, '')
      .replace(/\sstyle="max-width:[^"]*"/, '')
      .replace(/^<svg/, `<svg width="${width}" height="${height}"`));
  }

  root.MermaidRender = { render, cached, svgUrl, toPng, standaloneSvg };
})(window);
