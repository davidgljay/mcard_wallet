/**
 * Test-only fakes for SdkCore: the relay plus HPKE gateways (wallet service and press) behind an injected `fetch`, a
 * small in-memory wallet service and press, login sites served through the gateway's oblivious fetch, a chain reader
 * and the SDK providers. Not exported from `@mcard/core/sdk`.
 *
 * The fake relay decrypts with the gateway's real HPKE secret key, so a request only gets an answer if the real
 * `HpkeObliviousProtocolTransport` sealed it to the pinned key. Every URL the transport fetched is recorded, so tests
 * can show that no key config is ever fetched and nothing but the relay is contacted.
 */
import {
  base64UrlToBytes,
  bytesToBase64Url,
  canonicalize,
  hkdfSha3256,
  hpkeGenerateKeyConfig,
  hpkeOpen,
  keccak256,
  mlDsa44GenerateKeypair,
  mlDsa44Sign,
  mlDsa44Verify,
  type CardVerificationResult,
  type CardVerifier,
  type RpcProvider,
  type SignedOpenCardOffer,
  type StorageProvider,
  type WalletAppCardIdentity,
} from "@membership-card-protocol/app-sdk";
import { signingBytes, type ChainContext } from "@membership-card-protocol/verifier";
import type { Environment, OhttpKeyConfig } from "../../config/environment";
import { bytesToJson, jsonToBytes, utf8Decode, utf8Encode } from "../encoding";
import type { ChainReader, WalletLock } from "../SdkCore";
import { APP_LOCK_NAME_SHAPE } from "../lockName";
import type { TransportFetch } from "../transport";

export const WS = "https://wallet-service.test";
export const RELAY = "https://relay.test";
export const PRESS = "https://press.test";
export const SITE = "https://site.test";
export const WS_TARGET = "ws-target";
export const PRESS_TARGET = "press-target";
export const POLICY_ADDRESS = "cc".repeat(32);
export const PRESS_ADDRESS = "dd".repeat(32);

type Json = Record<string, unknown>;
interface Reply {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

const reply = (status: number, body?: unknown, headers?: Record<string, string>): Reply => ({ status, ...(body !== undefined ? { body } : {}), ...(headers ? { headers } : {}) });
let counter = 0;
/** Deterministic, unique test bytes (no CSPRNG needed in a fake). */
const testBytes = (label: string): Uint8Array => hexToBytes(keccak256(utf8Encode(`${label}:${++counter}`)));
function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}
const uuid = (): string => {
  const h = keccak256(utf8Encode(`uuid:${++counter}`));
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

// ---------------------------------------------------------------------------------------------------------------------

export interface FakeAccount {
  walletId: string;
  accountPublicKey: Uint8Array;
  serviceSecret: string;
  keyringId: string;
  /**
   * The account's one active device (the fake keeps one, like an account right after setup or a recovery): its
   * credential id, the WebAuthn public key it registered with (recovery only), and its wrapper. A rotation replaces it,
   * which removes every other device.
   */
  deviceCredentialId?: string;
  devicePublicKey?: string;
  deviceWrapper?: string;
  backups: string[];
  /** backup id -> what the backup registered: the wrapped decryption key and the keyring it opens (base64url / id). */
  backupBlobs: Map<string, { wrappedBlob: string; keyringId: string }>;
}

export interface FakeRecovery {
  id: string;
  walletId: string;
  backupId: string;
  status: "pending" | "released" | "cancelled";
  /** Seconds until release. Set to 0 to let the release go through (the 72 hours have passed). */
  releaseIn: number;
  /** The device that started it (`webauthn_credential_id` / `webauthn_public_key`): the only one its rotation may keep. */
  recoveringCredentialId: string | null;
  recoveringPublicKey: string | null;
  /** Approved early from an existing device (Process 2d): it may add its device but never rotate (403). */
  approvedEarly: boolean;
}

/** A session: bound to the device whose credential it was issued for (setup, passkey login, a recovery's rotation). */
interface FakeSession {
  walletId: string;
  credentialId: string | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Message prefix of the 403 for a rotation naming a recovery approved early (wallet-service keyring-put.ts). */
export const RECOVERY_APPROVED_EARLY = "recovery_approved_early";

/** In-memory wallet service + press + login sites. Shapes follow the real routes the SDK calls. */
export class FakeServices {
  readonly accounts = new Map<string, FakeAccount>();
  readonly recoveries = new Map<string, FakeRecovery>();
  readonly offers = new Map<string, Json>();
  readonly claims: Json[] = [];
  readonly subCardRegistrations: Json[] = [];
  /** url -> what the site serves, for oblivious fetch. */
  readonly sites = new Map<string, { status: number; json: unknown }>();
  readonly calls: string[] = [];
  readonly fetched: string[] = [];
  /** Every keyring blob ever stored, by keyring id (base64url), as the federation keeps them. */
  readonly keyrings = new Map<string, string>();
  /** Called with each claimed card's public key (base64url), as the press would issue it. */
  onClaim: ((recipientPubkey: string) => void) | undefined;
  /**
   * The wallet service refuses a backup with no notification channel, as the real one does today (wallet-service
   * create-backup.ts:313-319). Tests that need setup to finish set it to false until D14 ships in the wallet service.
   */
  requireNotificationChannel = true;
  /** Every keyring PUT and how it ended, in order (`kind`: what the body asked for; `status`: the answer). */
  readonly keyringPuts: { walletId: string; kind: "keyring-only" | "device" | "rotation"; status: number; error?: string }[] = [];
  /** The next this many keyring-only PUTs fail with 503 (a wallet service that is down), before any check. */
  failKeyringOnlyPuts = 0;
  /** The next this many open-offer claims fail with 503 at the press, before the claim is recorded. */
  failClaims = 0;
  /**
   * The next this many open-offer claims are recorded (and the card issued, `onClaim`) but answered with 503: the press
   * took the claim and the answer was lost on the way back.
   */
  loseClaimResponses = 0;
  /** Called once, before the next keyring-only PUT is checked (for example to let another device replace the keyring). */
  beforeKeyringOnlyPut: ((walletId: string) => void) | undefined;
  private sessions = new Map<string, FakeSession>();
  /** Signed-action challenges issued by `POST /accounts/{wallet_id}/keyring/challenge`, unused (challenge -> wallet_id). */
  private challenges = new Map<string, string>();
  /** Recoveries whose one rotation was spent. */
  private spentRecoveries = new Set<string>();

  /**
   * `PUT /accounts/{wallet_id}/keyring` (wallet-service src/routes/keyring-put.ts): the whole body is a `keyring-update`
   * signed action over a fresh keyring challenge; `expected_keyring_id` must name the current keyring (409
   * `stale_keyring` otherwise); a rotation needs a released recovery of this account, used once, and a `device`; any
   * other update needs a session of this card. Only a rotation changes `service_secret`.
   */
  private putKeyring(walletId: string, body: Json, headers: Record<string, string>): Reply {
    const rotate = body.rotate_service_secret ?? true;
    const kind = rotate === true ? "rotation" : body.device !== undefined ? "device" : "keyring-only";
    const r = this.putKeyringOutcome(walletId, body, headers, rotate === true, kind);
    const error = (r.body as { error?: unknown } | undefined)?.error;
    this.keyringPuts.push({ walletId, kind, status: r.status, ...(typeof error === "string" ? { error } : {}) });
    return r;
  }

  private putKeyringOutcome(walletId: string, body: Json, headers: Record<string, string>, rotate: boolean, kind: "keyring-only" | "device" | "rotation"): Reply {
    if (kind === "keyring-only" && this.failKeyringOnlyPuts > 0) {
      this.failKeyringOnlyPuts -= 1;
      return reply(503, { error: "unavailable" });
    }
    if (kind === "keyring-only" && this.beforeKeyringOnlyPut) {
      const hook = this.beforeKeyringOnlyPut;
      this.beforeKeyringOnlyPut = undefined;
      hook(walletId);
    }
    const { challenge, signature, new_encrypted_keyring_blob: blob, expected_keyring_id: expected, recovery_id: recoveryId } = body;
    if (typeof challenge !== "string" || typeof signature !== "string" || typeof blob !== "string") return reply(400, { error: "challenge, signature, and new_encrypted_keyring_blob are all required." });
    if (typeof expected !== "string") return reply(400, { error: "expected_keyring_id is required: the current keyring_id this update replaces." });
    if (body.rotate_service_secret !== undefined && typeof body.rotate_service_secret !== "boolean") return reply(400, { error: "rotate_service_secret must be a boolean." });
    if (rotate && (typeof recoveryId !== "string" || !UUID_RE.test(recoveryId))) return reply(400, { error: "A service_secret rotation needs recovery_id." });
    if (!rotate && recoveryId !== undefined) return reply(400, { error: "recovery_id is only accepted with rotate_service_secret: true." });
    if (rotate && body.device === undefined) return reply(400, { error: "A service_secret rotation must name the device it keeps." });
    const device = body.device as { webauthn_credential_id: string; webauthn_public_key?: string; device_wrapper: string } | undefined;
    if (device !== undefined && (typeof device !== "object" || device === null || typeof device.webauthn_credential_id !== "string" || typeof device.device_wrapper !== "string")) {
      return reply(400, { error: "device must be an object." });
    }
    const acct = this.accounts.get(walletId);
    if (!acct) return reply(404, { error: "No account found for this wallet_id." });
    if (!rotate) {
      // A session of an active device of this card (requireDeviceSession); with a `device`, that device's own session.
      const session = this.activeSession(acct, headers);
      if (!session) return reply(401, { error: "A session of an active device of this card is required." });
      if (device && session.credentialId !== device.webauthn_credential_id) return reply(403, { error: "A device's wrapper can only be installed from that device's own session." });
    }
    // Signed action: the challenge is consumed even when the signature is bad.
    const issuedFor = this.challenges.get(challenge);
    this.challenges.delete(challenge);
    if (issuedFor !== walletId) return reply(401, { error: "unknown or used challenge" });
    const { challenge: _c, signature: _s, ...payload } = body;
    void _c;
    void _s;
    const message = canonicalize({ purpose: "keyring-update", challenge, payload });
    if (!mlDsa44Verify(acct.accountPublicKey, message, base64UrlToBytes(signature))) return reply(401, { error: "signature" });
    if (acct.keyringId !== expected) return reply(409, { error: "stale_keyring: expected_keyring_id is not the current keyring_id; another update replaced it." });
    if (rotate) {
      const rec = this.recoveries.get(recoveryId as string);
      if (rec && rec.walletId === walletId) {
        // Review 4 (part 1): a recovery approved early adds its device; it never rotates.
        if (rec.approvedEarly) return reply(403, { error: `${RECOVERY_APPROVED_EARLY}: this recovery was approved early from an existing device, so it adds its device and cannot rotate service_secret.` });
        // Review 2 (H1): only the device that started the recovery can complete it.
        const d = device as { webauthn_credential_id: string; webauthn_public_key?: string };
        const keyOk = rec.recoveringPublicKey !== null && (d.webauthn_public_key === undefined || d.webauthn_public_key === rec.recoveringPublicKey);
        if (rec.recoveringCredentialId === null || rec.recoveringCredentialId !== d.webauthn_credential_id || !keyOk) {
          return reply(403, { error: "This recovery was started by another device: only the device that started it can complete it." });
        }
      }
      if (!rec || rec.walletId !== walletId || rec.status !== "released" || this.spentRecoveries.has(rec.id)) {
        return reply(403, { error: "recovery_id does not name a released, unused recovery of this account." });
      }
      this.spentRecoveries.add(rec.id);
    }
    acct.keyringId = keccak256(base64UrlToBytes(blob));
    this.keyrings.set(acct.keyringId, blob);
    if (rotate && device) {
      // The account keeps only the recovering device (every other device is removed) and every earlier session ends.
      const rec = this.recoveries.get(recoveryId as string) as FakeRecovery;
      acct.deviceCredentialId = device.webauthn_credential_id;
      acct.devicePublicKey = rec.recoveringPublicKey ?? undefined;
      acct.deviceWrapper = device.device_wrapper;
      for (const [token, s] of this.sessions) if (s.walletId === walletId) this.sessions.delete(token);
    } else if (device) {
      // Its own session (checked above): the device installs its own wrapper.
      acct.deviceWrapper = device.device_wrapper;
    }
    if (rotate) acct.serviceSecret = bytesToBase64Url(testBytes("ss"));
    // A recovery's rotation returns a session for the recovering device (issued after the cutoff), which installs its
    // wrapper with it.
    let session: { session_token: string } | Record<string, never> = {};
    if (rotate) session = { session_token: this.issueSession(acct.walletId, acct.deviceCredentialId ?? null) };
    return reply(200, { service_secret: acct.serviceSecret, keyring_id: acct.keyringId, ...session });
  }

  private issueSession(walletId: string, credentialId: string | null): string {
    const token = `session-${++counter}`;
    this.sessions.set(token, { walletId, credentialId });
    return token;
  }

  /** The bearer session, if it is one of this account's active device (the fake's one device). */
  private activeSession(acct: FakeAccount, headers: Record<string, string>): FakeSession | null {
    const token = (headers.authorization ?? "").replace(/^Bearer /, "");
    const s = this.sessions.get(token);
    if (!s || s.walletId !== acct.walletId || s.credentialId === null || s.credentialId !== acct.deviceCredentialId) return null;
    return s;
  }

  /** Tests only: the session tokens the fake has issued for this card and not invalidated. */
  sessionTokensFor(walletId: string): string[] {
    return [...this.sessions].filter(([, s]) => s.walletId === walletId).map(([t]) => t);
  }

  walletService(method: string, path: string, body: Json, headers: Record<string, string>): Reply {
    this.calls.push(`ws ${method} ${path.replace(/[0-9a-f]{64}|[0-9a-f]{8}-[0-9a-f-]{27}/g, ":id")}`);
    if (method === "POST" && path === "/accounts/challenge") return reply(200, { challenge: bytesToBase64Url(testBytes("ch")), expires_at: "2099-01-01T00:00:00.000Z" });
    if (method === "POST" && path === "/accounts") {
      const walletId = body.wallet_id as string;
      const blob = body.encrypted_keyring_blob as string;
      const keyringId = keccak256(base64UrlToBytes(blob));
      const accountPublicKey = base64UrlToBytes(body.account_pubkey as string);
      // The wallet id is random (not derived from the account key): only its form is checked.
      if (!/^[0-9a-f]{64}$/.test(walletId)) return reply(400, { error: "wallet_id" });
      const ok = mlDsa44Verify(accountPublicKey, base64UrlToBytes(body.challenge as string), base64UrlToBytes(body.signature as string));
      if (!ok) return reply(401, { error: "signature" });
      const serviceSecret = bytesToBase64Url(testBytes("ss"));
      if (typeof body.webauthn_credential_id !== "string") return reply(400, { error: "webauthn_credential_id is required." });
      this.keyrings.set(keyringId, blob);
      this.accounts.set(walletId, { walletId, accountPublicKey, serviceSecret, keyringId, deviceCredentialId: body.webauthn_credential_id, backups: [], backupBlobs: new Map() });
      // The setup session is bound to the device the account was created with.
      const token = this.issueSession(walletId, body.webauthn_credential_id);
      return reply(200, { service_secret: serviceSecret, account_id: "acct", keyring_id: keyringId, session_token: token, expires_at: "2099-01-01T00:00:00.000Z" });
    }
    let m = /^\/accounts\/([0-9a-f]+)\/keyring\/challenge$/.exec(path);
    if (method === "POST" && m) {
      if (!this.accounts.has(m[1] as string)) return reply(404, { error: "No account found for this wallet_id." });
      const challenge = bytesToBase64Url(testBytes("kc"));
      this.challenges.set(challenge, m[1] as string);
      return reply(200, { challenge, expires_at: "2099-01-01T00:00:00.000Z" });
    }
    m = /^\/accounts\/([0-9a-f]+)\/keyring$/.exec(path);
    if (method === "PUT" && m) return this.putKeyring(m[1] as string, body, headers);
    m = /^\/accounts\/([0-9a-f]+)\/backups$/.exec(path);
    if (method === "POST" && m) {
      const channels = (body.notification_channels ?? {}) as Json;
      if (this.requireNotificationChannel && Object.keys(channels).length === 0) return reply(400, { error: "At least one notification channel is required." });
      const id = typeof body.backup_id === "string" ? body.backup_id : uuid();
      const acct = this.accounts.get(m[1] as string);
      acct?.backups.push(id);
      if (typeof body.wrapped_blob === "string" && typeof body.keyring_id === "string") {
        acct?.backupBlobs.set(id, { wrappedBlob: body.wrapped_blob, keyringId: body.keyring_id });
      }
      return reply(200, { backup_id: id, status: "active" });
    }
    if (method === "POST" && path === "/auth/passkey/challenge") {
      const acct = this.accounts.get(body.wallet_id as string);
      if (!acct || acct.deviceCredentialId !== body.credential_id) return reply(404, { error: "no device" });
      return reply(200, { challenge: bytesToBase64Url(testBytes("ac")), credential_id: acct.deviceCredentialId });
    }
    if (method === "POST" && path === "/auth/passkey/login") {
      const acct = this.accounts.get(body.wallet_id as string);
      if (!acct || !acct.deviceCredentialId) return reply(404, { error: "no account" });
      const token = this.issueSession(acct.walletId, acct.deviceCredentialId);
      return reply(200, { session_token: token, expires_at: "2099-01-01T00:00:00.000Z" });
    }
    m = /^\/accounts\/([0-9a-f]+)\/service-secret$/.exec(path);
    if (method === "GET" && m) {
      const acct = this.accounts.get(m[1] as string);
      if (!acct || !this.activeSession(acct, headers)) return reply(401, { error: "session" });
      return reply(200, { service_secret: acct.serviceSecret, device_wrapper: acct.deviceWrapper ?? null, keyring_id: acct.keyringId });
    }
    m = /^\/recovery\/([0-9a-f-]+)\/cancel$/.exec(path);
    if (method === "POST" && m) {
      const rec = this.recoveries.get(m[1] as string);
      if (!rec) return reply(404, { error: "no recovery" });
      if (rec.status !== "pending") return reply(410, { error: "closed" });
      const challenge = base64UrlToBytes(body.challenge as string);
      if (utf8Decode(challenge) !== rec.id) return reply(400, { error: "challenge" });
      const signed = [...this.accounts.values()].some((a) => mlDsa44Verify(a.accountPublicKey, challenge, base64UrlToBytes(body.signature as string)));
      if (!signed) return reply(401, { error: "signature" });
      rec.status = "cancelled";
      return reply(200, { cancelled: true });
    }
    m = /^\/recovery\/([0-9a-f-]+)\/release$/.exec(path);
    if (method === "GET" && m) {
      const rec = this.recoveries.get(m[1] as string);
      if (!rec) return reply(404, { error: "no recovery" });
      if (rec.status === "cancelled") return reply(410, { error: "cancelled" });
      if (rec.releaseIn > 0) return reply(425, { retry_after: rec.releaseIn }, { "retry-after": String(rec.releaseIn) });
      const acct = this.accounts.get(rec.walletId);
      const backup = acct?.backupBlobs.get(rec.backupId);
      if (!acct || !backup) return reply(404, { error: "no backup" });
      rec.status = "released";
      return reply(200, { wrapped_blob: backup.wrappedBlob, keyring_id: backup.keyringId, current_keyring_id: acct.keyringId, approved_early: false });
    }
    m = /^\/accounts\/([0-9a-f]+)\/security-challenge$/.exec(path);
    if (method === "POST" && m) {
      const acct = this.accounts.get(m[1] as string);
      if (!acct) return reply(404, { error: "no account" });
      return reply(200, { challenge: bytesToBase64Url(testBytes("sc")), allowed_credentials: [this.syncedCredential ?? ""] });
    }
    m = /^\/keyrings\/([0-9a-f]+)$/.exec(path);
    if (method === "GET" && m) {
      const blob = this.keyrings.get(m[1] as string);
      return blob ? reply(200, { encrypted_blob: blob }) : reply(404, { error: "no keyring" });
    }
    m = /^\/accounts\/([0-9a-f]+)\/recovery$/.exec(path);
    if (method === "POST" && m) {
      const id = uuid();
      this.recoveries.set(id, {
        id,
        walletId: m[1] as string,
        backupId: String(body.backup_id),
        status: "pending",
        releaseIn: 72 * 3600,
        recoveringCredentialId: typeof body.webauthn_credential_id === "string" ? body.webauthn_credential_id : null,
        recoveringPublicKey: typeof body.webauthn_public_key === "string" ? body.webauthn_public_key : null,
        approvedEarly: false,
      });
      return reply(200, { recovery_id: id, expires_at: "2099-01-04T00:00:00.000Z" });
    }
    if (method === "GET" && path === "/fetch") {
      const url = body.url as string;
      this.fetched.push(url);
      const site = this.sites.get(url);
      if (!site) return reply(502, { error: "FETCH_UPSTREAM_STATUS", upstream_status: 404 });
      return reply(200, { status: site.status, content_type: "application/json", body: bytesToBase64Url(jsonToBytes(site.json)) });
    }
    return reply(404, { error: `fake wallet service: no route ${method} ${path}` });
  }

  /** The synced passkey's credential id (base64url), named in recovery security challenges. */
  syncedCredential: string | undefined;

  press(method: string, path: string, body: Json): Reply {
    this.calls.push(`press ${method} ${path.replace(/0x[0-9a-f]+/, ":id")}`);
    const m = /^\/api\/open-offer\/0x([0-9a-f]{64})$/.exec(path);
    if (method === "GET" && m) {
      const offer = this.offers.get(m[1] as string);
      return offer ? reply(200, offer) : reply(404, { error: "no offer" });
    }
    if (method === "POST" && path === "/api/open-offer/claim") {
      if (this.failClaims > 0) {
        this.failClaims -= 1;
        return reply(503, { error: "unavailable" });
      }
      this.claims.push(body);
      const recipient = (body.claim_payload as Json | undefined)?.recipient_pubkey;
      if (typeof recipient === "string") this.onClaim?.(recipient);
      if (this.loseClaimResponses > 0) {
        this.loseClaimResponses -= 1;
        return reply(503, { error: "unavailable" });
      }
      return reply(200, {
        card_cid: "card-cid",
        scip: { card_cid: "card-cid", policy_log_entry_index: 1, policy_log_root_at_inclusion: "root", issued_at: "2026-12-16T00:00:00.000Z", press_signature: { public_key: "p", signature: "s" } },
      });
    }
    if (method === "POST" && path === "/api/sub-card/register") {
      this.subCardRegistrations.push(body);
      return reply(200, { sub_card_doc_cid: "sub-card-cid", tx_hash: "0x01" });
    }
    return reply(404, { error: `fake press: no route ${method} ${path}` });
  }
}

// ---------------------------------------------------------------------------------------------------------------------

export interface FakeNetwork {
  services: FakeServices;
  fetch: TransportFetch;
  /** Every URL the transport fetched directly (relay posts and key-config gets). */
  urls: string[];
  walletServiceKeyConfig: OhttpKeyConfig;
  pressKeyConfig: OhttpKeyConfig;
}

/** The relay, both gateways and the press's key-config endpoint, behind one `fetch`. */
export async function createFakeNetwork(services = new FakeServices()): Promise<FakeNetwork> {
  const ws = await hpkeGenerateKeyConfig();
  const press = await hpkeGenerateKeyConfig();
  const urls: string[] = [];
  const keyConfigJson = (c: typeof ws.config, targetId: string) => ({ kemId: c.kemId, kdfId: c.kdfId, aeadId: c.aeadId, publicKey: bytesToBase64Url(c.publicKey), targetId });
  const respond = (status: number, json: unknown) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: new Map<string, string>(),
    json: async () => json,
    arrayBuffer: async () => jsonToBytes(json).buffer,
  });

  const fetchImpl = async (input: unknown, init?: { method?: string; body?: unknown }) => {
    const url = String(input);
    urls.push(url);
    if (url === `${PRESS}/ohttp/key-config`) return respond(200, keyConfigJson(press.config, PRESS_TARGET));
    if (url === `${WS}/ohttp/key-config`) return respond(200, keyConfigJson(ws.config, WS_TARGET));
    const m = /^https:\/\/relay\.test\/ohttp\/([a-z-]+)$/.exec(url);
    if (!m || init?.method !== "POST" || typeof init.body !== "string") return respond(404, { error: "not found" });
    const target = m[1];
    const secret = target === WS_TARGET ? ws.secretKey : target === PRESS_TARGET ? press.secretKey : null;
    if (!secret) return respond(404, { error: "unknown target" });
    const sealed = JSON.parse(init.body) as { enc: string; ciphertext: string };
    const opened = await hpkeOpen(secret, { enc: base64UrlToBytes(sealed.enc), ciphertext: base64UrlToBytes(sealed.ciphertext) });
    const env = bytesToJson(opened.plaintext) as { path: string; method: string; headers: Record<string, string>; body?: string };
    const body = env.body ? (bytesToJson(base64UrlToBytes(env.body)) as Json) : {};
    const r = target === WS_TARGET ? services.walletService(env.method, env.path, body, env.headers ?? {}) : services.press(env.method, env.path, body);
    const out = { status: r.status, headers: r.headers ?? {}, ...(r.body !== undefined ? { body: bytesToBase64Url(jsonToBytes(r.body)) } : {}) };
    const resp = await opened.sealResponse(jsonToBytes(out));
    return respond(200, { nonce: bytesToBase64Url(resp.nonce), ciphertext: bytesToBase64Url(resp.ciphertext) });
  };

  return {
    services,
    fetch: fetchImpl as unknown as TransportFetch,
    urls,
    walletServiceKeyConfig: keyConfigJson(ws.config, WS_TARGET),
    pressKeyConfig: keyConfigJson(press.config, PRESS_TARGET),
  };
}

/** The test environment, with both key configs pinned as given (pass a network's, or null to leave one out). */
export function testEnvironment(pins: { walletServiceKeyConfig: OhttpKeyConfig | null; pressKeyConfig: OhttpKeyConfig | null }): Environment {
  return {
    name: "dev",
    pressUrl: PRESS,
    walletServiceUrl: WS,
    relayUrl: RELAY,
    walletServiceKeyConfig: pins.walletServiceKeyConfig,
    pressKeyConfig: pins.pressKeyConfig,
    loginRouterUrl: null,
    chainId: 421614,
    myCardsOrigin: "https://my.test",
    core: "sdk",
  };
}

// ---------------------------------------------------------------------------------------------------------------------

export function memoryStorage(): StorageProvider & { store: Map<string, Uint8Array> } {
  const store = new Map<string, Uint8Array>();
  return {
    store,
    get: async (k) => store.get(k)?.slice(),
    set: async (k, v) => {
      store.set(k, v.slice());
    },
    delete: async (k) => {
      store.delete(k);
    },
  };
}

/**
 * An in-process `WalletLock` that refuses the names the app's lock refuses (adapters `assertLockName`, the same
 * pattern as `APP_LOCK_NAME_SHAPE`; instance-lock.test.ts keeps them equal), so a name the real lock would throw on
 * fails here too.
 */
export function inProcessLock(): WalletLock & { held: string[]; taken: string[] } {
  const tails = new Map<string, Promise<unknown>>();
  const held: string[] = [];
  /** Every lock name ever requested, in order. */
  const taken: string[] = [];
  return {
    held,
    taken,
    async withLock<T>(name: string, fn: () => Promise<T> | T): Promise<T> {
      if (typeof name !== "string" || !APP_LOCK_NAME_SHAPE.test(name)) throw new TypeError("instance-lock: invalid lock name");
      taken.push(name);
      const prev = tails.get(name) ?? Promise.resolve();
      let done!: () => void;
      const mine = new Promise<void>((r) => (done = r));
      tails.set(name, prev.then(() => mine));
      await prev;
      held.push(name);
      try {
        return await fn();
      } finally {
        held.pop();
        done();
      }
    },
  };
}

export function fakeWalletAppCard(): WalletAppCardIdentity {
  const kp = mlDsa44GenerateKeypair();
  return { cardPointer: keccak256(kp.publicKey), publicKey: kp.publicKey, sign: (m) => mlDsa44Sign(kp.secretKey, m) };
}

/** A verification result for a card that checks out (or not), with a two-link chain. */
export function verification(address: string, pubkey: string, good: boolean, extra: Partial<CardVerificationResult> = {}): CardVerificationResult {
  return {
    signer_card: address,
    signature_valid: null,
    protocol_version: "0.1",
    scope_clean: "skipped",
    chain_reaches_trusted_root: good,
    chain_card_addresses: [address, "ee".repeat(32)],
    app_card_chain_valid: "skipped",
    revocation: { status: good ? "not_revoked" : "unknown", code: null, effective_date: null, data_freshness_seconds: 0 },
    was_valid_at_signing_time: "skipped",
    is_currently_valid: good ? true : "skipped",
    log_updates: [],
    policy_compliant: "skipped",
    policy_match: null,
    press_subsequently_revoked: false,
    non_compliance_reported: false,
    addressed_to_verifier: false,
    errors: [],
    annotations: [],
    chain: [
      { card_address: address, public_key: pubkey, card_content: { card_type: "Member" } },
      { card_address: "ee".repeat(32), public_key: "issuer-pubkey", card_content: { card_type: "Organizer" } },
    ],
    ...extra,
  } as CardVerificationResult;
}

export interface FakeChain extends ChainReader {
  /** Addresses the verifier reports as fully verified (others: chain did not complete). */
  trusted: Set<string>;
  /** Server card public keys (base64url) whose server card checks out for SITE. */
  serverCards: Set<string>;
  verifyDelayMs: number;
  /** While true, every registry read of a card entry fails (RPC down). */
  failCardEntries: boolean;
  policy: Json;
  /** Claims so far per open offer id (what `getOpenOfferUseCount` reports). */
  useCounts: Map<string, number>;
  /** Puts a held card on the fake chain (registered, decryptable head) so login matching can read its fields. */
  registerCard(pubkeyB64: string, fields: Json): Promise<void>;
}

interface SubtleLike {
  importKey(format: "raw", key: Uint8Array, alg: { name: string }, extractable: boolean, usages: string[]): Promise<unknown>;
  encrypt(alg: { name: string; iv: Uint8Array }, key: unknown, data: Uint8Array): Promise<ArrayBuffer>;
}

const sleep = (ms: number) => new Promise<void>((r) => (globalThis as unknown as { setTimeout(f: () => void, ms: number): void }).setTimeout(r, ms));

export function fakeChain(): FakeChain {
  const trusted = new Set<string>();
  const serverCards = new Set<string>();
  /** address -> the card's encrypted head (AES-256-GCM under hkdf(pubkey, "card-content-v1"), nonce first). */
  const registered = new Map<string, Uint8Array>();
  const useCounts = new Map<string, number>();
  const self: Partial<FakeChain> = {
    trusted,
    useCounts,
    serverCards,
    verifyDelayMs: 0,
    failCardEntries: false,
    policy: { name: "Maple Street Farm", card_type: "Member" },
    async registerCard(pubkeyB64: string, fields: Json) {
      const pubkey = base64UrlToBytes(pubkeyB64);
      const subtle = (globalThis as unknown as { crypto: { subtle: SubtleLike } }).crypto.subtle;
      const key = await subtle.importKey("raw", hkdfSha3256(pubkey, "card-content-v1"), { name: "AES-GCM" }, false, ["encrypt"]);
      const iv = testBytes("iv").slice(0, 12);
      const ct = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv }, key, jsonToBytes(fields)));
      const out = new Uint8Array(12 + ct.length);
      out.set(iv);
      out.set(ct, 12);
      registered.set(keccak256(pubkey), out);
    },
  };
  const rpc: RpcProvider = {
    getCardEntry: async (address: string) => {
      if (self.failCardEntries) throw new Error("fake rpc: unavailable");
      const held = registered.get(address.toLowerCase().replace(/^0x/, ""));
      return { log_head_cid: held ? `head-${address}` : "cid", policy_address: POLICY_ADDRESS, last_press_address: PRESS_ADDRESS, forward_to: null, exists: held !== undefined };
    },
    isPolicyAuthorizer: async () => false,
    getPressAuthorization: async (policy, press) =>
      policy === POLICY_ADDRESS && press === PRESS_ADDRESS ? { press_public_key: "x", mldsa44_key_hash: "y", active: true, authorized_at: "2026-01-01T00:00:00.000Z", revoked_at: null } : null,
    getSubCardEntry: async () => null,
    getCardEventLog: async () => [],
    getEasAnnotations: async () => [],
    getOpenOfferUseCount: async (offerId: string) => useCounts.get(offerId) ?? 0,
  } as RpcProvider;
  const context: ChainContext = {
    rpc,
    ipfs: {
      fetch: async (cid: string) => {
        if (cid === "policy-cid") return jsonToBytes(self.policy);
        const head = cid.startsWith("head-") ? registered.get(cid.slice(5)) : undefined;
        if (head) return head;
        throw new Error("not found");
      },
    },
  };
  const verifier = {
    verifyCard: async (address: string, opts?: { pubkey?: string }) => {
      if (self.verifyDelayMs) await sleep(self.verifyDelayMs);
      return verification(address, opts?.pubkey ?? "", trusted.has(address));
    },
    verifyServerCard: async (pubkey: string, opts: { origin: string }) =>
      serverCards.has(pubkey) && opts.origin === SITE
        ? { valid: true, server_card: keccak256(base64UrlToBytes(pubkey)), login_service_card: "ab".repeat(32), login_service_card_pubkey: "x", domain: "site.test", login_service: verification("ab".repeat(32), "x", true), warnings: [] }
        : { valid: false, code: "LOGIN_REQUESTER_NOT_SERVER_CARD", reason: "unknown server card" },
  } as unknown as CardVerifier;
  Object.assign(self, {
    verifier,
    context,
    offerAddresses: async () => ({ policyAddress: POLICY_ADDRESS, pressAddress: PRESS_ADDRESS }),
  });
  return self as FakeChain;
}

/** A signed AuthenticationRequest served by the fake site at `${SITE}/req/<name>`. */
export function serveLoginRequest(
  services: FakeServices,
  chain: FakeChain,
  name: string,
  opts: { now: Date; badSignature?: boolean; trustedServer?: boolean; policy?: string; expiresInMs?: number } = { now: new Date() }
): string {
  const kp = mlDsa44GenerateKeypair();
  const pubkey = bytesToBase64Url(kp.publicKey);
  if (opts.trustedServer !== false) chain.serverCards.add(pubkey);
  const unsigned = {
    version: "2",
    dcql_query: { credentials: [{ id: "card", format: "mcard", meta: { policies: [{ id: opts.policy ?? POLICY_ADDRESS }] } }] },
    expires_at: new Date(opts.now.getTime() + (opts.expiresInMs ?? 5 * 60_000)).toISOString(),
    nonce: `nonce-${name}`,
    purpose: "Sign in to the site",
    requester_card: keccak256(kp.publicKey),
    requester_pubkey: pubkey,
    response_mode: "form_post",
    response_uri: `${SITE}/callback`,
    state: `state-${name}`,
    statement: "Log in to site.test",
  };
  const sig = mlDsa44Sign(kp.secretKey, signingBytes(unsigned as never, "request_signature" as never));
  const request = { ...unsigned, request_signature: bytesToBase64Url(opts.badSignature ? sig.map((b, i) => (i === 0 ? b ^ 1 : b)) : sig) };
  const url = `${SITE}/req/${name}`;
  services.sites.set(url, { status: 200, json: request });
  return `https://my.test/login#request_uri=${encodeURIComponent(url)}`;
}


/** A signed open offer, hosted by the fake press, from an issuer the fake chain trusts. Returns both link forms. */
export function hostOffer(
  services: FakeServices,
  chain: FakeChain,
  fields: Partial<Pick<SignedOpenCardOffer, "max_acceptances" | "expires_at" | "redirect_url" | "display_message">> = {}
): { offerId: string; hostedLink: string; inlineLink: string; issuerCard: string } {
  const kp = mlDsa44GenerateKeypair();
  const issuerCard = keccak256(kp.publicKey);
  chain.trusted.add(issuerCard);
  const unsigned = {
    offer_type: "open" as const,
    policy_id: "policy-cid",
    press_card: "press-card-pointer",
    issuer_card: issuerCard,
    issuer_pubkey: bytesToBase64Url(kp.publicKey),
    max_acceptances: 25,
    expires_at: "2099-01-01T00:00:00.000Z",
    proposed_fields: { card_type: "Member" },
    ...fields,
  };
  const offer: SignedOpenCardOffer = { ...unsigned, issuer_signature: bytesToBase64Url(mlDsa44Sign(kp.secretKey, canonicalize(unsigned))) };
  const offerId = keccak256(canonicalize(offer));
  services.offers.set(offerId, offer as unknown as Json);
  return {
    offerId,
    issuerCard,
    hostedLink: `mcard://claim?o=${offerId}&p=${encodeURIComponent(PRESS)}`,
    inlineLink: `mcard://claim?o=${bytesToBase64Url(jsonToBytes(offer))}`,
  };
}
