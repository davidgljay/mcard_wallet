/**
 * Where each build talks to. Public addresses only: no secret, token or key belongs in this file.
 * `null` means "not known yet"; code must check `isConfigured` before using an address.
 */
export type EnvironmentName = "dev" | "prod";

/**
 * A destination's OHTTP key configuration, as it publishes it at `GET /ohttp/key-config` (app_sdk.md §4.7). Public data:
 * an X25519 public key and the target id the relay forwards to. The app ships it and uses it as is (`use` mode), so the
 * wallet service's key-config endpoint is never fetched (oblivious_transport.md §Browser Clients and Pinned Key
 * Configurations; required for oblivious fetch, §Oblivious Fetch).
 */
export interface OhttpKeyConfig {
  readonly kemId: number;
  readonly kdfId: number;
  readonly aeadId: number;
  /** base64url X25519 public key. */
  readonly publicKey: string;
  readonly targetId: string;
}

/** Which `WalletCore` the app shell builds. */
export type CoreChoice = "mock" | "sdk";

export interface Environment {
  readonly name: EnvironmentName;
  /** The press (card log service). */
  readonly pressUrl: string | null;
  /** The wallet service (backup and recovery). */
  readonly walletServiceUrl: string | null;
  /** The relay. */
  readonly relayUrl: string | null;
  /**
   * The wallet service's OHTTP key config, pinned in the build (`use` mode). `SdkCore` refuses to start without it: every
   * wallet-service call, and every login-site fetch through the service's gateway, is sealed to this key.
   */
  readonly walletServiceKeyConfig: OhttpKeyConfig | null;
  /**
   * The press's OHTTP key config, pinned in the build (`use` mode) like the wallet service's. `SdkCore` refuses to start
   * without it, so the press's `/ohttp/key-config` is never fetched directly (a direct fetch would tell the press, and
   * anyone on the path, this device's address and that it is about to use the press).
   */
  readonly pressKeyConfig: OhttpKeyConfig | null;
  /** The static login router that sends a login request to the right wallet. */
  readonly loginRouterUrl: string | null;
  /** The chain the contracts are on. */
  readonly chainId: number;
  /** Where the My Cards web app is served; also the passkey relying-party origin for the web build. */
  readonly myCardsOrigin: string;
  /** Which core the shell builds. `sdk` needs `walletServiceKeyConfig` and `pressKeyConfig` (see `selectCore`). */
  readonly core: CoreChoice;
}

const DEV: Environment = {
  name: "dev",
  // Workers on the account's `membershipcard` workers.dev subdomain (commit b5deb020 names the prod ones the same way).
  // Both hosts answered on 2026-12-06 (wallet-service-dev /health 200; press-dev served a Worker 404 at /health).
  pressUrl: "https://press-dev.membershipcard.workers.dev",
  walletServiceUrl: "https://wallet-service-dev.membershipcard.workers.dev",
  // relay/DEPLOYMENT.md documents dev.relay.membershipcard.io/health, but the name did not resolve on 2026-12-06.
  // TODO(0.1 spike): confirm the dev relay is up before SdkCore uses it.
  relayUrl: "https://dev.relay.membershipcard.io",
  // TODO(2.4): fill in from the dev wallet service's `GET /ohttp/key-config` once it is deployed with a stable key, then
  // set `core: "sdk"`. Until then the shell builds MockCore.
  walletServiceKeyConfig: null,
  // TODO(2.4): fill in from the dev press's `GET /ohttp/key-config` with the wallet service's pin.
  pressKeyConfig: null,
  // TODO(Open Question 4): the router's dev address is not decided.
  loginRouterUrl: null,
  chainId: 421614, // Arbitrum Sepolia
  myCardsOrigin: "https://my-dev.membershipcard.io",
  core: "mock",
};

const PROD: Environment = {
  name: "prod",
  // TODO(4.x): prod is not deployed (D3, Phase 4). All four stay null until it is.
  pressUrl: null,
  walletServiceUrl: null,
  relayUrl: null,
  walletServiceKeyConfig: null,
  pressKeyConfig: null,
  // Proposed in the strategic plan, Open Question 4: login.membershipcard.io. Not decided, and nothing is deployed there.
  // TODO(4.x): set once the router is deployed.
  loginRouterUrl: null,
  chainId: 42161, // Arbitrum One
  myCardsOrigin: "https://my.membershipcard.io",
  // Prod never runs the mock (selectCore refuses it). Until prod is deployed and pinned, SdkCore refuses to start here
  // (SdkCoreConfigError), so a prod build fails loudly instead of showing fixture cards.
  core: "sdk",
};

/** The proposed prod address of the login router (strategic plan, Open Question 4). Proposed only; do not use it as a live address. */
export const PROPOSED_PROD_LOGIN_ROUTER_HOST = "login.membershipcard.io";

export function getEnvironment(name: EnvironmentName): Environment {
  return name === "dev" ? DEV : PROD;
}

/** True when every service address is known. The chain id and web origin are always set. */
export function isConfigured(env: Environment): boolean {
  return env.pressUrl !== null && env.walletServiceUrl !== null && env.relayUrl !== null && env.loginRouterUrl !== null;
}

/** A prod environment that asks for the mock core. Fixed text, safe for the error reporter. */
export class MockCoreInProdError extends Error {
  constructor() {
    super("The prod environment must never run MockCore (fixture cards in place of the holder's own).");
    this.name = "MockCoreInProdError";
  }
}

/**
 * The core the shell should build. `sdk` only when the environment asks for it; nothing falls back to the mock
 * silently. An `sdk` build without the service addresses or the pinned key configs is refused when the shell
 * constructs SdkCore (`SdkCoreConfigError`), so a half-configured build never runs custody code against a guessed
 * setup and never quietly shows fixture data in its place. Dev says `mock` until the dev keys are pinned.
 *
 * Throws `MockCoreInProdError` for a prod environment that asks for `mock`: prod never shows fixture data.
 */
export function selectCore(env: Environment): CoreChoice {
  if (env.name === "prod" && env.core !== "sdk") throw new MockCoreInProdError();
  return env.core === "sdk" ? "sdk" : "mock";
}
