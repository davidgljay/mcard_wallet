/**
 * Where each build talks to. Public addresses only: no secret, token or key belongs in this file.
 * `null` means "not known yet"; code must check `isConfigured` before using an address.
 */
export type EnvironmentName = "dev" | "prod";

export interface Environment {
  readonly name: EnvironmentName;
  /** The press (card log service). */
  readonly pressUrl: string | null;
  /** The wallet service (backup and recovery). */
  readonly walletServiceUrl: string | null;
  /** The relay. */
  readonly relayUrl: string | null;
  /** The static login router that sends a login request to the right wallet. */
  readonly loginRouterUrl: string | null;
  /** The chain the contracts are on. */
  readonly chainId: number;
  /** Where the My Cards web app is served; also the passkey relying-party origin for the web build. */
  readonly myCardsOrigin: string;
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
  // TODO(Open Question 4): the router's dev address is not decided.
  loginRouterUrl: null,
  chainId: 421614, // Arbitrum Sepolia
  myCardsOrigin: "https://my-dev.membershipcard.io",
};

const PROD: Environment = {
  name: "prod",
  // TODO(4.x): prod is not deployed (D3, Phase 4). All four stay null until it is.
  pressUrl: null,
  walletServiceUrl: null,
  relayUrl: null,
  // Proposed in the strategic plan, Open Question 4: login.membershipcard.io. Not decided, and nothing is deployed there.
  // TODO(4.x): set once the router is deployed.
  loginRouterUrl: null,
  chainId: 42161, // Arbitrum One
  myCardsOrigin: "https://my.membershipcard.io",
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
