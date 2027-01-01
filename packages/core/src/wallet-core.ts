/**
 * The shared core contract (layer 1). Step 0.3, reviewed by Opus 2026-12-06; see screen-core-map.md "Opus review" for
 * the rulings and the open questions that may still change it.
 *
 * Rules that shape every type below:
 * - Plain TypeScript only: no React Native, DOM, Expo or protocol-SDK imports.
 * - Screens call only this interface. `SdkCore` implements it on top of the SDKs; `MockCore` implements it
 *   with fake data. Adapters (platform code) are injected into `SdkCore`, never seen by screens.
 * - View types carry only what a screen shows. Nothing here may hold key material, passkey output,
 *   decryption keys, wrapped blobs, session tokens or raw error text (wallet-sdk README, Custody Invariants).
 *   A card is identified by its public address (`CardId`), which is not secret.
 * - Fields that hold display text use screen words (Brief 03 vocabulary): "card", "card type", "card granter".
 *   Wording itself (sentences, button labels, date formatting) lives in `ui`; the core returns structured data.
 * - Dates are ISO 8601 strings in UTC.
 * - Every failure a screen must handle is a member of a discriminated union keyed on `status`.
 *   Methods reject (throw) only for programming errors, never for expected outcomes.
 * - A "Needs:" tag marks a point where the SDKs do not yet offer the function the method would call.
 *   See plans/wallet-site/screen-core-map.md, "Missing SDK functions".
 *
 * Method doc comments list the screens that use them (IDs from Brief 03).
 */

// ---------------------------------------------------------------------------
// Basics
// ---------------------------------------------------------------------------

/** Identifies the core implementation. */
export type CoreKind = "mock" | "sdk";

/** Call to stop receiving updates. Safe to call more than once. */
export type Unsubscribe = () => void;

/** A card the holder owns, by its public on-chain address. Not secret. */
export type CardId = string;

/** A pointer to someone else's card (the card granter's, an ancestor's), by public address. Opens C11. */
export type CardRef = string;

/** One service tile on a card ("What this card unlocks"). Stable for a given card type and origin. */
export type ServiceId = string;

/** A reviewed invite link, held by the core between J1 and J4. Opaque. */
export type InviteId = string;

/** A validated login request, held by the core between L1 and L4. Opaque. */
export type LoginRequestId = string;

/** A recovery that has been started, by the wallet service's recovery id. Not secret. */
export type RecoveryId = string;

// ---------------------------------------------------------------------------
// Cards (C1, C2, C3, C11, J1, J5)
// ---------------------------------------------------------------------------

/** A person shown as "Offered by", "From" or "Invited by". Tapping opens C11. */
export interface PersonView {
  /** The name they chose for this community. Self-chosen, so never accompanied by the Verified mark (SG-5). */
  readonly name: string;
  /** Title from the card (for example "Volunteer lead"); a plain field with no effect on permissions (D6). */
  readonly title?: string;
  readonly card: CardRef;
}

/** One line of the card's fine print ("Holder since", "Invited by"). `value` may be absent for a bare note. */
export interface FinePrintItem {
  readonly label: string;
  readonly value?: string;
}

/** What is drawn on a card face. Display data only. */
export interface CardFaceView {
  /** Community name, for example "Maple Street Farm". */
  readonly communityName: string;
  /** Card type, for example "Member". Protocol term: policy. */
  readonly typeLabel: string;
  /** The holder's self-chosen name on this card. Absent on an invite not yet accepted. */
  readonly holderName?: string;
  /**
   * Background image URL (SG-6: the card face must contain no text, and `ui` must never draw issuer-supplied text
   * over it other than the fields above). Absent when the card type has none.
   */
  readonly backgroundImageUrl?: string;
  /** Where the card came from ("Offered by …", "From …"). Absent on a card with no granter on record. */
  readonly offeredBy?: PersonView;
  /** Expandable fine print under the face. */
  readonly finePrint: readonly FinePrintItem[];
}

/**
 * Where a card stands, as last checked. Drives the Verified mark and the Checking... state.
 * - `checking`: the full chain is being walked now (shown as "Checking…", never as Verified).
 * - `verified`: the whole chain reached a trusted root and nothing in it is revoked. Only this state may show the mark.
 * - `limited`: some of what the card could do has been taken away (7xx).
 * - `ended`: revoked (8xx/9xx) or expired. The reason is a plain enum; `ui` writes the explanation.
 * - `could-not-check`: offline or the chain could not be completed. Never shown as Verified.
 */
export type CardStatus =
  | { readonly kind: "checking" }
  | { readonly kind: "verified"; readonly checkedAt: string }
  | { readonly kind: "limited"; readonly checkedAt: string }
  | { readonly kind: "ended"; readonly reason: "revoked" | "expired"; readonly since: string }
  | { readonly kind: "could-not-check"; readonly lastCheckedAt?: string };

/** A card in My Cards. */
export interface CardView {
  readonly id: CardId;
  readonly face: CardFaceView;
  readonly status: CardStatus;
  /** True if the card type lists at least one site (drives the "no sites yet" state without a second call). */
  readonly hasServices: boolean;
}

/** One site on "What this card unlocks". */
export interface ServiceView {
  readonly id: ServiceId;
  /** Name from the card type's `preferred_services` entry (not from the site itself). */
  readonly name: string;
  readonly iconUrl?: string;
  readonly description?: string;
  /** Host shown small under the name on L1. */
  readonly host: string;
}

/**
 * The tiles for one card. The returned promise is the loading state (each site's well-known file is fetched).
 * - `none` is the designed "Nothing to open yet" state (J5E, and the Early Adopter card's normal state, D6).
 */
export type ServicesResult =
  | { readonly status: "ok"; readonly services: readonly ServiceView[] }
  | { readonly status: "none" }
  /** The holder has no card with this id (a stale link or a card that was removed from this device). */
  | { readonly status: "not-found" }
  | { readonly status: "could-not-load" };

/** One link in "How we know this card is real". `ui` writes the sentence from these facts. */
export type TrustStepView =
  | { readonly kind: "holder"; readonly typeLabel: string; readonly grantedBy?: string; readonly grantedAt?: string }
  | {
      readonly kind: "card";
      readonly name: string;
      readonly typeLabel: string;
      readonly allowedToGive?: string;
      readonly card: CardRef;
    }
  | { readonly kind: "community"; readonly name: string; readonly domain: string; readonly confirmed: boolean }
  | { readonly kind: "root" };

/** The verification chain as linked steps, from the card up to the trusted top. */
export interface TrustChainView {
  readonly steps: readonly TrustStepView[];
  /** When the chain was last walked. */
  readonly checkedAt: string;
  /** Present when the chain did not fully check out. */
  readonly problem?: "revoked" | "limited" | "could-not-complete";
}

/** One History entry (codes 1xx–7xx plus local events). `ui` writes the title. */
export interface HistoryItemView {
  readonly at: string;
  readonly kind: "given" | "endorsement" | "note" | "concern" | "limited" | "ended" | "name-changed";
  /** Who did it, when it was someone else. */
  readonly byName?: string;
  /** Free text from the entry, for example a note. Treated as untrusted text by `ui`. */
  readonly text?: string;
}

/** C3: card info and history. */
export interface CardInfoView {
  readonly card: CardView;
  readonly trust: TrustChainView;
  readonly history: readonly HistoryItemView[];
  /** The name this card uses (opens C3N). */
  readonly holderName: string;
  /** ISO date, or null for "No end date". */
  readonly expiresAt: string | null;
}

/** C11: someone else's card. Shows only what it shares. */
export interface OthersCardView {
  readonly face: CardFaceView;
  /** "Holder since". */
  readonly since?: string;
  /** What the card lets them do, in the card type's own words, for example "Can give Member cards". */
  readonly canGive?: string;
  readonly invitedBy?: PersonView;
  readonly trust: TrustChainView;
}

// ---------------------------------------------------------------------------
// Names (C3N, S1, J4, L1) — SG-5
// ---------------------------------------------------------------------------

/** A name the holder has used. Kept locally; never on chain or IPFS. */
export interface NameView {
  readonly name: string;
  /** Community names where this name is in use. Empty = "Not used on a card yet". */
  readonly usedAt: readonly string[];
}

export type SetNameResult =
  | { readonly status: "ok" }
  /** Empty, too long or otherwise unusable. `ui` says why. */
  | { readonly status: "invalid-name" }
  | { readonly status: "failed" };

// ---------------------------------------------------------------------------
// Join flow (J1–J6, J5N)
// ---------------------------------------------------------------------------

/** Where an invite sends the person after joining (J6). */
export interface InviteRedirect {
  /** Full address shown on J6. */
  readonly url: string;
  readonly host: string;
}

/** Everything J1 shows about a verified invite. */
export interface InviteView {
  readonly id: InviteId;
  /** The card as it would look once accepted. `face.offeredBy` is the "Offered by" line. */
  readonly face: CardFaceView;
  /** "What this card unlocks" tiles, so J1 needs no second call. Empty = nothing to show. */
  readonly services: readonly ServiceView[];
  /** Cards left; absent when the link has no limit. */
  readonly slotsLeft?: number;
  readonly slotsTotal?: number;
  /** When the link stops working; absent when it has no end. */
  readonly expiresAt?: string;
  readonly redirect?: InviteRedirect;
  /** The granter's own message, if the invite has one. Untrusted text. */
  readonly displayMessage?: string;
  /** Domain whose website confirms the card types (shown as part of "Verified"). */
  readonly verifiedBy: string;
  /**
   * `new`: no wallet here yet, so J4 asks for a name and sets up the phone passkey.
   * `existing`: J4E, name choice then the passkey prompt, no setup.
   * `recovering`: a recovery of a wallet is waiting on this device (S2X). Accepting is refused until it finishes, so
   *   the screen should send the person to the recovery instead of setting up a second wallet.
   */
  readonly walletMode: "new" | "existing" | "recovering";
}

/**
 * Result of reading an invite link.
 * - `could-not-verify` covers every verification failure; the cause is never shown (J2).
 * - `unavailable`: link could not be fetched (network); retry is sensible.
 */
export type InviteReviewResult =
  | { readonly status: "ok"; readonly invite: InviteView }
  | { readonly status: "could-not-verify" }
  | { readonly status: "expired"; readonly endedAt?: string }
  | { readonly status: "full" }
  | { readonly status: "unavailable" };

/** Named progress steps shown on J4. `setting-up` is skipped for an existing wallet. */
export type AcceptStep = "setting-up" | "creating-card" | "checking-with-community" | "done";

export interface AcceptProgress {
  readonly step: AcceptStep;
  /** True once a step has run longer than the slow threshold (J4S). The work keeps going in the background. */
  readonly stalled: boolean;
}

export interface AcceptInviteOptions {
  /** The name chosen on J4 / J4E. Required; the core never invents one. */
  readonly displayName: string;
}

/**
 * Result of accepting an invite.
 * - `passkey-cancelled`: the person dismissed the phone's prompt; J4 stays put, nothing was created.
 * - `passkey-unsupported`: this browser or phone cannot create a passkey.
 * - `failed`: only an enum cause is returned, never an error message (custody: no text from deep code reaches a screen).
 */
export type AcceptInviteResult =
  | {
      readonly status: "ok";
      readonly card: CardView;
      readonly redirect?: InviteRedirect;
      /**
       * When present, the shell must navigate here before (or instead of) any redirect, so the login router learns
       * this wallet (card_login.md "Router Registration"). `ui` hands it to the links adapter; the core never navigates.
       */
      readonly routerRegistrationUrl?: string;
    }
  | { readonly status: "could-not-verify" }
  | { readonly status: "expired" }
  | { readonly status: "full" }
  | { readonly status: "passkey-cancelled" }
  | { readonly status: "passkey-unsupported" }
  | {
      readonly status: "failed";
      readonly retryable: boolean;
      readonly cause: "network" | "storage" | "service" | "unknown";
    };

/**
 * Result of finishing an accept that stopped after the wallet was set up (`StartupState` `unfinished`).
 * - `nothing-to-resume`: no accept is unfinished on this device.
 */
export type ResumeAcceptResult = AcceptInviteResult | { readonly status: "nothing-to-resume" };

// ---------------------------------------------------------------------------
// Card login (L1–L4)
// ---------------------------------------------------------------------------

/** A login request handed to the wallet: a router handoff URL, an `mcard://auth?r=…` link, or a scanned QR code. */
export interface LoginLink {
  readonly url: string;
  /** True when the URL came from scanning a QR code (v1.1). */
  readonly scanned?: boolean;
}

/** A fact the site will learn if the person agrees ("They'll see"). `ui` writes the sentence. */
export type LoginShareItem =
  | { readonly kind: "holds-card"; readonly communityName: string }
  | { readonly kind: "card-type"; readonly typeLabel: string }
  /** Only present when the request asks for a name. `current` is the name on the chosen card. */
  | { readonly kind: "name"; readonly current: string };

/** A card that satisfies the request. */
export interface LoginCardChoice {
  readonly id: CardId;
  readonly communityName: string;
  readonly typeLabel: string;
}

/** A warning from request validation that does not block (card_login.md step 16). Shown styled as a warning. */
export type LoginWarning = "service-has-concerns" | "domain-monitored" | "service-key-changed";

/** L1: who is asking, what they will see, which card. */
export interface LoginRequestView {
  readonly id: LoginRequestId;
  /** Headline: the organisation or service name. Falls back to the host when none is known. */
  readonly siteName: string;
  /** Who runs it ("Run by …"). */
  readonly ownerName?: string;
  /** Verified web address shown small under the headline. */
  readonly host: string;
  readonly shares: readonly LoginShareItem[];
  /** Matching cards, at least one. More than one means L2 is reachable. */
  readonly cards: readonly LoginCardChoice[];
  /** The card chosen by default (a remembered choice, else the first). */
  readonly defaultCardId: CardId;
  /** True if the person has said "Always use this card for [site]" and `defaultCardId` comes from that. */
  readonly choiceRemembered: boolean;
  readonly warnings: readonly LoginWarning[];
  /** The site's own text about why it asks. Untrusted text. */
  readonly purpose?: string;
  /** When the request stops being valid. The screen should not offer Log in after this. */
  readonly expiresAt: string;
}

/**
 * Result of opening a login request.
 * - `dropped`: validation failed or the request is blocked. Brief 04 says these fail silently, like spam; the screen shows
 *   nothing about the site. `code` is the canonical `LOGIN_*` code, for logs only.
 * - `no-matching-card`: validation passed but no held card matches (L3). Carries the names L3 needs, and the request id
 *   so L3's Close can decline it (card_login.md: closing on no match counts as a decline).
 */
export type OpenLoginResult =
  | { readonly status: "ok"; readonly request: LoginRequestView }
  | { readonly status: "no-matching-card"; readonly id: LoginRequestId; readonly siteName: string; readonly ownerName?: string }
  | { readonly status: "dropped"; readonly code: string }
  | { readonly status: "unavailable" };

export interface ApproveLoginOptions {
  /** The card to present. Must be one of `LoginRequestView.cards`. */
  readonly cardId: CardId;
  /** The name to share, only when the request asked for one. */
  readonly nameToShare?: string;
  /** "Always use this card for [site]" (L2). */
  readonly rememberCard?: boolean;
}

/**
 * What the shell must do to hand the signed answer to the site.
 * - `form-post`: web submits a form to `action` with `fields`. A native app wraps this in the form-relay page; the links
 *   adapter does that, so the core returns data only.
 * - `show-code`: cross-device (QR) path: the person types `code` at `origin` (v1.1).
 */
export type LoginDelivery =
  | { readonly kind: "form-post"; readonly action: string; readonly fields: Readonly<Record<string, string>> }
  | { readonly kind: "show-code"; readonly code: string; readonly origin: string };

/**
 * Result of approving a login.
 * - `ok` means the answer is signed and ready to deliver. It does not mean the site accepted it.
 * - `passkey-cancelled`: the phone prompt was dismissed; L1 stays.
 * - `expired`: the request ran out while the person looked at it.
 */
export type ApproveLoginResult =
  | { readonly status: "ok"; readonly siteName: string; readonly delivery: LoginDelivery }
  | { readonly status: "passkey-cancelled" }
  | { readonly status: "expired" }
  | { readonly status: "failed"; readonly retryable: boolean };

/** The wallet-initiated start: the address the shell must open in the browser (a new tab on web). */
export type StartServiceLoginResult =
  | { readonly status: "ok"; readonly openUrl: string }
  /** The card or the site is not one the holder has. */
  | { readonly status: "not-found" }
  | { readonly status: "unavailable" };

// ---------------------------------------------------------------------------
// Settings: backup and recovery (S1, S2, S2A, S2X)
// ---------------------------------------------------------------------------

/** A recovery someone started on your cards (S2A). */
export interface RecoveryAlertView {
  readonly id: RecoveryId;
  readonly startedAt: string;
  /** When it finishes if nobody cancels. */
  readonly readyAt: string;
  /** Where it was started from, when known (device and rough place). Display text from the service. */
  readonly startedFrom?: string;
}

/** An extra backup method's state. */
export type ExtraBackupState = "added" | "not-added" | "unavailable";

/** A recovery alert contact, masked for display. `null` means not set. */
export type MaskedContact = string | null;

/** S2: how safe the cards are from loss. Contains no secret. */
export interface BackupStatus {
  /**
   * The synced passkey backup made at setup. `none` means setup did not finish a backup. `incomplete` means a backup
   * exists but does not hold every card: a card accepted after the backup's keyring was uploaded has its key only on
   * this device, so restoring from the backup would not bring it back. `ui` must not show it as safe.
   */
  readonly passkeyBackup: "saved" | "incomplete" | "none";
  /** How this device protects the card keys. `software` is the web build, which `ui` pairs with the "get the phone app" nudge. */
  readonly keyProtection: "hardware" | "software";
  /** Web only in practice: whether the browser may clear this site's data. `unknown` on native. */
  readonly storage: "durable" | "may-be-cleared" | "unknown";
  readonly securityKey: ExtraBackupState;
  readonly paperBackup: ExtraBackupState;
  readonly alerts: {
    readonly email: MaskedContact;
    readonly text: MaskedContact;
    readonly trustedContact: MaskedContact;
  };
  /** Present while someone has started a recovery that has not finished or been cancelled (S2A). */
  readonly recoveryInProgress?: RecoveryAlertView;
}

/**
 * Result of bringing an `incomplete` passkey backup up to date (S2).
 * - `saved`: every card's key is now in the keyring the backup restores.
 * - `passkey-cancelled`: the phone's prompt was dismissed; nothing changed.
 * - `failed`: nothing was lost; `retryable` says whether trying again may help.
 */
export type CompleteBackupResult =
  | { readonly status: "saved" }
  | { readonly status: "passkey-cancelled" }
  | { readonly status: "failed"; readonly retryable: boolean };

export type AddBackupResult =
  | { readonly status: "ok" }
  | { readonly status: "cancelled" }
  /** The key, PIN or paper scan did not work. */
  | { readonly status: "not-accepted" }
  | { readonly status: "failed"; readonly retryable: boolean };

export type AlertContactKind = "email" | "text" | "trusted-contact";

export type SetAlertContactResult =
  | { readonly status: "ok" }
  | { readonly status: "invalid-contact" }
  /** Removing the last alert contact is refused: the wallet service requires at least one channel. */
  | { readonly status: "last-contact" }
  | { readonly status: "failed" };

export type CancelRecoveryResult =
  | { readonly status: "cancelled" }
  | { readonly status: "passkey-cancelled" }
  | { readonly status: "already-finished" }
  | { readonly status: "failed"; readonly retryable: boolean };

/** How a person says they can prove it is theirs on a new phone (S2X). `none` = "I don't have any of these". */
export type RecoveryMethod = "passkey" | "security-key" | "paper" | "none";

/**
 * Where a recovery on this device stands (S2X).
 * - `idle`: none started.
 * - `waiting`: started, safety wait running (72 h). `readyAt` is when it can finish.
 * - `ready`: the wait is over; `finishRecovery` can run.
 * - `recovered`: cards are back.
 * - `cancelled`: the real holder cancelled it.
 */
export type RecoveryState =
  | { readonly kind: "idle" }
  | { readonly kind: "waiting"; readonly id: RecoveryId; readonly readyAt: string }
  | { readonly kind: "ready"; readonly id: RecoveryId }
  | { readonly kind: "recovered" }
  | { readonly kind: "cancelled"; readonly id: RecoveryId };

/**
 * Result of starting recovery.
 * - `recovered`: passkey, key or paper worked right away; `cards` are back.
 * - `waiting`: the 72 h path began.
 * - `no-backup-found`: nothing matched this passkey, key or paper.
 */
export type BeginRecoveryResult =
  | { readonly status: "recovered"; readonly cards: readonly CardView[] }
  | { readonly status: "waiting"; readonly id: RecoveryId; readonly readyAt: string }
  | { readonly status: "no-backup-found" }
  | { readonly status: "cancelled-by-user" }
  | { readonly status: "failed"; readonly retryable: boolean };

/** Options for `finishRecovery`. */
export interface FinishRecoveryOptions {
  /**
   * The holder has agreed, after a `confirm-card-loss` result, to recover from this backup even though cards added
   * since it was made cannot be brought back. Never set it without that agreement.
   */
  readonly acceptLossOfCardsSinceBackup?: boolean;
}

export type FinishRecoveryResult =
  | {
      readonly status: "recovered";
      readonly cards: readonly CardView[];
      /**
       * Cards added after the backup was made: `restored` (they are back too), `none` (there were none), or `lost` (the
       * holder accepted losing them, see `confirm-card-loss`).
       */
      readonly cardsSinceBackup: "restored" | "none" | "lost";
      /**
       * Prompt the holder to move their cards to new keys (card_migration.md): the recovery replaced a device that may
       * have been lost or stolen with the card keys on it. True after a full (72 h) recovery.
       */
      readonly cardMigrationRecommended: boolean;
    }
  | { readonly status: "too-early"; readonly retryAfterSeconds: number }
  /** No recovery has been started on this device. */
  | { readonly status: "no-recovery" }
  | { readonly status: "cancelled" }
  /**
   * The wallet changed after this backup was made, and the cards added since cannot be read with it. Recovering anyway
   * brings back only the cards the backup holds. Ask the holder; call again with `acceptLossOfCardsSinceBackup` only if
   * they agree (or use a newer backup). Nothing was changed; the recovery stays ready.
   */
  | { readonly status: "confirm-card-loss" }
  | { readonly status: "failed"; readonly retryable: boolean };

// ---------------------------------------------------------------------------
// Support (S4)
// ---------------------------------------------------------------------------

export interface BugReport {
  readonly description: string;
  /** Platform-captured image of the last screen, if the person ticked the box. Supplied by `ui` through an adapter. */
  readonly screenshotPng?: Uint8Array;
  /** App version and device type, supplied by `ui` through an adapter. Never card contents, never keys. */
  readonly technicalDetails?: { readonly appVersion: string; readonly deviceType: string };
}

export type BugReportResult = { readonly status: "sent" } | { readonly status: "failed" };

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

/**
 * What the app finds when it opens.
 * - `none`: no wallet on this device (C0). Includes a browser whose data was cleared.
 * - `ready`: cards are held.
 * - `recovering`: a 72 h recovery was started on this device (S2X waiting).
 * - `unfinished`: a wallet was set up on this device for an invite, but the card was not added yet (the accept stopped
 *   after setup). `resumeAcceptInvite` finishes it; never offer a new setup here.
 */
export type StartupState =
  | { readonly wallet: "none" }
  | { readonly wallet: "ready"; readonly cardCount: number }
  | { readonly wallet: "recovering"; readonly readyAt: string }
  | { readonly wallet: "unfinished"; readonly communityName: string; readonly typeLabel: string };

// ---------------------------------------------------------------------------
// The interface
// ---------------------------------------------------------------------------

export interface WalletCore {
  /** Identifies the core implementation (e.g. "mock", "sdk"). */
  readonly kind: CoreKind;

  // ---- Startup and cards ----

  /**
   * What is on this device when the app opens: no wallet (C0), cards (C1), or a recovery waiting (S2X).
   * Screens: C0, C1, S2X.
   * SDK under it (SdkCore): local storage reads only (no custody, no network).
   */
  getStartupState(): Promise<StartupState>;

  /**
   * All cards the holder has, in stack order. Screens: C1.
   * SDK under it: none for the list (a local, non-secret card index). Status comes from `CardVerifier.verifyCard`.
   * Needs: a way to read a card's display fields from its public key (verifier `readCardFields` is not exported).
   */
  listCards(): Promise<readonly CardView[]>;

  /**
   * Called whenever the card list or any card's status changes: a new card arrives, "Checking…" turns to "Verified",
   * a card is Limited or Ended. The listener also receives the current list once, right after subscribing.
   * Screens: C1, C2, J5 (the new card shows "Checking…" then "Verified"), C3.
   * SDK under it: `CardVerifier.verifyCard` (revocation, chain).
   * Needs: a revocation watcher (the strategic plan lists it under Later; until then status is re-checked on open).
   */
  watchCards(listener: (cards: readonly CardView[]) => void): Unsubscribe;

  /** One card by id; `undefined` if the holder has no such card. Screens: C2, C3, C3N, J5. */
  getCard(cardId: CardId): Promise<CardView | undefined>;

  /**
   * The sites a card unlocks, with each site's `/.well-known/membership-login` already checked.
   * Screens: C2, J5 (including the "Nothing to open yet" state, J5E).
   * SDK under it: `wallet-sdk.resolveEffectiveServices`.
   */
  listServices(cardId: CardId): Promise<ServicesResult>;

  /**
   * "How we know this card is real", History and card info for the holder's own card.
   * Screens: C3.
   * SDK under it: `CardVerifier.verifyCard` with the card's public key (chain), card log reads (History).
   * Needs: an up-to-date `getLogEntries` in the verifier (strategic plan, known gap).
   */
  getCardInfo(cardId: CardId): Promise<CardInfoView | undefined>;

  /**
   * Walks the chain again now. Updates arrive through `watchCards` and the next `getCardInfo`.
   * Screens: C3 ("Checked just now").
   */
  recheckCard(cardId: CardId): Promise<void>;

  /**
   * Someone else's card, from an "Offered by", "From" or trust-step tap.
   * Screens: C11, J1 (via Offered by), C3 (via a step).
   * SDK under it: `CardVerifier.verifyCard`.
   * Needs: reading another card's public fields by pointer (same gap as `listCards`).
   */
  getOthersCard(ref: CardRef): Promise<OthersCardView | undefined>;

  // ---- Names (SG-5) ----

  /** Every name the holder has used, with where each is in use. Screens: S1, C3N, J4 (existing wallet), L1. */
  listNames(): Promise<readonly NameView[]>;

  /** Adds a name to the list without putting it on a card. Screens: S1 ("Add a name"). */
  addName(name: string): Promise<SetNameResult>;

  /**
   * Changes the name one card uses. People who have the card see the new name.
   * Screens: C3N.
   * Needs: a profile object in the encrypted message payload (SG-5 option B); until then the change is local only.
   */
  setCardName(cardId: CardId, name: string): Promise<SetNameResult>;

  // ---- Join flow ----

  /**
   * Reads and verifies an invite link, then returns what J1 shows or why it cannot.
   * Run as soon as the link opens, so the check is done before the first tap.
   * Screens: J1, J2 (`could-not-verify`), J3 (`expired`, `full`).
   * SDK under it: `wallet-sdk.reviewOpenOffer` (chain, press, signature), `wallet-sdk.resolveEffectiveServices`
   * (tiles from the proposed fields), `CardVerifier.verifyCard` (granter's card).
   * Needs: fetching the open offer from a claim link (hosting is undecided, OQ-WALLET-6); reading slots used
   * (`OpenOfferUseCounts`) from the chain; reading the issuer card's display fields.
   */
  reviewInvite(link: string): Promise<InviteReviewResult>;

  /**
   * Accepts a reviewed invite: for a new wallet creates the passkey, wallet and card; for an existing wallet adds a card.
   * Progress is reported through `onProgress`; if the caller stops listening the work continues and the card appears
   * through `watchCards`. The phone's passkey prompt appears inside this call (through an adapter).
   * Screens: J4, J5, J4S, J4E.
   * SDK under it: `wallet-sdk.acceptOpenOfferForNewWallet` or `acceptOpenOfferForExistingWallet`
   * (which call `setupWallet` / `reviewOpenOffer` / `acceptOpenOfferAndCountersign` / `submitOpenOfferClaim`),
   * `wallet-sdk.registrationField` for the router URL.
   * CUSTODY: for a new wallet, generates the wallet id and account key (not a card; setup makes no card), writes the
   * keyring, and persists the card key before signing. Written in step 2.4.
   * Needs: `setupWallet` without a required notification channel (the hero flow collects no email or phone).
   */
  acceptInvite(
    inviteId: InviteId,
    options: AcceptInviteOptions,
    onProgress?: (progress: AcceptProgress) => void,
  ): Promise<AcceptInviteResult>;

  /**
   * Finishes an accept that stopped after the wallet was set up (`StartupState` `unfinished`, or a `failed` accept):
   * finishes the card if the chain already has it, otherwise resubmits the card's signed claim unchanged; when no claim
   * was signed yet, adds the card with the same card key. `could-not-verify`: the press refused the claim and the offer
   * no longer passes review, so the unfinished card is dropped (the wallet stays). Never sets up a second wallet.
   * Screens: C0 / J4S (resume), J5.
   * SDK under it: `WalletCreatedClaimFailedError.resubmitClaim`; a scoped existing-wallet accept (not in wallet-sdk yet).
   */
  resumeAcceptInvite(onProgress?: (progress: AcceptProgress) => void): Promise<ResumeAcceptResult>;

  /**
   * Remembers whether the holder wants to hear from this community. v1 stores the choice only; the platform's
   * permission prompt and push come in v1.1 through the notifications adapter.
   * Screens: J5N.
   * Needs: push registration (v1.1).
   */
  setNotificationPreference(cardId: CardId, enabled: boolean): Promise<void>;

  // ---- Card login ----

  /**
   * Opens a login request that arrived as a link: validates it and finds the matching cards.
   * Screens: L1, L2 (the chooser reads `LoginRequestView.cards`), L3 (`no-matching-card`).
   * SDK under it: `wallet-sdk.parseLoginHandoff`, `fetchAndValidateLoginRequest`, `matchLoginCredentials`.
   * `shouldSkipPrompt` is deliberately not used: Brief 04 keeps the L1 screen and its Log in tap.
   */
  openLoginRequest(link: LoginLink): Promise<OpenLoginResult>;

  /**
   * Starts a wallet-initiated login for a service tile: records the pending login and returns the site's start URL.
   * The shell opens it (new tab on web); the site then sends the person back through the router into `openLoginRequest`.
   * Screens: C2, J5 (tapping a tile).
   * SDK under it: `wallet-sdk.startWalletInitiatedLogin`, `resolveEffectiveServices` (for the site's `start_url`).
   */
  startServiceLogin(cardId: CardId, serviceId: ServiceId): Promise<StartServiceLoginResult>;

  /**
   * Approves a login: asks the phone to confirm (passkey prompt through an adapter), signs the answer with the card's
   * device sub-card, and returns how to hand it to the site.
   * Screens: L1 (Log in), L2 (Use this card), L4.
   * SDK under it: `wallet-sdk.buildLoginResponse`, `formPostFields`; `sendLoginMessage` and `handleAuthConfirmation` for the QR path.
   * CUSTODY: passkey assertion plus signing with this device's sub-card for the chosen card (made on its first use);
   * the card key itself is never touched. Written in step 2.4.
   * Needs: nothing in the SDK ties the sub-card signature to a fresh passkey assertion; the core asserts, then signs.
   */
  approveLogin(requestId: LoginRequestId, options: ApproveLoginOptions): Promise<ApproveLoginResult>;

  /**
   * Declines a login ("Not now"), telling the site with `access_denied`.
   * Screens: L1, L3 (Close).
   * SDK under it: `wallet-sdk.buildDecline`.
   */
  declineLogin(requestId: LoginRequestId): Promise<void>;

  // ---- Backup and recovery ----

  /**
   * Backup state, kept from setup and refreshed in the background. Contains no secret.
   * Screens: S2, S2A, S1 (the alert), and the web nudge on C1.
   * SDK under it: none directly (local record of `WalletSetupResult` ids). Reading the server's list needs a session.
   * Needs: `listBackups` and `listPendingRecoveries` wrappers over the wallet service (session-authenticated).
   */
  getBackupStatus(): Promise<BackupStatus>;

  /**
   * Called when backup state changes, notably when someone starts a recovery. Also fires once on subscribe.
   * Screens: S2, S2A, S1.
   */
  watchBackupStatus(listener: (status: BackupStatus) => void): Unsubscribe;

  /**
   * Brings an `incomplete` passkey backup up to date: asks the phone to confirm (passkey prompt), then makes sure the
   * wallet service holds every card key this device has. Resolves `saved` straight away when nothing is missing.
   * Screens: S2 (incomplete backup).
   * SDK under it: `wallet-sdk.backUpKeyring` (a scoped unlock and `syncKeyringWithService`, inside the SDK).
   */
  completeBackup(): Promise<CompleteBackupResult>;

  /**
   * Adds a security key (YubiKey) as a second backup.
   * Screens: S2.
   * SDK under it: `wallet-sdk.registerBackup` (type `yubikey`) with `YubiKeyProvider.deriveWrappingKey`.
   * CUSTODY: needs the keyring decryption key. Written in step 2.4.
   * Needs: a scoped wrapper that derives the decryption key inside the SDK call (README invariant 1).
   */
  addSecurityKeyBackup(): Promise<AddBackupResult>;

  /**
   * Adds a paper backup.
   * Screens: S2.
   * CUSTODY: creates or shows recovery material; see the map's custody section.
   * Needs: a paper backup type in the SDK and the spec (`BackupType` has only `synced_passkey` and `yubikey`).
   */
  addPaperBackup(): Promise<AddBackupResult>;

  /**
   * Sets or removes a recovery-alert contact. Pass `null` to remove.
   * Screens: S2.
   * Needs: an update-notification-channels call (`registerBackup` sets channels only at registration).
   */
  setAlertContact(kind: AlertContactKind, value: string | null): Promise<SetAlertContactResult>;

  /**
   * Cancels a recovery someone else started ("This wasn't me, cancel it").
   * Screens: S2A.
   * SDK under it: `wallet-sdk.cancelRecoveryFromDevice`.
   * CUSTODY: the account key signs the cancel inside `cancelRecoveryFromDevice`, which unlocks and wipes it there.
   */
  cancelRecovery(recoveryId: RecoveryId): Promise<CancelRecoveryResult>;

  /** Hides the S2A alert for a recovery the holder says was theirs ("It was me"). Local only. Screens: S2A. */
  dismissRecoveryAlert(recoveryId: RecoveryId): Promise<void>;

  /**
   * Starts getting cards back on this device.
   * Screens: S2X (the three choices), C0 ("I already have cards"), J4 ("I already have cards").
   * SDK under it: `wallet-sdk.initiateRecovery`, `releaseRecoveryKey`, `fetchKeyringBlob`, `recoverWallet`.
   * CUSTODY: restores the account key and the card keys into a new keyring on this device. Written in step 2.4.
   * The wallet id and backup id come from the synced passkey's user handle (or the paper sheet's QR).
   */
  beginRecovery(method: RecoveryMethod): Promise<BeginRecoveryResult>;

  /**
   * Called when a started recovery changes state (waiting, ready, cancelled). Fires once on subscribe.
   * Screens: S2X (waiting state).
   */
  watchRecovery(listener: (state: RecoveryState) => void): Unsubscribe;

  /**
   * Finishes a recovery after the wait: fetches the released backup and rebuilds the wallet on this device.
   * Screens: S2X.
   * SDK under it: `wallet-sdk.releaseRecoveryKey`, `fetchKeyringBlob`, `recoverWallet`.
   * CUSTODY: as `beginRecovery`. Written in step 2.4.
   */
  finishRecovery(options?: FinishRecoveryOptions): Promise<FinishRecoveryResult>;

  // ---- Support ----

  /**
   * Sends a bug report. The core adds nothing of its own beyond what is passed in.
   * Screens: S4.
   * Needs: a bug-report endpoint (no SDK function; an app-level service).
   */
  submitBugReport(report: BugReport): Promise<BugReportResult>;
}
