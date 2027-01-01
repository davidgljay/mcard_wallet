/**
 * SdkCore's own records, kept in the same `StorageProvider` the SDKs use, under keys the SDKs never use.
 *
 * Custody rule (screen-core-map.md A1): these records hold PUBLIC data only: card public keys and addresses, backup
 * ids, recovery ids, display text the holder typed or the card shows. Never a private key, decryption key, wrapped
 * blob, passkey output or session token. Those stay inside the SDK calls (and the SDK's own encrypted keyring cache).
 * SdkCore.test.ts checks this after a real setup on the fakes: each record has a fixed set of fields, and no record
 * holds the service secret, a session token, the decryption key or the primary private key (raw, base64url or hex).
 *
 * Every read validates the shape and drops what does not fit, so a damaged record reads as "nothing there" rather
 * than crashing startup.
 */
import type { StorageProvider } from "@membership-card-protocol/app-sdk";
import { bytesToJson, jsonToBytes } from "./encoding";

const PREFIX = "mcard-wallet:";
export const STORE_KEYS = {
  wallet: `${PREFIX}wallet`,
  cards: `${PREFIX}cards`,
  names: `${PREFIX}names`,
  recovery: `${PREFIX}recovery`,
  dismissedRecoveries: `${PREFIX}dismissed-recoveries`,
  pendingCard: `${PREFIX}pending-card`,
  unconfirmedCards: `${PREFIX}unconfirmed-cards`,
} as const;

/** This device's wallet, written once setup (or recovery) has finished. */
export interface WalletRecord {
  /** 2: keyed by wallet id. A version-1 record (keyed by a wallet-level card) reads as no record. */
  readonly v: 2;
  /** The wallet's random id on the wallet service (64 lowercase hex digits). Not a card. Public, but never shown or logged. */
  readonly walletId: string;
  /** Backup ids registered for this wallet (public identifiers). `null` = none known on this device. */
  readonly syncedPasskeyBackupId: string | null;
  readonly yubiKeyBackupId: string | null;
  readonly createdAt: string;
}

/** A card this wallet holds. */
export interface CardRecord {
  readonly v: 1;
  /** Opaque local id, the `CardId` screens see. Not the card address. */
  readonly id: string;
  /** base64url ML-DSA-44 public key of the card (public). */
  readonly pubkey: string;
  /** Registry address of the card, keccak256(pubkey), unprefixed hex (public). */
  readonly address: string;
  readonly holderName: string;
  readonly communityName: string;
  readonly typeLabel: string;
  /** The issuing card's public key (base64url), for "Offered by" and C11. */
  readonly issuerPubkey: string | null;
  readonly hasServices: boolean;
  readonly acceptedAt: string;
  readonly notify: boolean;
  /**
   * Whether the card's key is in the keyring the wallet's backups restore. True for a card accepted, recovered or
   * synced by this version: wallet-sdk stores the keyring with the card's key on the wallet service before the card is
   * claimed, and recovery merges the account's current keyring into the backup's. False for a card accepted by an
   * earlier version (its key was written to this device's keyring only) until `syncKeyringWithService` confirms it
   * (SdkCore.completeBackup). A record without the field reads as false.
   */
  readonly inBackup: boolean;
}

/**
 * An invite whose wallet was set up on this device but whose card was not added yet (review H2): written inside
 * setup's `postSetupHook`, before the card key is generated or the claim is signed, and removed once the card is
 * claimed. All public: the offer, the policy and press addresses, display text, and once signed the claim submission
 * (the offer, the card's public key and its signature over them; wallet-sdk WalletCreatedClaimFailedError).
 */
export interface PendingCardRecord {
  readonly v: 2;
  /** The wallet (its wallet id) this card is being added to. */
  readonly walletId: string;
  /** The signed open offer (public), kept to review it again and to resume. */
  readonly offer: Record<string, unknown>;
  readonly policyAddress: string;
  readonly pressAddress: string;
  readonly pressBaseUrl: string;
  readonly holderName: string;
  readonly communityName: string;
  readonly typeLabel: string;
  readonly hasServices: boolean;
  /** The invite's redirect, if any (shown after the card is added). */
  readonly redirect: { readonly url: string; readonly host: string } | null;
  /** Set once the claim is signed: what is resubmitted, unchanged. `null` while no claim was signed. */
  readonly claim: { readonly submission: Record<string, unknown>; readonly cardPubkey: string } | null;
  readonly startedAt: string;
}

/**
 * A recovered card key whose chain entry could not be read when the wallet was recovered: listed as a card only once
 * the chain shows one for it (SdkCore `verifyAll`). Public: the key's public key (base64url) and its address.
 */
export interface UnconfirmedCard {
  readonly pubkey: string;
  readonly address: string;
}

/** A recovery started on this device (S2X), between `initiateRecovery` and `recoverWallet`. */
export interface RecoveryRecord {
  readonly v: 2;
  readonly walletId: string;
  readonly backupId: string;
  readonly recoveryId: string;
  /** When the 72-hour wait ends. */
  readonly readyAt: string;
  readonly method: "synced_passkey";
}

const isStr = (v: unknown): v is string => typeof v === "string";
const isStrOrNull = (v: unknown): v is string | null => v === null || typeof v === "string";
const obj = (v: unknown): Record<string, unknown> | null => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

function parseWallet(v: unknown): WalletRecord | null {
  const o = obj(v);
  if (!o || o.v !== 2 || !isStr(o.walletId) || !isStrOrNull(o.syncedPasskeyBackupId) || !isStrOrNull(o.yubiKeyBackupId) || !isStr(o.createdAt)) return null;
  return { v: 2, walletId: o.walletId, syncedPasskeyBackupId: o.syncedPasskeyBackupId, yubiKeyBackupId: o.yubiKeyBackupId, createdAt: o.createdAt };
}

function parseCard(v: unknown): CardRecord | null {
  const o = obj(v);
  if (!o || o.v !== 1) return null;
  const { id, pubkey, address, holderName, communityName, typeLabel, issuerPubkey, hasServices, acceptedAt, notify, inBackup } = o;
  if (!isStr(id) || !isStr(pubkey) || !isStr(address) || !isStr(holderName) || !isStr(communityName) || !isStr(typeLabel)) return null;
  if (!isStrOrNull(issuerPubkey) || typeof hasServices !== "boolean" || !isStr(acceptedAt) || typeof notify !== "boolean") return null;
  return { v: 1, id, pubkey, address, holderName, communityName, typeLabel, issuerPubkey, hasServices, acceptedAt, notify, inBackup: inBackup === true };
}

function parsePendingCard(v: unknown): PendingCardRecord | null {
  const o = obj(v);
  if (!o || o.v !== 2) return null;
  const { walletId, offer, policyAddress, pressAddress, pressBaseUrl, holderName, communityName, typeLabel, hasServices, redirect, claim, startedAt } = o;
  if (!isStr(walletId) || !obj(offer) || !isStr(policyAddress) || !isStr(pressAddress) || !isStr(pressBaseUrl) || !isStr(holderName)) return null;
  if (!isStr(communityName) || !isStr(typeLabel) || typeof hasServices !== "boolean" || !isStr(startedAt)) return null;
  const r = obj(redirect);
  if (redirect !== null && !(r && isStr(r.url) && isStr(r.host))) return null;
  const c = obj(claim);
  if (claim !== null && !(c && obj(c.submission) && isStr(c.cardPubkey))) return null;
  return {
    v: 2,
    walletId,
    offer: offer as Record<string, unknown>,
    policyAddress,
    pressAddress,
    pressBaseUrl,
    holderName,
    communityName,
    typeLabel,
    hasServices,
    redirect: r ? { url: r.url as string, host: r.host as string } : null,
    claim: c ? { submission: c.submission as Record<string, unknown>, cardPubkey: c.cardPubkey as string } : null,
    startedAt,
  };
}

function parseRecovery(v: unknown): RecoveryRecord | null {
  const o = obj(v);
  if (!o || o.v !== 2 || !isStr(o.walletId) || !isStr(o.backupId) || !isStr(o.recoveryId) || !isStr(o.readyAt) || o.method !== "synced_passkey") return null;
  return { v: 2, walletId: o.walletId, backupId: o.backupId, recoveryId: o.recoveryId, readyAt: o.readyAt, method: "synced_passkey" };
}

export class LocalStore {
  constructor(private readonly storage: StorageProvider) {}

  private async read(key: string): Promise<unknown> {
    const raw = await this.storage.get(key);
    if (!raw) return undefined;
    try {
      return bytesToJson(raw);
    } catch {
      return undefined;
    }
  }
  private write(key: string, value: unknown): Promise<void> {
    return this.storage.set(key, jsonToBytes(value));
  }

  async getWallet(): Promise<WalletRecord | null> {
    return parseWallet(await this.read(STORE_KEYS.wallet));
  }
  setWallet(w: WalletRecord): Promise<void> {
    return this.write(STORE_KEYS.wallet, w);
  }

  async getCards(): Promise<CardRecord[]> {
    const v = await this.read(STORE_KEYS.cards);
    if (!Array.isArray(v)) return [];
    return v.map(parseCard).filter((c): c is CardRecord => c !== null);
  }
  setCards(cards: readonly CardRecord[]): Promise<void> {
    return this.write(STORE_KEYS.cards, cards);
  }

  async getNames(): Promise<string[]> {
    const v = await this.read(STORE_KEYS.names);
    return Array.isArray(v) ? v.filter(isStr) : [];
  }
  setNames(names: readonly string[]): Promise<void> {
    return this.write(STORE_KEYS.names, names);
  }

  async getRecovery(): Promise<RecoveryRecord | null> {
    return parseRecovery(await this.read(STORE_KEYS.recovery));
  }
  setRecovery(r: RecoveryRecord): Promise<void> {
    return this.write(STORE_KEYS.recovery, r);
  }
  clearRecovery(): Promise<void> {
    return this.storage.delete(STORE_KEYS.recovery);
  }

  async getPendingCard(): Promise<PendingCardRecord | null> {
    return parsePendingCard(await this.read(STORE_KEYS.pendingCard));
  }
  setPendingCard(p: PendingCardRecord): Promise<void> {
    return this.write(STORE_KEYS.pendingCard, p);
  }
  clearPendingCard(): Promise<void> {
    return this.storage.delete(STORE_KEYS.pendingCard);
  }

  async getUnconfirmedCards(): Promise<UnconfirmedCard[]> {
    const v = await this.read(STORE_KEYS.unconfirmedCards);
    if (!Array.isArray(v)) return [];
    return v.map(obj).filter((o): o is Record<string, unknown> => o !== null && isStr(o.pubkey) && isStr(o.address)).map((o) => ({ pubkey: o.pubkey as string, address: o.address as string }));
  }
  /** Writes the list, or removes the record when it is empty. */
  setUnconfirmedCards(cards: readonly UnconfirmedCard[]): Promise<void> {
    if (cards.length === 0) return this.storage.delete(STORE_KEYS.unconfirmedCards);
    return this.write(STORE_KEYS.unconfirmedCards, cards.map((c) => ({ pubkey: c.pubkey, address: c.address })));
  }

  async getDismissedRecoveries(): Promise<string[]> {
    const v = await this.read(STORE_KEYS.dismissedRecoveries);
    return Array.isArray(v) ? v.filter(isStr) : [];
  }
  setDismissedRecoveries(ids: readonly string[]): Promise<void> {
    return this.write(STORE_KEYS.dismissedRecoveries, ids);
  }
}
