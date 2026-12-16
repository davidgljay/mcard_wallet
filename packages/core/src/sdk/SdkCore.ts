/**
 * `SdkCore`: the real `WalletCore`, on the published protocol SDKs (wallet-sdk, app-sdk, verifier). Step 2.4.
 *
 * Custody rules this file keeps (wallet-sdk README §Custody Invariants; screen-core-map.md I1–I4, A1–A3):
 * - It never holds a primary key, decryption key, wrapping key, passkey output or session token. Every operation that
 *   needs one calls an SDK function that derives, uses and wipes it inside its own scope (`setupWallet` through
 *   `acceptOpenOfferForNewWallet`, `recoverWallet`, `cancelRecoveryFromDevice`). Results of those calls are read for
 *   their public fields only and then dropped (the setup result's session token is never copied anywhere).
 * - It never logs. Unexpected exceptions go to `reportError` (the app wires the sanitising reporter, which keeps only the
 *   error type and file:line frames). Results carry enums only, never exception text (A2).
 * - Every protocol request goes through the pinned, guarded oblivious transport (`transport.ts`): no direct fetch to the
 *   wallet service, no `bypass`, and login-site reads through the wallet service's gateway (`obliviousFetch`).
 * - Screens see an opaque local `CardId`, never a card address or hash.
 *
 * What it cannot do yet throws `NotImplementedError` naming the plan step (see `NOT_IMPLEMENTED` at the bottom).
 */
import {
  bytesToBase64Url,
  base64UrlToBytes,
  createPressSubCardRegistrar,
  keccak256,
  type CardVerificationResult,
  type CardVerifier,
  type ObliviousProtocolTransport,
  type PasskeyProvider,
  type SecureKeyProvider,
  type SignedOpenCardOffer,
  type StorageProvider,
  type WalletAppCardIdentity,
} from "@membership-card-protocol/app-sdk";
import {
  acceptOpenOfferForNewWallet,
  cancelRecoveryFromDevice,
  createInMemoryPendingWalletLoginStore,
  fetchAndValidateLoginRequest,
  fetchOpenOffer,
  findRecoveryIdsWithPasskey,
  getPendingKeyring,
  initiateRecovery,
  loadDeviceCredentialId,
  matchLoginCredentials,
  openOfferSlots,
  parseLoginHandoff,
  parseOfferLink,
  readCard,
  recoverWallet,
  releaseRecoveryKey,
  resolveEffectiveServices,
  reviewOpenOffer,
  startWalletInitiatedLogin,
  type EffectiveService,
  type LoginRouterRegistration,
  type OfferLink,
  type ValidatedLoginRequest,
} from "@membership-card-protocol/wallet-sdk";
import { effectivePreferredServices, type ChainContext, type WalletRegistrationToken } from "@membership-card-protocol/verifier";
import type { Environment } from "../config/environment";
import type {
  AcceptInviteOptions,
  AcceptInviteResult,
  AcceptProgress,
  AcceptStep,
  AddBackupResult,
  AlertContactKind,
  ApproveLoginOptions,
  ApproveLoginResult,
  BackupStatus,
  BeginRecoveryResult,
  BugReport,
  BugReportResult,
  CancelRecoveryResult,
  CardId,
  CardInfoView,
  CardRef,
  CardStatus,
  CardView,
  FinishRecoveryResult,
  InviteId,
  InviteRedirect,
  InviteReviewResult,
  LoginLink,
  LoginRequestId,
  NameView,
  OpenLoginResult,
  OthersCardView,
  RecoveryId,
  RecoveryMethod,
  RecoveryState,
  ServiceId,
  ServiceView,
  ServicesResult,
  SetAlertContactResult,
  SetNameResult,
  StartServiceLoginResult,
  StartupState,
  Unsubscribe,
  WalletCore,
} from "../wallet-core";
import { classifyFailure, errorCode, PasskeyPrfUnavailableError, StorageFailureError } from "./classify";
import { utf8Encode } from "./encoding";
import { NotImplementedError, SdkCoreConfigError } from "./errors";
import { LocalStore, type CardRecord, type RecoveryRecord, type WalletRecord } from "./localStore";
import { parseHttpsUrl, systemTimers, type Timers } from "./runtime";
import { createGuardedTransport, transportConfigFrom, type RequestObserver, type TransportConfig, type TransportFetch } from "./transport";
import { cardDisplay, displayText, loginWarnings, statusFromVerification, trustChainFromVerification } from "./views";

// ---------------------------------------------------------------------------------------------------------------------
// Dependencies

/** The platform's SDK providers, supplied by `@mcard/adapters` (web: sdk-providers-web). */
export interface SdkProviders {
  readonly storageProvider: StorageProvider;
  readonly secureKeyProvider: SecureKeyProvider;
  readonly passkeyProvider: PasskeyProvider;
  /** How this platform protects keys: `software` on web (WebCrypto), `hardware` on native. */
  readonly keyProtection: "hardware" | "software";
  /** Whether the browser may clear this site's data. Omit where it does not apply (native). */
  readonly storageDurability?: () => Promise<"durable" | "may-be-cleared" | "unknown">;
  /**
   * Asks the platform to keep this site's data (web: `navigator.storage.persist()`). Called before a wallet is set up or
   * recovered on this device, best effort: a refusal or failure never stops setup. Omit where it does not apply.
   */
  readonly requestDurableStorage?: () => Promise<unknown>;
}

/** Reading the chain: card logs on IPFS, registry state over RPC, and the verifier built on them. */
export interface ChainReader {
  readonly verifier: CardVerifier;
  readonly context: ChainContext;
  /**
   * The on-chain policy address and the press's `PressAuthorizations` key for an open offer, which `reviewOpenOffer`
   * needs and an offer does not carry (`offer.policy_id` and `offer.press_card` are CIDs). Null if they cannot be
   * found. TODO(3.1): no SDK function resolves these yet; until one does, `reviewInvite` throws NotImplementedError.
   */
  readonly offerAddresses?: (offer: SignedOpenCardOffer) => Promise<{ policyAddress: string; pressAddress: string } | null>;
}

/** A named, exclusive lock across tabs (adapters' `getInstanceLock()`). */
export interface WalletLock {
  withLock<T>(name: string, fn: () => Promise<T> | T): Promise<T>;
}

export interface SdkCoreOptions {
  readonly environment: Environment;
  readonly providers: SdkProviders;
  readonly lock: WalletLock;
  /** Without it, everything that reads the chain throws NotImplementedError (plan 3.2). */
  readonly chain?: ChainReader;
  /**
   * The wallet software's own certified app card (it co-signs each device sub-card). Its key cannot ship in a web
   * bundle, so this is a signing service's client. Without it, setup, recovery and wallet-initiated logins throw
   * NotImplementedError (plan 3.1).
   */
  readonly walletAppCard?: WalletAppCardIdentity;
  /** The wallet deployment's signed login-router registration token (public). Without it, no router registration URL. */
  readonly routerRegistrationToken?: WalletRegistrationToken;
  /** Unexpected exceptions, for the sanitising error reporter. Never called with anything but the exception. */
  readonly reportError?: (error: unknown) => void;
  readonly now?: () => Date;
  readonly timers?: Timers;
  /** After this long in one accept step, progress reports `stalled` (J4S). Default 6000 ms. */
  readonly slowThresholdMs?: number;
  /** Tests only: the fetch the HPKE transport uses to reach the relay. */
  readonly fetch?: TransportFetch;
  /**
   * D14: whether the wallet service accepts a wallet's first backup with no alert channel. Setup collects none (D14),
   * and today's service refuses that (wallet-service create-backup.ts:313-319 returns 400) AFTER the account exists, so
   * by default new-wallet setup is refused before anything is created (NotImplementedError, plan step D14). Set it only
   * for a wallet service that has shipped D14. TODO(D14): remove once every wallet service accepts it.
   */
  readonly walletServiceAcceptsNoAlertChannel?: boolean;
}

/** Message types the device sub-card may sign. v1: login answers. TODO(v1.1): messaging types with Messages. */
export const DEVICE_SUB_CARD_CAPABILITIES: readonly string[] = ["auth_response"];

/** The SDK's own storage keys this core checks before ever creating a wallet (never read for content). */
const SDK_KEYRING_STORAGE_KEY = "keyring";
const WALLET_LOCK = "mcard:wallet";
const MAX_NAME_LENGTH = 64;

// ---------------------------------------------------------------------------------------------------------------------
// Internal records kept in memory only

interface PendingInvite {
  readonly offer: SignedOpenCardOffer;
  readonly addresses: { policyAddress: string; pressAddress: string };
  readonly display: { communityName: string; typeLabel: string };
  readonly hasServices: boolean;
  readonly redirect?: InviteRedirect;
}

interface PendingLogin {
  readonly validated: ValidatedLoginRequest;
  /** Local card id -> card address, for the cards that match. */
  readonly matches: ReadonlyMap<CardId, string>;
  consumed: boolean;
}

/** Wraps a storage provider so any failure it throws reads as a storage failure (classify.ts), and nothing else does. */
function guardedStorage(inner: StorageProvider): StorageProvider {
  const guard = async <T>(op: () => Promise<T>): Promise<T> => {
    try {
      return await op();
    } catch {
      throw new StorageFailureError();
    }
  };
  return {
    get: (key) => guard(() => inner.get(key)),
    set: (key, value) => guard(() => inner.set(key, value)),
    delete: (key) => guard(() => inner.delete(key)),
  };
}

type Stream = "cards" | "backup" | "recovery";

const localId = (prefix: string, pubkey: string): string => `${prefix}${keccak256(utf8Encode(`mcard-local-id:${prefix}:${pubkey}`)).slice(0, 24)}`;
const norm = (a: string): string => a.toLowerCase().replace(/^0x/, "");
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function isSignedOpenOffer(v: unknown): v is SignedOpenCardOffer {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return (
    o.offer_type === "open" &&
    typeof o.policy_id === "string" &&
    typeof o.press_card === "string" &&
    typeof o.issuer_card === "string" &&
    typeof o.issuer_pubkey === "string" &&
    typeof o.issuer_signature === "string" &&
    (o.max_acceptances === null || typeof o.max_acceptances === "number") &&
    (o.expires_at === null || typeof o.expires_at === "string") &&
    o.proposed_fields !== null &&
    typeof o.proposed_fields === "object" &&
    !Array.isArray(o.proposed_fields)
  );
}

/** Reads `mcard://claim?…` (the shell's canonical form) or a router link with `#o=…&p=…`. */
function parseInviteLink(link: string): { hosted: OfferLink } | { inline: SignedOpenCardOffer } | null {
  if (typeof link !== "string" || link.length > 8192) return null;
  if (link.startsWith("mcard://claim?")) {
    const query = link.slice("mcard://claim?".length);
    const params = new URLSearchParamsLike(query);
    if (params.get("p") !== null) {
      const hosted = parseOfferLink(query);
      return hosted ? { hosted } : null;
    }
    const inline = params.get("o");
    if (!inline || !/^[A-Za-z0-9_-]+$/.test(inline)) return null;
    try {
      const parsed: unknown = JSON.parse(decodeUtf8(base64UrlToBytes(inline)));
      return isSignedOpenOffer(parsed) ? { inline: parsed } : null;
    } catch {
      return null;
    }
  }
  const hosted = link.includes("#") ? parseOfferLink(link) : null;
  return hosted ? { hosted } : null;
}

/** `URLSearchParams` without depending on DOM types. */
class URLSearchParamsLike {
  private readonly inner: { get(k: string): string | null };
  constructor(query: string) {
    const Ctor = (globalThis as unknown as { URLSearchParams: new (q: string) => { get(k: string): string | null } }).URLSearchParams;
    this.inner = new Ctor(query);
  }
  get(k: string): string | null {
    return this.inner.get(k);
  }
}

function decodeUtf8(bytes: Uint8Array): string {
  const Ctor = (globalThis as unknown as { TextDecoder: new (label: string, o: { fatal: boolean }) => { decode(b: Uint8Array): string } }).TextDecoder;
  return new Ctor("utf-8", { fatal: true }).decode(bytes);
}

function validName(name: unknown): string | null {
  if (typeof name !== "string") return null;
  const clean = displayText(name, MAX_NAME_LENGTH + 1);
  if (!clean || clean.length > MAX_NAME_LENGTH || clean !== name.trim()) return null;
  return clean;
}

// ---------------------------------------------------------------------------------------------------------------------

export class SdkCore implements WalletCore {
  readonly kind = "sdk" as const;

  private readonly env: Environment;
  private readonly providers: SdkProviders;
  private readonly lock: WalletLock;
  private readonly chain: ChainReader | undefined;
  private readonly walletAppCard: WalletAppCardIdentity | undefined;
  private readonly routerToken: WalletRegistrationToken | undefined;
  private readonly report: (e: unknown) => void;
  private readonly now: () => Date;
  private readonly timers: Timers;
  private readonly slowThresholdMs: number;
  private readonly config: TransportConfig;
  private readonly transport: ObliviousProtocolTransport;
  private readonly storage: StorageProvider;
  private readonly store: LocalStore;
  private readonly acceptsNoAlertChannel: boolean;

  private observer: RequestObserver | undefined;
  private readonly statuses = new Map<CardId, CardStatus>();
  private readonly verifications = new Map<CardId, CardVerificationResult>();
  private readonly verifying = new Map<CardId, Promise<void>>();
  private readonly services = new Map<CardId, readonly EffectiveService[]>();
  private readonly others = new Map<CardRef, string>();
  private readonly invites = new Map<InviteId, PendingInvite>();
  private readonly logins = new Map<LoginRequestId, PendingLogin>();
  private readonly pendingWalletLogins = createInMemoryPendingWalletLoginStore();
  private recoveryOutcome: RecoveryState | undefined;
  private seq = 0;
  /** Bumped on every change each stream's listeners hear about (see `watch`). */
  private readonly changes: Record<Stream, number> = { cards: 0, backup: 0, recovery: 0 };

  private readonly cardListeners = new Set<(cards: readonly CardView[]) => void>();
  private readonly backupListeners = new Set<(status: BackupStatus) => void>();
  private readonly recoveryListeners = new Set<(state: RecoveryState) => void>();

  /** Throws `SdkCoreConfigError` (fixed text) when the environment cannot carry SdkCore, notably with no pinned key. */
  constructor(options: SdkCoreOptions) {
    if (!options || !options.environment || !options.providers || !options.lock) {
      throw new SdkCoreConfigError("SdkCore: environment, providers and lock are required.");
    }
    this.config = transportConfigFrom(options.environment);
    this.env = options.environment;
    this.providers = options.providers;
    this.lock = options.lock;
    this.chain = options.chain;
    this.walletAppCard = options.walletAppCard;
    this.routerToken = options.routerRegistrationToken;
    this.report = (e) => {
      try {
        options.reportError?.(e);
      } catch {
        /* reporting never throws into the core */
      }
    };
    this.now = options.now ?? (() => new Date());
    this.timers = options.timers ?? systemTimers;
    this.slowThresholdMs = options.slowThresholdMs ?? 6000;
    this.transport = createGuardedTransport(this.config, {
      ...(options.fetch ? { fetch: options.fetch } : {}),
      observe: () => this.observer,
    });
    this.storage = guardedStorage(this.providers.storageProvider);
    this.store = new LocalStore(this.storage);
    this.acceptsNoAlertChannel = options.walletServiceAcceptsNoAlertChannel === true;
  }

  // ---- helpers ------------------------------------------------------------------------------------------------------

  private nextId(prefix: string): string {
    this.seq += 1;
    return `${prefix}-${this.seq}`;
  }

  private iso(): string {
    return this.now().toISOString();
  }

  private needChain(method: string): ChainReader {
    if (!this.chain) throw new NotImplementedError(method, "3.2", "a chain reader (RPC and IPFS providers) for this environment");
    return this.chain;
  }

  private needAppCard(method: string): WalletAppCardIdentity {
    if (!this.walletAppCard) throw new NotImplementedError(method, "3.1", "the wallet app card identity (a signing service for the certified wallet app card)");
    return this.walletAppCard;
  }

  /**
   * True when this device already holds a wallet, or the start of one: our record, the SDK's keyring cache, the device
   * passkey id, or an unfinished setup / recovery. Setup must never run then: `setupWallet` would write a new keyring
   * over the old one, and an accepted card's key lives only in this device's keyring (countersign.ts).
   */
  private async walletPresent(): Promise<boolean> {
    if (await this.store.getWallet()) return true;
    const s = this.storage;
    if (await s.get(SDK_KEYRING_STORAGE_KEY)) return true;
    if (await loadDeviceCredentialId(s)) return true;
    return (await getPendingKeyring(s)) !== null;
  }

  /** Best effort: asks the platform to keep this site's data before a wallet is written to it (web). Never throws. */
  private async requestDurableStorage(): Promise<void> {
    try {
      await this.providers.requestDurableStorage?.();
    } catch (e) {
      this.report(e);
    }
  }

  /** Wraps the platform passkey provider so a new passkey without a PRF output fails with a typed error. */
  private prfCheckedPasskeys(): PasskeyProvider {
    const p = this.providers.passkeyProvider;
    return {
      register: async (challenge, options) => {
        const r = await p.register(challenge, options);
        if (!r.prfOutput) throw new PasskeyPrfUnavailableError();
        return r;
      },
      assert: (challenge, credentialId) => p.assert(challenge, credentialId),
    };
  }

  private cardView(r: CardRecord): CardView {
    const status = this.statuses.get(r.id) ?? (this.chain ? { kind: "checking" as const } : { kind: "could-not-check" as const });
    return {
      id: r.id,
      face: {
        communityName: r.communityName,
        typeLabel: r.typeLabel,
        holderName: r.holderName,
        // No "Offered by": the granter's self-chosen name is not on chain (SG-5), and a PersonView needs one.
        finePrint: [{ label: "Holder since", value: r.acceptedAt.slice(0, 10) }],
      },
      status,
      hasServices: r.hasServices,
    };
  }

  private refFor(pubkey: string): CardRef {
    const ref = localId("r", pubkey);
    this.others.set(ref, pubkey);
    return ref;
  }

  private async cardRecord(cardId: CardId): Promise<CardRecord | undefined> {
    if (typeof cardId !== "string") return undefined;
    return (await this.store.getCards()).find((c) => c.id === cardId);
  }

  private async emitCards(): Promise<void> {
    this.changes.cards += 1;
    if (this.cardListeners.size === 0) return;
    const cards = await this.listCards();
    for (const l of [...this.cardListeners]) {
      try {
        l(cards);
      } catch (e) {
        this.report(e);
      }
    }
  }

  private async emitBackup(): Promise<void> {
    this.changes.backup += 1;
    if (this.backupListeners.size === 0) return;
    const status = await this.getBackupStatus();
    for (const l of [...this.backupListeners]) {
      try {
        l(status);
      } catch (e) {
        this.report(e);
      }
    }
  }

  private async emitRecovery(): Promise<void> {
    this.changes.recovery += 1;
    if (this.recoveryListeners.size === 0) return;
    const state = await this.recoveryState();
    for (const l of [...this.recoveryListeners]) {
      try {
        l(state);
      } catch (e) {
        this.report(e);
      }
    }
  }

  /**
   * Calls the listener once with the current value, then joins it to `set` for later changes. Joining only after the
   * first value means an older snapshot can never arrive after a newer one; a change to this stream that happened while
   * the first value was being read is delivered once more right after (changes to other streams are not).
   */
  private watch<T>(stream: Stream, set: Set<(v: T) => void>, listener: (v: T) => void, first: () => Promise<T>): Unsubscribe {
    let active = true;
    const seenAt = this.changes[stream];
    void first().then(
      (v) => {
        if (!active) return;
        listener(v);
        set.add(listener);
        if (this.changes[stream] !== seenAt) {
          void first().then(
            (again) => {
              if (active) listener(again);
            },
            (e) => this.report(e)
          );
        }
      },
      (e) => this.report(e)
    );
    return () => {
      active = false;
      set.delete(listener);
    };
  }

  /** Walks one card's chain and updates its status. Never throws; a failure reads as could-not-check. */
  private verifyCard(record: CardRecord): Promise<void> {
    const running = this.verifying.get(record.id);
    if (running) return running;
    const chain = this.chain;
    if (!chain) return Promise.resolve();
    const job = (async () => {
      const prev = this.statuses.get(record.id);
      const lastCheckedAt = prev && "checkedAt" in prev ? prev.checkedAt : prev?.kind === "could-not-check" ? prev.lastCheckedAt : undefined;
      try {
        const result = await chain.verifier.verifyCard(record.address, { pubkey: record.pubkey });
        this.verifications.set(record.id, result);
        this.statuses.set(record.id, statusFromVerification(result, this.iso(), lastCheckedAt));
      } catch (e) {
        this.report(e);
        this.statuses.set(record.id, lastCheckedAt ? { kind: "could-not-check", lastCheckedAt } : { kind: "could-not-check" });
      }
    })().finally(() => this.verifying.delete(record.id));
    this.verifying.set(record.id, job);
    return job;
  }

  private async verifyAll(): Promise<void> {
    const unchecked = (await this.store.getCards()).filter((c) => !this.statuses.has(c.id));
    if (unchecked.length === 0) return;
    await Promise.all(unchecked.map((c) => this.verifyCard(c)));
    await this.emitCards();
  }

  // ---- Startup and cards --------------------------------------------------------------------------------------------

  async getStartupState(): Promise<StartupState> {
    const cards = await this.store.getCards();
    if (cards.length > 0) return { wallet: "ready", cardCount: cards.length };
    if (await this.walletPresent()) {
      // A wallet with no card in this device's index (for example right after a recovery, see finishRecovery).
      return { wallet: "ready", cardCount: 0 };
    }
    const rec = await this.store.getRecovery();
    if (rec) return { wallet: "recovering", readyAt: rec.readyAt };
    return { wallet: "none" };
  }

  async listCards(): Promise<readonly CardView[]> {
    return (await this.store.getCards()).map((r) => this.cardView(r));
  }

  watchCards(listener: (cards: readonly CardView[]) => void): Unsubscribe {
    const unsub = this.watch("cards", this.cardListeners, listener, () => this.listCards());
    // Status is checked once per session for cards never checked; updates arrive through the listeners.
    void this.verifyAll().catch((e) => this.report(e));
    return unsub;
  }

  async getCard(cardId: CardId): Promise<CardView | undefined> {
    const r = await this.cardRecord(cardId);
    return r ? this.cardView(r) : undefined;
  }

  async listServices(cardId: CardId): Promise<ServicesResult> {
    const r = await this.cardRecord(cardId);
    if (!r) return { status: "not-found" };
    const chain = this.needChain("listServices");
    try {
      const face = await readCard(r.pubkey, chain.context);
      if (!face) return { status: "could-not-load" };
      const listed = await effectivePreferredServices(face.fields, chain.context);
      if (listed.length === 0) {
        this.services.set(r.id, []);
        return { status: "none" };
      }
      const resolved = await resolveEffectiveServices({
        cardFields: face.fields,
        cardAddress: r.address,
        chain: chain.context,
        verifier: chain.verifier,
        transport: this.transport,
      });
      this.services.set(r.id, resolved);
      if (resolved.length === 0) return { status: "could-not-load" };
      return { status: "ok", services: resolved.map((s) => this.serviceView(s)).filter((s): s is ServiceView => s !== null) };
    } catch (e) {
      this.report(e);
      return { status: "could-not-load" };
    }
  }

  private serviceView(s: EffectiveService): ServiceView | null {
    const u = parseHttpsUrl(s.origin);
    if (!u) return null;
    const description = displayText(s.description, 200);
    return {
      id: localId("s", u.origin),
      name: displayText(s.name) ?? u.hostname,
      host: u.hostname,
      ...(description ? { description } : {}),
    };
  }

  async getCardInfo(cardId: CardId): Promise<CardInfoView | undefined> {
    const r = await this.cardRecord(cardId);
    if (!r) return undefined;
    if (this.chain && !this.verifications.has(r.id)) await this.verifyCard(r);
    const result = this.verifications.get(r.id);
    const expires = result?.chain?.[0]?.card_content?.["expires_at"];
    return {
      card: this.cardView(r),
      trust: trustChainFromVerification(result, { typeLabel: r.typeLabel, grantedAt: r.acceptedAt }, this.iso(), (pk) => this.refFor(pk)),
      // TODO(3.2): History needs an up-to-date `getLogEntries` in the verifier (strategic plan, known gap).
      history: [],
      holderName: r.holderName,
      expiresAt: typeof expires === "string" && !Number.isNaN(Date.parse(expires)) ? new Date(expires).toISOString() : null,
    };
  }

  async recheckCard(cardId: CardId): Promise<void> {
    const r = await this.cardRecord(cardId);
    if (!r || !this.chain) return;
    this.statuses.set(r.id, { kind: "checking" });
    await this.emitCards();
    await this.verifyCard(r);
    await this.emitCards();
  }

  async getOthersCard(ref: CardRef): Promise<OthersCardView | undefined> {
    const pubkey = typeof ref === "string" ? this.others.get(ref) : undefined;
    if (!pubkey) return undefined;
    const chain = this.needChain("getOthersCard");
    try {
      const face = await readCard(pubkey, chain.context);
      if (!face) return undefined;
      const result = await chain.verifier.verifyCard(face.address, { pubkey });
      const display = cardDisplay(face.policy, face.fields);
      return {
        face: { communityName: display.communityName, typeLabel: display.typeLabel, finePrint: [] },
        trust: trustChainFromVerification(result, { typeLabel: display.typeLabel }, this.iso(), (pk) => this.refFor(pk)),
      };
    } catch (e) {
      this.report(e);
      return undefined;
    }
  }

  // ---- Names (local only, SG-5) -------------------------------------------------------------------------------------

  async listNames(): Promise<readonly NameView[]> {
    const [names, cards] = await Promise.all([this.store.getNames(), this.store.getCards()]);
    const all = [...new Set([...names, ...cards.map((c) => c.holderName)])];
    return all.map((name) => ({ name, usedAt: cards.filter((c) => c.holderName === name).map((c) => c.communityName) }));
  }

  async addName(name: string): Promise<SetNameResult> {
    const clean = validName(name);
    if (!clean) return { status: "invalid-name" };
    try {
      await this.lock.withLock(WALLET_LOCK, async () => {
        const names = await this.store.getNames();
        if (!names.includes(clean)) await this.store.setNames([...names, clean]);
      });
      return { status: "ok" };
    } catch (e) {
      this.report(e);
      return { status: "failed" };
    }
  }

  /** Local only until the SG-5 profile object exists (interface: "Needs"); people who have the card do not see it yet. */
  async setCardName(cardId: CardId, name: string): Promise<SetNameResult> {
    const clean = validName(name);
    if (!clean) return { status: "invalid-name" };
    try {
      // Under the wallet lock: a read-modify-write of the card index racing another tab's would drop its change.
      const found = await this.lock.withLock(WALLET_LOCK, async () => {
        const cards = await this.store.getCards();
        if (!cards.some((c) => c.id === cardId)) return false;
        await this.store.setCards(cards.map((c) => (c.id === cardId ? { ...c, holderName: clean } : c)));
        const names = await this.store.getNames();
        if (!names.includes(clean)) await this.store.setNames([...names, clean]);
        return true;
      });
      if (!found) return { status: "failed" };
      await this.emitCards();
      return { status: "ok" };
    } catch (e) {
      this.report(e);
      return { status: "failed" };
    }
  }

  // ---- Join flow ----------------------------------------------------------------------------------------------------

  async reviewInvite(link: string): Promise<InviteReviewResult> {
    const parsed = parseInviteLink(link);
    if (!parsed) return { status: "could-not-verify" };
    if ("hosted" in parsed && parsed.hosted.pressOrigin !== this.config.pressOrigin) {
      // v1 has one press (transport.ts): an offer hosted anywhere else is not one this build can check.
      return { status: "could-not-verify" };
    }
    const chain = this.needChain("reviewInvite");
    if (!chain.offerAddresses) {
      throw new NotImplementedError("reviewInvite", "3.1", "an SDK function that resolves an open offer's policy and press addresses");
    }

    let offer: SignedOpenCardOffer;
    if ("hosted" in parsed) {
      let fetched: Record<string, unknown> | null;
      try {
        fetched = await fetchOpenOffer(this.transport, parsed.hosted);
      } catch (e) {
        // fetchOpenOffer throws both for an unreachable press and for a document that does not hash to the id.
        this.report(e);
        return classifyFailure(e) === "network" ? { status: "unavailable" } : { status: "could-not-verify" };
      }
      if (!fetched || !isSignedOpenOffer(fetched)) return { status: "could-not-verify" };
      offer = fetched;
    } else {
      offer = parsed.inline;
    }

    try {
      if (offer.expires_at !== null) {
        const end = Date.parse(offer.expires_at);
        if (Number.isNaN(end)) return { status: "could-not-verify" };
        if (end <= this.now().getTime()) return { status: "expired", endedAt: new Date(end).toISOString() };
      }
      const addresses = await chain.offerAddresses(offer);
      if (!addresses) return { status: "could-not-verify" };
      const review = await reviewOpenOffer(offer, {
        cardVerifier: chain.verifier,
        rpc: chain.context.rpc,
        policyAddress: addresses.policyAddress,
        pressAddress: addresses.pressAddress,
      });
      if (!review.approved) return { status: "could-not-verify" };

      let slots: { left: number | null; max: number | null; full: boolean } | null = null;
      if (chain.context.rpc.getOpenOfferUseCount) {
        slots = await openOfferSlots(offer as unknown as Record<string, unknown> & { max_acceptances?: number | null }, chain.context.rpc);
        if (slots.full) return { status: "full" };
      }

      const policy = await this.readPolicy(offer.policy_id, chain);
      const display = cardDisplay(policy, offer.proposed_fields);
      const cardFields = { ...offer.proposed_fields, policy_id: offer.policy_id };
      let services: ServiceView[] = [];
      let hasServices = false;
      try {
        hasServices = (await effectivePreferredServices(cardFields, chain.context)).length > 0;
        if (hasServices) {
          const resolved = await resolveEffectiveServices({ cardFields, chain: chain.context, verifier: chain.verifier, transport: this.transport });
          services = resolved.map((s) => this.serviceView(s)).filter((s): s is ServiceView => s !== null);
        }
      } catch (e) {
        this.report(e); // tiles are best effort on J1; the card itself is still verified
      }

      const redirectUrl = typeof offer.redirect_url === "string" ? parseHttpsUrl(offer.redirect_url) : null;
      const redirect = redirectUrl ? { url: redirectUrl.href, host: redirectUrl.hostname } : undefined;
      const id = this.nextId("invite");
      this.invites.set(id, { offer, addresses, display, hasServices, ...(redirect ? { redirect } : {}) });
      const message = displayText(offer.display_message, 280);
      const verifiedBy = parseHttpsUrl(this.config.pressOrigin)?.hostname ?? "";
      return {
        status: "ok",
        invite: {
          id,
          face: { communityName: display.communityName, typeLabel: display.typeLabel, finePrint: [] },
          services,
          ...(slots && slots.left !== null ? { slotsLeft: slots.left } : {}),
          ...(slots && slots.max !== null ? { slotsTotal: slots.max } : {}),
          ...(offer.expires_at !== null ? { expiresAt: new Date(Date.parse(offer.expires_at)).toISOString() } : {}),
          ...(redirect ? { redirect } : {}),
          ...(message ? { displayMessage: message } : {}),
          verifiedBy,
          walletMode: await this.walletMode(),
        },
      };
    } catch (e) {
      this.report(e);
      return classifyFailure(e) === "network" ? { status: "unavailable" } : { status: "could-not-verify" };
    }
  }

  /** Which accept flow applies on this device. A waiting recovery is never treated as "no wallet here". */
  private async walletMode(): Promise<"new" | "existing" | "recovering"> {
    if (await this.walletPresent()) return "existing";
    if (await this.store.getRecovery()) return "recovering";
    return "new";
  }

  private async readPolicy(policyId: string, chain: ChainReader): Promise<Record<string, unknown> | null> {
    try {
      const raw = await chain.context.ipfs.fetch(policyId);
      const parsed: unknown = JSON.parse(decodeUtf8(raw));
      return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }

  async acceptInvite(inviteId: InviteId, options: AcceptInviteOptions, onProgress?: (progress: AcceptProgress) => void): Promise<AcceptInviteResult> {
    const displayName = validName(options?.displayName);
    // The screen validates the name before this call (J4); an unusable one here is a programming error.
    if (!displayName) throw new TypeError("acceptInvite: displayName must be a usable name");
    const invite = this.invites.get(inviteId);
    if (!invite) return { status: "could-not-verify" };

    return this.lock.withLock(WALLET_LOCK, async () => {
      // Checked again under the lock: another tab may have set up a wallet, or started a recovery, since the review.
      const mode = await this.walletMode();
      if (mode === "existing") {
        throw new NotImplementedError(
          "acceptInvite",
          "3.1",
          "a scoped unlock in wallet-sdk to accept an offer into an existing wallet (acceptOpenOfferForExistingWallet takes the decryption key as an argument)"
        );
      }
      if (mode === "recovering") {
        // Setting up a new wallet here would make finishRecovery refuse (walletPresent) and strand the recovery.
        throw new NotImplementedError(
          "acceptInvite",
          "3.4",
          "accepting an invite while a recovery waits on this device (finish the recovery first, then accept into the recovered wallet)"
        );
      }
      return this.acceptIntoNewWallet(inviteId, invite, displayName, onProgress);
    });
  }

  private async acceptIntoNewWallet(
    inviteId: InviteId,
    invite: PendingInvite,
    displayName: string,
    onProgress?: (progress: AcceptProgress) => void
  ): Promise<AcceptInviteResult> {
    const chain = this.needChain("acceptInvite");
    const walletAppCard = this.needAppCard("acceptInvite");
    if (!this.acceptsNoAlertChannel) {
      // Refused before any account, passkey or keyring exists: today's service would create the account and then
      // refuse the first backup, leaving a half-made wallet on this device that blocks any later setup.
      throw new NotImplementedError(
        "acceptInvite",
        "D14",
        "D14 in the wallet service: a first backup with no alert channel (create-backup.ts:313-319 requires one today, and setup collects none)"
      );
    }
    const pressUrl = this.config.pressOrigin;
    await this.requestDurableStorage();

    // Progress: named steps, with `stalled` after the slow threshold (J4S). The work never stops for it.
    let step: AcceptStep | undefined;
    let timer: unknown;
    const report = (s: AcceptStep, stalled: boolean): void => {
      try {
        onProgress?.({ step: s, stalled });
      } catch (e) {
        this.report(e);
      }
    };
    const enter = (s: AcceptStep): void => {
      if (step === s) return;
      if (timer !== undefined) this.timers.clear(timer);
      step = s;
      report(s, false);
      timer = s === "done" ? undefined : this.timers.set(() => report(s, true), this.slowThresholdMs);
    };

    enter("setting-up");
    // The claim goes to the press only after setup has finished, inside setupWallet's scope (postSetupHook).
    this.observer = (kind, method, path) => {
      if (kind === "press" && method === "POST" && path.startsWith("/api/open-offer/claim")) enter("creating-card");
    };
    const loginRouter: LoginRouterRegistration | undefined =
      this.env.loginRouterUrl && this.routerToken
        ? { routerOrigin: this.env.loginRouterUrl, token: this.routerToken, ...(invite.redirect ? { next: invite.redirect.url } : {}) }
        : undefined;

    let accepted: { cardHash: string; syncedPasskeyBackupId: string; yubiKeyBackupId?: string; newCardPublicKey: Uint8Array; routerRegistrationUrl?: string };
    try {
      const result = await acceptOpenOfferForNewWallet({
        offer: invite.offer,
        chainVerification: {
          cardVerifier: chain.verifier,
          rpc: chain.context.rpc,
          policyAddress: invite.addresses.policyAddress,
          pressAddress: invite.addresses.pressAddress,
        },
        pressBaseUrl: pressUrl,
        passkeyProvider: this.prfCheckedPasskeys(),
        storageProvider: this.storage,
        secureKeyProvider: this.providers.secureKeyProvider,
        transport: this.transport,
        walletAppCard,
        registerSubCard: createPressSubCardRegistrar({ transport: this.transport, pressBaseUrl: pressUrl }),
        cardVerifier: chain.verifier,
        capabilities: [...DEVICE_SUB_CARD_CAPABILITIES],
        // D14: setup collects no alert contact. Only reached when the wallet service accepts that (see the check above).
        notificationChannels: {},
        ...(loginRouter ? { loginRouter } : {}),
      });
      if (!result.approved) {
        this.invites.delete(inviteId);
        return { status: "could-not-verify" };
      }
      // Only public fields are copied out; `result.walletSetup` also carries a session token, which is dropped here.
      accepted = {
        cardHash: result.walletSetup.cardHash,
        syncedPasskeyBackupId: result.walletSetup.syncedPasskeyBackupId,
        ...(result.walletSetup.yubiKeyBackupId ? { yubiKeyBackupId: result.walletSetup.yubiKeyBackupId } : {}),
        newCardPublicKey: result.newCardPublicKey,
        ...(result.routerRegistrationUrl ? { routerRegistrationUrl: result.routerRegistrationUrl } : {}),
      };
    } catch (e) {
      this.report(e);
      return this.acceptFailure(e);
    } finally {
      this.observer = undefined;
      if (timer !== undefined) this.timers.clear(timer);
      timer = undefined;
    }

    // Persist straight away: the wallet and the card now exist on the service and in this device's keyring.
    const pubkey = bytesToBase64Url(accepted.newCardPublicKey);
    const record: CardRecord = {
      v: 1,
      id: localId("c", pubkey),
      pubkey,
      address: keccak256(accepted.newCardPublicKey),
      holderName: displayName,
      communityName: invite.display.communityName,
      typeLabel: invite.display.typeLabel,
      issuerPubkey: invite.offer.issuer_pubkey,
      hasServices: invite.hasServices,
      acceptedAt: this.iso(),
      notify: false,
      // The card's key was written to this device's keyring only, after setup uploaded the backup's keyring
      // (wallet-sdk countersign.ts generateAndPersistCardKey). See getBackupStatus.
      inBackup: false,
    };
    const wallet: WalletRecord = {
      v: 1,
      cardHash: accepted.cardHash,
      syncedPasskeyBackupId: accepted.syncedPasskeyBackupId,
      yubiKeyBackupId: accepted.yubiKeyBackupId ?? null,
      createdAt: record.acceptedAt,
    };
    try {
      await this.store.setWallet(wallet);
      const cards = await this.store.getCards();
      await this.store.setCards([...cards.filter((c) => c.id !== record.id), record]);
      const names = await this.store.getNames();
      if (!names.includes(displayName)) await this.store.setNames([...names, displayName]);
    } catch (e) {
      // The wallet exists but this device could not write its index. Reported as a storage failure, not retryable:
      // retrying would try to set up a second wallet (walletPresent() refuses that, since the keyring is there).
      this.report(e);
      return { status: "failed", retryable: false, cause: "storage" };
    }
    this.invites.delete(inviteId);

    enter("checking-with-community");
    this.statuses.set(record.id, { kind: "checking" });
    await this.emitCards();
    await this.emitBackup();
    void this.verifyCard(record).then(() => this.emitCards());
    enter("done");
    return {
      status: "ok",
      card: this.cardView(record),
      ...(invite.redirect ? { redirect: invite.redirect } : {}),
      ...(accepted.routerRegistrationUrl ? { routerRegistrationUrl: accepted.routerRegistrationUrl } : {}),
    };
  }

  /** Maps a failed accept. A passkey outcome counts only if nothing was created on this device yet. */
  private async acceptFailure(e: unknown): Promise<AcceptInviteResult> {
    const kind = classifyFailure(e);
    let created = true;
    try {
      created = await this.walletPresent();
    } catch {
      created = true;
    }
    if (!created && kind === "passkey-cancelled") return { status: "passkey-cancelled" };
    if (!created && kind === "passkey-unsupported") return { status: "passkey-unsupported" };
    if (created) {
      // Setup got past its first irreversible step. TODO(3.1, J4S): finish it with resumePendingKeyring; until then the
      // holder recovers through the synced passkey. Never retried automatically (a retry must not set up twice).
      return { status: "failed", retryable: false, cause: kind === "network" ? "network" : "service" };
    }
    if (kind === "network") return { status: "failed", retryable: true, cause: "network" };
    if (kind === "storage") return { status: "failed", retryable: true, cause: "storage" };
    if (kind === "service") return { status: "failed", retryable: true, cause: "service" };
    return { status: "failed", retryable: false, cause: "unknown" };
  }

  async setNotificationPreference(cardId: CardId, enabled: boolean): Promise<void> {
    await this.lock.withLock(WALLET_LOCK, async () => {
      const cards = await this.store.getCards();
      if (!cards.some((c) => c.id === cardId)) return;
      await this.store.setCards(cards.map((c) => (c.id === cardId ? { ...c, notify: enabled === true } : c)));
    });
  }

  // ---- Card login ---------------------------------------------------------------------------------------------------

  async openLoginRequest(link: LoginLink): Promise<OpenLoginResult> {
    const handoff = parseLoginHandoff({ url: typeof link?.url === "string" ? link.url : "", ...(link?.scanned ? { scanned: true } : {}) });
    if ("error" in handoff) return { status: "dropped", code: handoff.error };
    const chain = this.needChain("openLoginRequest");
    try {
      // Steps 10–16, with the request fetched through oblivious fetch (the default when `transport` is given).
      const validated = await fetchAndValidateLoginRequest({ handoff, verifier: chain.verifier, transport: this.transport, now: this.now() });
      if (!validated.valid) {
        return validated.code === "LOGIN_REQUEST_UNAVAILABLE" ? { status: "unavailable" } : { status: "dropped", code: validated.code };
      }
      const cards = await this.store.getCards();
      const matched = await matchLoginCredentials({ request: validated.request, heldCards: cards.map((c) => ({ pubkey: c.pubkey })), chain: chain.context });
      const byAddress = new Map(cards.map((c) => [norm(c.address), c] as const));
      const matches = new Map<CardId, string>();
      for (const m of matched) {
        const c = byAddress.get(norm(m.card));
        if (c && !matches.has(c.id)) matches.set(c.id, c.address);
      }
      const id = this.nextId("login");
      this.logins.set(id, { validated, matches, consumed: false });
      const host = parseHttpsUrl(validated.origin)?.hostname ?? "";
      if (matches.size === 0) return { status: "no-matching-card", id, siteName: host };
      const chosen = cards.filter((c) => matches.has(c.id));
      const first = chosen[0] as CardRecord;
      const purpose = displayText(validated.request.purpose, 280);
      return {
        status: "ok",
        request: {
          id,
          siteName: host,
          host,
          shares: [
            { kind: "holds-card", communityName: first.communityName },
            { kind: "card-type", typeLabel: first.typeLabel },
          ],
          cards: chosen.map((c) => ({ id: c.id, communityName: c.communityName, typeLabel: c.typeLabel })),
          defaultCardId: first.id,
          choiceRemembered: false,
          warnings: loginWarnings(validated.warnings),
          ...(purpose ? { purpose } : {}),
          expiresAt: new Date(Date.parse(validated.request.expires_at)).toISOString(),
        },
      };
    } catch (e) {
      this.report(e);
      return { status: "unavailable" };
    }
  }

  async startServiceLogin(cardId: CardId, serviceId: ServiceId): Promise<StartServiceLoginResult> {
    const r = await this.cardRecord(cardId);
    if (!r) return { status: "not-found" };
    if (!this.services.has(r.id)) {
      const listed = await this.listServices(r.id);
      if (listed.status === "could-not-load") return { status: "unavailable" };
    }
    const service = (this.services.get(r.id) ?? []).find((s) => {
      const u = parseHttpsUrl(s.origin);
      return u !== null && localId("s", u.origin) === serviceId;
    });
    if (!service) return { status: "not-found" };
    const walletAppCard = this.needAppCard("startServiceLogin");
    try {
      const { openUrl } = await startWalletInitiatedLogin({
        startUrl: service.metadata.metadata.start_url,
        store: this.pendingWalletLogins,
        walletAppCard: walletAppCard.cardPointer,
        card: r.address,
        now: this.now(),
      });
      return { status: "ok", openUrl };
    } catch (e) {
      this.report(e);
      return { status: "unavailable" };
    }
  }

  async approveLogin(requestId: LoginRequestId, options: ApproveLoginOptions): Promise<ApproveLoginResult> {
    const pending = this.logins.get(requestId);
    if (!pending || pending.consumed) return { status: "failed", retryable: false };
    if (Date.parse(pending.validated.request.expires_at) <= this.now().getTime()) {
      pending.consumed = true;
      return { status: "expired" };
    }
    if (!options || !pending.matches.has(options.cardId)) throw new TypeError("approveLogin: cardId must be one of the request's cards");
    throw new NotImplementedError(
      "approveLogin",
      "3.3",
      "a device sub-card for each held card (card_login.md step 20 signs with one of the presented card's device sub-cards; acceptance registers none) and passkey-gated signing"
    );
  }

  /**
   * Marks the request declined so it can no longer be approved. TODO(3.3): telling the site (`buildDecline`'s
   * form_post fields) needs the shell to submit a form, and this method returns nothing for it to submit; until the
   * interface carries a delivery, the site's request simply expires.
   */
  async declineLogin(requestId: LoginRequestId): Promise<void> {
    const pending = this.logins.get(requestId);
    if (pending) pending.consumed = true;
  }

  // ---- Backup and recovery ------------------------------------------------------------------------------------------

  async getBackupStatus(): Promise<BackupStatus> {
    const [wallet, cards] = await Promise.all([this.store.getWallet(), this.store.getCards()]);
    let storage: BackupStatus["storage"] = "unknown";
    try {
      storage = (await this.providers.storageDurability?.()) ?? "unknown";
    } catch {
      storage = "unknown";
    }
    // A backup restores the keyring the service holds. A card whose key was added after that keyring was uploaded is
    // not in it, so the backup cannot bring that card back: never "saved" then. Today that is every accepted card.
    // TODO(wallet-sdk): acceptOpenOfferForNewWallet / acceptOpenOfferForExistingWallet must PUT the updated keyring
    // (a `keyring-update` with expected_keyring_id) before submitOpenOfferClaim; then the accept sets `inBackup`.
    const passkeyBackup: BackupStatus["passkeyBackup"] = !wallet?.syncedPasskeyBackupId ? "none" : cards.some((c) => !c.inBackup) ? "incomplete" : "saved";
    return {
      passkeyBackup,
      keyProtection: this.providers.keyProtection,
      storage,
      // Adding either is not built yet (see addSecurityKeyBackup / addPaperBackup), so neither can be offered.
      securityKey: wallet?.yubiKeyBackupId ? "added" : "unavailable",
      paperBackup: "unavailable",
      // TODO(3.4): contacts and the S2A alert live on the wallet service; reading them needs a session (a passkey
      // prompt), so this local status shows none until a background refresh exists.
      alerts: { email: null, text: null, trustedContact: null },
    };
  }

  watchBackupStatus(listener: (status: BackupStatus) => void): Unsubscribe {
    return this.watch("backup", this.backupListeners, listener, () => this.getBackupStatus());
  }

  async addSecurityKeyBackup(): Promise<AddBackupResult> {
    throw new NotImplementedError("addSecurityKeyBackup", "3.4", "a security-key PasskeyProvider and YubiKeyProvider in adapters, and a PIN from the screen");
  }

  async addPaperBackup(): Promise<AddBackupResult> {
    throw new NotImplementedError("addPaperBackup", "3.4", "a result that can show the 12 words once (AddBackupResult carries none)");
  }

  async setAlertContact(kind: AlertContactKind, value: string | null): Promise<SetAlertContactResult> {
    if (value !== null) {
      const v = typeof value === "string" ? value.trim() : "";
      const ok =
        kind === "email"
          ? /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) && v.length <= 254
          : kind === "text"
            ? /^\+?[0-9][0-9 ()-]{5,22}$/.test(v)
            : v.length > 0 && v.length <= 254;
      if (!ok) return { status: "invalid-contact" };
    }
    throw new NotImplementedError("setAlertContact", "3.4", "a wallet-sdk call for notification_channels_change (wallet.md §7.12)");
  }

  async cancelRecovery(recoveryId: RecoveryId): Promise<CancelRecoveryResult> {
    // Only a canonical lowercase UUID can name a recovery; the SDK refuses anything else before unlocking.
    if (typeof recoveryId !== "string" || !CANONICAL_UUID.test(recoveryId)) return { status: "already-finished" };
    const wallet = await this.store.getWallet();
    if (!wallet) return { status: "already-finished" };
    try {
      // Unlocks with a fresh passkey assertion inside the SDK; the primary key signs and is wiped there.
      const outcome = await cancelRecoveryFromDevice({
        transport: this.transport,
        passkeyProvider: this.providers.passkeyProvider,
        storageProvider: this.storage,
        cardHash: wallet.cardHash,
        recoveryId,
      });
      if (outcome.ok) {
        await this.dismissRecoveryAlert(recoveryId);
        return { status: "cancelled" };
      }
      if (outcome.reason === "not_found" || outcome.reason === "not_cancellable") return { status: "already-finished" };
      // `not_allowed`: a recovery started with a security key can only be cancelled with a different backup factor.
      return { status: "failed", retryable: outcome.reason === "rejected" };
    } catch (e) {
      this.report(e);
      const kind = classifyFailure(e);
      if (kind === "passkey-cancelled") return { status: "passkey-cancelled" };
      return { status: "failed", retryable: kind === "network" };
    }
  }

  async dismissRecoveryAlert(recoveryId: RecoveryId): Promise<void> {
    if (typeof recoveryId !== "string") return;
    const ids = await this.store.getDismissedRecoveries();
    if (!ids.includes(recoveryId)) await this.store.setDismissedRecoveries([...ids, recoveryId].slice(-50));
    await this.emitBackup();
  }

  async beginRecovery(method: RecoveryMethod): Promise<BeginRecoveryResult> {
    if (method === "none") return { status: "no-backup-found" };
    if (method === "security-key") {
      throw new NotImplementedError("beginRecovery", "3.4", "a security-key PasskeyProvider and YubiKeyProvider in adapters, and a PIN from the screen");
    }
    if (method === "paper") throw new NotImplementedError("beginRecovery", "3.4", "a way to pass the 12 words in (beginRecovery takes no input)");
    if (method !== "passkey") throw new TypeError("beginRecovery: unknown method");

    return this.lock.withLock(WALLET_LOCK, async () => {
      // Recovering onto a device that already holds a wallet would write over its keyring.
      if (await this.walletPresent()) return { status: "failed", retryable: false };
      try {
        // The synced passkey's user handle carries the card hash and backup id (D19).
        const found = await findRecoveryIdsWithPasskey(this.providers.passkeyProvider);
        if (!found.ids) return { status: "no-backup-found" };
        await this.requestDurableStorage();
        const started = await initiateRecovery(
          this.transport,
          found.ids.cardHash,
          found.ids.backupId,
          { passkeyProvider: this.providers.passkeyProvider, storageProvider: this.storage },
          { kind: "webauthn", passkeyProvider: this.providers.passkeyProvider }
        );
        const readyAt = new Date(Date.parse(started.expiresAt)).toISOString();
        const record: RecoveryRecord = { v: 1, cardHash: found.ids.cardHash, backupId: found.ids.backupId, recoveryId: started.recoveryId, readyAt, method: "synced_passkey" };
        await this.store.setRecovery(record);
        this.recoveryOutcome = undefined;
        await this.emitRecovery();
        return { status: "waiting", id: started.recoveryId, readyAt };
      } catch (e) {
        this.report(e);
        const code = errorCode(e);
        if (code === "not_found") return { status: "no-backup-found" };
        const kind = classifyFailure(e);
        if (kind === "passkey-cancelled") return { status: "cancelled-by-user" };
        return { status: "failed", retryable: code === "rate_limited" || code === "backup_proof_rejected" || code === "recovering_credential_conflict" || kind === "network" };
      }
    });
  }

  private async recoveryState(): Promise<RecoveryState> {
    if (this.recoveryOutcome) return this.recoveryOutcome;
    const rec = await this.store.getRecovery();
    if (!rec) return { kind: "idle" };
    return Date.parse(rec.readyAt) > this.now().getTime() ? { kind: "waiting", id: rec.recoveryId, readyAt: rec.readyAt } : { kind: "ready", id: rec.recoveryId };
  }

  watchRecovery(listener: (state: RecoveryState) => void): Unsubscribe {
    return this.watch("recovery", this.recoveryListeners, listener, () => this.recoveryState());
  }

  async finishRecovery(): Promise<FinishRecoveryResult> {
    if (!(await this.store.getRecovery())) return { status: "no-recovery" };
    return this.lock.withLock(WALLET_LOCK, async () => {
      // Read again under the lock: another tab may have finished it.
      const rec = await this.store.getRecovery();
      if (!rec) return { status: "no-recovery" };
      // What this core cannot do is refused before anything is sent, so a key is never released only to go unused.
      const chain = this.needChain("finishRecovery");
      const walletAppCard = this.needAppCard("finishRecovery");
      let wrappedBlob: Uint8Array | undefined;
      try {
        // Never over a wallet, or the start of one (keyring, device passkey id, unfinished setup): recoverWallet would
        // write a keyring over the one this device already holds.
        if (await this.walletPresent()) return { status: "failed", retryable: false };
        const released = await releaseRecoveryKey(this.transport, rec.recoveryId);
        if (released.status === "too_early") {
          const left = Math.ceil((Date.parse(rec.readyAt) - this.now().getTime()) / 1000);
          return { status: "too-early", retryAfterSeconds: Math.max(1, released.retryAfterSeconds || left || 1) };
        }
        if (released.status === "cancelled") {
          await this.store.clearRecovery();
          this.recoveryOutcome = { kind: "cancelled", id: rec.recoveryId };
          await this.emitRecovery();
          return { status: "cancelled" };
        }
        wrappedBlob = released.wrappedBlob;
        await this.requestDurableStorage();
        // The released blob, the synced passkey's PRF output, the decryption key and the primary key are all used and
        // wiped inside recoverWallet (the blob is wiped again below, whatever happens). Only public fields of its
        // result are read.
        const recovered = await recoverWallet({
          transport: this.transport,
          storageProvider: this.storage,
          secureKeyProvider: this.providers.secureKeyProvider,
          passkeyProvider: this.providers.passkeyProvider,
          walletAppCard,
          registerSubCard: createPressSubCardRegistrar({ transport: this.transport, pressBaseUrl: this.config.pressOrigin }),
          cardVerifier: chain.verifier,
          capabilities: [...DEVICE_SUB_CARD_CAPABILITIES],
          cardHash: rec.cardHash,
          method: "synced_passkey",
          wrappedBlob,
          keyringId: released.keyringId,
          recoveryId: rec.recoveryId,
          deviceDescription: "My Cards",
        });
        const cardMigrationRecommended = recovered.cardMigrationRecommended === true;
        await this.store.setWallet({
          v: 1,
          cardHash: recovered.cardHash,
          // After a rotation every earlier backup wraps a dead key (RecoverWalletResult.backupsNeedReRegistration).
          syncedPasskeyBackupId: recovered.backupsNeedReRegistration ? null : rec.backupId,
          yubiKeyBackupId: null,
          createdAt: this.iso(),
        });
        await this.store.clearRecovery();
        this.recoveryOutcome = { kind: "recovered" };
        await this.emitRecovery();
        await this.emitBackup();
        // TODO(3.4): recoverWallet returns no card list (screen-core-map "recoverWallet returning recovered cards"), so
        // the index on this device starts empty. Worse, today a card accepted after setup has its key written only to
        // this device's local keyring (wallet-sdk countersign.ts generateAndPersistCardKey), never to the service's
        // keyring blob, so the recovered keyring may not hold it at all (getBackupStatus reports "incomplete" for that).
        // TODO(3.4): there is no local "abandon recovery" yet. Giving one up needs wallet-sdk to clear its
        // recovering-device record (kept under a key it does not export) and the service-side recovery to be cancelled.
        const cards = await this.listCards();
        await this.emitCards();
        return { status: "recovered", cards, cardMigrationRecommended };
      } catch (e) {
        if (e instanceof NotImplementedError) throw e;
        this.report(e);
        return { status: "failed", retryable: classifyFailure(e) !== "unknown" };
      } finally {
        wrappedBlob?.fill(0);
      }
    });
  }

  // ---- Support ------------------------------------------------------------------------------------------------------

  async submitBugReport(report: BugReport): Promise<BugReportResult> {
    void report;
    throw new NotImplementedError("submitBugReport", "3.4", "a first-party bug-report endpoint (not an SDK function)");
  }
}

/** Every method or branch that throws `NotImplementedError` today, for the docs and the contract-suite run. */
export const NOT_IMPLEMENTED = [
  "acceptInvite (existing wallet)",
  "acceptInvite (new wallet, unless walletServiceAcceptsNoAlertChannel: plan step D14 in the wallet service)",
  "acceptInvite (while a recovery waits on this device)",
  "listServices, getOthersCard, reviewInvite, acceptInvite, openLoginRequest, finishRecovery (without a ChainReader: needChain)",
  "acceptInvite, startServiceLogin, finishRecovery (without the wallet app card identity: needAppCard)",
  "reviewInvite (until ChainReader.offerAddresses exists)",
  "approveLogin",
  "addSecurityKeyBackup",
  "addPaperBackup",
  "setAlertContact",
  "beginRecovery (security-key, paper)",
  "submitBugReport",
] as const;
