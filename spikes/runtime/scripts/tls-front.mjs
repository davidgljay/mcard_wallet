// Local-only TLS front for a wallet-service instance: the relay forwards only
// to https:// gateways (relay/src/utils/oblivious_targets.ts), so the OHTTP
// run puts this in front of each local wallet-service. The relay trusts the
// self-signed cert through NODE_EXTRA_CA_CERTS (verification stays on).
//   PORT=4443 TARGET=http://localhost:3002 CERT=cert.pem KEY=key.pem node scripts/tls-front.mjs
import https from 'node:https';
import http from 'node:http';
import fs from 'node:fs';
const PORT = Number(process.env.PORT ?? 4443);
const target = new URL(process.env.TARGET ?? 'http://localhost:3002');
https
  .createServer({ cert: fs.readFileSync(process.env.CERT), key: fs.readFileSync(process.env.KEY) }, (req, res) => {
    const p = http.request(
      { host: target.hostname, port: target.port, path: req.url, method: req.method, headers: { ...req.headers, host: target.host } },
      (r) => {
        res.writeHead(r.statusCode ?? 502, r.headers);
        r.pipe(res);
      }
    );
    p.on('error', (e) => {
      res.writeHead(502);
      res.end(String(e));
    });
    req.pipe(p);
  })
  .listen(PORT, '127.0.0.1', () => console.log(`tls-front https://localhost:${PORT} -> ${target.href}`));
