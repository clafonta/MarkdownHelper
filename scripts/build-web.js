#!/usr/bin/env node
// Builds the web version (an installable PWA for phones and browsers) into dist-web/: the
// desktop app's renderer and shared modules, unchanged, plus src/web/ (the browser bridge, HTML
// menus, GitHub sync, phone layout, service worker). Host dist-web/ on any static HTTPS server
// (GitHub Pages works) and open it in Safari → Share → Add to Home Screen.
//
//   node scripts/build-web.js            (runs scripts/vendor.js first if src/vendor is missing)
//   npm run web                          (same, then serves dist-web/ on http://localhost:8080)
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const out = path.join(root, 'dist-web');
const src = (...p) => path.join(root, 'src', ...p);

if (!fs.existsSync(src('vendor', 'mermaid.min.js'))) execFileSync(process.execPath, [path.join(__dirname, 'vendor.js')], { stdio: 'inherit' });

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(path.join(out, 'vendor'), { recursive: true });

const copy = (from, to) => {
  fs.mkdirSync(path.dirname(path.join(out, to)), { recursive: true });
  fs.copyFileSync(from, path.join(out, to));
};

// The renderer, as is (index.html is rewritten below).
for (const entry of fs.readdirSync(src('renderer'), { withFileTypes: true })) {
  if (entry.isDirectory()) {
    for (const f of fs.readdirSync(src('renderer', entry.name))) copy(src('renderer', entry.name, f), `${entry.name}/${f}`);
  } else if (entry.name !== 'index.html') {
    copy(src('renderer', entry.name), entry.name);
  }
}
// Shared modules (one folder up in the desktop app).
const SHARED = ['file-types.js', 'text-format.js', 'link-index.js', 'vault-search.js', 'menus.js'];
for (const f of SHARED) copy(src(f), f);
// Browser-only parts.
const WEB = ['web-menu.js', 'github-sync.js', 'web-bridge.js', 'web-app.js', 'web.css', 'sw.js'];
for (const f of WEB) copy(src('web', f), f);
// Libraries.
for (const f of fs.readdirSync(src('vendor'))) copy(src('vendor', f), `vendor/${f}`);
copy(path.join(root, 'node_modules/marked/lib/marked.umd.js'), 'vendor/marked.umd.js');
copy(path.join(root, 'node_modules/dompurify/dist/purify.min.js'), 'vendor/purify.min.js');
copy(path.join(root, 'build/icon.png'), 'icon-1024.png');

// mermaid-render.js loads the bundle by a path relative to the renderer folder.
const mermaidRender = path.join(out, 'mermaid-render.js');
fs.writeFileSync(mermaidRender, fs.readFileSync(mermaidRender, 'utf8').replace("'../vendor/mermaid.min.js'", "'vendor/mermaid.min.js'"));

// index.html: library and shared-module paths, the web scripts around renderer.js, PWA tags, CSP.
let html = fs.readFileSync(src('renderer', 'index.html'), 'utf8');
const replace = (from, to) => {
  if (!html.includes(from)) throw new Error(`build-web: index.html no longer contains ${from}`);
  html = html.replace(from, to);
};
replace('../../node_modules/marked/lib/marked.umd.js', 'vendor/marked.umd.js');
replace('../../node_modules/dompurify/dist/purify.min.js', 'vendor/purify.min.js');
html = html.replace(/src="\.\.\/vendor\//g, 'src="vendor/');
for (const f of SHARED.filter((f) => f !== 'menus.js')) replace(`src="../${f}"`, `src="${f}"`);
replace('  <script src="renderer.js"></script>', [
  '  <script src="menus.js"></script>',
  '  <script src="web-menu.js"></script>',
  '  <script src="github-sync.js"></script>',
  '  <script src="web-bridge.js"></script>',
  '  <script src="renderer.js"></script>',
  '  <script src="web-app.js"></script>',
].join('\n'));
replace('<link rel="stylesheet" href="styles.css" />', [
  '<link rel="stylesheet" href="styles.css" />',
  '  <link rel="stylesheet" href="web.css" />',
  '  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />',
  '  <meta name="theme-color" content="#f6f5f1" />',
  '  <meta name="apple-mobile-web-app-capable" content="yes" />',
  '  <meta name="apple-mobile-web-app-status-bar-style" content="default" />',
  '  <meta name="apple-mobile-web-app-title" content="Markdown" />',
  '  <link rel="manifest" href="manifest.webmanifest" />',
  '  <link rel="apple-touch-icon" href="icon-1024.png" />',
  '  <link rel="icon" href="icon-1024.png" />',
].join('\n'));
replace("default-src 'self'; script-src 'self';", "default-src 'self'; script-src 'self'; connect-src 'self' https://api.github.com; worker-src 'self'; frame-src 'self' blob: data:;");
fs.writeFileSync(path.join(out, 'index.html'), html);

fs.writeFileSync(path.join(out, 'manifest.webmanifest'), `${JSON.stringify({
  name: 'Markdown Helper',
  short_name: 'Markdown',
  start_url: './',
  scope: './',
  display: 'standalone',
  background_color: '#ffffff',
  theme_color: '#f6f5f1',
  icons: [{ src: 'icon-1024.png', sizes: '1024x1024', type: 'image/png', purpose: 'any' }],
}, null, 2)}\n`);

// Everything the service worker keeps for offline use.
const files = [];
const walk = (dir, rel = '') => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const r = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) walk(path.join(dir, entry.name), r);
    else if (!['sw.js', 'files.json'].includes(r) && !/LICENSE|\.txt$/.test(r)) files.push(r);
  }
};
walk(out);
files.push('./');
fs.writeFileSync(path.join(out, 'files.json'), `${JSON.stringify(files.sort(), null, 1)}\n`);

console.log(`build-web: ${files.length} files in ${path.relative(root, out)}/`);
