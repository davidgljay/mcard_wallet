/**
 * `SdkCore`: the real `WalletCore`, on the published protocol SDKs (wallet-sdk, app-sdk, verifier). Step 2.4.
 *
 * Custody rules this file keeps (wallet-sdk README §Custody Invariants; screen-core-map.md I1–I4, A1–A3):
 * - It never holds a primary key, decryption key, wrapping key, passkey output or session token. Every operation that
 *   needs one calls an SDK function that derives, uses and wipes it inside its own scope (`setupWallet`, `recoverWallet`,
 *   `cancelRecoveryFromDevice`, `backUpKeyring`). Where the SDK hands a decryption key or session token to a callback
 *   of ours (`setupWallet`'s `postSetupHook`), it is passed straight into wallet-sdk calls inside that callback
 *   (`acceptOpenOfferAndCountersign`) and never stored, copied or returned. No option or callback gives app code an
 *   unlocked wallet. Results are read for their public fields only and then dropped.
 * - Persist before claim: a card is claimed only after wallet-sdk has stored the keyring holding its key on the wallet
 *   service (`acceptOpenOfferAndCountersign`), so every accepted card is in the keyring the backups restore. The wallet
 *   record and the card being added are written to this device before the card key exists (review H2), so an accept
 *   that stops after setup is resumed (`resumeAcceptInvite`), never set up twice.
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
  canonicalize,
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
  acceptOpenOfferAndCountersign,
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
  recoveryIdsFromUserHandle,
  RecoveryKeyringError,
  registrationField,
  releaseRecoveryKey,
  resolveEffectiveServices,
  reviewOpenOffer,
  setupWallet,
  startWalletInitiatedLogin,
  submitOpenOfferClaim,
  WalletCreatedClaimFailedError,
  type AcceptOpenOfferResult,
  type EffectiveService,
  type KeyringLock,
  type LoginRouterRegistration,
  type OfferChainVerificationOptions,
  type OfferLink,
  type OpenOfferClaimSubmission,
  type RecoveredCardKey,
  type RecoveryIds,
  type UnlockOptions,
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
  CompleteBackupResult,
  FinishRecoveryOptions,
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
  ResumeAcceptResult,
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
import { isNotImplementedError, NotImplementedError, SdkCoreConfigError } from "./errors";
import { LocalStore, type CardRecord, type PendingCardRecord, type RecoveryRecord, type UnconfirmedCard } from "./localStore";
import { parseHttpsUrl, systemTimers, type Timers } from "./runtime";
import { appLockName } from "./lockName";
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

/**
 * What wallet-sdk's `backUpKeyring` returns (membership_card_protocol PR 78): public data only, the sync's outcome, the
 * keyring id and the card addresses the service's keyring now holds. The unlock and the keys stay inside the call.
 */
export interface KeyringBackupResult {
  readonly outcome: "in_sync" | "adopted" | "uploaded";
  readonly keyringId: string;
  readonly cardAddresses: readonly string[];
}

/**
 * wallet-sdk's `backUpKeyring`: unlocks with this device's passkey, brings the service's keyring up to date with this
 * device's (every card key this device holds ends up in it) and wipes everything when it settles. It returns public
 * data only, so the app may pass it in.
 */
export type BackUpKeyring = (options: UnlockOptions) => Promise<KeyringBackupResult>;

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
  /**
   * wallet-sdk's `backUpKeyring` (membership_card_protocol PR 78), which brings an older card into the backup
   * (`completeBackup`). TODO(3.1): wallet-sdk 0.0.1-dev.43d8168 does not have it yet, so until the pinned version does,
   * nothing supplies this in an app build and `completeBackup` throws NotImplementedError. Once it ships, call it
   * directly instead of taking it as an option.
   */
  readonly backUpKeyring?: BackUpKeyring;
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

/** keccak256 of the canonical offer: names one offer across attempts (public). */
const offerDigest = (offer: unknown): string => keccak256(canonicalize(offer as Record<string, unknown>));

/** The stored claim is for this record's offer and key: its payload's offer is the offer, its recipient the key. */
function claimMatchesRecord(p: PendingCardRecord): boolean {
  const claim = p.claim;
  if (!claim) return false;
  const payload = claim.submission.claim_payload;
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return false;
  const { offer, recipient_pubkey: recipient } = payload as Record<string, unknown>;
  if (offer === null || typeof offer !== "object" || Array.isArray(offer)) return false;
  try {
    return recipient === claim.cardPubkey && offerDigest(offer) === offerDigest(p.offer);
  } catch {
    return false;
  }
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
  private readonly backUpKeyringFn: BackUpKeyring | undefined;
  /**
   * wallet-sdk serializes card-key generation across tabs with this (KeyringWriteOptions.lock): the app lock, under the
   * SDK's lock name mapped to one the app lock accepts (`appLockName`).
   */
  private readonly keyringLock: KeyringLock;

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
  /**
   * Recovery ids for which `finishRecovery` returned `confirm-card-loss` in this session: only for these is
   * `acceptLossOfCardsSinceBackup` passed on (the holder was asked first).
   */
  private readonly cardLossAsked = new Set<string>();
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
    this.backUpKeyringFn = options.backUpKeyring;
    this.keyringLock = (name, fn) => this.lock.withLock(appLockName(name), fn);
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

  /**
   * Wraps the platform passkey provider so a new passkey without a PRF output fails with a typed error. `onRecoveryIds`
   * hears the card hash and backup id the synced backup passkey's user handle carries (D19; public identifiers).
   */
  private prfCheckedPasskeys(onRecoveryIds?: (ids: RecoveryIds) => void): PasskeyProvider {
    const p = this.providers.passkeyProvider;
    return {
      register: async (challenge, options) => {
        const r = await p.register(challenge, options);
        if (!r.prfOutput) throw new PasskeyPrfUnavailableError();
        const ids = recoveryIdsFromUserHandle(options?.userHandle);
        if (ids) onRecoveryIds?.(ids);
        return r;
      },
      assert: (challenge, credentialId) => p.assert(challenge, credentialId),
    };
  }

  /**
   * Marks every card whose key the service's keyring holds (`cardAddresses`, from a keyring sync) as in the backup.
   * TODO(3.2): a card another device added (an address here with no card record) needs its public key and display
   * fields to be listed; the sync result carries addresses only.
   */
  private async markInBackup(cardAddresses: readonly string[]): Promise<void> {
    const held = new Set(cardAddresses.map(norm));
    const cards = await this.store.getCards();
    if (cards.some((c) => !c.inBackup && held.has(norm(c.address)))) {
      await this.store.setCards(cards.map((c) => (!c.inBackup && held.has(norm(c.address)) ? { ...c, inBackup: true } : c)));
      await this.emitBackup();
    }
  }

  /** Named accept steps for `onProgress`, with `stalled` after the slow threshold (J4S). The work never stops for it. */
  private progress(onProgress?: (progress: AcceptProgress) => void): { enter(s: AcceptStep): void; stop(): void } {
    let step: AcceptStep | undefined;
    let timer: unknown;
    const report = (s: AcceptStep, stalled: boolean): void => {
      try {
        onProgress?.({ step: s, stalled });
      } catch (e) {
        this.report(e);
      }
    };
    const stop = (): void => {
      if (timer !== undefined) this.timers.clear(timer);
      timer = undefined;
    };
    return {
      enter: (s) => {
        if (step === s) return;
        stop();
        step = s;
        report(s, false);
        if (s !== "done") timer = this.timers.set(() => report(s, true), this.slowThresholdMs);
      },
      stop,
    };
  }

  private cardView(r: CardRecord): CardView {
    const status = this.statuses.get(r.id) ?? (this.chain ? { kind: "checking" as const } : { kind: "could-not-check" as const });
    return {
      id: r.id,
      face: {
        communityName: r.communityName,
        typeLabel: r.typeLabel,
        // A recovered card has no local name yet (names are kept on this device only, SG-5).
        ...(r.holderName ? { holderName: r.holderName } : {}),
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
    const added = await this.confirmRecoveredCards();
    const unchecked = (await this.store.getCards()).filter((c) => !this.statuses.has(c.id));
    if (unchecked.length === 0) {
      if (added) await this.emitCards();
      return;
    }
    await Promise.all(unchecked.map((c) => this.verifyCard(c)));
    await this.emitCards();
  }

  // ---- Startup and cards --------------------------------------------------------------------------------------------

  async getStartupState(): Promise<StartupState> {
    const pending = await this.store.getPendingCard();
    if (pending && (await this.store.getWallet())?.cardHash === pending.cardHash) {
      // A wallet set up for an invite whose card was not added yet (H2): resumable, never "ready" with no card.
      return { wallet: "unfinished", communityName: pending.communityName, typeLabel: pending.typeLabel };
    }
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
    const all = [...new Set([...names, ...cards.map((c) => c.holderName)])].filter((n) => n !== "");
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
        // The same invite again after an accept stopped once the wallet existed: finish that accept, never a new one.
        const pending = await this.store.getPendingCard();
        if (pending && offerDigest(pending.offer) === offerDigest(invite.offer)) {
          const resumed = await this.resumeLocked(onProgress, { ...pending, holderName: displayName });
          // Finished either way (the card was added, or the offer no longer passes): this invite is spent.
          if (resumed.status === "ok" || resumed.status === "could-not-verify") this.invites.delete(inviteId);
          return resumed.status === "nothing-to-resume" ? { status: "failed", retryable: false, cause: "unknown" } : resumed;
        }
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

  private chainVerification(chain: ChainReader, addresses: { policyAddress: string; pressAddress: string }): OfferChainVerificationOptions {
    return { cardVerifier: chain.verifier, rpc: chain.context.rpc, policyAddress: addresses.policyAddress, pressAddress: addresses.pressAddress };
  }

  private loginRouter(redirect: InviteRedirect | null | undefined): LoginRouterRegistration | undefined {
    return this.env.loginRouterUrl && this.routerToken
      ? { routerOrigin: this.env.loginRouterUrl, token: this.routerToken, ...(redirect ? { next: redirect.url } : {}) }
      : undefined;
  }

  /**
   * New wallet: wallet-sdk's `acceptOpenOfferForNewWallet`, step for step (review, `setupWallet`, then in its
   * `postSetupHook` `acceptOpenOfferAndCountersign` and `submitOpenOfferClaim`), composed here for two things that
   * function does not offer: the hook's context, to record the wallet and the card being added before the card key
   * exists (H2), and `KeyringWriteOptions.lock`, our wallet lock. A failure once the account exists becomes the same
   * `WalletCreatedClaimFailedError` the SDK throws.
   */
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

    const progress = this.progress(onProgress);
    progress.enter("setting-up");
    // The claim goes to the press only after setup has finished, inside setupWallet's scope (postSetupHook).
    this.observer = (kind, method, path) => {
      if (kind === "press" && method === "POST" && path.startsWith("/api/open-offer/claim")) progress.enter("creating-card");
    };

    let created: string | undefined;
    let signed: AcceptOpenOfferResult | undefined;
    let pending: PendingCardRecord | undefined;
    let cardPublicKey: Uint8Array;
    try {
      // Phase 1 again, as acceptOpenOfferForNewWallet does: a rejected offer creates nothing.
      const review = await reviewOpenOffer(invite.offer, this.chainVerification(chain, invite.addresses));
      if (!review.approved) {
        this.invites.delete(inviteId);
        return { status: "could-not-verify" };
      }
      let backupIds: RecoveryIds | undefined;
      const setup = await setupWallet<Uint8Array>({
        passkeyProvider: this.prfCheckedPasskeys((ids) => (backupIds = ids)),
        storageProvider: this.storage,
        secureKeyProvider: this.providers.secureKeyProvider,
        transport: this.transport,
        walletAppCard,
        registerSubCard: createPressSubCardRegistrar({ transport: this.transport, pressBaseUrl: pressUrl }),
        cardVerifier: chain.verifier,
        capabilities: [...DEVICE_SUB_CARD_CAPABILITIES],
        // D14: setup collects no alert contact. Only reached when the wallet service accepts that (see the check above).
        notificationChannels: {},
        postSetupHook: async (decryptionKey, wallet) => {
          created = wallet.cardHash;
          // H2: from here the wallet exists on the service and on this device. Record it, and the card being added,
          // before the card key exists or anything else can fail (we hold the wallet lock: acceptInvite took it).
          const startedAt = this.iso();
          await this.store.setWallet({
            v: 1,
            cardHash: wallet.cardHash,
            syncedPasskeyBackupId: backupIds?.cardHash === wallet.cardHash ? backupIds.backupId : null,
            yubiKeyBackupId: null,
            createdAt: startedAt,
          });
          pending = {
            v: 1,
            cardHash: wallet.cardHash,
            offer: invite.offer as unknown as Record<string, unknown>,
            policyAddress: invite.addresses.policyAddress,
            pressAddress: invite.addresses.pressAddress,
            pressBaseUrl: pressUrl,
            holderName: displayName,
            communityName: invite.display.communityName,
            typeLabel: invite.display.typeLabel,
            hasServices: invite.hasServices,
            redirect: invite.redirect ?? null,
            claim: null,
            startedAt,
          };
          await this.store.setPendingCard(pending);
          // Persist before sign: the keyring holding the new card key is stored by the wallet service (a keyring-only
          // update with this setup's session) before the claim is signed. `decryptionKey` and the session token go
          // straight into this call and are not kept.
          signed = await acceptOpenOfferAndCountersign(review, {
            transport: this.transport,
            cardHash: wallet.cardHash,
            sessionToken: wallet.sessionToken,
            storageProvider: this.storage,
            decryptionKey,
            lock: this.keyringLock,
          });
          pending = { ...pending, claim: { submission: signed.claimSubmission as unknown as Record<string, unknown>, cardPubkey: bytesToBase64Url(signed.newCardPublicKey) } };
          await this.store.setPendingCard(pending);
          await submitOpenOfferClaim(this.transport, { baseUrl: pressUrl }, signed.claimSubmission);
          return signed.newCardPublicKey;
        },
      });
      // Only the hook's result (the card's public key) is read; the setup result's session token is dropped here.
      cardPublicKey = setup.postSetupHookResult;
    } catch (e) {
      this.report(e);
      if (created === undefined) return this.acceptFailure(e);
      // The wallet exists: a retry must resume, never set up again (the SDK's own error for this case).
      return this.claimFailure(new WalletCreatedClaimFailedError(created, e, pressUrl, signed), pending);
    } finally {
      this.observer = undefined;
      progress.stop();
    }
    this.invites.delete(inviteId);
    return this.finishCard(pending as PendingCardRecord, cardPublicKey, progress);
  }

  /**
   * The wallet was created but its card was not added. The wallet record and the pending card were written in the
   * hook, before the failure could happen (unless the failure was that write), so startup reads `unfinished` and the
   * accept resumes through `resumeAcceptInvite` (or the same invite again): the signed claim is resubmitted unchanged
   * (`resubmitClaim`) unless the card is already on chain. With no signed claim stored it cannot be resumed yet (see
   * `addPendingCard`), so the result is not retryable.
   */
  private async claimFailure(failure: WalletCreatedClaimFailedError, pending: PendingCardRecord | undefined): Promise<AcceptInviteResult> {
    // Resumable only if this device stored the signed claim for this wallet (the record, not the failure, is what a
    // resume reads).
    let canResume = false;
    try {
      const stored = pending !== undefined ? await this.store.getPendingCard() : null;
      canResume = stored !== null && stored.claim !== null && stored.cardHash === failure.cardHash && (await this.store.getWallet())?.cardHash === failure.cardHash;
    } catch {
      canResume = false;
    }
    await this.emitCards();
    await this.emitBackup();
    const kind = classifyFailure(failure.cause);
    const cause = kind === "network" ? "network" : kind === "storage" ? "storage" : kind === "unknown" ? "unknown" : "service";
    return { status: "failed", retryable: canResume, cause };
  }

  /** Writes the claimed card (its key is in the backup's keyring: persist before claim) and clears the pending record. */
  private async finishCard(p: PendingCardRecord, cardPublicKey: Uint8Array, progress: { enter(s: AcceptStep): void }): Promise<AcceptInviteResult> {
    const pubkey = bytesToBase64Url(cardPublicKey);
    const record: CardRecord = {
      v: 1,
      id: localId("c", pubkey),
      pubkey,
      address: keccak256(cardPublicKey),
      holderName: p.holderName,
      communityName: p.communityName,
      typeLabel: p.typeLabel,
      issuerPubkey: typeof p.offer.issuer_pubkey === "string" ? p.offer.issuer_pubkey : null,
      hasServices: p.hasServices,
      acceptedAt: this.iso(),
      notify: false,
      // wallet-sdk stored the keyring holding this key on the wallet service before the claim was signed.
      inBackup: true,
    };
    try {
      const cards = await this.store.getCards();
      await this.store.setCards([...cards.filter((c) => c.id !== record.id), record]);
      const names = await this.store.getNames();
      if (p.holderName && !names.includes(p.holderName)) await this.store.setNames([...names, p.holderName]);
      await this.store.clearPendingCard();
    } catch (e) {
      // The card is claimed but this device could not write its index. Not retryable: the claim must not be repeated.
      this.report(e);
      return { status: "failed", retryable: false, cause: "storage" };
    }

    progress.enter("checking-with-community");
    this.statuses.set(record.id, { kind: "checking" });
    await this.emitCards();
    await this.emitBackup();
    void this.verifyCard(record).then(() => this.emitCards());
    progress.enter("done");
    const routerRegistrationUrl = registrationField(this.loginRouter(p.redirect)).routerRegistrationUrl;
    return {
      status: "ok",
      card: this.cardView(record),
      ...(p.redirect ? { redirect: { url: p.redirect.url, host: p.redirect.host } } : {}),
      ...(routerRegistrationUrl ? { routerRegistrationUrl } : {}),
    };
  }

  async resumeAcceptInvite(onProgress?: (progress: AcceptProgress) => void): Promise<ResumeAcceptResult> {
    return this.lock.withLock(WALLET_LOCK, () => this.resumeLocked(onProgress));
  }

  /**
   * Finishes the pending accept. Call under the wallet lock.
   *
   * A claim is not idempotent at the press, so a stored claim is resubmitted only when the card is not on chain yet (an
   * earlier submission may have been taken with its answer lost). If the press refuses it, the offer is reviewed again:
   * one that no longer passes (ended, revoked) clears the pending record (`could-not-verify`): the wallet stays, with no
   * card. The chain must have said there is no card for that: an unreadable chain leaves the record for a later retry.
   */
  private async resumeLocked(onProgress?: (progress: AcceptProgress) => void, given?: PendingCardRecord): Promise<ResumeAcceptResult> {
    const p = given ?? (await this.store.getPendingCard());
    if (!p) return { status: "nothing-to-resume" };
    const wallet = await this.store.getWallet();
    if (!wallet || wallet.cardHash !== p.cardHash) return { status: "failed", retryable: false, cause: "unknown" };
    const progress = this.progress(onProgress);
    progress.enter("creating-card");
    try {
      if (!p.claim) {
        // Throws NotImplementedError: adding the card needs the wallet unlocked (see addPendingCard).
        this.addPendingCard(p);
      }
      const claim = p.claim as NonNullable<PendingCardRecord["claim"]>;
      const cardPublicKey = base64UrlToBytes(claim.cardPubkey);
      // A card already in the index was claimed; only the pending record was left behind.
      if ((await this.store.getCards()).some((c) => c.pubkey === claim.cardPubkey)) return await this.finishCard(p, cardPublicKey, progress);
      // The stored claim must be the one for this offer and this key (L2): never send a claim the record does not name.
      if (!claimMatchesRecord(p)) return { status: "failed", retryable: false, cause: "unknown" };
      const issued = await this.cardOnChain(keccak256(cardPublicKey));
      if (issued === true) return await this.finishCard(p, cardPublicKey, progress);
      try {
        // The identical signed claim (same key, same signature), through the SDK's own retry.
        const failed = new WalletCreatedClaimFailedError(p.cardHash, null, p.pressBaseUrl, {
          claimSubmission: claim.submission as unknown as OpenOfferClaimSubmission,
          newCardPublicKey: cardPublicKey,
        });
        await failed.resubmitClaim(this.transport);
      } catch (e) {
        // Refused (not unreachable), and the chain says there is no card: if the offer no longer passes, nothing is left
        // to finish. The wallet stays, with no card.
        if (classifyFailure(e) !== "network" && issued === false && (await this.offerStillPasses(p)) === false) {
          this.report(e);
          await this.store.clearPendingCard();
          await this.emitCards();
          return { status: "could-not-verify" };
        }
        throw e;
      }
      return await this.finishCard(p, cardPublicKey, progress);
    } catch (e) {
      if (isNotImplementedError(e)) throw e;
      this.report(e);
      const kind = classifyFailure(e);
      if (kind === "passkey-cancelled") return { status: "passkey-cancelled" };
      // The pending record is unchanged, so resuming again is always safe (the chain is checked before any resubmit). A
      // press refusal reads as `unknown` (submitOpenOfferClaim throws a plain Error for any non-2xx).
      const cause = kind === "network" || kind === "storage" || kind === "service" ? kind : "unknown";
      return { status: "failed", retryable: true, cause };
    } finally {
      progress.stop();
    }
  }

  /** Whether the card at `address` is registered on chain: true / false, or null when the chain could not be read. */
  private async cardOnChain(address: string): Promise<boolean | null> {
    const chain = this.chain;
    if (!chain) return null;
    try {
      const entry = await chain.context.rpc.getCardEntry(address);
      return entry?.exists === true;
    } catch (e) {
      this.report(e);
      return null;
    }
  }

  /** The pending offer reviewed again: false if it ended or no longer passes review, null if that could not be checked. */
  private async offerStillPasses(p: PendingCardRecord): Promise<boolean | null> {
    const chain = this.chain;
    if (!chain) return null;
    const offer = p.offer as unknown as SignedOpenCardOffer;
    try {
      if (offer.expires_at !== null) {
        const end = Date.parse(offer.expires_at);
        if (Number.isNaN(end) || end <= this.now().getTime()) return false;
      }
      return (await reviewOpenOffer(offer, this.chainVerification(chain, p))).approved;
    } catch (e) {
      this.report(e);
      return null;
    }
  }

  /**
   * No claim was signed (the wallet service did not confirm the keyring with the card key). Adding the card needs the
   * wallet unlocked inside wallet-sdk, and no scoped existing-wallet accept is exported yet. TODO(3.1): resume with it
   * (it reuses the key staged for this offer), clearing the pending record if the offer no longer passes review.
   */
  private addPendingCard(p: PendingCardRecord): never {
    void p;
    throw new NotImplementedError("resumeAcceptInvite", "3.1", "a scoped existing-wallet accept in wallet-sdk (to add the card when no claim was signed)");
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
    // A backup restores the backup's keyring merged with the account's current one (recoverWallet). A card accepted by
    // this version is in the current keyring before it is claimed, so it is in the backup. A card accepted by an earlier
    // version may have its key on this device only: "incomplete" until completeBackup's sync confirms it.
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

  async completeBackup(): Promise<CompleteBackupResult> {
    return this.lock.withLock(WALLET_LOCK, async () => {
      const wallet = await this.store.getWallet();
      if (!wallet) return { status: "failed", retryable: false };
      if ((await this.store.getCards()).every((c) => c.inBackup)) return { status: "saved" };
      const backUpKeyring = this.backUpKeyringFn;
      if (!backUpKeyring) {
        // TODO(3.1): once the pinned wallet-sdk has backUpKeyring (membership_card_protocol PR 78), call it here:
        // backUpKeyring({ transport, passkeyProvider, storageProvider, cardHash }), then mark result.cardAddresses.
        throw new NotImplementedError("completeBackup", "3.1", "wallet-sdk backUpKeyring (membership_card_protocol PR 78)");
      }
      try {
        // wallet-sdk unlocks (a passkey prompt) and reconciles the keyrings inside its own scope: the keys of older
        // cards are uploaded. Only the public result is read: every card the service's keyring now holds is marked.
        const result = await backUpKeyring({
          transport: this.transport,
          passkeyProvider: this.providers.passkeyProvider,
          storageProvider: this.storage,
          cardHash: wallet.cardHash,
        });
        await this.markInBackup(Array.isArray(result?.cardAddresses) ? result.cardAddresses.filter((a): a is string => typeof a === "string") : []);
      } catch (e) {
        if (isNotImplementedError(e)) throw e;
        this.report(e);
        const kind = classifyFailure(e);
        if (kind === "passkey-cancelled") return { status: "passkey-cancelled" };
        return { status: "failed", retryable: kind !== "unknown" };
      }
      // A card whose key this device no longer has cannot be added from here.
      return (await this.store.getCards()).every((c) => c.inBackup) ? { status: "saved" } : { status: "failed", retryable: false };
    });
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

  async finishRecovery(options?: FinishRecoveryOptions): Promise<FinishRecoveryResult> {
    if (!(await this.store.getRecovery())) return { status: "no-recovery" };
    return this.lock.withLock(WALLET_LOCK, async () => {
      // Read again under the lock: another tab may have finished it.
      const rec = await this.store.getRecovery();
      if (!rec) return { status: "no-recovery" };
      // Honoured only once this recovery returned `confirm-card-loss` here: the holder was asked before agreeing.
      const acceptLossOfCardsSinceBackup = options?.acceptLossOfCardsSinceBackup === true && this.cardLossAsked.has(rec.recoveryId);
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
          // Only after the holder agreed, following a `confirm-card-loss` result (RecoveryKeyringError below).
          ...(acceptLossOfCardsSinceBackup ? { acceptLossOfCardsSinceBackup: true } : {}),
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
        // The card index from the recovered keyring's card keys (the backup's, merged with the account's current
        // keyring): each is in the keyring the service now holds.
        const { cards: recoveredCards, unconfirmed } = await this.recoveredCards(recovered.cardKeys, chain);
        await this.store.setCards(recoveredCards);
        await this.store.setUnconfirmedCards(unconfirmed);
        await this.store.clearRecovery();
        this.cardLossAsked.delete(rec.recoveryId);
        this.recoveryOutcome = { kind: "recovered" };
        await this.emitRecovery();
        await this.emitBackup();
        // TODO(3.4): there is no local "abandon recovery" yet. Giving one up needs wallet-sdk to clear its
        // recovering-device record (kept under a key it does not export) and the service-side recovery to be cancelled.
        const cards = await this.listCards();
        await this.emitCards();
        void this.verifyAll().catch((e) => this.report(e));
        const cardsSinceBackup = recovered.currentKeyring === "merged" ? "restored" : recovered.currentKeyring === "same" ? "none" : "lost";
        return { status: "recovered", cards, cardMigrationRecommended, cardsSinceBackup };
      } catch (e) {
        if (e instanceof NotImplementedError) throw e;
        if (e instanceof RecoveryKeyringError || (e as { name?: unknown } | null)?.name === "RecoveryKeyringError") {
          // Thrown before anything was staged, sent or rotated: the recovery stays released and can run again.
          const k = e as RecoveryKeyringError;
          // The current keyring is intact but does not open with this backup's key: recovering now loses the cards
          // added since the backup. The holder decides (finishRecovery with acceptLossOfCardsSinceBackup).
          if (k.code === "current_keyring_unreadable") {
            this.cardLossAsked.add(rec.recoveryId);
            return { status: "confirm-card-loss" };
          }
          this.report(e);
          return { status: "failed", retryable: k.retryable === true };
        }
        this.report(e);
        return { status: "failed", retryable: classifyFailure(e) !== "unknown" };
      } finally {
        wrappedBlob?.fill(0);
      }
    });
  }

  /**
   * Card records for the recovered card keys that are cards: a keyring also holds keys that never became one (a key
   * staged for an offer that was never claimed), so a key is listed only once the chain has a card for its address.
   * Keys whose chain entry could not be read go to `unconfirmed` (public keys and addresses only) and are checked
   * again by `verifyAll`. Display fields are read from each card's chain entry where that works.
   * TODO(3.2): the holder name (local only, SG-5) and the issuer are not recoverable yet, and "Holder since" shows the
   * recovery time. A record this device already had for the same card is kept (with its name).
   * TODO(L4): there is no path to rebuild the index from the keyring later (reading it needs the wallet unlocked inside
   * wallet-sdk); a key the chain says is no card is dropped from the index, never from the keyring.
   */
  private async recoveredCards(keys: readonly RecoveredCardKey[], chain: ChainReader): Promise<{ cards: CardRecord[]; unconfirmed: UnconfirmedCard[] }> {
    const existing = new Map((await this.store.getCards()).map((c) => [c.id, c] as const));
    const cards: CardRecord[] = [];
    const unconfirmed: UnconfirmedCard[] = [];
    for (const k of keys) {
      const address = keccak256(k.publicKey);
      if (norm(address) !== norm(k.cardAddress)) continue; // the SDK checked this; a mismatch is never listed
      const pubkey = bytesToBase64Url(k.publicKey);
      const had = existing.get(localId("c", pubkey));
      if (had) {
        cards.push({ ...had, inBackup: true });
        continue;
      }
      const issued = await this.cardOnChain(address);
      if (issued === false) continue; // a key with no card (for example one staged for an offer never claimed)
      if (issued === null) {
        unconfirmed.push({ pubkey, address });
        continue;
      }
      cards.push(await this.recoveredRecord(pubkey, address, chain));
    }
    return { cards, unconfirmed };
  }

  /** A new card record for a recovered card key the chain has a card for. Display fields best effort. */
  private async recoveredRecord(pubkey: string, address: string, chain: ChainReader): Promise<CardRecord> {
    let display = { communityName: "", typeLabel: "" };
    let hasServices = false;
    try {
      const face = await readCard(pubkey, chain.context);
      if (face) {
        display = cardDisplay(face.policy, face.fields);
        hasServices = (await effectivePreferredServices(face.fields, chain.context)).length > 0;
      }
    } catch {
      // best effort: the card is listed either way, and its status check reads the chain again
    }
    return { v: 1, id: localId("c", pubkey), pubkey, address, holderName: "", ...display, issuerPubkey: null, hasServices, acceptedAt: this.iso(), notify: false, inBackup: true };
  }

  /**
   * Checks the recovered keys whose chain entry could not be read at recovery again: a card is added to the index, a
   * key with no card is dropped, one still unreadable stays. True if the index changed.
   */
  private async confirmRecoveredCards(): Promise<boolean> {
    const chain = this.chain;
    if (!chain || (await this.store.getUnconfirmedCards()).length === 0) return false;
    return this.lock.withLock(WALLET_LOCK, async () => {
      const waiting = await this.store.getUnconfirmedCards();
      const keep: UnconfirmedCard[] = [];
      const add: CardRecord[] = [];
      for (const u of waiting) {
        if (norm(keccak256(base64UrlToBytes(u.pubkey))) !== norm(u.address)) continue;
        const issued = await this.cardOnChain(u.address);
        if (issued === null) keep.push(u);
        else if (issued) add.push(await this.recoveredRecord(u.pubkey, u.address, chain));
      }
      if (add.length > 0) {
        const cards = await this.store.getCards();
        const have = new Set(cards.map((c) => c.id));
        await this.store.setCards([...cards, ...add.filter((c) => !have.has(c.id))]);
      }
      if (keep.length !== waiting.length) await this.store.setUnconfirmedCards(keep);
      return add.length > 0;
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
  "completeBackup (until wallet-sdk ships backUpKeyring, membership_card_protocol PR 78, unless SdkCoreOptions.backUpKeyring is given)",
  "resumeAcceptInvite when no claim was signed (needs a scoped existing-wallet accept in wallet-sdk)",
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
