import { selectCore, type Environment, type WalletCore } from "@mcard/core";
import { MockCore, type MockScenario } from "@mcard/core/mock";
import { SdkCore } from "@mcard/core/sdk";
import { createSdkProviders, getInstanceLock } from "@mcard/adapters";

export interface WalletCoreDeps {
  /** Unexpected exceptions, for the sanitising error reporter. */
  readonly reportError?: (error: unknown) => void;
  /** Which fixture world MockCore shows. Ignored by SdkCore. */
  readonly mockScenario?: MockScenario;
}

/** Explicit build-time core choice, `mock` or `sdk` (Expo inlines EXPO_PUBLIC_* at build time). */
const CORE_OVERRIDE = process.env.EXPO_PUBLIC_WALLET_CORE;

/**
 * Builds the shell's one WalletCore: MockCore or SdkCore. `EXPO_PUBLIC_WALLET_CORE` picks it explicitly in any
 * environment, so the same build can be tested on the mock; otherwise the environment's `core` switch decides.
 * Dev says `mock` until the dev wallet service's and press's key configs are pinned. An `sdk` build without those pins
 * throws `SdkCoreConfigError` here, on purpose: it never falls back to fixture data.
 *
 * TODO(3.1, 3.2): SdkCore is built without a chain reader or the wallet app card's signing client, so its chain and
 * setup paths throw NotImplementedError until those exist. No screen uses SdkCore before then.
 */
export function createWalletCore(env: Environment, deps: WalletCoreDeps = {}): WalletCore {
  if (selectCore(env, CORE_OVERRIDE) === "sdk") {
    return new SdkCore({
      environment: env,
      providers: createSdkProviders(),
      lock: getInstanceLock(),
      ...(deps.reportError ? { reportError: deps.reportError } : {}),
    });
  }
  return new MockCore({ scenario: deps.mockScenario ?? "new-person" });
}
