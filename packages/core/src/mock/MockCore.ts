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
  CardView,
  CompleteBackupResult,
  FinishRecoveryOptions,
  FinishRecoveryResult,
  InviteId,
  InviteReviewResult,
  InviteView,
  LoginCardChoice,
  LoginLink,
  LoginRequestId,
  LoginRequestView,
  LoginShareItem,
  LoginWarning,
  NameView,
  OpenLoginResult,
  OthersCardView,
  RecoveryAlertView,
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
import { systemClock, type MockClock } from "./clock";
import {
  buildCardsInEveryStatus,
  buildEarlyAdopterCard,
  buildHistoryFor,
  buildInviteFixture,
  buildOthersCard,
  buildStackCards,
  buildTrustChain,
  fakeAddress,
  HOLDER_NAME,
  INVITE_MESSAGE,
  LOGIN_SITE,
  NO_MATCH_SITE,
  REDIRECT,
  ROUTER_REGISTRATION_URL,
  START_TIMES,
  type FixtureCardRecord,
} from "./fixtures";

const { HOUR, DAY } = START_TIMES;

export type MockScenario = "new-person" | "has-cards" | "early-adopter" | "recovery-waiting" | "recovery-alert" | "all-statuses";

export const MOCK_SCENARIOS: readonly MockScenario[] = ["new-person", "has-cards", "early-adopter", "recovery-waiting", "recovery-alert", "all-statuses"];

export const isMockScenario = (value: unknown): value is MockScenario => typeof value === "string" && (MOCK_SCENARIOS as readonly string[]).includes(value);

export const MOCK_INVITE_CASES = [
  "ok",
  "ok-existing",
  "ok-no-services",
  "ok-redirect",
  "could-not-verify",
  "expired",
  "full",
  "unavailable",
  "slow",
  "passkey-cancelled",
  "passkey-unsupported",
] as const;
export type MockInviteCase = (typeof MOCK_INVITE_CASES)[number];

export const MOCK_LOGIN_CASES = ["ok", "ok-two-cards", "ok-name", "ok-warning", "no-match", "dropped", "unavailable", "expired-on-approve", "passkey-cancelled"] as const;
export type MockLoginCase = (typeof MOCK_LOGIN_CASES)[number];

/** Toggles that make one method fail in a designed way. Change them later with `setFailures`. */
export interface MockFailures {
  services?: "could-not-load";
  reviewInvite?: "unavailable";
  /**
   * `unfinished`: a new-wallet accept stops after the wallet is set up (startup reads `unfinished` until
   * `resumeAcceptInvite` finishes it).
   */
  acceptInvite?: "network" | "storage" | "service" | "unknown" | "unfinished";
  openLoginRequest?: "unavailable";
  approveLogin?: "failed";
  startServiceLogin?: "unavailable";
  setName?: "failed";
  backup?: "cancelled" | "not-accepted" | "failed";
  setAlertContact?: "failed";
  cancelRecovery?: "passkey-cancelled" | "failed";
  beginRecovery?: "no-backup-found" | "cancelled-by-user" | "failed";
  /** `confirm-card-loss`: the backup cannot read the cards added since it was made, until the holder agrees. */
  finishRecovery?: "failed" | "confirm-card-loss";
  bugReport?: "failed";
}

export interface MockCoreOptions {
  scenario?: MockScenario;
  /** Pause before each call resolves, on the injected clock. Default 300. Tests pass 0 (no timer is used at 0). */
  latencyMs?: number;
  clock?: MockClock;
  failures?: MockFailures;
  /** How long a new card shows "Checking…" before it turns Verified. Default 1500. */
  verifyDelayMs?: number;
  /** `mock://invite/slow`: how long creating the card runs before `stalled` turns true. Default 6000. */
  slowThresholdMs?: number;
  /** `mock://invite/slow`: how long creating the card takes in all. Default 12000. */
  slowFinishMs?: number;
}

interface InviteRecord {
  readonly case: MockInviteCase;
  readonly view: InviteView;
  acceptedCard?: CardView;
}

interface LoginRecord {
  readonly case: MockLoginCase;
  readonly cardIds: readonly CardId[];
  readonly nameAsked: boolean;
  declined: boolean;
}

const RECOVERY_WAIT_MS = 72 * HOUR;

/** `mock://<kind>/<case>[?…]` to `<case>`, or undefined. */
function parseMockLink(link: string, kind: "invite" | "login"): string | undefined {
  const m = /^mock:\/\/(invite|login)\/([a-z0-9-]+)(?:[/?#].*)?$/.exec(link.trim());
  return m && m[1] === kind ? m[2] : undefined;
}

function maskContact(kind: AlertContactKind, value: string): string {
  const v = value.trim();
  if (kind === "email") {
    const at = v.indexOf("@");
    return `${v.slice(0, 1)}***${v.slice(at)}`;
  }
  if (kind === "text") return `*** *** ${v.replace(/\D/g, "").slice(-4)}`;
  return `${v.slice(0, 1)}***`;
}

function validContact(kind: AlertContactKind, value: string): boolean {
  const v = value.trim();
  if (kind === "email") return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v);
  if (kind === "text") {
    const digits = v.replace(/[\s()+-]/g, "");
    return /^\d{7,15}$/.test(digits);
  }
  return v.length > 0 && v.length <= 120;
}

function withoutAlert(backup: BackupStatus): BackupStatus {
  const next = { ...backup };
  delete (next as { recoveryInProgress?: RecoveryAlertView }).recoveryInProgress;
  return next;
}

const validName = (name: string): boolean => {
  const n = name.trim();
  return n.length > 0 && n.length <= 60;
};

/**
 * Fake `WalletCore` for previews, the UX harness and tests. Holds everything in memory.
 * Outcomes are chosen by link (`mock://invite/<case>`, `mock://login/<case>`), the scenario, and the `failures` toggles.
 * It holds no key material of any kind.
 */
export class MockCore implements WalletCore {
  readonly kind = "mock" as const;

  private readonly scenario: MockScenario;
  private readonly latencyMs: number;
  private readonly clock: MockClock;
  private failures: MockFailures;
  private readonly verifyDelayMs: number;
  private readonly slowThresholdMs: number;
  private readonly slowFinishMs: number;

  private cards: readonly CardView[];
  private readonly services = new Map<CardId, readonly ServiceView[]>();
  private readonly expiry = new Map<CardId, string | null>();
  private readonly settled = new Map<CardId, CardView["status"]>();
  private readonly grantedAt = new Map<CardId, number>();
  private extraNames: string[] = [];
  private backup: BackupStatus;
  private recovery: RecoveryState;
  private recoveryCancel: (() => void) | undefined;
  private recoveryReadyAt: string | undefined;

  private readonly invites = new Map<InviteId, InviteRecord>();
  private readonly logins = new Map<LoginRequestId, LoginRecord>();
  private readonly rememberedCard = new Map<string, CardId>();
  private readonly notifications = new Map<CardId, boolean>();
  private counter = 0;
  /** A new-wallet accept that stopped after setup (`failures.acceptInvite: "unfinished"`). */
  private unfinished: { readonly record: InviteRecord; readonly displayName: string } | undefined;

  private readonly cardListeners = new Set<(cards: readonly CardView[]) => void>();
  private readonly backupListeners = new Set<(status: BackupStatus) => void>();
  private readonly recoveryListeners = new Set<(state: RecoveryState) => void>();
  private readonly timers = new Set<() => void>();

  constructor(options: MockCoreOptions = {}) {
    this.scenario = options.scenario ?? "has-cards";
    this.latencyMs = options.latencyMs ?? 300;
    this.clock = options.clock ?? systemClock;
    this.failures = { ...options.failures };
    this.verifyDelayMs = options.verifyDelayMs ?? 1500;
    this.slowThresholdMs = options.slowThresholdMs ?? 6000;
    this.slowFinishMs = options.slowFinishMs ?? 12000;

    const now = this.clock.now();
    this.cards = [];
    this.loadRecords(this.scenarioRecords(now));
    this.backup = this.initialBackup(now);
    this.recovery = { kind: "idle" };
    if (this.scenario === "recovery-waiting") {
      this.recovery = { kind: "waiting", id: "recovery-own-1", readyAt: new Date(now + RECOVERY_WAIT_MS).toISOString() };
      this.recoveryReadyAt = this.recovery.readyAt;
      this.armRecoveryTimer();
    }
  }

  // ---- Test and preview controls (not part of WalletCore) ----

  /** Replace the failure toggles. */
  setFailures(failures: MockFailures): void {
    this.failures = { ...failures };
  }

  /** Cancels every pending timer and drops every listener. */
  dispose(): void {
    for (const cancel of this.timers) cancel();
    this.timers.clear();
    this.cardListeners.clear();
    this.backupListeners.clear();
    this.recoveryListeners.clear();
  }

  // ---- Startup and cards ----

  async getStartupState(): Promise<StartupState> {
    await this.pause();
    this.syncRecovery();
    return this.startupNow();
  }

  async listCards(): Promise<readonly CardView[]> {
    await this.pause();
    return this.cards;
  }

  watchCards(listener: (cards: readonly CardView[]) => void): Unsubscribe {
    return this.subscribe(this.cardListeners, listener, () => this.cards);
  }

  async getCard(cardId: CardId): Promise<CardView | undefined> {
    await this.pause();
    return this.cards.find((c) => c.id === cardId);
  }

  async listServices(cardId: CardId): Promise<ServicesResult> {
    await this.pause();
    if (this.failures.services) return { status: this.failures.services };
    if (!this.cards.some((c) => c.id === cardId)) return { status: "not-found" };
    const list = this.services.get(cardId) ?? [];
    return list.length > 0 ? { status: "ok", services: list } : { status: "none" };
  }

  async getCardInfo(cardId: CardId): Promise<CardInfoView | undefined> {
    await this.pause();
    const card = this.cards.find((c) => c.id === cardId);
    if (!card) return undefined;
    const now = this.clock.now();
    return {
      card,
      trust: buildTrustChain(card.face, card.status, now, this.grantedAt.get(card.id)),
      history: buildHistoryFor(card, now),
      holderName: card.face.holderName ?? HOLDER_NAME,
      expiresAt: this.expiry.get(card.id) ?? null,
    };
  }

  async recheckCard(cardId: CardId): Promise<void> {
    await this.pause();
    const card = this.cards.find((c) => c.id === cardId);
    if (!card) return;
    const before = this.settled.get(cardId) ?? card.status;
    this.updateCard(cardId, { kind: "checking" });
    this.later(this.verifyDelayMs, () => {
      const at = new Date(this.clock.now()).toISOString();
      // Online again, a card that could not be checked comes back Verified. Limited and Ended stay as they were.
      const settledNow: CardView["status"] = before.kind === "verified" || before.kind === "could-not-check" ? { kind: "verified", checkedAt: at } : before.kind === "limited" ? { kind: "limited", checkedAt: at } : before;
      this.updateCard(cardId, settledNow);
    });
  }

  async getOthersCard(ref: CardRef): Promise<OthersCardView | undefined> {
    await this.pause();
    return buildOthersCard(ref, this.clock.now());
  }

  // ---- Names ----

  async listNames(): Promise<readonly NameView[]> {
    await this.pause();
    return this.namesNow();
  }

  async addName(name: string): Promise<SetNameResult> {
    await this.pause();
    if (!validName(name)) return { status: "invalid-name" };
    if (this.failures.setName) return { status: "failed" };
    const n = name.trim();
    if (!this.namesNow().some((x) => x.name === n)) this.extraNames = [...this.extraNames, n];
    return { status: "ok" };
  }

  async setCardName(cardId: CardId, name: string): Promise<SetNameResult> {
    await this.pause();
    if (!validName(name)) return { status: "invalid-name" };
    if (this.failures.setName) return { status: "failed" };
    const card = this.cards.find((c) => c.id === cardId);
    if (!card) return { status: "failed" };
    this.setCards(this.cards.map((c) => (c.id === cardId ? { ...c, face: { ...c.face, holderName: name.trim() } } : c)));
    return { status: "ok" };
  }

  // ---- Join flow ----

  async reviewInvite(link: string): Promise<InviteReviewResult> {
    await this.pause();
    if (this.failures.reviewInvite) return { status: this.failures.reviewInvite };
    const now = this.clock.now();
    const caseName = parseMockLink(link, "invite");
    const c = (MOCK_INVITE_CASES as readonly string[]).includes(caseName ?? "") ? (caseName as MockInviteCase) : undefined;
    if (!c) return { status: "could-not-verify" };
    switch (c) {
      case "could-not-verify":
        return { status: "could-not-verify" };
      case "expired":
        return { status: "expired", endedAt: new Date(now - 2 * DAY).toISOString() };
      case "full":
        return { status: "full" };
      case "unavailable":
        return { status: "unavailable" };
      default:
        break;
    }
    const existing = c === "ok-existing";
    const fixture = buildInviteFixture(existing ? "riverside-borrower" : "maple-member");
    const services = c === "ok-no-services" ? [] : fixture.services;
    const id: InviteId = `invite-${++this.counter}`;
    const view: InviteView = {
      id,
      face: fixture.face,
      services,
      ...(existing ? {} : { slotsLeft: 12, slotsTotal: 25, expiresAt: new Date(now + 14 * DAY).toISOString(), displayMessage: INVITE_MESSAGE }),
      ...(c === "ok-redirect" ? { redirect: { url: REDIRECT.url, host: REDIRECT.host } } : {}),
      verifiedBy: fixture.verifiedBy,
      walletMode: existing ? "existing" : "new",
    };
    this.invites.set(id, { case: c, view });
    return { status: "ok", invite: view };
  }

  async acceptInvite(inviteId: InviteId, options: AcceptInviteOptions, onProgress?: (progress: AcceptProgress) => void): Promise<AcceptInviteResult> {
    const record = this.invites.get(inviteId);
    if (!record) throw new Error(`MockCore: unknown invite id "${inviteId}" (reviewInvite must return ok first)`);
    const displayName = options.displayName.trim();
    if (!displayName) throw new Error("MockCore: acceptInvite needs a displayName");
    await this.pause();

    if (record.case === "passkey-cancelled") return { status: "passkey-cancelled" };
    if (record.case === "passkey-unsupported") return { status: "passkey-unsupported" };
    // A second accept of the same invite returns the card the first one made.
    if (record.acceptedCard) return { status: "ok", card: record.acceptedCard, ...this.acceptExtras(record) };
    // The same invite again while its accept is unfinished finishes that accept (as SdkCore does), never a new setup.
    if (this.unfinished?.record === record) {
      this.unfinished = { record, displayName };
      const resumed = await this.resumeAcceptInvite(onProgress);
      return resumed.status === "nothing-to-resume" ? { status: "failed", retryable: false, cause: "unknown" } : resumed;
    }

    const emit = (step: AcceptStep, stalled = false): void => onProgress?.({ step, stalled });

    if (record.view.walletMode === "new") {
      emit("setting-up");
      await this.pause();
    }

    emit("creating-card");
    if (record.case === "slow") {
      await this.sleep(this.slowThresholdMs);
      emit("creating-card", true);
      await this.sleep(Math.max(0, this.slowFinishMs - this.slowThresholdMs));
    } else {
      await this.pause();
    }

    if (this.failures.acceptInvite === "unfinished" && record.view.walletMode === "new") {
      // The wallet now exists; the card was not added. A retry resumes, never sets up again.
      this.unfinished = { record, displayName };
      this.setBackup({ ...this.backup, passkeyBackup: "saved" });
      return { status: "failed", retryable: true, cause: "service" };
    }
    if (this.failures.acceptInvite && this.failures.acceptInvite !== "unfinished") {
      const cause = this.failures.acceptInvite;
      return { status: "failed", retryable: cause !== "storage", cause };
    }
    const card = this.addAcceptedCard(record, displayName);

    emit("checking-with-community");
    await this.pause();
    emit("done");

    return { status: "ok", card, ...this.acceptExtras(record) };
  }

  async resumeAcceptInvite(onProgress?: (progress: AcceptProgress) => void): Promise<ResumeAcceptResult> {
    await this.pause();
    const u = this.unfinished;
    if (!u) return { status: "nothing-to-resume" };
    onProgress?.({ step: "creating-card", stalled: false });
    this.unfinished = undefined;
    const card = this.addAcceptedCard(u.record, u.displayName);
    onProgress?.({ step: "checking-with-community", stalled: false });
    onProgress?.({ step: "done", stalled: false });
    return { status: "ok", card, ...this.acceptExtras(u.record) };
  }

  private addAcceptedCard(record: InviteRecord, displayName: string): CardView {
    const now = this.clock.now();
    const id = fakeAddress(`accepted:${++this.counter}:${record.case}`);
    const card: CardView = {
      id,
      face: { ...record.view.face, holderName: displayName },
      status: { kind: "checking" },
      hasServices: record.view.services.length > 0,
    };
    this.services.set(id, record.view.services);
    this.expiry.set(id, null);
    this.grantedAt.set(id, now);
    this.settled.set(id, { kind: "verified", checkedAt: "" });
    record.acceptedCard = card;
    this.setCards([...this.cards, card]);
    if (this.backup.passkeyBackup === "none") this.setBackup({ ...this.backup, passkeyBackup: "saved" });
    this.later(this.verifyDelayMs, () => this.updateCard(id, { kind: "verified", checkedAt: new Date(this.clock.now()).toISOString() }));
    return card;
  }

  // D13: J5N is no longer in the join flow. This stays on the interface (stores the choice) but nothing in the join sequence calls it or depends on it.
  async setNotificationPreference(cardId: CardId, enabled: boolean): Promise<void> {
    await this.pause();
    this.notifications.set(cardId, enabled);
  }

  // ---- Card login ----

  async openLoginRequest(link: LoginLink): Promise<OpenLoginResult> {
    await this.pause();
    if (this.failures.openLoginRequest) return { status: this.failures.openLoginRequest };
    const caseName = parseMockLink(link.url, "login");
    const c = (MOCK_LOGIN_CASES as readonly string[]).includes(caseName ?? "") ? (caseName as MockLoginCase) : undefined;
    // D15: `dropped` is still returned as is; `ui` shows a short "invalid login request" notice for it.
    if (!c || c === "dropped") return { status: "dropped", code: "LOGIN_REQUEST_MALFORMED" };
    if (c === "unavailable") return { status: "unavailable" };

    const id: LoginRequestId = `login-${++this.counter}`;
    if (c === "no-match") {
      this.logins.set(id, { case: c, cardIds: [], nameAsked: false, declined: false });
      return { status: "no-matching-card", id, siteName: NO_MATCH_SITE.siteName, ownerName: NO_MATCH_SITE.ownerName };
    }

    // Cards from the required community; failing that, whatever the holder has, so every scenario with cards reaches L1.
    const matching = this.cards.filter((c2) => c2.face.communityName === LOGIN_SITE.requiredCommunity);
    const pool = matching.length > 0 ? matching : this.cards;
    const chosen = c === "ok-two-cards" ? pool.slice(0, 2) : pool.slice(0, 1);
    if (chosen.length === 0) {
      this.logins.set(id, { case: c, cardIds: [], nameAsked: false, declined: false });
      return { status: "no-matching-card", id, siteName: LOGIN_SITE.siteName, ownerName: LOGIN_SITE.ownerName };
    }
    const choices: LoginCardChoice[] = chosen.map((card) => ({ id: card.id, communityName: card.face.communityName, typeLabel: card.face.typeLabel }));
    const remembered = this.rememberedCard.get(LOGIN_SITE.host);
    const rememberedHere = remembered !== undefined && choices.some((x) => x.id === remembered);
    const defaultCardId = rememberedHere ? remembered : (choices[0]?.id as CardId);
    const first = chosen.find((x) => x.id === defaultCardId) ?? (chosen[0] as CardView);
    const shares: LoginShareItem[] = [
      { kind: "holds-card", communityName: first.face.communityName },
      { kind: "card-type", typeLabel: first.face.typeLabel },
      ...(c === "ok-name" ? [{ kind: "name" as const, current: first.face.holderName ?? HOLDER_NAME }] : []),
    ];
    const warnings: LoginWarning[] = c === "ok-warning" ? ["service-has-concerns"] : [];
    const request: LoginRequestView = {
      id,
      siteName: LOGIN_SITE.siteName,
      ownerName: LOGIN_SITE.ownerName,
      host: LOGIN_SITE.host,
      shares,
      cards: choices,
      defaultCardId,
      choiceRemembered: rememberedHere,
      warnings,
      purpose: "To show your shifts and let you sign up for more.",
      expiresAt: new Date(this.clock.now() + 5 * 60_000).toISOString(),
    };
    this.logins.set(id, { case: c, cardIds: choices.map((x) => x.id), nameAsked: c === "ok-name", declined: false });
    return { status: "ok", request };
  }

  async startServiceLogin(cardId: CardId, serviceId: ServiceId): Promise<StartServiceLoginResult> {
    await this.pause();
    if (this.failures.startServiceLogin) return { status: this.failures.startServiceLogin };
    const found = this.services.get(cardId)?.some((s) => s.id === serviceId) ?? false;
    return found ? { status: "ok", openUrl: LOGIN_SITE.startUrl } : { status: "not-found" };
  }

  async approveLogin(requestId: LoginRequestId, options: ApproveLoginOptions): Promise<ApproveLoginResult> {
    const record = this.logins.get(requestId);
    if (!record) throw new Error(`MockCore: unknown login request id "${requestId}"`);
    if (!record.cardIds.includes(options.cardId)) throw new Error("MockCore: approveLogin cardId is not one of the request's cards");
    await this.pause();
    if (record.declined || record.case === "expired-on-approve") return { status: "expired" };
    if (record.case === "passkey-cancelled") return { status: "passkey-cancelled" };
    if (this.failures.approveLogin) return { status: "failed", retryable: true };
    if (options.rememberCard) this.rememberedCard.set(LOGIN_SITE.host, options.cardId);
    return {
      status: "ok",
      siteName: LOGIN_SITE.siteName,
      delivery: { kind: "form-post", action: LOGIN_SITE.callbackUrl, fields: { state: `mock-state-${requestId}`, response: "mock-signed-response" } },
    };
  }

  async declineLogin(requestId: LoginRequestId): Promise<void> {
    await this.pause();
    const record = this.logins.get(requestId);
    if (record) record.declined = true;
  }

  // ---- Backup and recovery ----

  async getBackupStatus(): Promise<BackupStatus> {
    await this.pause();
    return this.backup;
  }

  watchBackupStatus(listener: (status: BackupStatus) => void): Unsubscribe {
    return this.subscribe(this.backupListeners, listener, () => this.backup);
  }

  async completeBackup(): Promise<CompleteBackupResult> {
    await this.pause();
    if (this.backup.passkeyBackup === "saved") return { status: "saved" };
    if (this.backup.passkeyBackup === "none") return { status: "failed", retryable: false };
    if (this.failures.backup === "cancelled") return { status: "passkey-cancelled" };
    if (this.failures.backup) return { status: "failed", retryable: this.failures.backup === "failed" };
    this.setBackup({ ...this.backup, passkeyBackup: "saved" });
    return { status: "saved" };
  }

  async addSecurityKeyBackup(): Promise<AddBackupResult> {
    await this.pause();
    if (this.failures.backup) return this.failures.backup === "failed" ? { status: "failed", retryable: true } : { status: this.failures.backup };
    this.setBackup({ ...this.backup, securityKey: "added" });
    return { status: "ok" };
  }

  async addPaperBackup(): Promise<AddBackupResult> {
    await this.pause();
    if (this.failures.backup) return this.failures.backup === "failed" ? { status: "failed", retryable: true } : { status: this.failures.backup };
    this.setBackup({ ...this.backup, paperBackup: "added" });
    return { status: "ok" };
  }

  async setAlertContact(kind: AlertContactKind, value: string | null): Promise<SetAlertContactResult> {
    await this.pause();
    if (this.failures.setAlertContact) return { status: "failed" };
    const slot = kind === "trusted-contact" ? "trustedContact" : kind;
    const alerts = this.backup.alerts;
    if (value === null) {
      if (alerts[slot] === null) return { status: "ok" };
      const others = (["email", "text", "trustedContact"] as const).filter((s) => s !== slot && alerts[s] !== null);
      if (others.length === 0) return { status: "last-contact" };
      this.setBackup({ ...this.backup, alerts: { ...alerts, [slot]: null } });
      return { status: "ok" };
    }
    if (!validContact(kind, value)) return { status: "invalid-contact" };
    this.setBackup({ ...this.backup, alerts: { ...alerts, [slot]: maskContact(kind, value) } });
    return { status: "ok" };
  }

  async cancelRecovery(recoveryId: RecoveryId): Promise<CancelRecoveryResult> {
    await this.pause();
    this.syncRecovery();
    if (this.failures.cancelRecovery === "passkey-cancelled") return { status: "passkey-cancelled" };
    if (this.failures.cancelRecovery === "failed") return { status: "failed", retryable: true };
    const alert = this.backup.recoveryInProgress;
    if (alert && alert.id === recoveryId) {
      this.setBackup(withoutAlert(this.backup));
      return { status: "cancelled" };
    }
    if ((this.recovery.kind === "waiting" || this.recovery.kind === "ready") && this.recovery.id === recoveryId) {
      this.recoveryCancel?.();
      this.setRecovery({ kind: "cancelled", id: recoveryId });
      return { status: "cancelled" };
    }
    return { status: "already-finished" };
  }

  async dismissRecoveryAlert(recoveryId: RecoveryId): Promise<void> {
    await this.pause();
    if (this.backup.recoveryInProgress?.id !== recoveryId) return;
    this.setBackup(withoutAlert(this.backup));
  }

  async beginRecovery(method: RecoveryMethod): Promise<BeginRecoveryResult> {
    await this.pause();
    if (this.failures.beginRecovery === "failed") return { status: "failed", retryable: true };
    if (this.failures.beginRecovery) return { status: this.failures.beginRecovery };
    if (method === "none") {
      const readyAt = new Date(this.clock.now() + RECOVERY_WAIT_MS).toISOString();
      const id: RecoveryId = `recovery-own-${++this.counter}`;
      this.setRecovery({ kind: "waiting", id, readyAt });
      this.armRecoveryTimer();
      return { status: "waiting", id, readyAt };
    }
    return { status: "recovered", cards: this.restoreCards() };
  }

  watchRecovery(listener: (state: RecoveryState) => void): Unsubscribe {
    return this.subscribe(this.recoveryListeners, listener, () => {
      this.syncRecovery();
      return this.recovery;
    });
  }

  async finishRecovery(options?: FinishRecoveryOptions): Promise<FinishRecoveryResult> {
    await this.pause();
    this.syncRecovery();
    if (this.failures.finishRecovery === "failed") return { status: "failed", retryable: true };
    const confirmLoss = this.failures.finishRecovery === "confirm-card-loss" && this.recovery.kind === "ready";
    if (confirmLoss && options?.acceptLossOfCardsSinceBackup !== true) return { status: "confirm-card-loss" };
    const state = this.recovery;
    if (state.kind === "cancelled") return { status: "cancelled" };
    if (state.kind === "waiting") {
      const wait = Date.parse(state.readyAt) - this.clock.now();
      return { status: "too-early", retryAfterSeconds: Math.max(1, Math.ceil(wait / 1000)) };
    }
    if (state.kind === "ready") {
      const cards = this.restoreCards();
      this.setRecovery({ kind: "recovered" });
      // The mock's recovery is the full 72 h wait, which the SDK reports as a rotation: migration is recommended.
      return { status: "recovered", cards, cardMigrationRecommended: true, cardsSinceBackup: confirmLoss ? "lost" : "none" };
    }
    if (state.kind === "idle") return { status: "no-recovery" };
    return { status: "failed", retryable: false };
  }

  // ---- Support ----

  async submitBugReport(report: BugReport): Promise<BugReportResult> {
    await this.pause();
    // Nothing is kept: not the description, not the screenshot.
    void report;
    return this.failures.bugReport ? { status: "failed" } : { status: "sent" };
  }

  // ---- Internals ----

  private async pause(): Promise<void> {
    if (this.latencyMs > 0) await this.sleep(this.latencyMs);
    else await Promise.resolve();
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => this.later(ms, resolve));
  }

  /** A timer that disposal can cancel. */
  private later(ms: number, fn: () => void): void {
    let cancel: () => void = () => undefined;
    const done = (): void => {
      this.timers.delete(cancel);
      fn();
    };
    cancel = this.clock.setTimer(done, ms);
    this.timers.add(cancel);
  }

  private subscribe<T>(set: Set<(value: T) => void>, listener: (value: T) => void, current: () => T): Unsubscribe {
    set.add(listener);
    listener(current());
    return () => {
      set.delete(listener);
    };
  }

  private scenarioRecords(now: number): FixtureCardRecord[] {
    switch (this.scenario) {
      case "new-person":
      case "recovery-waiting":
        return [];
      case "early-adopter":
        return [buildEarlyAdopterCard(now)];
      case "all-statuses":
        return buildCardsInEveryStatus(now);
      default:
        return buildStackCards(now);
    }
  }

  private loadRecords(records: readonly FixtureCardRecord[]): void {
    const now = this.clock.now();
    for (const r of records) {
      this.services.set(r.card.id, r.services);
      this.expiry.set(r.card.id, r.expiresAt);
      this.grantedAt.set(r.card.id, now - 60 * DAY);
      if (r.card.status.kind === "checking") this.settled.set(r.card.id, { kind: "verified", checkedAt: new Date(now).toISOString() });
    }
    this.cards = records.map((r) => r.card);
  }

  /** What "I already have cards" brings back. */
  private restoreCards(): readonly CardView[] {
    const now = this.clock.now();
    const records = this.scenario === "early-adopter" ? [buildEarlyAdopterCard(now)] : buildStackCards(now);
    const have = new Set(this.cards.map((c) => c.id));
    const fresh = records.filter((r) => !have.has(r.card.id));
    this.loadRecords([...this.cards.map((c) => ({ card: c, services: this.services.get(c.id) ?? [], expiresAt: this.expiry.get(c.id) ?? null })), ...fresh]);
    this.setCards(this.cards);
    if (this.backup.passkeyBackup === "none") this.setBackup({ ...this.backup, passkeyBackup: "saved" });
    return this.cards;
  }

  private initialBackup(now: number): BackupStatus {
    const web = this.scenario === "new-person" || this.scenario === "early-adopter" || this.scenario === "recovery-waiting";
    const fresh = this.scenario === "new-person" || this.scenario === "recovery-waiting";
    const base: BackupStatus = {
      passkeyBackup: fresh ? "none" : "saved",
      keyProtection: web ? "software" : "hardware",
      storage: web ? "may-be-cleared" : "unknown",
      securityKey: "not-added",
      paperBackup: "not-added",
      alerts: { email: fresh ? null : "l***@example.com", text: null, trustedContact: null },
    };
    if (this.scenario !== "recovery-alert") return base;
    const alert: RecoveryAlertView = {
      id: "recovery-alert-1",
      startedAt: new Date(now - 2 * HOUR).toISOString(),
      readyAt: new Date(now + 70 * HOUR).toISOString(),
      startedFrom: "A browser on a Windows laptop, near Manchester",
    };
    return { ...base, recoveryInProgress: alert };
  }

  private startupNow(): StartupState {
    if (this.unfinished) return { wallet: "unfinished", communityName: this.unfinished.record.view.face.communityName, typeLabel: this.unfinished.record.view.face.typeLabel };
    if (this.cards.length > 0) return { wallet: "ready", cardCount: this.cards.length };
    if (this.recovery.kind === "waiting") return { wallet: "recovering", readyAt: this.recovery.readyAt };
    // After the wait is over but before `finishRecovery` has run, the app still shows the recovery screen.
    if (this.recovery.kind === "ready") return { wallet: "recovering", readyAt: this.recoveryReadyAt ?? new Date(this.clock.now()).toISOString() };
    return { wallet: "none" };
  }

  private namesNow(): NameView[] {
    const used = new Map<string, string[]>();
    for (const c of this.cards) {
      const n = c.face.holderName;
      if (n) used.set(n, [...(used.get(n) ?? []), c.face.communityName]);
    }
    for (const n of this.extraNames) if (!used.has(n)) used.set(n, []);
    return [...used].map(([name, usedAt]) => ({ name, usedAt: [...new Set(usedAt)] }));
  }

  private acceptExtras(record: InviteRecord): { redirect?: { url: string; host: string }; routerRegistrationUrl?: string } {
    return record.case === "ok-redirect" ? { redirect: { url: REDIRECT.url, host: REDIRECT.host }, routerRegistrationUrl: ROUTER_REGISTRATION_URL } : {};
  }

  private setCards(next: readonly CardView[]): void {
    this.cards = next;
    for (const l of [...this.cardListeners]) l(this.cards);
  }

  private updateCard(id: CardId, status: CardView["status"]): void {
    if (!this.cards.some((c) => c.id === id)) return;
    this.setCards(this.cards.map((c) => (c.id === id ? { ...c, status } : c)));
  }

  private setBackup(next: BackupStatus): void {
    this.backup = next;
    for (const l of [...this.backupListeners]) l(this.backup);
  }

  private setRecovery(next: RecoveryState): void {
    if (next.kind === "waiting") this.recoveryReadyAt = next.readyAt;
    this.recovery = next;
    for (const l of [...this.recoveryListeners]) l(this.recovery);
  }

  /** Turns "waiting" into "ready" once the wait is over. Runs from a timer and before any read. */
  private syncRecovery(): void {
    if (this.recovery.kind === "waiting" && this.clock.now() >= Date.parse(this.recovery.readyAt)) {
      this.setRecovery({ kind: "ready", id: this.recovery.id });
    }
  }

  private armRecoveryTimer(): void {
    this.recoveryCancel?.();
    if (this.recovery.kind !== "waiting") return;
    const wait = Date.parse(this.recovery.readyAt) - this.clock.now();
    let cancel: () => void = () => undefined;
    cancel = this.clock.setTimer(() => {
      this.timers.delete(cancel);
      this.syncRecovery();
    }, Math.max(0, wait));
    this.timers.add(cancel);
    this.recoveryCancel = cancel;
  }
}

