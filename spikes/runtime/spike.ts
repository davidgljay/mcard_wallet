// Step 0.1 runtime spike, web half. Throwaway. Drives the real SDK against a
// wallet-service and exposes a small `window.__spike` API so Playwright (or a
// human, through the buttons in App.tsx) can run each step on its own.
//
// Custody: nothing secret is returned or logged. Only public keys, ids and
// timings leave this module. The SDK never hands out the primary key anyway.
import {
  setupWallet,
  recoverWallet,
  initiateRecovery,
  releaseRecoveryKey,
  openTransferWindow,
  approveRecovery,
  findRecoveryIdsWithPasskey,
  listDevices,
  passkeyLogin,
  parseLoginHandoff,
  fetchAndValidateLoginRequest,
  fetchLoginServiceMetadata,
} from '@membership-card-protocol/wallet-sdk';
import {
  HpkeObliviousProtocolTransport,
  mlDsa44GenerateKeypair,
  mlDsa44Sign,
  mlDsa44Verify,
  keccak256,
  bytesToBase64Url,
  base64UrlToBytes,
  createCardVerifier,
  type StorageProvider,
  type WalletAppCardIdentity,
  type RegisterSubCardFn,
  type CardVerifier,
  type RpcProvider,
} from '@membership-card-protocol/app-sdk';
import {
  WebCryptoSecureKeyProvider,
  IndexedDBStorageProvider,
  WebAuthnPasskeyProvider,
} from '@membership-card-protocol/sdk-providers-web';

const params = new URLSearchParams(typeof location === 'undefined' ? '' : location.search);
// The wallet service base URL. Default: same-origin `/ws` (scripts/serve.mjs
// proxies it), because wallet-service sends no CORS headers. Against dev pass
// ?ws=https://<dev wallet service>.
const WS = new URL(params.get('ws') ?? '/ws', location.origin).toString().replace(/\/$/, '');
const RELAY = new URL(params.get('relay') ?? '/relay', location.origin).toString().replace(/\/$/, '');
const RP_ID = params.get('rpId') ?? undefined; // default: location.hostname
const OHTTP = params.get('transport') === 'ohttp'; // default: bypass (direct), like dev-tests
// ?pin=<base64url JSON of { kemId, kdfId, aeadId, publicKey, targetId, mode? }>:
// the wallet service's OHTTP key config, pinned in the "app bundle" (app-sdk
// pinnedKeyConfigs, oblivious_transport.md 2026-12-15). mode 'use' (default)
// never fetches /ohttp/key-config; 'verify' fetches it from the service
// (CORS) and refuses a key that differs.
const PIN = params.get('pin') ? JSON.parse(new TextDecoder().decode(base64UrlToBytes(params.get('pin')!))) : undefined;

const log: string[] = [];
const say = (m: string) => {
  const line = `${new Date().toISOString().slice(11, 23)} ${m}`;
  log.push(line);
  // eslint-disable-next-line no-console
  console.log('[spike]', line);
  (globalThis as any).__spikeLog?.(line);
};

function makeTransport(): HpkeObliviousProtocolTransport {
  const inner = new HpkeObliviousProtocolTransport({
    relayBaseUrl: RELAY,
    walletServiceBaseUrl: WS,
    ...(PIN ? { pinnedKeyConfigs: { [WS]: PIN } } : {}),
  });
  if (OHTTP) return inner;
  return new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === 'request') {
        return (dest: any, opts: any) => target.request(dest, { ...opts, bypass: true });
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

function stubWalletAppCard(): WalletAppCardIdentity {
  const kp = mlDsa44GenerateKeypair();
  return { cardPointer: keccak256(kp.publicKey), publicKey: kp.publicKey, sign: (m: Uint8Array) => mlDsa44Sign(kp.secretKey, m) };
}
const stubRegisterSubCard: RegisterSubCardFn = async () => ({ registered: true });

// Same always-trusting verifier dev-tests uses: this spike exercises the wallet
// service and the browser runtime, not card-chain verification.
function alwaysTrustingVerifier(): CardVerifier {
  const rpc: RpcProvider = {
    getCardEntry: async () => ({ log_head_cid: 'cid', policy_address: 'policy', last_press_address: 'press', forward_to: null, exists: true }),
    isPolicyAuthorizer: async () => true,
    getPressAuthorization: async () => null,
    getSubCardEntry: async () => null,
    getCardEventLog: async () => [],
    getEasAnnotations: async () => {
      throw new Error('not used');
    },
  };
  return createCardVerifier({
    rpc,
    ipfs: { fetch: async () => { throw new Error('not used'); } },
    appCertificationRoot: 'ff'.repeat(32),
    loginServiceCertificationRoot: '5e'.repeat(32),
    trustedRoots: ['ff'.repeat(32)],
    fetchAnnotations: false,
  });
}

const storage: StorageProvider = new IndexedDBStorageProvider('spike');
const secureKeys = new WebCryptoSecureKeyProvider();
const realPasskeys = new WebAuthnPasskeyProvider(RP_ID ? { rpId: RP_ID } : {});
// Passkey-picker emulation. A headless virtual authenticator has no credential
// chooser: a discoverable `get()` (no allowCredentials) returns the FIRST
// resident credential for the rp, which here is the device-bound passkey
// (random 16-byte user handle), not the synced one. A real device shows a
// picker; the test harness sets the credential the "user" picks, and only
// discoverable asserts (no credentialId) are redirected to it.
let pickedCredentialId: Uint8Array | undefined;
const passkeys = {
  register: (...a: Parameters<WebAuthnPasskeyProvider['register']>) => realPasskeys.register(...a),
  assert: (challenge: Uint8Array, credentialId?: Uint8Array) => realPasskeys.assert(challenge, credentialId ?? pickedCredentialId),
} as WebAuthnPasskeyProvider;
const CAPS = ['text', 'edit'];

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const b64 = (u: Uint8Array) => bytesToBase64Url(u);
const bytesEq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);

async function timed<T>(fn: () => Promise<T> | T): Promise<{ ms: number; value: T }> {
  const t = performance.now();
  const value = await fn();
  return { ms: Math.round((performance.now() - t) * 10) / 10, value };
}

export const spike = {
  /** Test harness only: what the user would pick in the passkey chooser (see `passkeys` above). */
  pickPasskey(credentialIdB64: string | null) {
    pickedCredentialId = credentialIdB64 ? base64UrlToBytes(credentialIdB64) : undefined;
  },

  config: () => ({ WS, RELAY, RP_ID: RP_ID ?? location.hostname, transport: OHTTP ? 'ohttp' : 'bypass', pin: PIN ? (PIN.mode ?? 'use') : null, origin: location.origin }),

  async env() {
    const pk: any = (globalThis as any).PublicKeyCredential;
    let capabilities: unknown = null;
    try {
      capabilities = pk?.getClientCapabilities ? await pk.getClientCapabilities() : 'getClientCapabilities unavailable';
    } catch (e) {
      capabilities = `error: ${(e as Error).message}`;
    }
    let uvpa: unknown = null;
    try {
      uvpa = await pk?.isUserVerifyingPlatformAuthenticatorAvailable?.();
    } catch {
      /* ignore */
    }
    const rnd = new Uint8Array(8);
    crypto.getRandomValues(rnd);
    return {
      userAgent: navigator.userAgent,
      secureContext: window.isSecureContext,
      hasWebAuthn: !!pk,
      hasSubtleCrypto: !!crypto.subtle,
      csprngWorks: rnd.some((v) => v !== 0),
      indexedDB: typeof indexedDB !== 'undefined',
      isUVPAA: uvpa,
      clientCapabilities: capabilities,
      config: spike.config(),
    };
  },

  /** ML-DSA-44 in the browser main thread (what the SDK actually runs on web). */
  async bench(n = 7) {
    const keygen: number[] = [];
    const sign: number[] = [];
    const verify: number[] = [];
    const msg = crypto.getRandomValues(new Uint8Array(256));
    let kp = mlDsa44GenerateKeypair(); // warm-up
    mlDsa44Sign(kp.secretKey, msg);
    for (let i = 0; i < n; i++) {
      let t = performance.now();
      kp = mlDsa44GenerateKeypair();
      keygen.push(performance.now() - t);
      t = performance.now();
      const sig = mlDsa44Sign(kp.secretKey, msg);
      sign.push(performance.now() - t);
      t = performance.now();
      const ok = mlDsa44Verify(kp.publicKey, msg, sig);
      verify.push(performance.now() - t);
      if (!ok) throw new Error('bench: signature did not verify');
    }
    const r = (xs: number[]) => ({ median: Math.round(median(xs) * 10) / 10, min: Math.round(Math.min(...xs) * 10) / 10, max: Math.round(Math.max(...xs) * 10) / 10 });
    return { n, unit: 'ms', keygen: r(keygen), sign: r(sign), verify: r(verify) };
  },

  /** Step: WalletSDK.setupWallet, then the acceptance-style primary-key check. */
  async setup() {
    const t = await timed(() =>
      setupWallet({
        passkeyProvider: passkeys,
        storageProvider: storage,
        transport: makeTransport(),
        secureKeyProvider: secureKeys,
        walletAppCard: stubWalletAppCard(),
        registerSubCard: stubRegisterSubCard,
        cardVerifier: alwaysTrustingVerifier(),
        capabilities: CAPS,
        notificationChannels: { email: `spike-${Date.now()}@example.com` },
      })
    );
    const r = t.value;
    // Acceptance check (dev-tests wallet_backup_and_recovery Process 1): the
    // card hash is keccak256 of the primary public key, and the sub-card is
    // registered with the primary card as its holder.
    const checks = {
      cardHashIsKeccakOfPrimaryPublicKey: keccak256(r.primaryPublicKey) === r.cardHash,
      subCardRegistered: r.subCardRegistered === true,
      subCardHolderIsPrimary: r.subCardDocument.holder_primary_card === r.cardHash,
      hasSyncedPasskeyBackup: !!r.syncedPasskeyBackupId,
      sessionTokenPresent: !!r.sessionToken, // value deliberately not returned
    };
    // The sub-card key lives in WebCrypto-wrapped storage: sign with it.
    const sc = await timed(async () => secureKeys.sign(r.subCardKeyId, new Uint8Array([1, 2, 3])));
    checks['subCardSignVerifies' as keyof typeof checks] = mlDsa44Verify(r.subCardPublicKey, new Uint8Array([1, 2, 3]), sc.value) as never;
    say(`setup ok in ${t.ms} ms, card ${r.cardHash.slice(0, 12)}…`);
    return {
      ms: t.ms,
      cardHash: r.cardHash,
      primaryPublicKeyB64: b64(r.primaryPublicKey),
      keyringId: r.keyringId,
      backupId: r.syncedPasskeyBackupId,
      passkeyCredentialIdB64: b64(r.passkeyCredentialId),
      subCardSignMs: sc.ms,
      checks,
    };
  },

  /** Process 2a start on a fresh device: ids come from the synced passkey's user handle, nothing typed in. */
  async startRecoveryOnNewDevice() {
    const found = await findRecoveryIdsWithPasskey(passkeys);
    if (!found.ids) throw new Error('the synced passkey carried no recovery ids (user handle missing or unreadable)');
    const t = await timed(() =>
      initiateRecovery(makeTransport(), found.ids!.cardHash, found.ids!.backupId, { passkeyProvider: passkeys, storageProvider: storage }, { kind: 'webauthn', passkeyProvider: passkeys })
    );
    say(`recovery ${t.value.recoveryId} initiated in ${t.ms} ms`);
    return {
      ms: t.ms,
      userHandleDiscovered: true,
      cardHash: found.ids.cardHash,
      backupId: found.ids.backupId,
      recoveryId: t.value.recoveryId,
      expiresAt: t.value.expiresAt,
    };
  },

  /** Process 2d on the ORIGINAL device: open a transfer window, then approve the early recovery with the primary key. */
  async approveEarlyFromOriginalDevice(cardHash: string, recoveryId: string) {
    const opts = { transport: makeTransport(), passkeyProvider: passkeys, cardHash, storageProvider: storage };
    const tw = await timed(() => openTransferWindow(opts));
    const ap = await timed(() => approveRecovery({ ...opts, recoveryId, transferWindowId: tw.value.transferWindowId }));
    say(`window ${tw.ms} ms, approve ${ap.ms} ms: ${JSON.stringify({ ok: ap.value.ok })}`);
    return { openTransferWindowMs: tw.ms, approveMs: ap.ms, ok: ap.value.ok, detail: ap.value.ok ? undefined : ap.value };
  },

  /** Release + recoverWallet on the new device; check the primary public key matches the original. */
  async finishRecovery(cardHash: string, recoveryId: string, expectedPrimaryPublicKeyB64: string) {
    const transport = makeTransport();
    const released = await releaseRecoveryKey(transport, recoveryId);
    if (released.status !== 'released') return { ok: false, released: released.status };
    const t = await timed(() =>
      recoverWallet({
        transport,
        storageProvider: storage,
        secureKeyProvider: secureKeys,
        passkeyProvider: passkeys,
        walletAppCard: stubWalletAppCard(),
        registerSubCard: stubRegisterSubCard,
        cardVerifier: alwaysTrustingVerifier(),
        capabilities: CAPS,
        cardHash,
        method: 'synced_passkey',
        wrappedBlob: released.wrappedBlob,
        keyringId: released.keyringId,
        recoveryId,
        deviceDescription: 'Spike second device',
      })
    );
    const r = t.value;
    const checks = {
      cardHashMatches: r.cardHash === cardHash,
      // On another physical device the original key is not at hand: then only the card hash (keccak of the recovered key) is compared.
      primaryPublicKeyMatchesOriginal: expectedPrimaryPublicKeyB64 ? b64(r.primaryPublicKey) === expectedPrimaryPublicKeyB64 : null,
      cardHashIsKeccakOfRecoveredKey: keccak256(r.primaryPublicKey) === r.cardHash,
      subCardRegistered: r.subCardRegistered === true,
      completion: (r as any).completion ?? (r as any).outcome ?? null,
    };
    say(`recoverWallet ok in ${t.ms} ms`);
    return { ok: true, ms: t.ms, keyringId: r.keyringId, checks };
  },

  /** Returning-visit login on this device (device passkey PRF-free assertion + session), then Settings > Devices. */
  async loginAndListDevices(cardHash: string) {
    const transport = makeTransport();
    const t = await timed(() => passkeyLogin({ transport, passkeyProvider: passkeys, cardHash, storageProvider: storage }));
    const devices = await listDevices({ transport, cardHash, sessionToken: t.value.sessionToken });
    return { loginMs: t.ms, devices: devices.map((d) => ({ description: d.description, status: d.status, isCurrent: d.isCurrent, addedViaTransfer: d.addedViaTransfer })) };
  },

  /**
   * Card login against a local test site (card_login.md steps 10-16 and
   * §Service Discovery), with both site fetches through oblivious fetch
   * (wallet.md §7.9 GET /fetch, approved 2026-12-15): the page never contacts
   * the site, only the relay. `routerUrl` is the wallet handler URL the login
   * router would open (`…#request_uri=…`). Server-card chain checks are out of
   * scope (a stub verifier accepts the server card): this step tests the
   * network path, the request signature and the metadata signature.
   */
  async cardLogin(routerUrl: string, siteOrigin: string) {
    const transport = makeTransport();
    const verifier = {
      verifyServerCard: async () => ({ valid: true, server_card: '', login_service_card: '', login_service_card_pubkey: '', domain: new URL(siteOrigin).hostname, login_service: {}, warnings: [] }),
    } as unknown as CardVerifier;
    const handoff = parseLoginHandoff({ url: routerUrl });
    if ('error' in handoff) return { ok: false, error: handoff.error };
    const t = await timed(() => fetchAndValidateLoginRequest({ handoff, verifier, transport }));
    const d = await timed(() => fetchLoginServiceMetadata({ origin: siteOrigin, verifier, transport }));
    const v = t.value;
    say(`cardLogin: request ${v.valid ? 'valid' : `${v.code} ${v.reason}`} in ${t.ms} ms; metadata ${d.value ? 'valid' : 'unavailable'} in ${d.ms} ms`);
    return v.valid
      ? { ok: true, requestMs: t.ms, discoveryMs: d.ms, origin: v.origin, statement: v.request.statement, metadataValid: d.value !== null, metadataName: d.value?.metadata.name ?? null }
      : { ok: false, requestMs: t.ms, discoveryMs: d.ms, code: v.code, reason: v.reason, metadataValid: d.value !== null };
  },

  log: () => log,
};

(globalThis as any).__spike = spike;
