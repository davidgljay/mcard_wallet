/**
 * SdkCore against in-memory fakes: the real HPKE transport talks to a fake relay that opens requests with the gateway's
 * real secret key, so a request only gets an answer if it was sealed to the pinned config. Passkeys are app-sdk's
 * FakeAuthenticator and keys its dev SecureKeyProvider. Nothing here touches globalThis.Buffer.
 */
import { createDevSecureKeyProvider, FakeAuthenticator } from "@membership-card-protocol/app-sdk/testing";
import { base64UrlToBytes, bytesToBase64Url, hpkeGenerateKeyConfig, keccak256, type PasskeyProvider } from "@membership-card-protocol/app-sdk";
import { describe, expect, it } from "vitest";
import { getEnvironment, selectCore, type Environment } from "../config/environment";
import { runWalletCoreSuite, type NotImplementedEntry } from "../testing/interfaceSuite";
import type { CardView } from "../wallet-core";
import { bytesToJson } from "./encoding";
import { NotImplementedError, SdkCoreConfigError } from "./errors";
import { STORE_KEYS } from "./localStore";
import { SdkCore, type SdkCoreOptions } from "./SdkCore";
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
  type FakeChain,
} from "./testing/fakeNetwork";
import { BypassRefusedError, createGuardedTransport, PressNotAllowedError, transportConfigFrom } from "./transport";

const RP = { rpId: "my.test", origin: "https://my.test" };

/** One device: its own storage, passkeys and transport, against shared services and chain. */
async function device(
  world: { services: FakeServices; chain: FakeChain; app: ReturnType<typeof fakeWalletAppCard> },
  opts: { passkeys?: PasskeyProvider & Partial<FakeAuthenticator>; options?: Partial<SdkCoreOptions> } = {}
) {
  const net = await createFakeNetwork(world.services);
  const storage = memoryStorage();
  const auth = opts.passkeys ?? new FakeAuthenticator(RP);
  const errors: unknown[] = [];
  const core = new SdkCore({
    environment: testEnvironment(net.walletServiceKeyConfig),
    providers: { storageProvider: storage, secureKeyProvider: createDevSecureKeyProvider(), passkeyProvider: auth, keyProtection: "software" },
    lock: inProcessLock(),
    chain: world.chain,
    walletAppCard: world.app,
    fetch: net.fetch,
    reportError: (e) => errors.push(e),
    ...opts.options,
  });
  return { core, net, storage, auth, errors };
}

/** Services, chain and app card shared by the devices of one test. A claimed card is issued: on chain and trusted. */
function newWorld() {
  const services = new FakeServices();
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
  // The synced backup passkey is the one whose user handle carries the card hash and backup id (D19).
  const synced = authA.credentials.reduce((x, y) => (y.userHandle.length > x.userHandle.length ? y : x));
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
  it("refuses to start without the wallet service's pinned key config", async () => {
    const world = newWorld();
    const make = () =>
      new SdkCore({
        environment: testEnvironment(null),
        providers: { storageProvider: memoryStorage(), secureKeyProvider: createDevSecureKeyProvider(), passkeyProvider: new FakeAuthenticator(RP), keyProtection: "software" },
        lock: inProcessLock(),
        chain: world.chain,
      });
    expect(make).toThrow(SdkCoreConfigError);
    expect(make).toThrow(/pinned/);
  });

  it("dev and prod say mock today; an sdk switch is honoured, never silently swapped for the mock", () => {
    for (const name of ["dev", "prod"] as const) {
      const env = getEnvironment(name);
      expect(env.walletServiceKeyConfig).toBeNull();
      expect(selectCore(env)).toBe("mock");
      expect(selectCore({ ...env, core: "sdk" })).toBe("sdk");
      expect(() => transportConfigFrom({ ...env, core: "sdk" })).toThrow(SdkCoreConfigError);
    }
  });

  it("refuses non-https or credentialed service URLs and a malformed pin", async () => {
    const net = await createFakeNetwork();
    const base = testEnvironment(net.walletServiceKeyConfig);
    const bad: Environment[] = [
      { ...base, walletServiceUrl: "http://wallet-service.test" },
      { ...base, relayUrl: "https://user:pw@relay.test" },
      { ...base, pressUrl: null },
      { ...base, walletServiceKeyConfig: { ...net.walletServiceKeyConfig, publicKey: "not base64url!" } },
      { ...base, walletServiceKeyConfig: { ...net.walletServiceKeyConfig, kemId: -1 } },
    ];
    for (const env of bad) expect(() => transportConfigFrom(env)).toThrow(SdkCoreConfigError);
  });
});

describe("SdkCore transport", () => {
  it("only the relay (and the press's public key config) is ever fetched; the pinned wallet-service config is never fetched", async () => {
    const world = newWorld();
    const d = await withCard(world, hostOffer(world.services, world.chain).hostedLink);
    const o = await d.core.openLoginRequest({ url: serveLoginRequest(world.services, world.chain, "t1", { now: new Date() }) });
    expect(o.status).toBe("ok");
    expect(d.net.urls.length).toBeGreaterThan(5);
    for (const u of d.net.urls) expect(u === `${PRESS}/ohttp/key-config` || u.startsWith(`${RELAY}/ohttp/`)).toBe(true);
    expect(d.net.urls).not.toContain(`${WS}/ohttp/key-config`);
    // The login site was reached only through the wallet service's oblivious fetch.
    expect(world.services.fetched).toContain(`${SITE}/req/t1`);
    expect(d.net.urls.some((u) => u.startsWith(SITE))).toBe(false);
  });

  it("refuses bypass requests and any press but the configured one", async () => {
    const net = await createFakeNetwork();
    const t = createGuardedTransport(transportConfigFrom(testEnvironment(net.walletServiceKeyConfig)), { fetch: net.fetch });
    await expect(t.request({ kind: "wallet_service" }, { method: "GET", path: "/x", bypass: true })).rejects.toBeInstanceOf(BypassRefusedError);
    await expect(t.request({ kind: "press", baseUrl: "https://other-press.test" }, { method: "GET", path: "/x" })).rejects.toBeInstanceOf(PressNotAllowedError);
    await expect(t.request({ kind: "press", baseUrl: "http://press.test" }, { method: "GET", path: "/x" })).rejects.toBeInstanceOf(PressNotAllowedError);
    expect(net.urls).toEqual([]);
    expect(t.keyConfigPinned?.({ kind: "wallet_service" })).toBe(true);
  });

  it("with a wrong pinned key, nothing reaches the wallet service", async () => {
    const world = newWorld();
    const net = await createFakeNetwork(world.services);
    const wrong = await hpkeGenerateKeyConfig();
    const pin = { ...net.walletServiceKeyConfig, publicKey: bytesToBase64Url(wrong.config.publicKey) };
    const core = new SdkCore({
      environment: testEnvironment(pin),
      providers: { storageProvider: memoryStorage(), secureKeyProvider: createDevSecureKeyProvider(), passkeyProvider: new FakeAuthenticator(RP), keyProtection: "software" },
      lock: inProcessLock(),
      chain: world.chain,
      walletAppCard: world.app,
      fetch: net.fetch,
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
    const d = await device(world);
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
    expect((await d.core.getBackupStatus()).passkeyBackup).toBe("saved");

    // Our records: fixed field sets, and no secret the service or SDK handled.
    const acct = [...world.services.accounts.values()][0];
    for (const [k, v] of d.storage.store) {
      if (!k.startsWith("mcard-wallet:")) continue;
      const text = JSON.stringify(bytesToJson(v));
      expect(text).not.toContain(acct?.serviceSecret ?? "-");
      expect(text).not.toMatch(/session-\d+/);
    }
    const wallet = bytesToJson(d.storage.store.get(STORE_KEYS.wallet) as Uint8Array) as Record<string, unknown>;
    expect(Object.keys(wallet).sort()).toEqual(["cardHash", "createdAt", "syncedPasskeyBackupId", "v", "yubiKeyBackupId"]);
    const card = storedCards(d)[0] as unknown as Record<string, unknown>;
    expect(Object.keys(card).sort()).toEqual(
      ["acceptedAt", "address", "communityName", "hasServices", "holderName", "id", "issuerPubkey", "notify", "pubkey", "typeLabel", "v"].sort()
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

  it("D14: a wallet service that still requires an alert channel fails setup, not retryable (no second setup)", async () => {
    const world = newWorld();
    world.services.requireNotificationChannel = true;
    const d = await device(world);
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
    expect((await d.core.reviewInvite(`mcard://claim?o=${o.offerId}&p=${encodeURIComponent("https://other-press.test")}`)).status).toBe("could-not-verify");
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
