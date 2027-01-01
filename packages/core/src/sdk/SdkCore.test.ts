/**
 * SdkCore against in-memory fakes: the real HPKE transport talks to a fake relay that opens requests with the gateway's
 * real secret key, so a request only gets an answer if it was sealed to the pinned config. Passkeys are app-sdk's
 * FakeAuthenticator and keys its dev SecureKeyProvider. Nothing here touches globalThis.Buffer.
 */
import { createDevSecureKeyProvider, FakeAuthenticator } from "@membership-card-protocol/app-sdk/testing";
import { base64UrlToBytes, bytesToBase64Url, hpkeGenerateKeyConfig, keccak256, mlDsa44GenerateKeypair, type PasskeyProvider, type StorageProvider } from "@membership-card-protocol/app-sdk";
import { decryptKeyring, encryptKeyring, passkeyOutputFromPrf, saveDeviceCredentialId, unwrapDecryptionKey, type RecoveredCardKey } from "@membership-card-protocol/wallet-sdk";
import { describe, expect, it } from "vitest";
import { getEnvironment, selectCore, type Environment } from "../config/environment";
import { runWalletCoreSuite, type NotImplementedEntry } from "../testing/interfaceSuite";
import type { CardView, RecoveryState } from "../wallet-core";
import { classifyFailure, StorageFailureError } from "./classify";
import { bytesToJson } from "./encoding";
import { NotImplementedError, SdkCoreConfigError } from "./errors";
import { STORE_KEYS } from "./localStore";
import { APP_LOCK_NAME_SHAPE, appLockName } from "./lockName";
import { SdkCore, type ChainReader, type SdkCoreOptions, type SdkProviders } from "./SdkCore";
import {
  createFakeNetwork,
  fakeChain,
  FakeServices,
  fakeWalletAppCard,
  hostOffer,
  inProcessLock,
  memoryStorage,
  PRESS,
  RECOVERY_APPROVED_EARLY,
  RELAY,
  serveLoginRequest,
  SITE,
  testEnvironment,
  WS,
  type FakeAccount,
  type FakeChain,
} from "./testing/fakeNetwork";
import { BypassRefusedError, createGuardedTransport, PressNotAllowedError, TransportNetworkError, transportConfigFrom } from "./transport";

const RP = { rpId: "my.test", origin: "https://my.test" };

/** One device: its own storage, passkeys and transport, against shared services and chain. */
async function device(
  world: { services: FakeServices; chain: FakeChain; app: ReturnType<typeof fakeWalletAppCard> },
  opts: {
    passkeys?: PasskeyProvider & Partial<FakeAuthenticator>;
    options?: Partial<SdkCoreOptions>;
    storage?: ReturnType<typeof memoryStorage>;
    providers?: Partial<SdkProviders>;
  } = {}
) {
  const net = await createFakeNetwork(world.services);
  const storage = opts.storage ?? memoryStorage();
  const auth = opts.passkeys ?? new FakeAuthenticator(RP);
  const errors: unknown[] = [];
  const lock = inProcessLock();
  const core = new SdkCore({
    environment: testEnvironment(net),
    providers: { storageProvider: storage, secureKeyProvider: createDevSecureKeyProvider(), passkeyProvider: auth, keyProtection: "software", ...opts.providers },
    lock,
    chain: world.chain,
    walletAppCard: world.app,
    fetch: net.fetch,
    reportError: (e) => errors.push(e),
    // SdkCore is told what the (fake) wallet service does about D14; see newWorld.
    walletServiceAcceptsNoAlertChannel: !world.services.requireNotificationChannel,
    ...opts.options,
  });
  return { core, net, storage, auth, errors, lock };
}

/** wallet-sdk's keyring lock name (KeyringWriteOptions.lock), as SdkCore hands it to the app lock. */
const SDK_KEYRING_LOCK = appLockName("membership-card-protocol/card-key/keyring");

/** Services, chain and app card shared by the devices of one test. A claimed card is issued: on chain and trusted. */
function newWorld() {
  const services = new FakeServices();
  // Until D14 ships in the wallet service: these tests opt into a service that accepts a first backup with no alert
  // channel, so setup can finish. The fake's default (true) is the real service's behaviour; the D14 tests use it.
  services.requireNotificationChannel = false;
  const chain = fakeChain();
  const app = fakeWalletAppCard();
  chain.trusted.add(app.cardPointer);
  const issued: Promise<void>[] = [];
  services.onClaim = (pubkey) => {
    chain.trusted.add(keccak256(base64UrlToBytes(pubkey)));
    issued.push(chain.registerCard(pubkey, { policy_id: "policy-cid", card_type: "Member" }));
  };
  return { services, chain, app, issued };
}

type Device = Awaited<ReturnType<typeof device>>;

const storedCards = (d: Device) => {
  const raw = d.storage.store.get(STORE_KEYS.cards);
  return raw ? (bytesToJson(raw) as { id: string; pubkey: string; address: string }[]) : [];
};

/** Accepts a hosted offer on a new device, puts the card on the fake chain, and waits until it shows Verified. */
async function withCard(world: ReturnType<typeof newWorld>, link: string, d?: Device): Promise<Device & { card: CardView }> {
  const dev = d ?? (await device(world));
  const r = await dev.core.reviewInvite(link);
  if (r.status !== "ok") throw new Error(`review was ${r.status}`);
  const a = await dev.core.acceptInvite(r.invite.id, { displayName: "Lena Ortiz" });
  if (a.status !== "ok") throw new Error(`accept was ${a.status}`);
  await Promise.all(world.issued);
  for (let i = 0; i < 100 && (await dev.core.getCard(a.card.id))?.status.kind !== "verified"; i++) await new Promise((r) => setTimeout(r, 5));
  return { ...dev, card: (await dev.core.getCard(a.card.id)) as CardView };
}

/** The synced backup passkey: the one whose user handle carries the card hash and backup id (D19). */
const syncedCredentialOf = (auth: FakeAuthenticator) => auth.credentials.reduce((x, y) => (y.userHandle.length > x.userHandle.length ? y : x));

/**
 * The wallet's decryption key and account private key, taken back out of the synced passkey backup the fake service
 * holds (the PRF output the authenticator gives for the synced passkey unwraps it), for scanning stored records.
 */
function secretsOf(world: ReturnType<typeof newWorld>, acct: FakeAccount, auth: FakeAuthenticator) {
  const [backupId] = acct.backups;
  const backup = backupId ? acct.backupBlobs.get(backupId) : undefined;
  if (!backup) throw new Error("no backup registered");
  const keyring = world.services.keyrings.get(backup.keyringId);
  if (!keyring) throw new Error("no keyring stored");
  const decryptionKey = unwrapDecryptionKey(base64UrlToBytes(backup.wrappedBlob), passkeyOutputFromPrf(auth.prfFor(syncedCredentialOf(auth).id)));
  const account = decryptKeyring(base64UrlToBytes(keyring), decryptionKey).find((e) => e.cardAddress === acct.walletId);
  if (!account) throw new Error("no account key in the keyring");
  return { decryptionKey, accountSecretKey: account.privateKey };
}

const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/** Fails if `secret` (or a 16-byte window of it) appears in a record's bytes, or as base64url or hex in its text. */
function expectNoTrace(raw: Uint8Array, text: string, secret: Uint8Array) {
  const windows = [0, Math.floor(secret.length / 2), secret.length - 16].map((i) => secret.slice(i, i + 16));
  const rawHex = toHex(raw);
  for (const w of windows) {
    expect(rawHex.includes(toHex(w))).toBe(false);
    expect(text.toLowerCase().includes(toHex(w))).toBe(false);
  }
  // base64url is offset-sensitive: check the encodings that start at each of the three byte alignments.
  for (const off of [0, 1, 2]) expect(text.includes(bytesToBase64Url(secret.slice(off, off + 24)))).toBe(false);
}

/** A FakeAuthenticator whose next register fails the way a browser does when the person dismisses the prompt. */
function dismissingPasskeys(name: "NotAllowedError" | "NotSupportedError"): PasskeyProvider {
  const inner = new FakeAuthenticator(RP);
  return {
    register: async () => {
      const e = new Error("The operation either timed out or was not allowed.");
      e.name = name;
      throw e;
    },
    assert: (c, id) => inner.assert(c, id),
  };
}

/** A provider whose assertions fail as a browser's do when the person dismisses the prompt (or has no passkey). */
function dismissingAssertions(): PasskeyProvider & Partial<FakeAuthenticator> {
  const inner = new FakeAuthenticator(RP);
  return {
    register: (c, o) => inner.register(c, o),
    assert: async () => {
      const e = new Error("The operation either timed out or was not allowed.");
      e.name = "NotAllowedError";
      throw e;
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The contract suite

const suite = newWorld();
const seed = hostOffer(suite.services, suite.chain, { max_acceptances: 1000 });
const invites = {
  ok: hostOffer(suite.services, suite.chain).hostedLink,
  "ok-existing": hostOffer(suite.services, suite.chain).hostedLink,
  "ok-no-services": hostOffer(suite.services, suite.chain).inlineLink,
  "ok-redirect": hostOffer(suite.services, suite.chain, { redirect_url: `${SITE}/welcome` }).hostedLink,
  "could-not-verify": `mcard://claim?o=${"ab".repeat(32)}&p=${encodeURIComponent("https://other-press.test")}`,
  expired: hostOffer(suite.services, suite.chain, { expires_at: "2020-01-01T00:00:00.000Z" }).hostedLink,
  full: (() => {
    const o = hostOffer(suite.services, suite.chain, { max_acceptances: 3 });
    suite.chain.useCounts.set(o.offerId, 3);
    return o.hostedLink;
  })(),
};
const now = new Date();
const logins = {
  ok: serveLoginRequest(suite.services, suite.chain, "suite-ok", { now }),
  "no-match": serveLoginRequest(suite.services, suite.chain, "suite-nomatch", { now, policy: "ab".repeat(32) }),
  dropped: serveLoginRequest(suite.services, suite.chain, "suite-dropped", { now, badSignature: true }),
  unavailable: `https://my.test/login#request_uri=${encodeURIComponent(`${SITE}/req/not-served`)}`,
};
const NOT_IMPLEMENTED: ReadonlySet<NotImplementedEntry> = new Set<NotImplementedEntry>([
  "acceptInvite:existing-wallet",
  "approveLogin",
  "setAlertContact",
  "addSecurityKeyBackup",
  "addPaperBackup",
  "submitBugReport",
]);

runWalletCoreSuite(
  "SdkCore (fakes)",
  async ({ scenario }) => {
    suite.chain.verifyDelayMs = 0;
    let core: SdkCore;
    if (scenario === "new-person") core = (await device(suite)).core;
    else if (scenario === "has-cards") core = (await withCard(suite, seed.hostedLink)).core;
    else if (scenario === "recovery-waiting") core = (await recoveringDevice(suite, seed.hostedLink)).b.core;
    // Another person's recovery shows on getBackupStatus only once the S2A alert is read from the service (TODO 3.4).
    else return null;
    // Verification takes a moment, so "listener called once on subscribe" sees the subscribe call alone.
    suite.chain.verifyDelayMs = 20;
    return core;
  },
  { links: { invites, logins }, notImplemented: NOT_IMPLEMENTED, timeoutMs: 5000 }
);

/** Device A sets up a wallet; device B has A's synced passkey and starts a recovery (72 h wait on the fake). */
async function recoveringDevice(world: ReturnType<typeof newWorld>, link: string) {
  const authA = new FakeAuthenticator(RP);
  const a = await withCard(world, link, await device(world, { passkeys: authA }));
  const synced = syncedCredentialOf(authA);
  const authB = new FakeAuthenticator(RP);
  authA.syncTo(authB, synced.id);
  authB.discoverable = synced.id;
  world.services.syncedCredential = bytesToBase64Url(synced.id);
  const b = await device(world, { passkeys: authB });
  const started = await b.core.beginRecovery("passkey");
  if (started.status !== "waiting") throw new Error(`recovery was ${started.status}`);
  return { a, b, started };
}

// ---------------------------------------------------------------------------------------------------------------------

describe("SdkCore configuration", () => {
  it("refuses to start without the wallet service's or the press's pinned key config", async () => {
    const world = newWorld();
    const net = await createFakeNetwork(world.services);
    for (const pins of [
      { walletServiceKeyConfig: null, pressKeyConfig: net.pressKeyConfig },
      { walletServiceKeyConfig: net.walletServiceKeyConfig, pressKeyConfig: null },
    ]) {
      const make = () =>
        new SdkCore({
          environment: testEnvironment(pins),
          providers: { storageProvider: memoryStorage(), secureKeyProvider: createDevSecureKeyProvider(), passkeyProvider: new FakeAuthenticator(RP), keyProtection: "software" },
          lock: inProcessLock(),
          chain: world.chain,
        });
      expect(make).toThrow(SdkCoreConfigError);
      expect(make).toThrow(/pinned/);
    }
    expect(net.urls).toEqual([]);
  });

  it("dev says mock today, prod says sdk; an explicit build-time choice wins anywhere; sdk is never silently swapped for the mock", () => {
    const dev = getEnvironment("dev");
    expect(dev.walletServiceKeyConfig).toBeNull();
    expect(dev.pressKeyConfig).toBeNull();
    expect(selectCore(dev)).toBe("mock");
    expect(selectCore({ ...dev, core: "sdk" })).toBe("sdk");
    expect(() => transportConfigFrom({ ...dev, core: "sdk" })).toThrow(SdkCoreConfigError);

    const prod = getEnvironment("prod");
    expect(prod.walletServiceKeyConfig).toBeNull();
    expect(prod.pressKeyConfig).toBeNull();
    // The same prod build can be run on the mock for testing, but only when asked for explicitly.
    expect(selectCore(prod, "mock")).toBe("mock");
    expect(selectCore(dev, "sdk")).toBe("sdk");
    expect(selectCore(prod, "")).toBe("sdk");
    expect(() => selectCore(prod, "fake")).toThrow(/mock" or "sdk/);
    // Prod asks for the real core, which refuses to start until prod is deployed and pinned.
    expect(selectCore(prod)).toBe("sdk");
    expect(() => transportConfigFrom(prod)).toThrow(SdkCoreConfigError);
  });

  it("refuses non-https or credentialed service URLs and a malformed pin", async () => {
    const net = await createFakeNetwork();
    const base = testEnvironment(net);
    expect(() => transportConfigFrom(base)).not.toThrow();
    const ws = net.walletServiceKeyConfig;
    const press = net.pressKeyConfig;
    const bad: Environment[] = [
      { ...base, walletServiceUrl: "http://wallet-service.test" },
      { ...base, relayUrl: "https://user:pw@relay.test" },
      { ...base, pressUrl: null },
      { ...base, walletServiceKeyConfig: { ...ws, publicKey: "not base64url!" } },
      { ...base, walletServiceKeyConfig: { ...ws, kemId: -1 } },
      // An X25519 key is 32 bytes.
      { ...base, walletServiceKeyConfig: { ...ws, publicKey: bytesToBase64Url(new Uint8Array(31).fill(7)) } },
      { ...base, pressKeyConfig: { ...press, publicKey: bytesToBase64Url(new Uint8Array(33).fill(7)) } },
      // The relay forwards to /ohttp/{targetId}: one plain path segment only.
      { ...base, walletServiceKeyConfig: { ...ws, targetId: "../admin" } },
      { ...base, pressKeyConfig: { ...press, targetId: "a/b" } },
      { ...base, pressKeyConfig: { ...press, targetId: "x?y=1" } },
      { ...base, pressKeyConfig: { ...press, targetId: ".." } },
    ];
    for (const env of bad) expect(() => transportConfigFrom(env)).toThrow(SdkCoreConfigError);
  });
});

describe("SdkCore transport", () => {
  it("only the relay is ever fetched: neither pinned key config (wallet service, press) is fetched", async () => {
    const world = newWorld();
    const d = await withCard(world, hostOffer(world.services, world.chain).hostedLink);
    const o = await d.core.openLoginRequest({ url: serveLoginRequest(world.services, world.chain, "t1", { now: new Date() }) });
    expect(o.status).toBe("ok");
    expect(d.net.urls.length).toBeGreaterThan(5);
    for (const u of d.net.urls) expect(u.startsWith(`${RELAY}/ohttp/`)).toBe(true);
    expect(d.net.urls).not.toContain(`${WS}/ohttp/key-config`);
    // No direct press fetch either: the press was used (offer, claim, sub-card) only through the relay.
    expect(d.net.urls).not.toContain(`${PRESS}/ohttp/key-config`);
    expect(d.net.urls.some((u) => u.startsWith(PRESS))).toBe(false);
    expect(world.services.calls.some((c) => c.startsWith("press POST /api/open-offer/claim"))).toBe(true);
    // The login site was reached only through the wallet service's oblivious fetch.
    expect(world.services.fetched).toContain(`${SITE}/req/t1`);
    expect(d.net.urls.some((u) => u.startsWith(SITE))).toBe(false);
  });

  it("refuses bypass requests and any press but the configured one", async () => {
    const net = await createFakeNetwork();
    const t = createGuardedTransport(transportConfigFrom(testEnvironment(net)), { fetch: net.fetch });
    await expect(t.request({ kind: "wallet_service" }, { method: "GET", path: "/x", bypass: true })).rejects.toBeInstanceOf(BypassRefusedError);
    await expect(t.request({ kind: "press", baseUrl: "https://other-press.test" }, { method: "GET", path: "/x" })).rejects.toBeInstanceOf(PressNotAllowedError);
    await expect(t.request({ kind: "press", baseUrl: "http://press.test" }, { method: "GET", path: "/x" })).rejects.toBeInstanceOf(PressNotAllowedError);
    // The right origin under another base would miss the pin (and fetch a key config): refused as well.
    await expect(t.request({ kind: "press", baseUrl: `${PRESS}/elsewhere` }, { method: "GET", path: "/x" })).rejects.toBeInstanceOf(PressNotAllowedError);
    expect(net.urls).toEqual([]);
    expect(t.keyConfigPinned?.({ kind: "wallet_service" })).toBe(true);
    expect(t.keyConfigPinned?.({ kind: "press", baseUrl: PRESS })).toBe(true);
  });

  it("a fetch failure under the transport is a network failure; a TypeError from anywhere else is not", async () => {
    const net = await createFakeNetwork();
    const offline = (async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof net.fetch;
    const t = createGuardedTransport(transportConfigFrom(testEnvironment(net)), { fetch: offline });
    const e = await t.request({ kind: "wallet_service" }, { method: "GET", path: "/x" }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(TransportNetworkError);
    expect(classifyFailure(e)).toBe("network");
    expect(classifyFailure(new TypeError("x is not a function"))).toBe("unknown");
    const idb = new Error("InvalidStateError");
    idb.name = "InvalidStateError";
    expect(classifyFailure(idb)).toBe("unknown");
    expect(classifyFailure(new StorageFailureError())).toBe("storage");

    // Through SdkCore: offline reads as unavailable; a programming error in a dependency does not.
    const world = newWorld();
    const d = await device(world, { options: { fetch: offline } });
    expect((await d.core.reviewInvite(hostOffer(world.services, world.chain).hostedLink)).status).toBe("unavailable");
    const buggy = await device(world, {
      options: {
        chain: {
          ...world.chain,
          offerAddresses: async () => {
            throw new TypeError("cannot read properties of undefined");
          },
        },
      },
    });
    expect((await buggy.core.reviewInvite(hostOffer(world.services, world.chain).hostedLink)).status).toBe("could-not-verify");
  });

  it("a wrong pinned press key: the press never answers, nothing is claimed", async () => {
    const world = newWorld();
    const wrong = await hpkeGenerateKeyConfig();
    const net = await createFakeNetwork(world.services);
    const d = await device(world, {
      options: { environment: testEnvironment({ ...net, pressKeyConfig: { ...net.pressKeyConfig, publicKey: bytesToBase64Url(wrong.config.publicKey) } }) },
    });
    expect(["unavailable", "could-not-verify"]).toContain((await d.core.reviewInvite(hostOffer(world.services, world.chain).hostedLink)).status);
    expect(world.services.calls.filter((c) => c.startsWith("press "))).toEqual([]);
  });

  it("with a wrong pinned key, nothing reaches the wallet service", async () => {
    const world = newWorld();
    const net = await createFakeNetwork(world.services);
    const wrong = await hpkeGenerateKeyConfig();
    const pin = { ...net.walletServiceKeyConfig, publicKey: bytesToBase64Url(wrong.config.publicKey) };
    const core = new SdkCore({
      environment: testEnvironment({ walletServiceKeyConfig: pin, pressKeyConfig: net.pressKeyConfig }),
      providers: { storageProvider: memoryStorage(), secureKeyProvider: createDevSecureKeyProvider(), passkeyProvider: new FakeAuthenticator(RP), keyProtection: "software" },
      lock: inProcessLock(),
      chain: world.chain,
      walletAppCard: world.app,
      fetch: net.fetch,
      walletServiceAcceptsNoAlertChannel: true,
    });
    const r = await core.reviewInvite(hostOffer(world.services, world.chain).hostedLink);
    if (r.status !== "ok") throw new Error(r.status);
    const a = await core.acceptInvite(r.invite.id, { displayName: "Lena Ortiz" });
    expect(a.status).toBe("failed");
    expect(world.services.calls.filter((c) => c.startsWith("ws "))).toEqual([]);
    expect(world.services.accounts.size).toBe(0);
  });
});

describe("SdkCore accept (new wallet)", () => {
  it("sets up the wallet, claims the card, registers the device sub-card, and stores only public data", async () => {
    const world = newWorld();
    const durable: string[] = [];
    const d = await device(world, { providers: { requestDurableStorage: async () => durable.push("asked") } });
    const r = await d.core.reviewInvite(hostOffer(world.services, world.chain).hostedLink);
    if (r.status !== "ok") throw new Error(r.status);
    expect(r.invite.walletMode).toBe("new");
    const steps: string[] = [];
    const a = await d.core.acceptInvite(r.invite.id, { displayName: "Lena Ortiz" }, (p) => steps.push(p.step));
    expect(a.status).toBe("ok");
    expect(steps).toEqual(["setting-up", "creating-card", "checking-with-community", "done"]);
    expect(world.services.accounts.size).toBe(1);
    expect(world.services.claims).toHaveLength(1);
    expect(world.services.subCardRegistrations).toHaveLength(1);
    expect(await d.core.getStartupState()).toEqual({ wallet: "ready", cardCount: 1 });
    // Persist before claim: the keyring holding the card key was stored by the wallet service (a keyring-only update,
    // after setup's own device update) before the claim reached the press. So the backup holds the card (H1).
    expect(world.services.keyringPuts.map((p) => [p.kind, p.status])).toEqual([
      ["device", 200],
      ["keyring-only", 200],
    ]);
    const putAt = world.services.calls.lastIndexOf("ws PUT /accounts/:id/keyring");
    expect(putAt).toBeGreaterThan(-1);
    expect(putAt).toBeLessThan(world.services.calls.indexOf("press POST /api/open-offer/claim"));
    expect(storedCards(d).map((c) => (c as unknown as { inBackup: boolean }).inBackup)).toEqual([true]);
    expect((await d.core.getBackupStatus()).passkeyBackup).toBe("saved");
    expect(d.storage.store.has(STORE_KEYS.pendingCard)).toBe(false);
    // wallet-sdk serialized the card key through our wallet lock (KeyringWriteOptions.lock).
    expect(d.lock.taken).toContain(SDK_KEYRING_LOCK);
    expect(d.lock.taken).not.toContain("membership-card-protocol/card-key/keyring");
    expect(d.lock.taken.every((n) => APP_LOCK_NAME_SHAPE.test(n))).toBe(true);
    // Durable storage was asked for before the wallet was written.
    expect(durable).toEqual(["asked"]);

    // Our records: fixed field sets, and no secret the service or SDK handled. The decryption key and the account
    // private key are taken back out of the backup with the synced passkey's PRF output, so the scan is not vacuous.
    const acct = world.services.accounts.values().next().value as FakeAccount;
    const secrets = secretsOf(world, acct, d.auth as FakeAuthenticator);
    expect(secrets.decryptionKey.length).toBe(32);
    // The service's current keyring holds the card's key (what recovery merges into the backup's keyring).
    const current = decryptKeyring(base64UrlToBytes(world.services.keyrings.get(acct.keyringId) as string), secrets.decryptionKey);
    expect(current.map((e) => e.cardAddress)).toEqual([acct.walletId, (storedCards(d)[0] as { address: string }).address]);
    // The wallet record names the synced backup the setup registered.
    expect((bytesToJson(d.storage.store.get(STORE_KEYS.wallet) as Uint8Array) as { syncedPasskeyBackupId: string }).syncedPasskeyBackupId).toBe(acct.backups[0]);
    expect(secrets.accountSecretKey.length).toBeGreaterThan(1000);
    for (const [k, v] of d.storage.store) {
      if (!k.startsWith("mcard-wallet:")) continue;
      const text = JSON.stringify(bytesToJson(v));
      expect(text).not.toContain(acct.serviceSecret);
      expect(text).not.toMatch(/session-\d+/);
      for (const secret of [secrets.decryptionKey, secrets.accountSecretKey]) expectNoTrace(v, text, secret);
    }
    // The scan finds a planted key: raw bytes, hex and base64url.
    expect(() => expectNoTrace(secrets.decryptionKey, "", secrets.decryptionKey)).toThrow();
    expect(() => expectNoTrace(new Uint8Array(), JSON.stringify({ x: toHex(secrets.accountSecretKey) }), secrets.accountSecretKey)).toThrow();
    expect(() => expectNoTrace(new Uint8Array(), JSON.stringify({ x: bytesToBase64Url(secrets.accountSecretKey.slice(1)) }), secrets.accountSecretKey)).toThrow();
    const wallet = bytesToJson(d.storage.store.get(STORE_KEYS.wallet) as Uint8Array) as Record<string, unknown>;
    expect(Object.keys(wallet).sort()).toEqual(["createdAt", "syncedPasskeyBackupId", "v", "walletId", "yubiKeyBackupId"]);
    const card = storedCards(d)[0] as unknown as Record<string, unknown>;
    expect(Object.keys(card).sort()).toEqual(
      ["acceptedAt", "address", "communityName", "hasServices", "holderName", "id", "inBackup", "issuerPubkey", "notify", "pubkey", "typeLabel", "v"].sort()
    );
    // CardIds are opaque local ids, never the card address.
    expect(a.status === "ok" && a.card.id).not.toContain(String(card.address).slice(0, 16));
  });

  it("a dismissed passkey prompt creates nothing; an unsupported one says so", async () => {
    for (const [name, status] of [
      ["NotAllowedError", "passkey-cancelled"],
      ["NotSupportedError", "passkey-unsupported"],
    ] as const) {
      const world = newWorld();
      const d = await device(world, { passkeys: dismissingPasskeys(name) as PasskeyProvider & Partial<FakeAuthenticator> });
      const r = await d.core.reviewInvite(hostOffer(world.services, world.chain).hostedLink);
      if (r.status !== "ok") throw new Error(r.status);
      expect((await d.core.acceptInvite(r.invite.id, { displayName: "Lena Ortiz" })).status).toBe(status);
      expect(await d.core.listCards()).toHaveLength(0);
      expect(await d.core.getStartupState()).toEqual({ wallet: "none" });
      expect(world.services.accounts.size).toBe(0);
    }
  });

  it("a passkey without PRF is unsupported, before any account exists", async () => {
    const world = newWorld();
    const d = await device(world, { passkeys: new FakeAuthenticator({ ...RP, prfOnRegister: false }) });
    const r = await d.core.reviewInvite(hostOffer(world.services, world.chain).hostedLink);
    if (r.status !== "ok") throw new Error(r.status);
    expect((await d.core.acceptInvite(r.invite.id, { displayName: "Lena Ortiz" })).status).toBe("passkey-unsupported");
    expect(world.services.accounts.size).toBe(0);
  });

  it("D14: the fake wallet service requires an alert channel by default, like the real one", () => {
    expect(new FakeServices().requireNotificationChannel).toBe(true);
  });

  it("D14: against a service that requires an alert channel, setup is refused before any account or passkey exists", async () => {
    const world = newWorld();
    world.services.requireNotificationChannel = true; // the real service today
    const d = await device(world); // so SdkCore is not told the service accepts no channel
    const r = await d.core.reviewInvite(hostOffer(world.services, world.chain).hostedLink);
    if (r.status !== "ok") throw new Error(r.status);
    const err = await d.core.acceptInvite(r.invite.id, { displayName: "Lena Ortiz" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotImplementedError);
    expect((err as NotImplementedError).planStep).toBe("D14");
    expect((err as NotImplementedError).message).toMatch(/D14/);
    expect(world.services.accounts.size).toBe(0);
    expect(world.services.calls.filter((c) => c.startsWith("ws ") || c.startsWith("press POST"))).toEqual([]);
    expect((d.auth as FakeAuthenticator).calls.filter((c) => c.op === "register")).toEqual([]);
    expect(await d.core.getStartupState()).toEqual({ wallet: "none" });
    // Nothing half-made: the next review still offers a new wallet.
    const again = await d.core.reviewInvite(hostOffer(world.services, world.chain).hostedLink);
    expect(again.status === "ok" && again.invite.walletMode).toBe("new");
  });

  it("D14: if the service still refuses a channel-less backup despite the option, setup fails, not retryable (no second setup)", async () => {
    const world = newWorld();
    world.services.requireNotificationChannel = true;
    const d = await device(world, { options: { walletServiceAcceptsNoAlertChannel: true } });
    const r = await d.core.reviewInvite(hostOffer(world.services, world.chain).hostedLink);
    if (r.status !== "ok") throw new Error(r.status);
    const a = await d.core.acceptInvite(r.invite.id, { displayName: "Lena Ortiz" });
    expect(a).toEqual({ status: "failed", retryable: false, cause: "service" });
    expect(world.services.claims).toHaveLength(0);
    // The half-made wallet blocks a second setup on this device.
    const again = await d.core.reviewInvite(hostOffer(world.services, world.chain).hostedLink);
    if (again.status !== "ok") throw new Error(again.status);
    expect(again.invite.walletMode).toBe("existing");
    await expect(d.core.acceptInvite(again.invite.id, { displayName: "Lena Ortiz" })).rejects.toBeInstanceOf(NotImplementedError);
    expect(world.services.accounts.size).toBe(1);
  });

  it("accepting into an existing wallet is NotImplemented, checked under the lock, and changes nothing", async () => {
    const world = newWorld();
    const d = await withCard(world, hostOffer(world.services, world.chain).hostedLink);
    const r = await d.core.reviewInvite(hostOffer(world.services, world.chain).hostedLink);
    if (r.status !== "ok") throw new Error(r.status);
    const err = await d.core.acceptInvite(r.invite.id, { displayName: "Lena Ortiz" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotImplementedError);
    expect((err as NotImplementedError).planStep).toBe("3.1");
    expect(world.services.claims).toHaveLength(1);
    expect(await d.core.listCards()).toHaveLength(1);
  });

  it("invite reviews: a tampered hosted offer, a foreign press, expired and full", async () => {
    const world = newWorld();
    const d = await device(world);
    const o = hostOffer(world.services, world.chain);
    world.services.offers.set(o.offerId, { ...(world.services.offers.get(o.offerId) as object), display_message: "swapped" });
    expect((await d.core.reviewInvite(o.hostedLink)).status).toBe("could-not-verify");
    // A foreign press is refused by SdkCore itself, before the transport: nothing is sent, and the transport's guard
    // (PressNotAllowedError, tested above) never had to act.
    const sentBefore = d.net.urls.length;
    const callsBefore = world.services.calls.length;
    expect((await d.core.reviewInvite(`mcard://claim?o=${o.offerId}&p=${encodeURIComponent("https://other-press.test")}`)).status).toBe("could-not-verify");
    expect(d.net.urls.length).toBe(sentBefore);
    expect(world.services.calls.length).toBe(callsBefore);
    expect(d.errors.some((e) => e instanceof PressNotAllowedError)).toBe(false);
    const exp = hostOffer(world.services, world.chain, { expires_at: "2020-01-01T00:00:00.000Z" });
    expect((await d.core.reviewInvite(exp.inlineLink)).status).toBe("expired");
    const untrusted = hostOffer(world.services, world.chain);
    world.chain.trusted.delete(untrusted.issuerCard);
    expect((await d.core.reviewInvite(untrusted.hostedLink)).status).toBe("could-not-verify");
    expect(world.services.calls.filter((c) => c.startsWith("ws "))).toEqual([]);
  });

  it("without a chain reader or app card, the gaps are typed NotImplemented errors", async () => {
    const world = newWorld();
    const noChain = await device(world, { options: { chain: undefined } });
    await expect(noChain.core.reviewInvite(hostOffer(world.services, world.chain).hostedLink)).rejects.toBeInstanceOf(NotImplementedError);
    const noOffers = await device(world, { options: { chain: { verifier: world.chain.verifier, context: world.chain.context } } });
    await expect(noOffers.core.reviewInvite(hostOffer(world.services, world.chain).hostedLink)).rejects.toBeInstanceOf(NotImplementedError);
    // Setup makes no card, so a new wallet no longer needs the wallet app card identity: an accept without it works.
    const noApp = await device(world, { options: { walletAppCard: undefined } });
    const r = await noApp.core.reviewInvite(hostOffer(world.services, world.chain).hostedLink);
    if (r.status !== "ok") throw new Error(r.status);
    expect((await noApp.core.acceptInvite(r.invite.id, { displayName: "Lena Ortiz" })).status).toBe("ok");
    expect(world.services.accounts.size).toBe(1);
  });
});

describe("SdkCore card login", () => {
  it("validates the request and matches held cards; approving is NotImplemented; expired requests say so", async () => {
    const world = newWorld();
    let clock = Date.now();
    const d = await withCard(world, hostOffer(world.services, world.chain).hostedLink, await device(world, { options: { now: () => new Date(clock) } }));
    const link = serveLoginRequest(world.services, world.chain, "l1", { now: new Date(clock), expiresInMs: 60_000 });
    const o = await d.core.openLoginRequest({ url: link });
    if (o.status !== "ok") throw new Error(o.status);
    expect(o.request.host).toBe("site.test");
    expect(o.request.cards.map((c) => c.id)).toEqual([d.card.id]);
    await expect(d.core.approveLogin(o.request.id, { cardId: "c-not-offered" })).rejects.toBeInstanceOf(TypeError);
    await expect(d.core.approveLogin(o.request.id, { cardId: d.card.id })).rejects.toBeInstanceOf(NotImplementedError);
    clock += 61_000;
    expect((await d.core.approveLogin(o.request.id, { cardId: d.card.id })).status).toBe("expired");
    expect((await d.core.approveLogin(o.request.id, { cardId: d.card.id })).status).toBe("failed");
  });

  it("bad signatures, unknown server cards, missing requests and non-links never reach approval", async () => {
    const world = newWorld();
    const d = await withCard(world, hostOffer(world.services, world.chain).hostedLink);
    const at = { now: new Date() };
    expect(await d.core.openLoginRequest({ url: serveLoginRequest(world.services, world.chain, "bad", { ...at, badSignature: true }) })).toEqual({
      status: "dropped",
      code: "LOGIN_REQUEST_SIGNATURE_INVALID",
    });
    expect((await d.core.openLoginRequest({ url: serveLoginRequest(world.services, world.chain, "u", { ...at, trustedServer: false }) })).status).toBe("dropped");
    expect((await d.core.openLoginRequest({ url: `https://my.test/login#request_uri=${encodeURIComponent(`${SITE}/req/none`)}` })).status).toBe("unavailable");
    expect((await d.core.openLoginRequest({ url: "https://my.test/login#request_uri=http%3A%2F%2Fsite.test%2Fx" })).status).toBe("dropped");
    const nm = await d.core.openLoginRequest({ url: serveLoginRequest(world.services, world.chain, "nm", { ...at, policy: "ab".repeat(32) }) });
    expect(nm.status).toBe("no-matching-card");
  });
});

describe("SdkCore recovery", () => {
  it("passkey recovery waits; too early is reported; the owner's device cancels it with a fresh unlock", async () => {
    const world = newWorld();
    const { a, b, started } = await recoveringDevice(world, hostOffer(world.services, world.chain).hostedLink);
    expect(await b.core.getStartupState()).toMatchObject({ wallet: "recovering" });
    const early = await b.core.finishRecovery();
    expect(early.status).toBe("too-early");
    if (early.status === "too-early") expect(early.retryAfterSeconds).toBeGreaterThan(0);
    // A second recovery onto a device that holds a wallet is refused.
    expect((await a.core.beginRecovery("passkey")).status).toBe("failed");
    const auth = a.auth as FakeAuthenticator;
    const assertsBefore = auth.calls.filter((c) => c.op === "assert").length;
    expect((await a.core.cancelRecovery(started.status === "waiting" ? started.id : "")).status).toBe("cancelled");
    expect(auth.calls.filter((c) => c.op === "assert").length).toBe(assertsBefore + 1);
    expect((await a.core.cancelRecovery(started.status === "waiting" ? started.id : "")).status).toBe("already-finished");
    expect((await a.core.cancelRecovery("not-a-uuid")).status).toBe("already-finished");
    expect((await b.core.finishRecovery()).status).toBe("cancelled");
    expect(await b.core.getStartupState()).toEqual({ wallet: "none" });
  });

  it("a passkey that is not a backup: no-backup-found; a dismissed prompt: cancelled; security key and paper are NotImplemented", async () => {
    const world = newWorld();
    const auth = new FakeAuthenticator(RP);
    await auth.register(new Uint8Array(32)); // a plain passkey, with no recovery ids in its user handle
    const d = await device(world, { passkeys: auth });
    expect((await d.core.beginRecovery("passkey")).status).toBe("no-backup-found");
    const dismissed = await device(world, { passkeys: dismissingAssertions() });
    expect((await dismissed.core.beginRecovery("passkey")).status).toBe("cancelled-by-user");
    expect(world.services.recoveries.size).toBe(0);
    await expect(d.core.beginRecovery("security-key")).rejects.toBeInstanceOf(NotImplementedError);
    await expect(d.core.beginRecovery("paper")).rejects.toBeInstanceOf(NotImplementedError);
  });
});

describe("SdkCore backup status (H1)", () => {
  /**
   * A wallet with one card accepted by an earlier version: its record has no inBackup, and its key never reached the
   * service, whose keyring is still the one setup uploaded (the backup's). This device's cached keyring holds the key.
   */
  async function legacyWallet() {
    const world = newWorld();
    const d = await withCard(world, hostOffer(world.services, world.chain).hostedLink);
    const acct = world.services.accounts.values().next().value as FakeAccount;
    const backupKeyringId = (acct.backupBlobs.get(acct.backups[0] as string) as { keyringId: string }).keyringId;
    acct.keyringId = backupKeyringId;
    const legacy = storedCards(d).map((c) => {
      const { inBackup, ...rest } = c as unknown as Record<string, unknown>;
      void inBackup;
      return rest;
    });
    d.storage.store.set(STORE_KEYS.cards, new TextEncoder().encode(JSON.stringify(legacy)));
    const auth = d.auth as FakeAuthenticator;
    const asserts = () => auth.calls.filter((c) => c.op === "assert").length;
    const inBackup = () => storedCards(d).map((c) => (c as unknown as { inBackup?: boolean }).inBackup === true);
    const card = storedCards(d)[0] as { id: string; address: string };
    return { world, d, acct, auth, asserts, inBackup, card, backupKeyringId };
  }

  /** The card addresses the service's current keyring holds, opened with the wallet's decryption key. */
  const serviceKeyringAddresses = (world: ReturnType<typeof newWorld>, acct: FakeAccount, auth: FakeAuthenticator) => {
    const { decryptionKey } = secretsOf(world, acct, auth);
    return decryptKeyring(base64UrlToBytes(world.services.keyrings.get(acct.keyringId) as string), decryptionKey).map((e) => e.cardAddress);
  };

  it("a card accepted now is in the backup ('saved'); an older record stays 'incomplete' until backUpKeyring syncs it", async () => {
    const world = newWorld();
    const d = await withCard(world, hostOffer(world.services, world.chain).hostedLink);
    expect(storedCards(d).map((c) => (c as unknown as { inBackup: boolean }).inBackup)).toEqual([true]);
    expect((await d.core.getBackupStatus()).passkeyBackup).toBe("saved");
    // Nothing to bring up to date: no prompt, no request.
    const auth = d.auth as FakeAuthenticator;
    const before = auth.calls.filter((c) => c.op === "assert").length;
    const calls = world.services.calls.length;
    expect(await d.core.completeBackup()).toEqual({ status: "saved" });
    expect(auth.calls.filter((c) => c.op === "assert").length).toBe(before);
    expect(world.services.calls.length).toBe(calls);

    const w = await legacyWallet();
    expect((await w.d.core.getBackupStatus()).passkeyBackup).toBe("incomplete");
    expect(serviceKeyringAddresses(w.world, w.acct, w.auth)).not.toContain(w.card.address);
    const putsBefore = w.world.services.keyringPuts.length;
    const assertsBefore = w.asserts();
    // wallet-sdk's backUpKeyring runs for real: one passkey prompt, then one keyring-only PUT of the merged keyring.
    expect(await w.d.core.completeBackup()).toEqual({ status: "saved" });
    expect(w.asserts()).toBe(assertsBefore + 1);
    expect(w.world.services.keyringPuts.slice(putsBefore)).toEqual([{ walletId: w.acct.walletId, kind: "keyring-only", status: 200 }]);
    expect(serviceKeyringAddresses(w.world, w.acct, w.auth)).toEqual(expect.arrayContaining([w.acct.walletId, w.card.address]));
    expect(w.inBackup()).toEqual([true]);
    expect((await w.d.core.getBackupStatus()).passkeyBackup).toBe("saved");
    expect(w.d.errors).toEqual([]);
    // Now in sync: nothing left to do, no prompt.
    expect(await w.d.core.completeBackup()).toEqual({ status: "saved" });
    expect(w.asserts()).toBe(assertsBefore + 1);
  });

  it("a card whose key the service's keyring still lacks after the sync stays not backed up", async () => {
    const w = await legacyWallet();
    // A second older card whose key this device no longer has: the sync cannot bring it into the service's keyring.
    const [first] = storedCards(w.d) as unknown as Record<string, unknown>[];
    const lost = mlDsa44GenerateKeypair().publicKey;
    const second = { ...first, id: "c-second", pubkey: bytesToBase64Url(lost), address: keccak256(lost) };
    w.d.storage.store.set(STORE_KEYS.cards, new TextEncoder().encode(JSON.stringify([first, second].map((c) => ({ ...c, inBackup: false })))));
    expect(await w.d.core.completeBackup()).toEqual({ status: "failed", retryable: false });
    // The first card's key did reach the service, so that one is marked; the second is not.
    expect(serviceKeyringAddresses(w.world, w.acct, w.auth)).toContain(w.card.address);
    expect(serviceKeyringAddresses(w.world, w.acct, w.auth)).not.toContain(second.address);
    expect(storedCards(w.d).map((c) => [c.id, (c as unknown as { inBackup: boolean }).inBackup])).toEqual([
      [w.card.id, true],
      ["c-second", false],
    ]);
    expect((await w.d.core.getBackupStatus()).passkeyBackup).toBe("incomplete");
  });

  it("a dismissed prompt while completing the backup changes nothing", async () => {
    const w = await legacyWallet();
    // The same device, whose passkey prompt the person dismisses (as the browser reports it).
    const dismissed: PasskeyProvider & Partial<FakeAuthenticator> = {
      register: (c, o) => w.auth.register(c, o),
      assert: async () => {
        const e = new Error("The operation either timed out or was not allowed.");
        e.name = "NotAllowedError";
        throw e;
      },
    };
    const same = await device(w.world, { passkeys: dismissed, storage: w.d.storage });
    const puts = w.world.services.keyringPuts.length;
    expect(await same.core.completeBackup()).toEqual({ status: "passkey-cancelled" });
    expect(w.world.services.keyringPuts.length).toBe(puts);
    expect(w.acct.keyringId).toBe(w.backupKeyringId);
    expect(w.inBackup()).toEqual([false]);
    expect((await same.core.getBackupStatus()).passkeyBackup).toBe("incomplete");
  });

  it("a wallet service that is down (KeyringSyncError upload_failed): retryable, nothing marked; trying again saves", async () => {
    const w = await legacyWallet();
    w.world.services.failKeyringOnlyPuts = 1;
    expect(await w.d.core.completeBackup()).toEqual({ status: "failed", retryable: true });
    expect(w.d.errors.map((e) => [(e as Error).name, (e as { code?: string }).code])).toEqual([["KeyringSyncError", "upload_failed"]]);
    expect(w.acct.keyringId).toBe(w.backupKeyringId);
    expect(w.inBackup()).toEqual([false]);
    expect((await w.d.core.getBackupStatus()).passkeyBackup).toBe("incomplete");
    expect(await w.d.core.completeBackup()).toEqual({ status: "saved" });
    expect(w.inBackup()).toEqual([true]);
  });

  it("a keyring that keeps moving (KeyringSyncError stale_keyring): retryable, nothing marked", async () => {
    const w = await legacyWallet();
    const { decryptionKey } = secretsOf(w.world, w.acct, w.auth);
    // Before every keyring-only PUT another device replaces the keyring with one that opens under the same key (the
    // backup's entries, encrypted afresh), so every merge is stale again.
    const replace = () => {
      const entries = decryptKeyring(base64UrlToBytes(w.world.services.keyrings.get(w.backupKeyringId) as string), decryptionKey);
      const blob = encryptKeyring(entries, decryptionKey);
      w.acct.keyringId = keccak256(blob);
      w.world.services.keyrings.set(w.acct.keyringId, bytesToBase64Url(blob));
      w.world.services.beforeKeyringOnlyPut = replace;
    };
    w.world.services.beforeKeyringOnlyPut = replace;
    const puts = w.world.services.keyringPuts.length;
    expect(await w.d.core.completeBackup()).toEqual({ status: "failed", retryable: true });
    w.world.services.beforeKeyringOnlyPut = undefined;
    expect(w.d.errors.map((e) => [(e as Error).name, (e as { code?: string }).code])).toEqual([["KeyringSyncError", "stale_keyring"]]);
    // The first PUT and every merge after it were refused as stale; none landed.
    const tried = w.world.services.keyringPuts.slice(puts);
    expect(tried.length).toBeGreaterThan(1);
    expect(tried.every((p) => p.kind === "keyring-only" && p.status === 409)).toBe(true);
    expect(w.inBackup()).toEqual([false]);
  });

  it("the wallet key changed under this device (KeyringSyncError wallet_key_changed): retryable, nothing marked", async () => {
    const w = await legacyWallet();
    // Another device replaces the keyring with one that does not open under this device's decryption key.
    w.world.services.beforeKeyringOnlyPut = () => {
      const other = new Uint8Array(32).fill(7);
      const blob = encryptKeyring([], other);
      w.acct.keyringId = keccak256(blob);
      w.world.services.keyrings.set(w.acct.keyringId, bytesToBase64Url(blob));
    };
    expect(await w.d.core.completeBackup()).toEqual({ status: "failed", retryable: true });
    expect(w.d.errors.map((e) => [(e as Error).name, (e as { code?: string }).code])).toEqual([["KeyringSyncError", "wallet_key_changed"]]);
    expect(w.inBackup()).toEqual([false]);
  });

  it("a service that serves the wrong keyring (KeyringSyncError server_mismatch): not retryable, nothing marked", async () => {
    const w = await legacyWallet();
    // GET /keyrings/{id} answers with bytes that do not hash to the id asked for.
    const { decryptionKey } = secretsOf(w.world, w.acct, w.auth);
    w.world.services.keyrings.set(w.backupKeyringId, bytesToBase64Url(encryptKeyring([], decryptionKey)));
    const puts = w.world.services.keyringPuts.length;
    expect(await w.d.core.completeBackup()).toEqual({ status: "failed", retryable: false });
    expect(w.d.errors.map((e) => [(e as Error).name, (e as { code?: string }).code])).toEqual([["KeyringSyncError", "server_mismatch"]]);
    expect(w.world.services.keyringPuts.length).toBe(puts);
    expect(w.inBackup()).toEqual([false]);
  });

  it("a device the service no longer knows (DeviceAccessError not_found): not retryable, no prompt, nothing marked", async () => {
    const w = await legacyWallet();
    w.acct.deviceCredentialId = "another-device";
    const asserts = w.asserts();
    expect(await w.d.core.completeBackup()).toEqual({ status: "failed", retryable: false });
    expect(w.d.errors.map((e) => [(e as Error).name, (e as { code?: string }).code])).toEqual([["DeviceAccessError", "not_found"]]);
    expect(w.asserts()).toBe(asserts);
    expect(w.inBackup()).toEqual([false]);
  });
});

describe("SdkCore accept stopped after setup (H2)", () => {
  it("a claim the press did not take: startup is resumable, and resuming resubmits the same signed claim", async () => {
    const world = newWorld();
    const d = await device(world);
    const link = hostOffer(world.services, world.chain).hostedLink;
    const r = await d.core.reviewInvite(link);
    if (r.status !== "ok") throw new Error(r.status);
    world.services.failClaims = 1;
    const a = await d.core.acceptInvite(r.invite.id, { displayName: "Lena Ortiz" });
    expect(a).toMatchObject({ status: "failed", retryable: true });
    expect(world.services.accounts.size).toBe(1);
    expect(world.services.claims).toHaveLength(0);
    // Not "ready" with no card, and not "none": the wallet exists and the card is being added.
    expect(await d.core.getStartupState()).toEqual({ wallet: "unfinished", communityName: "Maple Street Farm", typeLabel: "Member" });
    expect(await d.core.listCards()).toEqual([]);
    const acct = world.services.accounts.values().next().value as FakeAccount;
    const wallet = bytesToJson(d.storage.store.get(STORE_KEYS.wallet) as Uint8Array) as { walletId: string; syncedPasskeyBackupId: string };
    expect(wallet.walletId).toBe(acct.walletId);
    expect(wallet.syncedPasskeyBackupId).toBe(acct.backups[0]);
    const pending = bytesToJson(d.storage.store.get(STORE_KEYS.pendingCard) as Uint8Array) as { claim: { submission: { recipient_signature: string } } };
    expect(typeof pending.claim.submission.recipient_signature).toBe("string");
    // The pending record is public data only.
    const secrets = secretsOf(world, acct, d.auth as FakeAuthenticator);
    const raw = d.storage.store.get(STORE_KEYS.pendingCard) as Uint8Array;
    for (const secret of [secrets.decryptionKey, secrets.accountSecretKey]) expectNoTrace(raw, JSON.stringify(bytesToJson(raw)), secret);
    expect(JSON.stringify(bytesToJson(raw))).not.toMatch(/session-\d+/);
    // The card key was already in the service's keyring before the claim was signed.
    expect(world.services.keyringPuts.at(-1)).toMatchObject({ kind: "keyring-only", status: 200 });

    // After a reload (a new core on the same storage): resume, with no passkey prompt and no second wallet.
    const reloaded = await device(world, { passkeys: d.auth, storage: d.storage });
    const assertsBefore = (d.auth as FakeAuthenticator).calls.length;
    const steps: string[] = [];
    const resumed = await reloaded.core.resumeAcceptInvite((p) => steps.push(p.step));
    if (resumed.status !== "ok") throw new Error(`resume was ${JSON.stringify(resumed)}`);
    expect(steps).toEqual(["creating-card", "checking-with-community", "done"]);
    expect((d.auth as FakeAuthenticator).calls.length).toBe(assertsBefore);
    expect(world.services.accounts.size).toBe(1);
    expect(world.services.claims).toHaveLength(1);
    expect((world.services.claims[0] as { recipient_signature: string }).recipient_signature).toBe(pending.claim.submission.recipient_signature);
    expect(await reloaded.core.getStartupState()).toEqual({ wallet: "ready", cardCount: 1 });
    expect(storedCards(reloaded).map((c) => (c as unknown as { inBackup: boolean }).inBackup)).toEqual([true]);
    expect((await reloaded.core.getBackupStatus()).passkeyBackup).toBe("saved");
    expect(reloaded.storage.store.has(STORE_KEYS.pendingCard)).toBe(false);
    expect(await reloaded.core.resumeAcceptInvite()).toEqual({ status: "nothing-to-resume" });
  });

  it("the same invite again resumes the unfinished accept instead of refusing it", async () => {
    const world = newWorld();
    const d = await device(world);
    const r = await d.core.reviewInvite(hostOffer(world.services, world.chain).hostedLink);
    if (r.status !== "ok") throw new Error(r.status);
    world.services.failClaims = 1;
    expect((await d.core.acceptInvite(r.invite.id, { displayName: "Lena Ortiz" })).status).toBe("failed");
    const again = await d.core.acceptInvite(r.invite.id, { displayName: "Lena Ortiz" });
    expect(again.status).toBe("ok");
    expect(world.services.claims).toHaveLength(1);
    expect(world.services.accounts.size).toBe(1);
    // Another invite while one is unfinished is still an existing-wallet accept (not built yet).
    const other = await d.core.reviewInvite(hostOffer(world.services, world.chain).hostedLink);
    if (other.status !== "ok") throw new Error(other.status);
    await expect(d.core.acceptInvite(other.invite.id, { displayName: "Lena Ortiz" })).rejects.toBeInstanceOf(NotImplementedError);
  });

  it("no claim signed (the service did not store the keyring): not retryable, and resuming is NotImplemented", async () => {
    const world = newWorld();
    const d = await device(world);
    const r = await d.core.reviewInvite(hostOffer(world.services, world.chain).hostedLink);
    if (r.status !== "ok") throw new Error(r.status);
    world.services.failKeyringOnlyPuts = 1;
    // This build cannot finish it (it needs a scoped existing-wallet accept in wallet-sdk): not retryable.
    expect(await d.core.acceptInvite(r.invite.id, { displayName: "Lena Ortiz" })).toMatchObject({ status: "failed", retryable: false });
    expect(world.services.claims).toHaveLength(0);
    expect(await d.core.getStartupState()).toMatchObject({ wallet: "unfinished" });
    const pendingBefore = d.storage.store.get(STORE_KEYS.pendingCard);
    const err = await d.core.resumeAcceptInvite().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotImplementedError);
    expect((err as NotImplementedError).planStep).toBe("3.1");
    // Nothing was sent or changed: no claim, no prompt, the pending record as it was.
    expect(world.services.claims).toHaveLength(0);
    expect(d.storage.store.get(STORE_KEYS.pendingCard)).toEqual(pendingBefore);
    expect(await d.core.getStartupState()).toMatchObject({ wallet: "unfinished" });
  });

});

describe("SdkCore local writes (M5)", () => {
  it("every write to the card index and the wallet record happens under the wallet lock", async () => {
    const world = newWorld();
    const lock = inProcessLock();
    const inner = memoryStorage();
    const unlocked: string[] = [];
    const storage = Object.assign(Object.create(null) as object, inner, {
      set: async (k: string, v: Uint8Array) => {
        if ((k === STORE_KEYS.cards || k === STORE_KEYS.wallet || k === STORE_KEYS.pendingCard) && !lock.held.includes("mcard:wallet")) unlocked.push(k);
        await inner.set(k, v);
      },
    }) as ReturnType<typeof memoryStorage>;
    const d = await withCard(world, hostOffer(world.services, world.chain).hostedLink, await device(world, { storage, options: { lock } }));
    expect((await d.core.setCardName(d.card.id, "Lena O.")).status).toBe("ok");
    await d.core.setNotificationPreference(d.card.id, true);
    expect((storedCards(d)[0] as unknown as { notify: boolean; holderName: string }).notify).toBe(true);
    expect((storedCards(d)[0] as unknown as { holderName: string }).holderName).toBe("Lena O.");
    expect(unlocked).toEqual([]);
  });
});

describe("SdkCore recovery guards (M1)", () => {
  it("a waiting recovery is 'recovering', never 'new': the invite says so and accepting is refused", async () => {
    const world = newWorld();
    const { b } = await recoveringDevice(world, hostOffer(world.services, world.chain).hostedLink);
    const accounts = world.services.accounts.size;
    const r = await b.core.reviewInvite(hostOffer(world.services, world.chain).hostedLink);
    if (r.status !== "ok") throw new Error(r.status);
    expect(r.invite.walletMode).toBe("recovering");
    const err = await b.core.acceptInvite(r.invite.id, { displayName: "Lena Ortiz" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotImplementedError);
    expect((err as NotImplementedError).planStep).toBe("3.4");
    expect(world.services.accounts.size).toBe(accounts);
    expect(await b.core.getStartupState()).toMatchObject({ wallet: "recovering" });
  });

  for (const [what, plant] of [
    ["an SDK keyring", (s: StorageProvider) => s.set("keyring", new Uint8Array([1, 2, 3]))],
    ["a device passkey id", (s: StorageProvider) => saveDeviceCredentialId(s, new Uint8Array(16).fill(9))],
  ] as const) {
    it(`finishRecovery refuses, before releasing anything, when this device holds ${what}`, async () => {
      const world = newWorld();
      const { b, started } = await recoveringDevice(world, hostOffer(world.services, world.chain).hostedLink);
      const id = started.status === "waiting" ? started.id : "";
      const rec = world.services.recoveries.get(id);
      if (!rec) throw new Error("no recovery");
      rec.releaseIn = 0; // the wait is over: without the guard this would release and recover over the planted state
      await plant(b.storage);
      expect(await b.core.finishRecovery()).toEqual({ status: "failed", retryable: false });
      expect(rec.status).toBe("pending");
      expect(world.services.calls.filter((c) => c.includes("/release"))).toEqual([]);
      expect(b.storage.store.has(STORE_KEYS.recovery)).toBe(true);
    });
  }
});

describe("SdkCore recovery end to end (M2)", () => {
  it("accept, then recover on a fresh device after the wait: the card is back, and migration is recommended", async () => {
    const world = newWorld();
    const { a, b, started } = await recoveringDevice(world, hostOffer(world.services, world.chain).hostedLink);
    const id = started.status === "waiting" ? started.id : "";
    const rec = world.services.recoveries.get(id);
    if (!rec) throw new Error("no recovery");
    const states: RecoveryState[] = [];
    const unsub = b.core.watchRecovery((s) => states.push(s));
    rec.releaseIn = 0;
    const subCardsBefore = world.services.subCardRegistrations.length;
    const done = await b.core.finishRecovery();
    unsub();
    if (done.status !== "recovered") throw new Error(`finish was ${JSON.stringify(done)}; errors: ${b.errors.map((e) => String(e)).join(" | ")}`);
    expect(done.cardMigrationRecommended).toBe(true);
    // The backup's keyring (setup's: account key only) merged with the account's current one, which holds the card
    // accepted after setup: the card is back, under the same key.
    expect(done.cardsSinceBackup).toBe("restored");
    expect(done.cards).toHaveLength(1);
    expect(storedCards(b).map((c) => c.pubkey)).toEqual(storedCards(a).map((c) => c.pubkey));
    expect(done.cards[0]?.face).toMatchObject({ communityName: "Maple Street Farm", typeLabel: "Member" });
    expect(storedCards(b).map((c) => (c as unknown as { inBackup: boolean }).inBackup)).toEqual([true]);
    expect(rec.status).toBe("released");
    expect(world.services.subCardRegistrations.length).toBe(subCardsBefore + 1);
    expect(await b.core.getStartupState()).toEqual({ wallet: "ready", cardCount: 1 });
    expect(b.storage.store.has(STORE_KEYS.recovery)).toBe(false);
    const wallet = bytesToJson(b.storage.store.get(STORE_KEYS.wallet) as Uint8Array) as Record<string, unknown>;
    expect(wallet.walletId).toBe(rec.walletId);
    // After the rotation the old backup wraps a dead key.
    expect(wallet.syncedPasskeyBackupId).toBeNull();
    expect((await b.core.getBackupStatus()).passkeyBackup).toBe("none");
    expect(states.at(-1)).toEqual({ kind: "recovered" });
    expect(await b.core.finishRecovery()).toEqual({ status: "no-recovery" });
    expect(b.errors).toEqual([]);
  });

  it("a current keyring the backup cannot read asks the holder first; a fetch failure is retryable", async () => {
    const world = newWorld();
    const { b, started } = await recoveringDevice(world, hostOffer(world.services, world.chain).hostedLink);
    const rec = world.services.recoveries.get(started.status === "waiting" ? started.id : "");
    if (!rec) throw new Error("no recovery");
    rec.releaseIn = 0;
    const acct = world.services.accounts.get(rec.walletId) as FakeAccount;
    const goodId = acct.keyringId;
    const goodBlob = world.services.keyrings.get(goodId) as string;

    // The current keyring cannot be fetched: retryable, nothing changed.
    world.services.keyrings.delete(goodId);
    expect(await b.core.finishRecovery()).toEqual({ status: "failed", retryable: true });
    world.services.keyrings.set(goodId, goodBlob);

    // The wallet key changed after this backup was made: the current keyring is intact but opens under another key.
    const otherKey = new Uint8Array(32).fill(7);
    const unreadable = encryptKeyring([{ cardAddress: acct.walletId, privateKey: new Uint8Array(2560).fill(1) }], otherKey);
    const unreadableId = keccak256(unreadable);
    world.services.keyrings.set(unreadableId, bytesToBase64Url(unreadable));
    acct.keyringId = unreadableId;
    const putsBefore = world.services.keyringPuts.length;
    expect(await b.core.finishRecovery()).toEqual({ status: "confirm-card-loss" });
    // Nothing was rotated or written: the recovery is still there and still ready.
    expect(world.services.keyringPuts.length).toBe(putsBefore);
    expect(b.storage.store.has(STORE_KEYS.recovery)).toBe(true);
    expect(b.storage.store.has(STORE_KEYS.wallet)).toBe(false);
    expect(await b.core.getStartupState()).toMatchObject({ wallet: "recovering" });

    // The holder agrees: only the backup's keyring comes back (setup's, before the card was accepted).
    const done = await b.core.finishRecovery({ acceptLossOfCardsSinceBackup: true });
    if (done.status !== "recovered") throw new Error(`finish was ${JSON.stringify(done)}; errors: ${b.errors.map(String).join(" | ")}`);
    expect(done.cardsSinceBackup).toBe("lost");
    expect(done.cards).toEqual([]);
    expect(await b.core.getStartupState()).toEqual({ wallet: "ready", cardCount: 0 });
  });

  it("without a chain reader or the app card, finishRecovery refuses before the key is released", async () => {
    const world = newWorld();
    const { b, started } = await recoveringDevice(world, hostOffer(world.services, world.chain).hostedLink);
    const rec = world.services.recoveries.get(started.status === "waiting" ? started.id : "");
    if (!rec) throw new Error("no recovery");
    rec.releaseIn = 0;
    // Only the chain is needed up front (to index the recovered cards); recovery makes no card, so no app card identity.
    for (const options of [{ chain: undefined }]) {
      const same = await device(world, { passkeys: b.auth, storage: b.storage, options });
      await expect(same.core.finishRecovery()).rejects.toBeInstanceOf(NotImplementedError);
    }
    expect(rec.status).toBe("pending");
    expect(world.services.calls.filter((c) => c.includes("/release"))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Review fixes: resume, accept guards, recovery index, lock names, the fake wallet service's keyring PUT

/** A device whose new-wallet accept of `link` stopped after the claim was signed (the press did not take it). */
async function unfinishedAccept(world: ReturnType<typeof newWorld>, link: string, d?: Device) {
  const dev = d ?? (await device(world));
  const r = await dev.core.reviewInvite(link);
  if (r.status !== "ok") throw new Error(r.status);
  world.services.failClaims = 1;
  const a = await dev.core.acceptInvite(r.invite.id, { displayName: "Lena Ortiz" });
  if (a.status !== "failed" || !a.retryable) throw new Error(`accept was ${JSON.stringify(a)}`);
  return { ...dev, inviteId: r.invite.id };
}

const pendingOf = (d: Device) => bytesToJson(d.storage.store.get(STORE_KEYS.pendingCard) as Uint8Array) as Record<string, unknown> & {
  walletId: string;
  claim: { submission: { claim_payload: { offer: Record<string, unknown>; recipient_pubkey: string } }; cardPubkey: string };
};
const setPending = (d: Device, p: unknown) => d.storage.store.set(STORE_KEYS.pendingCard, new TextEncoder().encode(JSON.stringify(p)));

describe("SdkCore resume is not a blind resubmit (H1, L2, L3)", () => {
  it("the press took the claim but its answer was lost: resuming finds the card on chain and does not claim again", async () => {
    const world = newWorld();
    const d = await device(world);
    const r = await d.core.reviewInvite(hostOffer(world.services, world.chain).hostedLink);
    if (r.status !== "ok") throw new Error(r.status);
    world.services.loseClaimResponses = 1;
    expect(await d.core.acceptInvite(r.invite.id, { displayName: "Lena Ortiz" })).toMatchObject({ status: "failed", retryable: true });
    expect(world.services.claims).toHaveLength(1);
    await Promise.all(world.issued);
    const resumed = await d.core.resumeAcceptInvite();
    if (resumed.status !== "ok") throw new Error(`resume was ${JSON.stringify(resumed)}`);
    // No second claim: the card was already issued.
    expect(world.services.claims).toHaveLength(1);
    expect(await d.core.getStartupState()).toEqual({ wallet: "ready", cardCount: 1 });
    expect(storedCards(d).map((c) => c.pubkey)).toEqual([(world.services.claims[0] as { claim_payload: { recipient_pubkey: string } }).claim_payload.recipient_pubkey]);
    expect(d.storage.store.has(STORE_KEYS.pendingCard)).toBe(false);
  });

  it("the press refuses the resubmitted claim and the offer has ended: the pending card is cleared (could-not-verify)", async () => {
    const world = newWorld();
    let clock = Date.now();
    const d = await device(world, { options: { now: () => new Date(clock) } });
    const link = hostOffer(world.services, world.chain, { expires_at: new Date(clock + 60_000).toISOString() }).hostedLink;
    await unfinishedAccept(world, link, d);
    clock += 120_000;
    world.services.failClaims = 1; // the press refuses the resubmission
    expect(await d.core.resumeAcceptInvite()).toEqual({ status: "could-not-verify" });
    expect(world.services.claims).toHaveLength(0);
    expect(d.storage.store.has(STORE_KEYS.pendingCard)).toBe(false);
    expect(await d.core.getStartupState()).toEqual({ wallet: "ready", cardCount: 0 });
    expect(await d.core.resumeAcceptInvite()).toEqual({ status: "nothing-to-resume" });
  });

  it("the press refuses the resubmitted claim but the offer still passes: retryable, the pending card is kept", async () => {
    const world = newWorld();
    const d = await unfinishedAccept(world, hostOffer(world.services, world.chain).hostedLink);
    world.services.failClaims = 1;
    expect(await d.core.resumeAcceptInvite()).toMatchObject({ status: "failed", retryable: true });
    expect(d.storage.store.has(STORE_KEYS.pendingCard)).toBe(true);
    expect((await d.core.resumeAcceptInvite()).status).toBe("ok");
    expect(world.services.claims).toHaveLength(1);
  });

  it("a refusal while the chain cannot be read never clears the pending card, even for an offer that ended", async () => {
    const world = newWorld();
    let clock = Date.now();
    const d = await device(world, { options: { now: () => new Date(clock) } });
    await unfinishedAccept(world, hostOffer(world.services, world.chain, { expires_at: new Date(clock + 60_000).toISOString() }).hostedLink, d);
    clock += 120_000;
    world.chain.failCardEntries = true;
    world.services.failClaims = 1;
    expect(await d.core.resumeAcceptInvite()).toMatchObject({ status: "failed", retryable: true });
    expect(d.storage.store.has(STORE_KEYS.pendingCard)).toBe(true);
  });

  it("a stored claim for another offer or another key is never sent", async () => {
    for (const tamper of ["offer", "recipient"] as const) {
      const world = newWorld();
      const d = await unfinishedAccept(world, hostOffer(world.services, world.chain).hostedLink);
      const p = pendingOf(d);
      if (tamper === "offer") p.claim.submission.claim_payload.offer = { ...p.claim.submission.claim_payload.offer, display_message: "other" };
      else p.claim.submission.claim_payload.recipient_pubkey = bytesToBase64Url(mlDsa44GenerateKeypair().publicKey);
      setPending(d, p);
      expect(await d.core.resumeAcceptInvite()).toEqual({ status: "failed", retryable: false, cause: "unknown" });
      expect(world.services.claims).toHaveLength(0);
      expect(world.services.calls.filter((c) => c.startsWith("press POST /api/open-offer/claim"))).toHaveLength(1);
    }
  });

  it("a pending card recorded for another wallet is never resumed", async () => {
    const world = newWorld();
    const d = await unfinishedAccept(world, hostOffer(world.services, world.chain).hostedLink);
    setPending(d, { ...pendingOf(d), walletId: "ab".repeat(32) });
    expect(await d.core.resumeAcceptInvite()).toEqual({ status: "failed", retryable: false, cause: "unknown" });
    expect(world.services.claims).toHaveLength(0);
    expect(world.services.calls.filter((c) => c.startsWith("press POST /api/open-offer/claim"))).toHaveLength(1);
  });

  it("a card already in the index is finished without a resubmit, even when the chain cannot be read", async () => {
    const world = newWorld();
    const d = await unfinishedAccept(world, hostOffer(world.services, world.chain).hostedLink);
    const left = d.storage.store.get(STORE_KEYS.pendingCard) as Uint8Array;
    expect((await d.core.resumeAcceptInvite()).status).toBe("ok");
    expect(world.services.claims).toHaveLength(1);
    // The pending record is left behind (the index write landed, its removal did not); the chain is down.
    d.storage.store.set(STORE_KEYS.pendingCard, left);
    world.chain.failCardEntries = true;
    expect((await d.core.resumeAcceptInvite()).status).toBe("ok");
    expect(world.services.claims).toHaveLength(1);
    expect(storedCards(d)).toHaveLength(1);
    expect(d.storage.store.has(STORE_KEYS.pendingCard)).toBe(false);
  });

  it("whether a failed accept is retryable follows the stored record's claim", async () => {
    const world = newWorld();
    const d = await device(world);
    const r = await d.core.reviewInvite(hostOffer(world.services, world.chain).hostedLink);
    if (r.status !== "ok") throw new Error(r.status);
    // The claim is signed, but the pending record cannot be rewritten with it (the second write fails).
    let pendingWrites = 0;
    const inner = d.storage.set.bind(d.storage);
    d.storage.set = async (k, v) => {
      if (k === STORE_KEYS.pendingCard && ++pendingWrites === 2) throw new Error("quota");
      return inner(k, v);
    };
    const a = await d.core.acceptInvite(r.invite.id, { displayName: "Lena Ortiz" });
    expect(a).toMatchObject({ status: "failed", retryable: false });
    expect(world.services.claims).toHaveLength(0);
  });
});

describe("SdkCore accept guards (M2)", () => {
  it("an offer revoked between review and accept creates nothing", async () => {
    const world = newWorld();
    const d = await device(world);
    const o = hostOffer(world.services, world.chain);
    const r = await d.core.reviewInvite(o.hostedLink);
    if (r.status !== "ok") throw new Error(r.status);
    world.chain.trusted.delete(o.issuerCard);
    expect(await d.core.acceptInvite(r.invite.id, { displayName: "Lena Ortiz" })).toEqual({ status: "could-not-verify" });
    expect(world.services.accounts.size).toBe(0);
    expect(world.services.calls.filter((c) => c.startsWith("ws "))).toEqual([]);
    expect((d.auth as FakeAuthenticator).calls.filter((c) => c.op === "register")).toEqual([]);
    expect(await d.core.getStartupState()).toEqual({ wallet: "none" });
  });

  it("accepting invite B while invite A is unfinished does not finish A, and reports no success", async () => {
    const world = newWorld();
    const d = await unfinishedAccept(world, hostOffer(world.services, world.chain).hostedLink);
    const pendingA = d.storage.store.get(STORE_KEYS.pendingCard);
    const b = await d.core.reviewInvite(hostOffer(world.services, world.chain).hostedLink);
    if (b.status !== "ok") throw new Error(b.status);
    await expect(d.core.acceptInvite(b.invite.id, { displayName: "Lena Ortiz" })).rejects.toBeInstanceOf(NotImplementedError);
    expect(world.services.claims).toHaveLength(0);
    expect(d.storage.store.get(STORE_KEYS.pendingCard)).toEqual(pendingA);
    expect(await d.core.getStartupState()).toMatchObject({ wallet: "unfinished" });
    // A itself still resumes.
    expect((await d.core.resumeAcceptInvite()).status).toBe("ok");
  });

  it("the same invite again after a resume through acceptInvite is spent (L5)", async () => {
    const world = newWorld();
    const d = await unfinishedAccept(world, hostOffer(world.services, world.chain).hostedLink);
    expect((await d.core.acceptInvite(d.inviteId, { displayName: "Lena Ortiz" })).status).toBe("ok");
    expect(await d.core.acceptInvite(d.inviteId, { displayName: "Lena Ortiz" })).toEqual({ status: "could-not-verify" });
    expect(world.services.claims).toHaveLength(1);
  });

  it("another device replaced the keyring mid-accept: wallet-sdk merges on 409 stale_keyring and retries", async () => {
    const world = newWorld();
    const d = await device(world);
    const r = await d.core.reviewInvite(hostOffer(world.services, world.chain).hostedLink);
    if (r.status !== "ok") throw new Error(r.status);
    const other = mlDsa44GenerateKeypair();
    const otherAddress = keccak256(other.publicKey);
    world.services.beforeKeyringOnlyPut = (walletId) => {
      const acct = world.services.accounts.get(walletId) as FakeAccount;
      const secrets = secretsOf(world, acct, d.auth as FakeAuthenticator);
      const blob = encryptKeyring(
        [
          { cardAddress: acct.walletId, privateKey: secrets.accountSecretKey },
          { cardAddress: otherAddress, privateKey: other.secretKey },
        ],
        secrets.decryptionKey
      );
      acct.keyringId = keccak256(blob);
      world.services.keyrings.set(acct.keyringId, bytesToBase64Url(blob));
    };
    expect((await d.core.acceptInvite(r.invite.id, { displayName: "Lena Ortiz" })).status).toBe("ok");
    expect(world.services.keyringPuts.map((p) => [p.kind, p.status])).toEqual([
      ["device", 200],
      ["keyring-only", 409],
      ["keyring-only", 200],
    ]);
    const acct = world.services.accounts.values().next().value as FakeAccount;
    const secrets = secretsOf(world, acct, d.auth as FakeAuthenticator);
    const current = decryptKeyring(base64UrlToBytes(world.services.keyrings.get(acct.keyringId) as string), secrets.decryptionKey);
    expect(current.map((e) => e.cardAddress).sort()).toEqual([acct.walletId, otherAddress, (storedCards(d)[0] as { address: string }).address].sort());
    expect(world.services.claims).toHaveLength(1);
  });
});

describe("SdkCore lock names (C1)", () => {
  it("the test lock refuses what the app lock refuses, and wallet-sdk's name is mapped into that shape", async () => {
    const lock = inProcessLock();
    await expect(lock.withLock("membership-card-protocol/card-key/keyring", () => 1)).rejects.toBeInstanceOf(TypeError);
    expect(SDK_KEYRING_LOCK).toMatch(APP_LOCK_NAME_SHAPE);
    expect(SDK_KEYRING_LOCK.startsWith("mcard:sdk:membership-card-protocol_card-key_keyring:")).toBe(true);
    expect(await lock.withLock(SDK_KEYRING_LOCK, () => 2)).toBe(2);
  });
});

/** The recovery of `recoveringDevice`, past its wait. */
async function readyRecovery(world: ReturnType<typeof newWorld>) {
  const r = await recoveringDevice(world, hostOffer(world.services, world.chain).hostedLink);
  const rec = world.services.recoveries.get(r.started.status === "waiting" ? r.started.id : "");
  if (!rec) throw new Error("no recovery");
  rec.releaseIn = 0;
  return { ...r, rec, acct: world.services.accounts.get(rec.walletId) as FakeAccount };
}

/** Puts a key that never became a card into the account's current keyring (as a key staged for an offer never claimed). */
function addStrayKey(world: ReturnType<typeof newWorld>, acct: FakeAccount, auth: FakeAuthenticator): string {
  const secrets = secretsOf(world, acct, auth);
  const entries = decryptKeyring(base64UrlToBytes(world.services.keyrings.get(acct.keyringId) as string), secrets.decryptionKey);
  const stray = mlDsa44GenerateKeypair();
  const blob = encryptKeyring([...entries, { cardAddress: keccak256(stray.publicKey), privateKey: stray.secretKey }], secrets.decryptionKey);
  acct.keyringId = keccak256(blob);
  world.services.keyrings.set(acct.keyringId, bytesToBase64Url(blob));
  return bytesToBase64Url(stray.publicKey);
}

describe("SdkCore recovered card index (M1, L1)", () => {
  it("only keys the chain has a card for are listed; a key with no card is left out", async () => {
    const world = newWorld();
    const { a, b, acct } = await readyRecovery(world);
    const stray = addStrayKey(world, acct, a.auth as FakeAuthenticator);
    const done = await b.core.finishRecovery();
    if (done.status !== "recovered") throw new Error(`finish was ${JSON.stringify(done)}`);
    expect(done.cards).toHaveLength(1);
    expect(storedCards(b).map((c) => c.pubkey)).toEqual(storedCards(a).map((c) => c.pubkey));
    expect(storedCards(b).map((c) => c.pubkey)).not.toContain(stray);
    expect(b.storage.store.has(STORE_KEYS.unconfirmedCards)).toBe(false);
  });

  it("keys whose chain entry cannot be read wait unconfirmed and are listed once the chain shows a card", async () => {
    const world = newWorld();
    const { a, b, acct } = await readyRecovery(world);
    const stray = addStrayKey(world, acct, a.auth as FakeAuthenticator);
    world.chain.failCardEntries = true;
    const done = await b.core.finishRecovery();
    if (done.status !== "recovered") throw new Error(`finish was ${JSON.stringify(done)}`);
    expect(done.cards).toEqual([]);
    const waiting = bytesToJson(b.storage.store.get(STORE_KEYS.unconfirmedCards) as Uint8Array) as { pubkey: string; address: string }[];
    expect(waiting.map((w) => w.pubkey).sort()).toEqual([stray, (storedCards(a)[0] as { pubkey: string }).pubkey].sort());
    for (const w of waiting) expect(Object.keys(w).sort()).toEqual(["address", "pubkey"]);

    world.chain.failCardEntries = false;
    const seen: (readonly CardView[])[] = [];
    const unsub = b.core.watchCards((c) => seen.push(c));
    for (let i = 0; i < 100 && storedCards(b).length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    for (let i = 0; i < 100 && seen.at(-1)?.length !== 1; i++) await new Promise((r) => setTimeout(r, 5));
    unsub();
    expect(storedCards(b).map((c) => c.pubkey)).toEqual(storedCards(a).map((c) => c.pubkey));
    expect(seen.at(-1)).toHaveLength(1);
    // The stray key had no card: dropped from the waiting list (never from the keyring).
    expect(b.storage.store.has(STORE_KEYS.unconfirmedCards)).toBe(false);
  });

  it("a recovered key whose address is not its public key's is never listed", async () => {
    const world = newWorld();
    const { b } = await readyRecovery(world);
    const card = mlDsa44GenerateKeypair();
    await world.chain.registerCard(bytesToBase64Url(card.publicKey), { policy_id: "policy-cid", card_type: "Member" });
    const recovered = (b.core as unknown as { recoveredCards(k: readonly RecoveredCardKey[], c: ChainReader): Promise<{ cards: { pubkey: string }[] }> }).recoveredCards.bind(b.core);
    const good = await recovered([{ cardAddress: keccak256(card.publicKey), publicKey: card.publicKey } as RecoveredCardKey], world.chain);
    expect(good.cards.map((c) => c.pubkey)).toEqual([bytesToBase64Url(card.publicKey)]);
    const bad = await recovered([{ cardAddress: "ab".repeat(32), publicKey: card.publicKey } as RecoveredCardKey], world.chain);
    expect(bad.cards).toEqual([]);
  });

  it("acceptLossOfCardsSinceBackup counts only after this recovery asked (confirm-card-loss)", async () => {
    const world = newWorld();
    const { b, acct } = await readyRecovery(world);
    const unreadable = encryptKeyring([{ cardAddress: acct.walletId, privateKey: new Uint8Array(2560).fill(1) }], new Uint8Array(32).fill(7));
    acct.keyringId = keccak256(unreadable);
    world.services.keyrings.set(acct.keyringId, bytesToBase64Url(unreadable));
    // Asked for up front, without the holder having been asked: ignored, so the holder is asked.
    expect(await b.core.finishRecovery({ acceptLossOfCardsSinceBackup: true })).toEqual({ status: "confirm-card-loss" });
    // A new session (a reload) has not asked: asked again.
    const reloaded = await device(world, { passkeys: b.auth, storage: b.storage });
    expect(await reloaded.core.finishRecovery({ acceptLossOfCardsSinceBackup: true })).toEqual({ status: "confirm-card-loss" });
    const done = await reloaded.core.finishRecovery({ acceptLossOfCardsSinceBackup: true });
    expect(done.status).toBe("recovered");
  });
});

describe("the fake wallet service's keyring PUT follows the real one (M3)", () => {
  const keyringOnly = (world: ReturnType<typeof newWorld>, acct: FakeAccount, token: string, extra: Record<string, unknown> = {}) =>
    world.services.walletService(
      "PUT",
      `/accounts/${acct.walletId}/keyring`,
      { challenge: "c", signature: "s", new_encrypted_keyring_blob: "AA", expected_keyring_id: acct.keyringId, rotate_service_secret: false, ...extra },
      { authorization: `Bearer ${token}` }
    );

  it("after a recovery, the old device's sessions are void: its keyring-only PUT gets 401, and it is no longer a device", async () => {
    const world = newWorld();
    const { b, acct } = await readyRecovery(world);
    const oldDevice = acct.deviceCredentialId;
    const oldTokens = world.services.sessionTokensFor(acct.walletId);
    expect(oldTokens.length).toBeGreaterThan(0);
    // Before: the session passes (the made-up challenge fails later, not the session).
    const before = keyringOnly(world, acct, oldTokens[0] as string);
    expect((before.body as { error: string }).error).not.toMatch(/session/);
    expect((await b.core.finishRecovery()).status).toBe("recovered");
    expect(acct.deviceCredentialId).not.toBe(oldDevice);
    // Every session issued before the rotation is gone (not merely unusable because its device was removed).
    expect(world.services.sessionTokensFor(acct.walletId).filter((t) => oldTokens.includes(t))).toEqual([]);
    for (const t of oldTokens) {
      const after = keyringOnly(world, acct, t);
      expect(after.status).toBe(401);
      expect((after.body as { error: string }).error).toMatch(/session/);
    }
    expect(world.services.walletService("POST", "/auth/passkey/challenge", { wallet_id: acct.walletId, credential_id: oldDevice }, {}).status).toBe(404);
  });

  it("a device's wrapper is installed only from its own session (403 otherwise)", async () => {
    const world = newWorld();
    const d = await withCard(world, hostOffer(world.services, world.chain).hostedLink);
    void d;
    const acct = world.services.accounts.values().next().value as FakeAccount;
    const [token] = world.services.sessionTokensFor(acct.walletId);
    const r = keyringOnly(world, acct, token as string, { device: { webauthn_credential_id: "another-device", device_wrapper: "AA" } });
    expect(r.status).toBe(403);
  });

  it("a rotation needs a UUID recovery_id (400)", async () => {
    const world = newWorld();
    await withCard(world, hostOffer(world.services, world.chain).hostedLink);
    const acct = world.services.accounts.values().next().value as FakeAccount;
    const r = world.services.walletService(
      "PUT",
      `/accounts/${acct.walletId}/keyring`,
      { challenge: "c", signature: "s", new_encrypted_keyring_blob: "AA", expected_keyring_id: acct.keyringId, recovery_id: "not-a-uuid", device: { webauthn_credential_id: "x", device_wrapper: "AA" } },
      {}
    );
    expect(r.status).toBe(400);
  });

  for (const [what, change, prefix] of [
    ["approved early", (rec: { approvedEarly: boolean }) => (rec.approvedEarly = true), RECOVERY_APPROVED_EARLY],
    ["started by another device", (rec: { recoveringCredentialId: string | null }) => (rec.recoveringCredentialId = "another-device"), "started by another device"],
  ] as const) {
    it(`a recovery ${what} cannot rotate: 403, nothing changes, the old device keeps working`, async () => {
      const world = newWorld();
      const { b, rec, acct } = await readyRecovery(world);
      (change as (r: typeof rec) => void)(rec);
      const device0 = acct.deviceCredentialId;
      const tokens = world.services.sessionTokensFor(acct.walletId);
      const keyring0 = acct.keyringId;
      expect((await b.core.finishRecovery()).status).toBe("failed");
      const rotation = world.services.keyringPuts.filter((p) => p.kind === "rotation");
      expect(rotation.map((p) => p.status)).toEqual([403]);
      expect(rotation[0]?.error).toContain(prefix);
      expect(acct.deviceCredentialId).toBe(device0);
      expect(acct.keyringId).toBe(keyring0);
      expect(world.services.sessionTokensFor(acct.walletId)).toEqual(tokens);
      expect(b.errors.length).toBeGreaterThan(0);
    });
  }
});
