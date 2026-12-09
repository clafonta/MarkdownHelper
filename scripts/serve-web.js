#!/usr/bin/env node
// Serves dist-web/ (scripts/build-web.js) at http://localhost:8080 for trying the web version.
// localhost counts as a secure origin, so the service worker and clipboard work. To try it on a
// phone, host dist-web/ on HTTPS (e.g. GitHub Pages): browsers need HTTPS for those features.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const dir = path.join(__dirname, '..', 'dist-web');
const port = Number(process.env.PORT) || 8080;
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png',
  '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.txt': 'text/plain; charset=utf-8',
};

http.createServer((req, res) => {
  const url = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const file = path.join(dir, url.endsWith('/') ? `${url}index.html` : url);
  if (!file.startsWith(dir + path.sep)) { res.writeHead(403).end(); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404).end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}).listen(port, () => console.log(`Markdown Helper (web): http://localhost:${port}/`));
