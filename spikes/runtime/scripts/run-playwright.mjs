// Automated run of the web spike in Chromium with a CDP virtual authenticator.
//
// "Two devices": Chromium's virtual authenticator cannot export a credential's
// PRF secret (addCredential yields a credential with no hmac-secret), so a
// credential copied to a second browser context can never reproduce PRF. To get
// a synced passkey that works on "both devices", one page with one virtual
// authenticator visits two origins with the same rpId (localhost): origin A
// (the original device) and origin B (the new device). IndexedDB is per origin,
// so each origin is a device with its own storage, and the passkeys are shared.
// Each origin has its own wallet-service instance (same database), because the
// service accepts one WEBAUTHN_ORIGIN.
//
//   node scripts/run-playwright.mjs   (needs scripts/serve.mjs on 8099 and 8098)
//
// OHTTP run (TRANSPORT=ohttp): the page talks to a relay per origin
// (RELAY_A, RELAY_B) and fetches nothing from the wallet service except,
// with PIN_MODE=verify, GET /ohttp/key-config. The key config is pinned:
// fetched here, out of band (standing in for the app bundle), and handed to
// the page. Every page request is recorded; any other request to a wallet
// service (or to the same-origin /ws proxy) fails the run. A last step loads
// the page from an origin the relay does not allow and checks it cannot read
// relay or key-config responses.
//   TRANSPORT=ohttp PIN_MODE=use node scripts/run-playwright.mjs
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const A = process.env.ORIGIN_A ?? 'http://localhost:8099';
const B = process.env.ORIGIN_B ?? 'http://localhost:8098';
const out = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'results');
fs.mkdirSync(out, { recursive: true });

const OHTTP = process.env.TRANSPORT === 'ohttp';
const PIN_MODE = process.env.PIN_MODE ?? 'use'; // use | verify | none
const WS_A = process.env.WS_A ?? 'http://localhost:3002';
const WS_B = process.env.WS_B ?? 'http://localhost:3003';
const RELAY_A = process.env.RELAY_A ?? 'http://localhost:4001';
const RELAY_B = process.env.RELAY_B ?? 'http://localhost:4002';
// Card login step (OHTTP only): a local https test site (scripts/login-site.mjs). Empty to skip.
const LOGIN_SITE = process.env.LOGIN_SITE ?? 'https://login.spike.test';
const BAD_ORIGIN = process.env.BAD_ORIGIN ?? 'http://127.0.0.1:8099'; // same server as A, an origin the relay does not allow
async function pageUrl(origin, ws, relay) {
  if (!OHTTP) return origin;
  const q = new URLSearchParams({ transport: 'ohttp', ws, relay });
  if (PIN_MODE !== 'none') {
    const kc = await (await fetch(`${ws}/ohttp/key-config`)).json();
    q.set('pin', Buffer.from(JSON.stringify({ ...kc, mode: PIN_MODE })).toString('base64url'));
  }
  return `${origin}/?${q}`;
}
const urlA = await pageUrl(A, WS_A, RELAY_A);
const urlB = await pageUrl(B, WS_B, RELAY_B);
const outName = OHTTP ? `web-chromium-ohttp-pin-${PIN_MODE}.json` : 'web-chromium.json';

const results = { startedAt: new Date().toISOString(), transport: OHTTP ? 'ohttp' : 'bypass', pinMode: OHTTP ? PIN_MODE : null, steps: [] };
const record = (name, pass, data) => {
  results.steps.push({ name, pass, ...data });
  console.log(pass ? 'PASS' : 'FAIL', name, JSON.stringify(data).slice(0, 400));
};

const browser = await chromium.launch({ headless: true });
results.browser = `chromium ${browser.version()}`;
const ctx = await browser.newContext();
const page = await ctx.newPage();
page.on('console', (m) => { if (m.type() === 'error') console.log('  [page error]', m.text().slice(0, 300)); });
page.on('pageerror', (e) => console.log('  [pageerror]', String(e).slice(0, 300)));
const requests = [];
page.on('request', (r) => requests.push({ method: r.method(), url: r.url(), type: r.resourceType() }));
await page.goto(urlA);
const cdp = await ctx.newCDPSession(page);
await cdp.send('WebAuthn.enable');
let authenticatorId;
const authOptions = { protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true };
authenticatorId = (await cdp.send('WebAuthn.addVirtualAuthenticator', { options: authOptions })).authenticatorId;
results.virtualAuthenticator = authOptions;

const call = (fn, ...args) => page.evaluate(({ fn, args }) => window.__spike[fn](...args), { fn, args });
const step = async (name, fn) => {
  try { const d = await fn(); record(name, d?.pass !== false, d ?? {}); return d; }
  catch (e) { record(name, false, { error: String(e.message ?? e).split('\n')[0] }); return null; }
};

const env = await step('env (origin A)', () => call('env'));
const bench = await step('ML-DSA-44 bench (browser main thread)', () => call('bench', 7));
const setup = await step('setupWallet + primary-key checks (origin A)', async () => {
  const d = await call('setup');
  d.pass = Object.values(d.checks).every(Boolean);
  return d;
});

if (setup) {
  // Credential inventory (public fields only).
  await page.goto(urlB);
  const envB = await step('env (origin B, fresh storage)', () => call('env'));
  // The authenticator now holds two resident credentials for this rp: the
  // device-bound passkey (16-byte random user handle) and the synced backup
  // passkey (49-byte recovery-ids user handle). Emulate the user picking the latter.
  const inv = (await cdp.send('WebAuthn.getCredentials', { authenticatorId })).credentials.map((c) => ({ id: c.credentialId, uhLen: Buffer.from(c.userHandle, 'base64').length, resident: c.isResidentCredential, backupEligible: c.backupEligibility, backupState: c.backupState }));
  record('credential inventory', inv.length === 2 && inv.every((c) => c.resident), { credentials: inv.map(({ id, ...r }) => r) });
  const synced = inv.find((c) => c.uhLen !== 16);
  await call('pickPasskey', synced ? Buffer.from(synced.id, 'base64').toString('base64url') : null);
  const rec = await step('recovery start on new device: user handle discovery + initiateRecovery', () => call('startRecoveryOnNewDevice'));
  if (rec) {
    await page.goto(urlA);
    const appr = await step('early approval from original device (openTransferWindow + approveRecovery)', async () => {
      const d = await call('approveEarlyFromOriginalDevice', setup.cardHash, rec.recoveryId);
      d.pass = d.ok === true;
      return d;
    });
    await page.goto(urlB);
    await call('pickPasskey', synced ? Buffer.from(synced.id, 'base64').toString('base64url') : null); // page reload cleared it
    const fin = await step('release + recoverWallet on new device; primary key re-derived and equal', async () => {
      const d = await call('finishRecovery', rec.cardHash, rec.recoveryId, setup.primaryPublicKeyB64);
      d.pass = d.ok === true && d.checks?.primaryPublicKeyMatchesOriginal === true && d.checks?.cardHashMatches === true;
      return d;
    });
    if (fin?.pass) {
      await step('passkey login + Settings > Devices on new device', async () => {
        const d = await call('loginAndListDevices', rec.cardHash);
        d.pass = d.devices.some((x) => x.isCurrent && x.status === 'active');
        return d;
      });
    }
  }
}
// Negative case: an authenticator without PRF (what a browser or key that lacks
// the extension looks like). setupWallet must fail loudly and create no account.
{
  const ctx2 = await browser.newContext();
  const p2 = await ctx2.newPage();
  await p2.goto(urlA);
  const c2 = await ctx2.newCDPSession(p2);
  await c2.send('WebAuthn.enable');
  await c2.send('WebAuthn.addVirtualAuthenticator', { options: { ...authOptions, hasPrf: false } });
  await step('negative: authenticator without PRF makes setupWallet fail loudly', async () => {
    const r = await p2.evaluate(() => window.__spike.setup().then(() => 'unexpected success', (e) => String(e.message)));
    return { pass: /PRF/i.test(r), message: r };
  });
  await ctx2.close();
}
if (OHTTP && LOGIN_SITE) {
  // Card login against the local test site, both site fetches through
  // oblivious fetch (wallet.md §7.9 GET /fetch). Origin A's wallet service
  // runs with FETCH_ALLOW_PRIVATE_FOR_TESTS=1 (the site is on loopback);
  // origin B's does not, so there the gateway must refuse the same fetch.
  const siteHost = new URL(LOGIN_SITE).host;
  const routerUrl = (origin) => `${origin}/login#request_uri=${encodeURIComponent(`${LOGIN_SITE}/login/r/${crypto.randomUUID()}`)}`;
  const statsBefore = await (await fetch(`${LOGIN_SITE}/stats`)).json();
  await page.goto(urlA);
  const from = requests.length;
  await step('card login via oblivious fetch (origin A): request_uri + /.well-known/membership-login', async () => {
    const d = await call('cardLogin', routerUrl(A), LOGIN_SITE);
    d.pass = d.ok === true && d.metadataValid === true;
    return d;
  });
  const during = requests.slice(from).filter((r) => r.type !== 'document' && !r.url.startsWith(A));
  const statsAfter = await (await fetch(`${LOGIN_SITE}/stats`)).json();
  const host = (u) => new URL(u).origin;
  const allowedKeyConfig = (r) => PIN_MODE !== 'use' && r.method === 'GET' && r.url === `${WS_A}/ohttp/key-config`;
  record('card login network: the page talks only to the relay (plus key-config if unpinned); the site is fetched by the gateway', 
    during.every((r) => (host(r.url) === host(RELAY_A) && r.method === 'POST') || allowedKeyConfig(r)) &&
      !requests.some((r) => new URL(r.url).host === siteHost) &&
      statsAfter.requests - statsBefore.requests === 1 && statsAfter.wellKnown - statsBefore.wellKnown === 1,
    {
      pageRequests: during.map((r) => `${r.method} ${new URL(r.url).host}${new URL(r.url).pathname}`),
      pageRequestsToSite: requests.filter((r) => new URL(r.url).host === siteHost).length,
      siteSaw: { requestUri: statsAfter.requests - statsBefore.requests, wellKnown: statsAfter.wellKnown - statsBefore.wellKnown, userAgents: Object.keys(statsAfter.byUserAgent) },
    });
  await page.goto(urlB);
  await step('negative: without the test flag the gateway refuses the loopback site (origin B) -> LOGIN_REQUEST_UNAVAILABLE / FETCH_REFUSED_ADDRESS', async () => {
    const d = await call('cardLogin', routerUrl(B), LOGIN_SITE);
    d.pass = d.ok === false && d.code === 'LOGIN_REQUEST_UNAVAILABLE' && d.reason === 'FETCH_REFUSED_ADDRESS' && d.metadataValid === false;
    return d;
  });
}
if (OHTTP) {
  // Which page requests reached what. Static assets come from the page origins.
  const host = (u) => new URL(u).origin;
  const wsOrigins = new Set([host(WS_A), host(WS_B)]);
  const relayOrigins = new Set([host(RELAY_A), host(RELAY_B)]);
  const toWs = requests.filter((r) => wsOrigins.has(host(r.url)));
  const toWsProxy = requests.filter((r) => new URL(r.url).pathname.startsWith('/ws/'));
  const toRelay = requests.filter((r) => relayOrigins.has(host(r.url)));
  const other = requests.filter((r) => !wsOrigins.has(host(r.url)) && !relayOrigins.has(host(r.url)) && ![A, B].includes(host(r.url)));
  const bypassing = [...toWs.filter((r) => !(r.method === 'GET' && new URL(r.url).pathname === '/ohttp/key-config')), ...toWsProxy];
  const expectedKeyConfigGets = PIN_MODE === 'use' ? 0 : null;
  record('network: no page request reaches the wallet service except GET /ohttp/key-config', bypassing.length === 0 && other.length === 0 && (expectedKeyConfigGets === null || toWs.length === expectedKeyConfigGets) && toRelay.every((r) => r.method === 'POST' && /\/ohttp\/[^/]+$/.test(new URL(r.url).pathname)), {
    relayPosts: toRelay.length,
    walletServiceRequests: toWs.map((r) => `${r.method} ${new URL(r.url).host}${new URL(r.url).pathname}`),
    bypassing: bypassing.map((r) => `${r.method} ${r.url}`),
    otherHosts: [...new Set(other.map((r) => host(r.url)))],
  });

  // Negative: a page from an origin the relay does not allow cannot read relay (or key-config) responses.
  const ctx3 = await browser.newContext();
  const p3 = await ctx3.newPage();
  await p3.goto(BAD_ORIGIN);
  await step(`negative: page on non-allowed origin ${BAD_ORIGIN} cannot read relay or key-config responses`, async () => {
    const r = await p3.evaluate(async ({ relay, ws }) => {
      const attempt = async (fn) => { try { const res = await fn(); return `read ${res.status}`; } catch (e) { return `blocked: ${e.name}`; } };
      return {
        relayPreflighted: await attempt(() => fetch(`${relay}/ohttp/ws-test`, { method: 'POST', headers: { 'content-type': 'application/x-card-protocol-ohttp+hpke' }, body: '{"enc":"x","ciphertext":"y"}' })),
        relaySimple: await attempt(() => fetch(`${relay}/ohttp/ws-test`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{"enc":"x","ciphertext":"y"}' })),
        keyConfig: await attempt(() => fetch(`${ws}/ohttp/key-config`)),
      };
    }, { relay: RELAY_A, ws: WS_A });
    return { pass: Object.values(r).every((v) => v.startsWith('blocked')), ...r };
  });
  await ctx3.close();
}
results.finishedAt = new Date().toISOString();
fs.writeFileSync(path.join(out, outName), JSON.stringify(results, null, 2));
await browser.close();
process.exit(results.steps.every((s) => s.pass) ? 0 : 1);
