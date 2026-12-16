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

/**
 * Builds the shell's one WalletCore: MockCore or SdkCore, as the environment's `core` switch says (see `selectCore`).
 * Dev says `mock` until the dev wallet service's and press's key configs are pinned. An `sdk` build without those pins
 * throws `SdkCoreConfigError` here, on purpose: it never falls back to fixture data. A prod environment that asks for
 * the mock throws `MockCoreInProdError` (from `selectCore`): prod never shows fixture cards.
 *
 * TODO(3.1, 3.2): SdkCore is built without a chain reader or the wallet app card's signing client, so its chain and
 * setup paths throw NotImplementedError until those exist. No screen uses SdkCore before then.
 */
export function createWalletCore(env: Environment, deps: WalletCoreDeps = {}): WalletCore {
  if (selectCore(env) === "sdk") {
    return new SdkCore({
      environment: env,
      providers: createSdkProviders(),
      lock: getInstanceLock(),
      ...(deps.reportError ? { reportError: deps.reportError } : {}),
    });
  }
  return new MockCore({ scenario: deps.mockScenario ?? "new-person" });
}
