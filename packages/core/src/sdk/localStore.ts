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
} as const;

/** This device's wallet, written once setup (or recovery) has finished. */
export interface WalletRecord {
  readonly v: 1;
  /** The holder's primary card address (keccak256 of the primary public key). Public, but never shown or logged. */
  readonly cardHash: string;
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
   * Whether the card's key is in the keyring the wallet's backups restore. False for every card accepted today: its
   * key is written to this device's keyring only (see SdkCore.getBackupStatus). A record without it reads as false.
   */
  readonly inBackup: boolean;
}

/** A recovery started on this device (S2X), between `initiateRecovery` and `recoverWallet`. */
export interface RecoveryRecord {
  readonly v: 1;
  readonly cardHash: string;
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
  if (!o || o.v !== 1 || !isStr(o.cardHash) || !isStrOrNull(o.syncedPasskeyBackupId) || !isStrOrNull(o.yubiKeyBackupId) || !isStr(o.createdAt)) return null;
  return { v: 1, cardHash: o.cardHash, syncedPasskeyBackupId: o.syncedPasskeyBackupId, yubiKeyBackupId: o.yubiKeyBackupId, createdAt: o.createdAt };
}

function parseCard(v: unknown): CardRecord | null {
  const o = obj(v);
  if (!o || o.v !== 1) return null;
  const { id, pubkey, address, holderName, communityName, typeLabel, issuerPubkey, hasServices, acceptedAt, notify, inBackup } = o;
  if (!isStr(id) || !isStr(pubkey) || !isStr(address) || !isStr(holderName) || !isStr(communityName) || !isStr(typeLabel)) return null;
  if (!isStrOrNull(issuerPubkey) || typeof hasServices !== "boolean" || !isStr(acceptedAt) || typeof notify !== "boolean") return null;
  return { v: 1, id, pubkey, address, holderName, communityName, typeLabel, issuerPubkey, hasServices, acceptedAt, notify, inBackup: inBackup === true };
}

function parseRecovery(v: unknown): RecoveryRecord | null {
  const o = obj(v);
  if (!o || o.v !== 1 || !isStr(o.cardHash) || !isStr(o.backupId) || !isStr(o.recoveryId) || !isStr(o.readyAt) || o.method !== "synced_passkey") return null;
  return { v: 1, cardHash: o.cardHash, backupId: o.backupId, recoveryId: o.recoveryId, readyAt: o.readyAt, method: "synced_passkey" };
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

  async getDismissedRecoveries(): Promise<string[]> {
    const v = await this.read(STORE_KEYS.dismissedRecoveries);
    return Array.isArray(v) ? v.filter(isStr) : [];
  }
  setDismissedRecoveries(ids: readonly string[]): Promise<void> {
    return this.write(STORE_KEYS.dismissedRecoveries, ids);
  }
}
