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
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const A = process.env.ORIGIN_A ?? 'http://localhost:8099';
const B = process.env.ORIGIN_B ?? 'http://localhost:8098';
const out = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'results');
fs.mkdirSync(out, { recursive: true });

const results = { startedAt: new Date().toISOString(), steps: [] };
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
await page.goto(A);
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
  await page.goto(B);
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
    await page.goto(A);
    const appr = await step('early approval from original device (openTransferWindow + approveRecovery)', async () => {
      const d = await call('approveEarlyFromOriginalDevice', setup.cardHash, rec.recoveryId);
      d.pass = d.ok === true;
      return d;
    });
    await page.goto(B);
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
  await p2.goto(A);
  const c2 = await ctx2.newCDPSession(p2);
  await c2.send('WebAuthn.enable');
  await c2.send('WebAuthn.addVirtualAuthenticator', { options: { ...authOptions, hasPrf: false } });
  await step('negative: authenticator without PRF makes setupWallet fail loudly', async () => {
    const r = await p2.evaluate(() => window.__spike.setup().then(() => 'unexpected success', (e) => String(e.message)));
    return { pass: /PRF/i.test(r), message: r };
  });
  await ctx2.close();
}
results.finishedAt = new Date().toISOString();
fs.writeFileSync(path.join(out, 'web-chromium.json'), JSON.stringify(results, null, 2));
await browser.close();
process.exit(results.steps.every((s) => s.pass) ? 0 : 1);
