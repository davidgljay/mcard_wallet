/**
 * SdkCore against in-memory fakes: the real HPKE transport talks to a fake relay that opens requests with the gateway's
 * real secret key, so a request only gets an answer if it was sealed to the pinned config. Passkeys are app-sdk's
 * FakeAuthenticator and keys its dev SecureKeyProvider. Nothing here touches globalThis.Buffer.
 */
import { createDevSecureKeyProvider, FakeAuthenticator } from "@membership-card-protocol/app-sdk/testing";
import { base64UrlToBytes, bytesToBase64Url, hpkeGenerateKeyConfig, keccak256, type PasskeyProvider, type StorageProvider } from "@membership-card-protocol/app-sdk";
import { decryptKeyring, passkeyOutputFromPrf, saveDeviceCredentialId, unwrapDecryptionKey } from "@membership-card-protocol/wallet-sdk";
import { describe, expect, it } from "vitest";
import { getEnvironment, selectCore, type Environment } from "../config/environment";
import { runWalletCoreSuite, type NotImplementedEntry } from "../testing/interfaceSuite";
import type { CardView, RecoveryState } from "../wallet-core";
import { classifyFailure, StorageFailureError } from "./classify";
import { bytesToJson } from "./encoding";
import { NotImplementedError, SdkCoreConfigError } from "./errors";
import { STORE_KEYS } from "./localStore";
import { SdkCore, type SdkCoreOptions, type SdkProviders } from "./SdkCore";
import {
  createFakeNetwork,
  fakeChain,
  FakeServices,
  fakeWalletAppCard,
  hostOffer,
  inProcessLock,
  memoryStorage,
  PRESS,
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
  const core = new SdkCore({
    environment: testEnvironment(net),
    providers: { storageProvider: storage, secureKeyProvider: createDevSecureKeyProvider(), passkeyProvider: auth, keyProtection: "software", ...opts.providers },
    lock: inProcessLock(),
    chain: world.chain,
    walletAppCard: world.app,
    fetch: net.fetch,
    reportError: (e) => errors.push(e),
    // SdkCore is told what the (fake) wallet service does about D14; see newWorld.
    walletServiceAcceptsNoAlertChannel: !world.services.requireNotificationChannel,
    ...opts.options,
  });
  return { core, net, storage, auth, errors };
}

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
 * The wallet's decryption key and primary private key, taken back out of the synced passkey backup the fake service
 * holds (the PRF output the authenticator gives for the synced passkey unwraps it), for scanning stored records.
 */
function secretsOf(world: ReturnType<typeof newWorld>, acct: FakeAccount, auth: FakeAuthenticator) {
  const [backupId] = acct.backups;
  const backup = backupId ? acct.backupBlobs.get(backupId) : undefined;
  if (!backup) throw new Error("no backup registered");
  const keyring = world.services.keyrings.get(backup.keyringId);
  if (!keyring) throw new Error("no keyring stored");
  const decryptionKey = unwrapDecryptionKey(base64UrlToBytes(backup.wrappedBlob), passkeyOutputFromPrf(auth.prfFor(syncedCredentialOf(auth).id)));
  const primary = decryptKeyring(base64UrlToBytes(keyring), decryptionKey).find((e) => e.cardAddress === acct.cardHash);
  if (!primary) throw new Error("no primary key in the keyring");
  return { decryptionKey, primarySecretKey: primary.privateKey };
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
    // The card's key is not in the keyring the backup restores (H1): the backup is not complete.
    expect((await d.core.getBackupStatus()).passkeyBackup).toBe("incomplete");
    // Durable storage was asked for before the wallet was written.
    expect(durable).toEqual(["asked"]);

    // Our records: fixed field sets, and no secret the service or SDK handled. The decryption key and the primary
    // private key are taken back out of the backup with the synced passkey's PRF output, so the scan is not vacuous.
    const acct = world.services.accounts.values().next().value as FakeAccount;
    const secrets = secretsOf(world, acct, d.auth as FakeAuthenticator);
    expect(secrets.decryptionKey.length).toBe(32);
    expect(secrets.primarySecretKey.length).toBeGreaterThan(1000);
    for (const [k, v] of d.storage.store) {
      if (!k.startsWith("mcard-wallet:")) continue;
      const text = JSON.stringify(bytesToJson(v));
      expect(text).not.toContain(acct.serviceSecret);
      expect(text).not.toMatch(/session-\d+/);
      for (const secret of [secrets.decryptionKey, secrets.primarySecretKey]) expectNoTrace(v, text, secret);
    }
    // The scan finds a planted key: raw bytes, hex and base64url.
    expect(() => expectNoTrace(secrets.decryptionKey, "", secrets.decryptionKey)).toThrow();
    expect(() => expectNoTrace(new Uint8Array(), JSON.stringify({ x: toHex(secrets.primarySecretKey) }), secrets.primarySecretKey)).toThrow();
    expect(() => expectNoTrace(new Uint8Array(), JSON.stringify({ x: bytesToBase64Url(secrets.primarySecretKey.slice(1)) }), secrets.primarySecretKey)).toThrow();
    const wallet = bytesToJson(d.storage.store.get(STORE_KEYS.wallet) as Uint8Array) as Record<string, unknown>;
    expect(Object.keys(wallet).sort()).toEqual(["cardHash", "createdAt", "syncedPasskeyBackupId", "v", "yubiKeyBackupId"]);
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
    const noApp = await device(world, { options: { walletAppCard: undefined } });
    const r = await noApp.core.reviewInvite(hostOffer(world.services, world.chain).hostedLink);
    if (r.status !== "ok") throw new Error(r.status);
    await expect(noApp.core.acceptInvite(r.invite.id, { displayName: "Lena Ortiz" })).rejects.toBeInstanceOf(NotImplementedError);
    expect(world.services.accounts.size).toBe(0);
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
  it("a backup is 'saved' only when every card's key is in the keyring the backup restores", async () => {
    const world = newWorld();
    const d = await withCard(world, hostOffer(world.services, world.chain).hostedLink);
    // Today every accepted card's key is on this device only (TODO in wallet-sdk: PUT the keyring before the claim).
    expect(storedCards(d).map((c) => (c as unknown as { inBackup: boolean }).inBackup)).toEqual([false]);
    expect((await d.core.getBackupStatus()).passkeyBackup).toBe("incomplete");
    // Once a card is marked as in the backup's keyring (what the SDK fix will allow), the backup reads as saved.
    const marked = storedCards(d).map((c) => ({ ...c, inBackup: true }));
    d.storage.store.set(STORE_KEYS.cards, new TextEncoder().encode(JSON.stringify(marked)));
    expect((await d.core.getBackupStatus()).passkeyBackup).toBe("saved");
    // A record written before the field existed reads as not in the backup.
    const legacy = storedCards(d).map((c) => {
      const { inBackup, ...rest } = c as unknown as Record<string, unknown>;
      void inBackup;
      return rest;
    });
    d.storage.store.set(STORE_KEYS.cards, new TextEncoder().encode(JSON.stringify(legacy)));
    expect((await d.core.getBackupStatus()).passkeyBackup).toBe("incomplete");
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
        if ((k === STORE_KEYS.cards || k === STORE_KEYS.wallet) && !lock.held.includes("mcard:wallet")) unlocked.push(k);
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
  it("after the wait, finishRecovery releases the backup, recovers the wallet on this device, and recommends migration", async () => {
    const world = newWorld();
    const { b, started } = await recoveringDevice(world, hostOffer(world.services, world.chain).hostedLink);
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
    // recoverWallet returns no card list yet (TODO 3.4), so the index starts empty.
    expect(done.cards).toEqual([]);
    expect(rec.status).toBe("released");
    expect(world.services.subCardRegistrations.length).toBe(subCardsBefore + 1);
    expect(await b.core.getStartupState()).toEqual({ wallet: "ready", cardCount: 0 });
    expect(b.storage.store.has(STORE_KEYS.recovery)).toBe(false);
    const wallet = bytesToJson(b.storage.store.get(STORE_KEYS.wallet) as Uint8Array) as Record<string, unknown>;
    expect(wallet.cardHash).toBe(rec.cardHash);
    // After the rotation the old backup wraps a dead key.
    expect(wallet.syncedPasskeyBackupId).toBeNull();
    expect((await b.core.getBackupStatus()).passkeyBackup).toBe("none");
    expect(states.at(-1)).toEqual({ kind: "recovered" });
    expect(await b.core.finishRecovery()).toEqual({ status: "no-recovery" });
    expect(b.errors).toEqual([]);
  });

  it("without a chain reader or the app card, finishRecovery refuses before the key is released", async () => {
    const world = newWorld();
    const { b, started } = await recoveringDevice(world, hostOffer(world.services, world.chain).hostedLink);
    const rec = world.services.recoveries.get(started.status === "waiting" ? started.id : "");
    if (!rec) throw new Error("no recovery");
    rec.releaseIn = 0;
    for (const options of [{ chain: undefined }, { walletAppCard: undefined }]) {
      const same = await device(world, { passkeys: b.auth, storage: b.storage, options });
      await expect(same.core.finishRecovery()).rejects.toBeInstanceOf(NotImplementedError);
    }
    expect(rec.status).toBe("pending");
    expect(world.services.calls.filter((c) => c.includes("/release"))).toEqual([]);
  });
});
