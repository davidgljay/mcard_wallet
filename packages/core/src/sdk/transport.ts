/**
 * The one way SdkCore reaches the network for protocol calls: `HpkeObliviousProtocolTransport` (app_sdk.md §4.7) with
 * the wallet service's OHTTP key config pinned in `use` mode, wrapped in a guard.
 *
 * - The wallet service is only ever reached through the relay, sealed to the pinned key; its `/ohttp/key-config` is
 *   never fetched (oblivious_transport.md §Browser Clients and Pinned Key Configurations). Login-site fetches go through
 *   the wallet service's gateway (`GET /fetch`), so they inherit the same property (§Oblivious Fetch).
 * - `bypass: true` (direct HTTPS) is refused, whoever asks: SDK functions, SdkCore or a future caller.
 * - Press destinations are limited to the configured press, whose key config is pinned in `use` mode too, so the press's
 *   `/ohttp/key-config` is never fetched either: nothing but the relay is ever contacted. A press origin comes from an
 *   invite link the holder was sent, so without this check a link could make this device contact any host. v1 has one
 *   press; a list replaces the single origin when there are more.
 * - A fetch failure inside the transport (the browser's `TypeError`) is re-thrown as `TransportNetworkError`, so a
 *   `TypeError` from anywhere else (a programming error) is never mistaken for "offline" (classify.ts).
 */
import {
  base64UrlToBytes,
  HpkeObliviousProtocolTransport,
  type ObliviousDestination,
  type ObliviousProtocolTransport,
  type ObliviousResponse,
  type RequestOptions,
  type HpkeObliviousProtocolTransportOptions,
} from "@membership-card-protocol/app-sdk";
import type { Environment, OhttpKeyConfig } from "../config/environment";
import { SdkCoreConfigError } from "./errors";
import { parseHttpsUrl, parseUrl } from "./runtime";

export type TransportFetch = HpkeObliviousProtocolTransportOptions["fetch"];

/** What SdkCore needs from the environment, checked. */
export interface TransportConfig {
  readonly walletServiceUrl: string;
  readonly relayUrl: string;
  /** Origin of the one press this build talks to. */
  readonly pressOrigin: string;
  readonly walletServiceKeyConfig: OhttpKeyConfig;
  readonly pressKeyConfig: OhttpKeyConfig;
}

function httpsBase(name: string, value: string | null): string {
  if (value === null) throw new SdkCoreConfigError(`SdkCore: the environment has no ${name}.`);
  const url = parseUrl(value);
  if (!url) throw new SdkCoreConfigError(`SdkCore: the environment's ${name} is not a URL.`);
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    throw new SdkCoreConfigError(`SdkCore: the environment's ${name} must be a plain https URL.`);
  }
  return url.href.replace(/\/$/, "");
}

const BASE64URL = /^[A-Za-z0-9_-]+$/;
/** The relay forwards to `/ohttp/{targetId}`: one path segment, no dot segments, nothing to escape. */
const TARGET_ID = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;
/** An X25519 public key (the KEM every key config here uses) is 32 bytes. */
const X25519_PUBLIC_KEY_BYTES = 32;

function decodedLength(b64url: string): number {
  try {
    return base64UrlToBytes(b64url).length;
  } catch {
    return -1;
  }
}

function checkPin(name: string, pin: OhttpKeyConfig | null): OhttpKeyConfig {
  if (pin === null) {
    throw new SdkCoreConfigError(
      `SdkCore: the environment has no ${name}. SdkCore will not start without the OHTTP key config pinned in the build (use mode).`
    );
  }
  const ints = [pin.kemId, pin.kdfId, pin.aeadId];
  if (!ints.every((n) => Number.isInteger(n) && n >= 0 && n <= 0xffff)) {
    throw new SdkCoreConfigError(`SdkCore: ${name} has an invalid kemId, kdfId or aeadId.`);
  }
  if (typeof pin.publicKey !== "string" || !BASE64URL.test(pin.publicKey) || typeof pin.targetId !== "string" || pin.targetId === "") {
    throw new SdkCoreConfigError(`SdkCore: ${name} needs a base64url publicKey and a targetId.`);
  }
  if (decodedLength(pin.publicKey) !== X25519_PUBLIC_KEY_BYTES) {
    throw new SdkCoreConfigError(`SdkCore: ${name}'s publicKey must be a 32-byte X25519 key.`);
  }
  if (!TARGET_ID.test(pin.targetId)) {
    throw new SdkCoreConfigError(`SdkCore: ${name}'s targetId must be one URL path segment (letters, digits, '.', '_', '-').`);
  }
  return pin;
}

/** Checks the environment and returns what the transport needs. Throws `SdkCoreConfigError` with a fixed message. */
export function transportConfigFrom(env: Environment): TransportConfig {
  const walletServiceUrl = httpsBase("walletServiceUrl", env.walletServiceUrl);
  const relayUrl = httpsBase("relayUrl", env.relayUrl);
  const pressOrigin = (parseUrl(httpsBase("pressUrl", env.pressUrl)) as NonNullable<ReturnType<typeof parseUrl>>).origin;
  const walletServiceKeyConfig = checkPin("walletServiceKeyConfig", env.walletServiceKeyConfig);
  const pressKeyConfig = checkPin("pressKeyConfig", env.pressKeyConfig);
  return { walletServiceUrl, relayUrl, pressOrigin, walletServiceKeyConfig, pressKeyConfig };
}

/** Called before each request goes out, with the destination kind and the path only (never a body). */
export type RequestObserver = (destination: ObliviousDestination["kind"], method: RequestOptions["method"], path: string) => void;

export class BypassRefusedError extends Error {
  constructor() {
    super("SdkCore transport: direct (bypass) requests are refused; every call goes through the relay.");
    this.name = "BypassRefusedError";
  }
}

/** The network failed under the transport (fetch rejected). Fixed text; the original error is not kept. */
export class TransportNetworkError extends Error {
  constructor() {
    super("SdkCore transport: the network request failed.");
    this.name = "TransportNetworkError";
  }
}

export class PressNotAllowedError extends Error {
  constructor() {
    super("SdkCore transport: only the configured press may be contacted.");
    this.name = "PressNotAllowedError";
  }
}

/** Builds the pinned transport and wraps it in the guard. Throws `SdkCoreConfigError` if the pin does not take. */
export function createGuardedTransport(
  config: TransportConfig,
  options: { fetch?: TransportFetch; observe?: () => RequestObserver | undefined } = {}
): ObliviousProtocolTransport {
  const usePin = (pin: OhttpKeyConfig) => ({ kemId: pin.kemId, kdfId: pin.kdfId, aeadId: pin.aeadId, publicKey: pin.publicKey, targetId: pin.targetId, mode: "use" as const });
  const inner = new HpkeObliviousProtocolTransport({
    relayBaseUrl: config.relayUrl,
    walletServiceBaseUrl: config.walletServiceUrl,
    pinnedKeyConfigs: {
      [config.walletServiceUrl]: usePin(config.walletServiceKeyConfig),
      [config.pressOrigin]: usePin(config.pressKeyConfig),
    },
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  if (inner.keyConfigPinned({ kind: "wallet_service" }) !== true) {
    throw new SdkCoreConfigError("SdkCore: the wallet service key config did not pin in use mode.");
  }
  if (inner.keyConfigPinned({ kind: "press", baseUrl: config.pressOrigin }) !== true) {
    throw new SdkCoreConfigError("SdkCore: the press key config did not pin in use mode.");
  }
  const guarded: ObliviousProtocolTransport = {
    request(destination: ObliviousDestination, req: RequestOptions): Promise<ObliviousResponse> {
      if (req.bypass) return Promise.reject(new BypassRefusedError());
      if (destination.kind === "press") {
        const origin = typeof destination.baseUrl === "string" ? (parseHttpsUrl(destination.baseUrl)?.origin ?? null) : null;
        if (origin !== config.pressOrigin) return Promise.reject(new PressNotAllowedError());
        // The same origin under another base (a path) would miss the pin and fetch a key config: refused too.
        if (inner.keyConfigPinned(destination) !== true) return Promise.reject(new PressNotAllowedError());
      } else if (destination.kind !== "wallet_service") {
        return Promise.reject(new PressNotAllowedError());
      }
      try {
        options.observe?.()?.(destination.kind, req.method, req.path);
      } catch {
        /* an observer never affects the request */
      }
      return inner.request(destination, { ...req, bypass: false }).catch((e: unknown) => {
        // fetch() rejects with a TypeError when the network is down or CORS/CSP refuses the request.
        if (typeof e === "object" && e !== null && (e as { name?: unknown }).name === "TypeError") throw new TransportNetworkError();
        throw e;
      });
    },
    keyConfigPinned: (destination: ObliviousDestination) => inner.keyConfigPinned(destination),
  };
  return guarded;
}
