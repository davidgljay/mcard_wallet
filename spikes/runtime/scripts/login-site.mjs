// Local test login site for the card-login step of the OHTTP run. Serves, over
// https on port 443 (the only port the gateway's fetcher allows), a signed
// AuthenticationRequest at /login/r/<id> and a signed LoginServiceMetadata at
// /.well-known/membership-login, both as JSON. The name must resolve to this
// machine (an /etc/hosts line), and the wallet-service that fetches it needs
// FETCH_ALLOW_PRIVATE_FOR_TESTS=1 (with WALLET_SERVICE_INSECURE_DEV=1) and the
// cert in NODE_EXTRA_CA_CERTS: the fetcher refuses loopback otherwise.
//   SITE_HOST=login.spike.test CERT=site.pem KEY=site-key.pem node scripts/login-site.mjs
// Logs only counts (GET /stats returns them); a request_uri is a capability.
import https from 'node:https';
import fs from 'node:fs';
import { mlDsa44GenerateKeypair, mlDsa44Sign, canonicalize, keccak256, bytesToBase64Url } from '@membership-card-protocol/app-sdk';

const HOST = process.env.SITE_HOST ?? 'login.spike.test';
const PORT = Number(process.env.SITE_PORT ?? 443);
const ORIGIN = `https://${HOST}`;
const server = mlDsa44GenerateKeypair();
const b64 = bytesToBase64Url;
const sign = (obj) => b64(mlDsa44Sign(server.secretKey, canonicalize(obj)));
const stats = { requests: 0, wellKnown: 0, byUserAgent: {} };

function loginRequest() {
  const unsigned = {
    dcql_query: { credentials: [{ id: 'm', format: 'mcard', meta: { policies: [{ id: 'aa'.repeat(32), include_children: true }] } }] },
    expires_at: new Date(Date.now() + 5 * 60_000).toISOString(),
    nonce: b64(crypto.getRandomValues(new Uint8Array(32))),
    purpose: 'Log in to the spike forum',
    requester_card: keccak256(server.publicKey),
    requester_pubkey: b64(server.publicKey),
    response_mode: 'form_post',
    response_uri: `${ORIGIN}/login/cb`,
    state: b64(crypto.getRandomValues(new Uint8Array(16))),
    statement: `Log in to ${ORIGIN}`,
    version: '2',
  };
  return { ...unsigned, request_signature: sign(unsigned) };
}

function metadata() {
  const m = {
    accepts: [{ id: 'aa'.repeat(32), include_children: true }],
    name: 'Spike forum',
    origin: ORIGIN,
    response_modes: ['form_post'],
    server_card: keccak256(server.publicKey),
    server_card_pubkey: b64(server.publicKey),
    start_url: `${ORIGIN}/login/start`,
    updated_at: new Date().toISOString(),
    version: '1',
  };
  return { metadata: m, signature: sign(m) };
}

https
  .createServer({ cert: fs.readFileSync(process.env.CERT), key: fs.readFileSync(process.env.KEY) }, (req, res) => {
    const json = (body) => {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    if (req.url === '/stats') return json(stats);
    const ua = req.headers['user-agent'] ?? '';
    stats.byUserAgent[ua] = (stats.byUserAgent[ua] ?? 0) + 1;
    if (req.url.startsWith('/login/r/')) {
      stats.requests++;
      return json(loginRequest());
    }
    if (req.url === '/.well-known/membership-login') {
      stats.wellKnown++;
      return json(metadata());
    }
    res.writeHead(404);
    res.end();
  })
  .listen(PORT, '127.0.0.1', () => console.log(`login site ${ORIGIN} on 127.0.0.1:${PORT}`));
