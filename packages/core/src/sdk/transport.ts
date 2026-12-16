/**
 * The one way SdkCore reaches the network for protocol calls: `HpkeObliviousProtocolTransport` (app_sdk.md §4.7) with
 * the wallet service's OHTTP key config pinned in `use` mode, wrapped in a guard.
 *
 * - The wallet service is only ever reached through the relay, sealed to the pinned key; its `/ohttp/key-config` is
 *   never fetched (oblivious_transport.md §Browser Clients and Pinned Key Configurations). Login-site fetches go through
 *   the wallet service's gateway (`GET /fetch`), so they inherit the same property (§Oblivious Fetch).
 * - `bypass: true` (direct HTTPS) is refused, whoever asks: SDK functions, SdkCore or a future caller.
 * - Press destinations are limited to the configured press. A press origin comes from an invite link the holder was
 *   sent, so without this check a link could make this device contact any host (the press key config is fetched from
 *   the press itself). v1 has one press; a list replaces the single origin when there are more.
 */
import {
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

/** Checks the environment and returns what the transport needs. Throws `SdkCoreConfigError` with a fixed message. */
export function transportConfigFrom(env: Environment): TransportConfig {
  const walletServiceUrl = httpsBase("walletServiceUrl", env.walletServiceUrl);
  const relayUrl = httpsBase("relayUrl", env.relayUrl);
  const pressOrigin = (parseUrl(httpsBase("pressUrl", env.pressUrl)) as NonNullable<ReturnType<typeof parseUrl>>).origin;
  const pin = env.walletServiceKeyConfig;
  if (pin === null) {
    throw new SdkCoreConfigError(
      "SdkCore: the environment has no walletServiceKeyConfig. SdkCore will not start without the wallet service's OHTTP key config pinned in the build (use mode)."
    );
  }
  const ints = [pin.kemId, pin.kdfId, pin.aeadId];
  if (!ints.every((n) => Number.isInteger(n) && n >= 0 && n <= 0xffff)) {
    throw new SdkCoreConfigError("SdkCore: walletServiceKeyConfig has an invalid kemId, kdfId or aeadId.");
  }
  if (typeof pin.publicKey !== "string" || !BASE64URL.test(pin.publicKey) || typeof pin.targetId !== "string" || pin.targetId === "") {
    throw new SdkCoreConfigError("SdkCore: walletServiceKeyConfig needs a base64url publicKey and a targetId.");
  }
  return { walletServiceUrl, relayUrl, pressOrigin, walletServiceKeyConfig: pin };
}

/** Called before each request goes out, with the destination kind and the path only (never a body). */
export type RequestObserver = (destination: ObliviousDestination["kind"], method: RequestOptions["method"], path: string) => void;

export class BypassRefusedError extends Error {
  constructor() {
    super("SdkCore transport: direct (bypass) requests are refused; every call goes through the relay.");
    this.name = "BypassRefusedError";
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
  const inner = new HpkeObliviousProtocolTransport({
    relayBaseUrl: config.relayUrl,
    walletServiceBaseUrl: config.walletServiceUrl,
    pinnedKeyConfigs: {
      [config.walletServiceUrl]: {
        kemId: config.walletServiceKeyConfig.kemId,
        kdfId: config.walletServiceKeyConfig.kdfId,
        aeadId: config.walletServiceKeyConfig.aeadId,
        publicKey: config.walletServiceKeyConfig.publicKey,
        targetId: config.walletServiceKeyConfig.targetId,
        mode: "use",
      },
    },
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  if (inner.keyConfigPinned({ kind: "wallet_service" }) !== true) {
    throw new SdkCoreConfigError("SdkCore: the wallet service key config did not pin in use mode.");
  }
  const guarded: ObliviousProtocolTransport = {
    request(destination: ObliviousDestination, req: RequestOptions): Promise<ObliviousResponse> {
      if (req.bypass) return Promise.reject(new BypassRefusedError());
      if (destination.kind === "press") {
        const origin = typeof destination.baseUrl === "string" ? (parseHttpsUrl(destination.baseUrl)?.origin ?? null) : null;
        if (origin !== config.pressOrigin) return Promise.reject(new PressNotAllowedError());
      } else if (destination.kind !== "wallet_service") {
        return Promise.reject(new PressNotAllowedError());
      }
      try {
        options.observe?.()?.(destination.kind, req.method, req.path);
      } catch {
        /* an observer never affects the request */
      }
      return inner.request(destination, { ...req, bypass: false });
    },
    keyConfigPinned: (destination: ObliviousDestination) => inner.keyConfigPinned(destination),
  };
  return guarded;
}
