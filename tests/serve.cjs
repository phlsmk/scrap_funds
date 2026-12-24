'use strict';
// A tiny static file server for the repository root.
//
//   const { serve } = require('./serve.cjs');
//   const server = await serve();            // ephemeral port on 127.0.0.1
//   server.url                               // "http://127.0.0.1:41873"
//   await server.close();
//
// From the command line: `node tests/serve.cjs [port]` (default 8080).

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

function resolveFile(root, urlPath) {
  let rel;
  try {
    rel = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (rel.includes('\0')) return null;
  const file = path.resolve(root, '.' + path.posix.normalize('/' + rel));
  if (file !== root && !file.startsWith(root + path.sep)) return null;
  // nothing hidden (.git and friends) is ever served
  if (path.relative(root, file).split(path.sep).some((part) => part.startsWith('.') && part !== '.')) return null;
  return file;
}

/**
 * @param {{root?: string, port?: number, host?: string}} [opts]
 * @returns {Promise<{url: string, port: number, requests: string[], close: () => Promise<void>}>}
 */
function serve({ root = ROOT, port = 0, host = '127.0.0.1' } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    requests.push(url.pathname);
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' }).end();
      return;
    }
    let file = resolveFile(root, url.pathname);
    const send = (status, body, type) => {
      res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : body);
    };
    if (!file) return send(404, 'Not found', 'text/plain; charset=utf-8');
    fs.stat(file, (err, stat) => {
      if (!err && stat.isDirectory()) file = path.join(file, 'index.html');
      fs.readFile(file, (err2, data) => {
        if (err2) return send(404, 'Not found', 'text/plain; charset=utf-8');
        return send(200, data, TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream');
      });
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const actual = server.address().port;
      resolve({
        url: `http://${host}:${actual}`,
        port: actual,
        requests,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });
}

module.exports = { serve, ROOT };

if (require.main === module) {
  const port = Number(process.argv[2] || process.env.PORT || 8080);
  serve({ port }).then(
    (s) => console.log(`Punt is at ${s.url}/  (Ctrl+C to stop)`),
    (e) => {
      console.error(String(e && e.message ? e.message : e));
      process.exit(1);
    },
  );
}
