// Serves ./dist and reverse-proxies /ws/* (wallet service) and /relay/* so the
// browser stays same-origin: wallet-service sends no CORS headers.
//   PORT=8099 WS_TARGET=http://localhost:3002 node scripts/serve.mjs
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const PORT = Number(process.env.PORT ?? 8099);
const WS_TARGET = new URL(process.env.WS_TARGET ?? 'http://localhost:3002');
const RELAY_TARGET = process.env.RELAY_TARGET ? new URL(process.env.RELAY_TARGET) : null;
const types = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.map': 'application/json', '.ico': 'image/x-icon', '.png': 'image/png' };

function proxy(req, res, target, prefix) {
  const p = http.request({ host: target.hostname, port: target.port, path: req.url.slice(prefix.length) || '/', method: req.method, headers: { ...req.headers, host: target.host } }, (r) => {
    res.writeHead(r.statusCode ?? 502, r.headers);
    r.pipe(res);
  });
  p.on('error', (e) => { res.writeHead(502); res.end(String(e)); });
  req.pipe(p);
}
http.createServer((req, res) => {
  if (req.url.startsWith('/ws/')) return proxy(req, res, WS_TARGET, '/ws');
  if (req.url.startsWith('/relay/') && RELAY_TARGET) return proxy(req, res, RELAY_TARGET, '/relay');
  let f = path.join(root, decodeURIComponent(req.url.split('?')[0]));
  if (!f.startsWith(root)) { res.writeHead(403); return res.end(); }
  if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(root, 'index.html');
  res.writeHead(200, { 'content-type': types[path.extname(f)] ?? 'application/octet-stream' });
  fs.createReadStream(f).pipe(res);
}).listen(PORT, () => console.log(`spike on http://localhost:${PORT}, /ws -> ${WS_TARGET.href}`));
