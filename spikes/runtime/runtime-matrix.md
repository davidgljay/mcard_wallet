# Runtime matrix (step 0.1, web half)

Status: **web half run on Chromium only, automated, against a local wallet-service** (direct on 2026-12-14; over OHTTP through a local relay on 2026-12-15, see the OHTTP columns and "OHTTP run"; card login over oblivious fetch on 2026-12-15, see "Card login over oblivious fetch"). Everything else is "needs David on real browsers or devices" and is listed in the checklist below. Native (iOS and Android dev builds, Hermes timings, `sdk-providers-rn`) is the other half of 0.1 and is not covered here.

Date: 2026-12-14. Spike: `mcard_wallet/spikes/runtime/` on branch `runtime-spike` (from `origin/main` 172f423; the spike does not depend on the unmerged stack). Raw output: `spikes/runtime/results/web-chromium.json`.

## What was run

| Item | Value |
|---|---|
| SDK source | `membership_card_protocol` at **88c27dd** (`Step 1.10: multi-device wallets…`, #49). The spike was built from a worktree whose app-sdk, wallet-sdk, sdk-providers-web, verifier and wallet-service sources are byte-identical to 88c27dd (`git diff 88c27dd HEAD` over those directories is empty). |
| How it consumes the SDK | `npm pack` tarballs of local builds in `spikes/runtime/vendor/` (gitignored), wired through `overrides` in `package.json`. Rebuild with `bash scripts/build-sdk-tarballs.sh`. The npm packages are stale (last publish 2026-08-10). **Switch to the npm `next` dist-tag once publishing works (step 1.9) and delete `vendor/` and `overrides`.** |
| Packages | `wallet-sdk` 0.0.1, `app-sdk` 0.0.1, `sdk-providers-web` 0.0.1, `verifier` 0.1.0, `verifier-ipfs-provider` 0.1.0 |
| App | Expo SDK 58 web export (`expo export -p web`, Metro), react-native-web 0.21, React 19.3, react-native 0.88.1 (same pins as `apps/my-cards`) |
| Browser | Playwright 1.63 Chromium 158.0.8127.88, headless |
| Authenticator | CDP `WebAuthn.addVirtualAuthenticator`: ctap2 (2.1), internal, resident keys, user verification required and simulated, **`hasPrf: true`** |
| Backend | Public dev endpoints are **not reachable from this sandbox** (`curl https://my-dev.membershipcard.io` and `https://dev.relay.membershipcard.io`: proxy `CONNECT` refused with 403, "network settings don't allow this host"). `dev-tests/.env` does not exist in the checkout (only `.env.example`, which has names and no values), so the real dev wallet-service URL is not known to this run either. Ran wallet-service locally: nitro `node-server` build, Postgres 16, `KV_BACKEND=postgres`, two instances (ports 3002 and 3003) on one database. |
| Transport | Direct (`bypass: true`), as `dev-tests` does (2026-12-14). **OHTTP column (2026-12-15):** `?transport=ohttp` straight from the page to a local relay, wallet-service key config pinned in the page; see "OHTTP run" below. |

## Matrix: web, Chromium 158, virtual authenticator with PRF

| # | Step | Result | Passkey features used | Time (3 runs, ms) | OHTTP result (2026-12-15) | OHTTP time (ms): pin `use` 3 runs; pin `verify` 3 runs |
|---|---|---|---|---|---|---|
| 1 | Environment: secure context, WebAuthn, WebCrypto, IndexedDB, CSPRNG | **pass** | `getClientCapabilities`: `extension:prf` true, `userVerifyingPlatformAuthenticator` true | n/a | **pass** | n/a |
| 2 | ML-DSA-44 in the browser main thread (7 iterations, median) | **pass** | none | keygen 0.9 / 1.5 / 1.6, sign 3.8 to 7.3, verify 1.2 to 2.0 | n/a (no network) | n/a |
| 3 | `WalletSDK.setupWallet` | **pass** | PRF on registration (device passkey and synced backup passkey), discoverable (`residentKey: required`), user verification required, synced backup passkey carries the 49-byte recovery-ids user handle | 169 / 175 / 168 (first ever run, cold: 2001) | **pass** | 538 (first after a service restart) / 215 / 149; verify 165 / 194 / 189 |
| 3a | Acceptance-style primary-key check: `keccak256(primaryPublicKey) == cardHash`, sub-card registered, sub-card holder is the primary card, synced-passkey backup id present, sub-card key signs and verifies through `WebCryptoSecureKeyProvider` | **pass** | none | sub-card sign 6.0 to 9.4 | **pass** | sub-card sign unaffected |
| 4 | Credential inventory after setup | **pass**: exactly two resident credentials for the rp, a device-bound one (16-byte random handle) and a synced one (49-byte handle) | discoverable, user handle | n/a | **pass** | n/a |
| 5 | Recovery start on a "new device": `findRecoveryIdsWithPasskey` reads card hash and backup id from the synced passkey's user handle, then `initiateRecovery` (factor proof by the synced passkey) | **pass** (needs the picker emulation, see below) | discoverable assertion, user handle readable, assertion pinned to the backup credential | 36 to 49 | **pass** | 354 (first) / 57 / 44; verify 48 / 49 / 62 |
| 6 | Early approval from the original device (Process 2d): `openTransferWindow` then `approveRecovery` | **pass** | fresh user-verified assertion plus PRF unlock of the device wrapper, primary key signs | window 84 to 98, approve 51 to 54 | **pass** (after the gateway fix, see OHTTP finding 1) | window 110 / 153 / 125, approve 80 / 70 / 71; verify window 106 / 115 / 132, approve 71 / 95 / 77 |
| 7 | `releaseRecoveryKey` then `recoverWallet` (method `synced_passkey`) on the new device. Re-derivation: recovered primary public key equals the original, `cardHash` equal, `keccak256(recoveredKey) == cardHash`, device sub-card re-registered; completion `device_added` | **pass** | synced passkey PRF (unwraps `decryption_key`), new device passkey PRF | 138 to 156 | **pass**: recovered key equals the original | 206 / 191 / 194; verify 180 / 199 / 197 |
| 8 | `passkeyLogin` and Settings > Devices on the new device (lists 2 active devices, current one marked) | **pass** | device passkey assertion | login 21 to 25 | **pass** | login 30 / 35 / 32; verify 30 / 38 / 37 |
| 9 | Negative: authenticator with no PRF. `setupWallet` must fail loudly | **pass**: throws "device-bound passkey registration did not return a PRF output…" before any account is created | none | n/a | **pass** | n/a |

Three consecutive runs of the whole script passed. Numbers are from a Linux server CPU, not a phone: use them only as a lower bound. Cryptography is not on a worker thread; the longest single block of main-thread time in these runs was a 16 ms sign.

Same-session reference, direct (`bypass`) run on the same machine and services: setup 162, recovery start 44, window 92 / approve 45, recover 143, login 20. OHTTP adds roughly 10 to 50 ms per step here (two extra hops on loopback, HPKE in the page); on a phone over a real network the relay hop will dominate.

## OHTTP run (2026-12-15)

**Result: the whole flow (setup, key check, recovery start, early approval, recovery finish, login, Settings > Devices) passes over OHTTP, with no page request reaching the wallet service except `GET /ohttp/key-config`, and none at all with the key pinned (`use`).** Six full runs (3 with pin `use`, 3 with pin `verify`), all steps pass. Raw output: `results/web-chromium-ohttp-pin-use.json`, `results/web-chromium-ohttp-pin-verify.json`.

| Item | Value |
|---|---|
| SDK and services | `membership_card_protocol` branch `claude/project-thread-3su7wp` at 47ff0f3: relay CORS, body cap and rate limit on `/ohttp`, wallet-service CORS on `GET /ohttp/key-config`, app-sdk `pinnedKeyConfigs`, plus the gateway fix below. Tarballs rebuilt from it. |
| Relay | Local `relay/` (tsx), one per page origin: `:4001` with `OHTTP_CORS_ORIGINS=http://localhost:8099`, `:4002` with `http://localhost:8098`. Defaults otherwise (2.5 MiB cap, 120/min). Targets file maps `ws-test` to the instance's gateway. |
| TLS to the gateway | The relay forwards only to `https://` gateways, so `scripts/tls-front.mjs` (self-signed, trusted by the relay through `NODE_EXTRA_CA_CERTS`, verification on) sits in front of each wallet-service. |
| wallet-service | Same two instances as before (`:3002` for origin A, `:3003` for B), each with `OHTTP_CORS_ORIGINS` set to its page origin. They share one database, so one OHTTP key. |
| Page | `http://localhost:8099/?transport=ohttp&ws=http://localhost:3002&relay=http://localhost:4001&pin=…` (B likewise). `pin` is the service's key config, fetched by the harness out of band (standing in for the app bundle), as `{ …, mode }`. |
| Pin `use` | The transport never fetches the key config. Page requests to the wallet service: **0**. Relay: 28 `POST /ohttp/ws-test` per run, nothing else. |
| Pin `verify` | The transport fetches the key config from the service (cross-origin, CORS) and checks it against the pin. Page requests to the wallet service: **5 `GET /ohttp/key-config`, nothing else** (one per new transport instance per page load: the spike builds a transport per step and the cache is per instance). |
| Network check | Playwright records every request of the page. The run fails if any request goes to a wallet-service origin other than `GET /ohttp/key-config`, to the same-origin `/ws` proxy, to any host other than the page origins, the relays and the services, or to the relay other than `POST /ohttp/{target}`. Passed in all six runs: **no request bypasses OHTTP.** (WebAuthn ceremonies make no page network requests.) |
| Negative: non-allowed origin | The same page served from `http://127.0.0.1:8099` (an origin neither relay nor service allows): a preflighted relay POST, a simple (`text/plain`, no preflight) relay POST, and a key-config GET all fail with `TypeError` in the page: the page cannot read any of the answers. Passed in all six runs. The simple POST does reach the relay (CORS does not stop sending); it is a sealed blob, worth no more than the same request from curl. |
| Relay logs | No client addresses (only startup lines). |

OHTTP findings:

1. **Fixed (BLOCKER for any client on the oblivious path): the wallet-service OHTTP gateway answered 404 for `POST /auth/passkey/challenge`, `POST /auth/passkey/login` and `GET /accounts/{card_hash}/service-secret`.** The first OHTTP run failed at step 6 with "The wallet service has no active device with this passkey for this card" (the SDK reads that 404 as "no device"). Setup and recovery start do not use them, so it only showed when an existing wallet logged in. Not browser-specific: native on the default oblivious path would hit it too. Fixed in `wallet-service/src/ohttp-router.ts` (47ff0f3), same route logic and same per-token limit on `service-secret`, with tests.
2. Pin `verify` re-fetches the key config once per transport instance. Harmless (the fetch is unauthenticated and carries nothing about the holder), but an app should keep one transport per page, or use pin `use`.
3. Default `ACCOUNT_CREATION_RATE_LIMIT` (5 per IP per hour) under OHTTP counts the relay's address, so every client behind one relay shares it: repeated spike runs need the `wallet:rate:%` keys cleared, as before. Production needs the decision noted in `wallet.md` §7.2.
4. The relay's per-client limit (120/min) was not reached: a full run is 28 relay POSTs across two origins.

## Card login over oblivious fetch (2026-12-15)

**Result: a card login's two site fetches (`request_uri`, card_login.md step 10, and `/.well-known/membership-login`, §Service Discovery) go through the wallet service's gateway (`GET /fetch`, wallet.md §7.9, approved by David 2026-12-15). The page sends nothing to the login site: during the login step its only requests are two `POST /ohttp/ws-test` to the relay (plus one `GET /ohttp/key-config` with pin `verify`).** Three full OHTTP runs (pin `use` twice, `verify` once), all steps pass (the whole flow above, then the login steps). The last run of each mode is in `results/web-chromium-ohttp-pin-use.json` and `results/web-chromium-ohttp-pin-verify.json`.

| Item | Value |
|---|---|
| SDK and services | `membership_card_protocol` branch `claude/project-thread-3su7wp` at c32e1f2 (wallet-service `GET /fetch`, app-sdk `obliviousFetch`, wallet-sdk login through it). Tarballs rebuilt from it. |
| Test site | `scripts/login-site.mjs`: https on `127.0.0.1:443` as `login.spike.test` (an `/etc/hosts` line, removed afterwards), self-signed certificate. Serves a fresh signed `AuthenticationRequest` at `/login/r/<id>` and signed `LoginServiceMetadata` at `/.well-known/membership-login`, as JSON. It counts requests and user agents (`GET /stats`); it logs no URLs. |
| wallet-service A (`:3002`) | `FETCH_ALLOW_PRIVATE_FOR_TESTS=1` with `WALLET_SERVICE_INSECURE_DEV=1` (the fetcher refuses loopback otherwise; startup refuses the flag without one of `NODE_ENV=test` or the dev flag) and `NODE_EXTRA_CA_CERTS=site.pem` (TLS verification stays on, against the hostname). |
| wallet-service B (`:3003`) | No test flag: the negative control. |
| Page step | `__spike.cardLogin(routerUrl, siteOrigin)`: `parseLoginHandoff` on `http://localhost:8099/login#request_uri=…`, then `fetchAndValidateLoginRequest({ transport })` and `fetchLoginServiceMetadata({ transport })`. A stub verifier accepts the server card (chain checks are not what this tests); the request and metadata signatures are checked for real. |
| Network check | During the login step every page request must be a `POST` to the relay or, unpinned, `GET /ohttp/key-config`; no page request may ever go to the site's host; and the site must have seen exactly one `request_uri` and one well-known fetch, both with the gateway's fixed `User-Agent: membership-card-fetch/1`. Passed in all three runs. |
| Negative | Origin B (service without the test flag): the same login gets `LOGIN_REQUEST_UNAVAILABLE` with reason `FETCH_REFUSED_ADDRESS`, and discovery reports the service unavailable. Passed in all three runs. |
| Logs | wallet-service logged only `[oblivious-fetch] ok` and `[oblivious-fetch] refused FETCH_REFUSED_ADDRESS`. Neither service, relay nor TLS front logged the site's host. |
| Timing (loopback) | `request_uri` 47 to 62 ms, discovery 31 to 36 ms (two HPKE round trips and a TLS fetch each). |

Finding: **the deployed wallet service can't serve `GET /fetch` yet.** The dev and production deploys use the Cloudflare Workers preset, and workerd cannot connect to a checked address with TLS verified against the hostname (its `fetch()` and `node:https` resolve the name again; `cloudflare:sockets` refuses Cloudflare's own address ranges). There the route fails closed (`FETCH_UNAVAILABLE`), so card login in the web wallet against dev needs the wallet service on the `node-server` build, or a separate Node fetcher. See `wallet-service/DEPLOYMENT.md`.

## Not run here

| Step | Why |
|---|---|
| Pairing / device transfer between two contexts (Process 4) | By design a browser cannot be the target: `beginDeviceAddAsTarget` refuses `hardwareBackedKeyStorage: false` (`software_key_storage`), and `WebCryptoSecureKeyProvider` is software-only. Only the source side (`openTransferWindow`, `authorizeDeviceAdd`) could run on web, and it needs a hardware-backed target. Needs the native app: device checks wait on EAS. The early-approval recovery path (step 6 and 7) is the part of 1.10 that does run on web. |
| 72-hour (`rotated`) recovery completion | The wait cannot elapse here; early approval was used, as `dev-tests` does. |
| Real synced passkey (iCloud Keychain, Google Password Manager) | Needs real devices. See the checklist. |
| Firefox, WebKit | `/opt/pw-browsers` has only `chromium` and `chromium_headless_shell`. `playwright install` was not run. Recorded as **needs David on real browsers**. Neither engine has a WebAuthn virtual authenticator that would work here anyway. |
| Native (Hermes timings, `sdk-providers-rn`, RN 0.75 vs Expo gap) | Other half of 0.1. |

## How the second device was simulated, and why it is not what a real one looks like

1. **Chromium's virtual authenticator cannot copy a credential's PRF secret.** I created a PRF credential on authenticator A, exported it with `WebAuthn.getCredentials` and imported it into a second context's authenticator with `addCredential`: the copy asserts fine but returns **no PRF output** (A gave 32 bytes, deterministic across calls; the copy gave none). So the usual "second browser context sharing the credential" cannot recover a wallet here. Instead one page with one authenticator visits two origins that share the rp id `localhost`: `http://localhost:8099` is the original device and `http://localhost:8098` the new device. IndexedDB is per origin, so each origin has its own keyring cache, sub-card key and recovering-device record. Passkeys are shared across both, which models a synced passkey; it also shares the original device's device-bound passkey, which a real second device would not have.
2. **wallet-service accepts exactly one `WEBAUTHN_ORIGIN`,** so there is one instance per origin (ports 3002 and 3003) on the same Postgres. This is only needed because the simulation uses two origins. A real deployment has one.
3. **Picker emulation.** A headless virtual authenticator has no credential chooser: a discoverable `get()` returns the first resident credential, which is the device-bound passkey, so `findRecoveryIdsWithPasskey` found no recovery ids and `recoverWallet` refused ("the passkey chosen was this device's own new passkey"). The harness sets which credential the "user picks" (`__spike.pickPasskey`, applied only to `assert()` calls with no credential id). On a real device the picker is the user's job: see the UX note in findings.

## Findings

Ordered by how much they matter to the plan.

1. **BLOCKER for web (workaround in the spike): the SDK uses Node's `Buffer` in browser code.** `setupWallet` threw `ReferenceError: Buffer is not defined` in the browser. Sources: `app-sdk/src/crypto/hashes.ts` (`keccak256`, used everywhere), `wallet-sdk/src/wallet/keyring.ts` (base64 helpers), `wallet-sdk/src/messaging/resolveActiveSubCardTargets.ts`. Metro and browsers provide no `Buffer`. The unit tests do not see it (Node). The spike polyfills it first thing (`polyfills.js`, the `buffer` package, whose `base64url` support was not exercised by these steps). Recommendation: replace those calls with the SDK's own `bytesToBase64Url` or `@noble/hashes` `bytesToHex` and `utils`, and add a browser-environment test with `Buffer` deleted, as 1.2 did for `getRandomValues`. Until then the web app and the RN app must polyfill `Buffer` before importing the SDK. (`app-sdk/testing` also uses `Buffer`; that is test-only.) Hermes has no `Buffer` either, so this very likely affects native too.
2. **PRF is a hard requirement and fails loudly, as designed** (step 9). Any browser or authenticator without PRF cannot set up a wallet. David's device runs below show which of the targets have it.
3. **wallet-service sends no CORS headers.** A page on one origin cannot call the service on another, with or without OHTTP's direct `bypass`. Fine for same-origin deployments (the wallet site and its service behind one host, or a proxy); not fine for running the spike from `localhost` against dev, or from a static host. The spike proxies `/ws` on its own origin. Decide how the wallet site reaches the service (same origin proxy, or CORS on the service) before 2.x; the OHTTP path through the relay is cross-origin by nature and needs the relay's CORS to be right too. **Update 2026-12-15:** with OHTTP the page needs no CORS on the service except `GET /ohttp/key-config` (added, allowlisted), and none at all with a pinned key; the relay's `/ohttp` route has an origin allowlist. Tested, see "OHTTP run".
4. **Discoverable-credential picker lists two passkeys for the rp, both named "Card Protocol Wallet"** (the device-bound one, random 16-byte handle, and the synced one). `WebAuthnPasskeyProvider` gives both the same `userName`. A user in the real picker cannot tell which is which. Recommendation: let `register` take a `userName` per call ("My Cards device key" vs "My Cards recovery key") so the picker is understandable. Needs the device run to see how each OS shows it.
5. **First device has an empty description in Settings > Devices** (`description: ""`): `setupWallet` has no `deviceDescription` option, while `recoverWallet` does. Minor.
6. **Both passkeys are created with `residentKey: required`, so on iOS and Android both will be synced by the platform** (iCloud Keychain, Google Password Manager). The spec calls the first "device-bound". Confirm on real devices whether `backupEligibility` is set on both (the virtual authenticator reports not eligible, so this run says nothing). It matters for the two-factor argument in `wallet_sdk.md` §10 and for whether the picker shows the device passkey on a second device.
7. **Rate limits bite repeated runs:** `POST /accounts` returned 429 after several setups in a few minutes on one IP (the local limiter; clear with `DELETE FROM kv_store WHERE key LIKE 'wallet:rate:%'`). On dev, David's repeated device runs share one limiter. Space them out or ask for the limit to be lifted for the spike.
8. **Crypto cost on web is small:** ML-DSA-44 keygen about 1 to 2 ms and sign 4 to 7 ms on this CPU. Mobile Safari will be slower; the device checklist records it.

## Custody invariants (wallet_sdk.md §10)

The spike returns and logs only public keys, ids, timings and booleans. `sessionToken` is checked for presence and never returned. The primary key is never exposed (the SDK has no way to). No custody test was weakened or skipped; the spike added none.

## For David to run

### 1. What the spike needs on the dev side

The spike is a static page plus a same-origin proxy. Passkey assertions are verified by the dev wallet-service against its `WEBAUTHN_RP_ID` and `WEBAUTHN_ORIGIN` (`dev-tests` calls them `DEV_WEBAUTHN_RP_ID` and `DEV_WEBAUTHN_ORIGIN`). So the spike page **must be served from exactly that origin**, over HTTPS for phones, and the browser must reach the wallet-service without CORS trouble. Two ways:

- **A (cleanest):** put the built `dist/` on the host that is `DEV_WEBAUTHN_ORIGIN` (the plan expects `my-dev.membershipcard.io`) under `/spike/`, and have that host forward `/ws/*` to the dev wallet-service (strip the `/ws` prefix). Then open `https://my-dev.membershipcard.io/spike/`.
- **B:** add the spike page's origin to wallet-service CORS and WEBAUTHN settings on dev. Only if A is awkward; it changes dev config.

I could not check which of these the dev host supports (no reachable dev, no `.env`). If neither is possible, tell me and I will add a Worker that serves the spike and proxies the service.

### 2. Build and run

```bash
cd mcard_wallet/spikes/runtime
git checkout runtime-spike
npm install
# the SDK tarballs are not committed: build them from membership_card_protocol at 88c27dd or newer main
MCP_REPO=/path/to/membership_card_protocol bash scripts/build-sdk-tarballs.sh
npm install                       # picks up vendor/*.tgz
npx expo export -p web --output-dir dist
# option A: upload dist/ to <DEV_WEBAUTHN_ORIGIN>/spike/ and proxy /ws to the dev wallet service
# local dry run against a local wallet-service (what I did):
PORT=8099 WS_TARGET=http://localhost:3002 node scripts/serve.mjs
```

Open `https://<DEV_WEBAUTHN_ORIGIN>/spike/?ws=https://<DEV_WALLET_SERVICE_URL host>` if the service is cross-origin and CORS is enabled, or just the page URL if `/ws` is proxied. If the page is under a sub-path, set `"experiments": {"baseUrl": "/spike"}` in `app.json` before the export (not set now).

### 3. Per device steps

On the page, in order. The log at the bottom of the page prints each step as JSON; copy it into the table below.

1. **1 env** then **1b bench**. Record: userAgent, `clientCapabilities` (look at `extension:prf`, `userVerifyingPlatformAuthenticator`, `passkeyPlatformAuthenticator`), `csprngWorks`, bench medians.
2. **2 setup**. Expect passkey prompts (Face ID / Touch ID / fingerprint): one for the device passkey and one for the recovery passkey. Record: did it complete; did the prompt say what we want; the passkey names in the picker; if it says "did not return a PRF output" that target has no PRF (a real finding, record the OS and browser versions).
3. Settings check on the device: open the OS password/passkey manager and see how many "Card Protocol Wallet" passkeys exist for the site and whether both are marked as synced.
4. **Synced-passkey recovery on a second device** (the important one). The passkey must really sync (iCloud Keychain between your iPhone and Mac Safari, or Google Password Manager between two Android phones or Android and desktop Chrome). On the second device open the same URL and press **3 start recovery (new device)**: the passkey picker should offer the synced passkey; pick it. Then on the first device press **4 approve (original device)** with the recovery id from step 3 (the page has `cardHash` and `recoveryId` fields: type the values from the second device's log; the first device's setup already filled `cardHash`). Then on the second device press **5 finish recovery**. Pass means `cardHashMatches: true` and `cardHashIsKeccakOfRecoveredKey: true` (`primaryPublicKeyMatchesOriginal` is `null` across physical devices, because the original key is not on the second device; the card hash is its keccak256, so it proves the same key).
   If the synced passkey is not on the second device in a minute or two, record that (iCloud sync delay is a real finding).

### 4. Targets

| Target | Setup | Synced-passkey recovery | Notes to record |
|---|---|---|---|
| iPhone Safari, current iOS | | | PRF present? Both passkeys synced? bench timings |
| iPhone Safari, current iOS minus 1 | | | same; this is where PRF may be missing |
| Android Chrome (current) | | | Google Password Manager sync; PRF with the screen lock |
| Desktop Safari (current macOS) | | | recovery target for the iPhone's passkey |
| Desktop Firefox | | | PRF available? Without PRF, step 2 fails loudly, which is the expected answer |
| Desktop Chrome | | | already run with a virtual authenticator; run once with a real one (Touch ID / Windows Hello) |

If setup fails on a target, that is the Checkpoint A result for that target: send me the OS, browser version and the log line.

### 5. 1.8 real-iPhone Safari login check (state and session cookies through the login router)

From the 1.8 entry: a same-device login on a real iPhone in Safari must complete, confirming that (a) the site's `SameSite=None` state cookie survives the wallet's cross-site `form_post`, and (b) the session cookie set in the response to that post sticks. Playwright's Linux WebKit drops both, so the harness resends them in WebKit only, which means the harness cannot answer this.

Preconditions I could not provide: a deployed login router (`login-router`, CP5 says its domain is not chosen), a wallet that can answer the login (the default wallet fallback or a wallet entry in `wallets.json`), and a site with a "log in with card" button. If those exist on dev, do this on the iPhone, current iOS, Safari, with "Prevent cross-site tracking" at its default (on), then again with it off:

1. Open the site, tap login. The router should hand off to the wallet (or to the default wallet page).
2. Complete the approval in the wallet. The wallet posts the response back to the site (`form_post`, cross-site).
3. Pass: the site shows the logged-in state. Fail: back at the login page, or an "invalid state" error. If it fails, connect the iPhone to a Mac, Safari > Develop > the iPhone > the site, and check Storage > Cookies for the state cookie before the post (`SameSite=None; Secure`) and the session cookie after it. Send the cookie attributes and which step lost it.
4. Repeat from a private tab and after "Clear History and Website Data", and once more on current minus 1.

The same page (steps 1 to 4) also gives the spike's passkey results a second data point if the router's wallet page is served from the spike's origin, but they are independent: run the passkey table above even without the router.

## Reproducing the automated run

```bash
# one-time on this machine
npm install; MCP_REPO=… bash scripts/build-sdk-tarballs.sh; npm install; npx expo export -p web --output-dir dist
# wallet-service built with NITRO_PRESET=node-server, two instances on one Postgres:
#   PORT=3002 WEBAUTHN_ORIGIN=http://localhost:8099 WEBAUTHN_RP_ID=localhost KV_BACKEND=postgres node .output-node-server/server/index.mjs
#   PORT=3003 WEBAUTHN_ORIGIN=http://localhost:8098 WEBAUTHN_RP_ID=localhost KV_BACKEND=postgres node .output-node-server/server/index.mjs
PORT=8099 WS_TARGET=http://localhost:3002 node scripts/serve.mjs &
PORT=8098 WS_TARGET=http://localhost:3003 node scripts/serve.mjs &
psql … -c "DELETE FROM kv_store WHERE key LIKE 'wallet:rate:%'"   # avoid 429 on repeats
node scripts/run-playwright.mjs     # exit 0 = all steps passed; writes results/web-chromium.json
```

OHTTP run (needs Redis for the relay; `relay/` deps installed):

```bash
openssl req -x509 -newkey rsa:2048 -keyout key.pem -out cert.pem -days 2 -nodes -subj /CN=localhost -addext "subjectAltName=DNS:localhost,IP:127.0.0.1"
# the two wallet-service instances as above, plus OHTTP_CORS_ORIGINS=http://localhost:8099 (resp. 8098)
PORT=4443 TARGET=http://localhost:3002 CERT=cert.pem KEY=key.pem node scripts/tls-front.mjs &
PORT=4444 TARGET=http://localhost:3003 CERT=cert.pem KEY=key.pem node scripts/tls-front.mjs &
echo '{"apps":[]}' > apps.json
echo '{"targets":[{"target_id":"ws-test","ohttp_gateway_url":"https://localhost:4443/ohttp/gateway"}]}' > targetsA.json   # targetsB.json -> 4444
# in relay/: one relay per page origin
PORT=4001 REDIS_URL=redis://localhost:6379/1 DB_PATH=/tmp/relayA.db APP_REGISTRY_PATH=$PWD/apps.json OBLIVIOUS_TARGETS_PATH=$PWD/targetsA.json NODE_EXTRA_CA_CERTS=$PWD/cert.pem OHTTP_CORS_ORIGINS=http://localhost:8099 npx tsx src/server.ts &
PORT=4002 REDIS_URL=redis://localhost:6379/2 DB_PATH=/tmp/relayB.db APP_REGISTRY_PATH=$PWD/apps.json OBLIVIOUS_TARGETS_PATH=$PWD/targetsB.json NODE_EXTRA_CA_CERTS=$PWD/cert.pem OHTTP_CORS_ORIGINS=http://localhost:8098 npx tsx src/server.ts &
TRANSPORT=ohttp PIN_MODE=use node scripts/run-playwright.mjs      # writes results/web-chromium-ohttp-pin-use.json
TRANSPORT=ohttp PIN_MODE=verify node scripts/run-playwright.mjs   # writes results/web-chromium-ohttp-pin-verify.json
```

Card login step (part of the OHTTP run; set `LOGIN_SITE=` to skip it):

```bash
openssl req -x509 -newkey rsa:2048 -keyout site-key.pem -out site.pem -days 2 -nodes -subj /CN=login.spike.test -addext "subjectAltName=DNS:login.spike.test"
echo "127.0.0.1 login.spike.test" | sudo tee -a /etc/hosts     # remove afterwards
sudo SITE_HOST=login.spike.test CERT=site.pem KEY=site-key.pem node scripts/login-site.mjs &   # port 443
# wallet-service A also gets: FETCH_ALLOW_PRIVATE_FOR_TESTS=1 WALLET_SERVICE_INSECURE_DEV=1 NODE_EXTRA_CA_CERTS=$PWD/site.pem
# wallet-service B stays without the flag (the negative control)
NODE_EXTRA_CA_CERTS=$PWD/site.pem TRANSPORT=ohttp PIN_MODE=use node scripts/run-playwright.mjs
```

`FETCH_ALLOW_PRIVATE_FOR_TESTS` lifts only the address rule (https, port 443, DNS names, TLS verification, size, time and content-type rules still apply). Never set it outside a test machine.
