import { createErrorReporter, getEnvironment } from "@mcard/core";
import { getSecureRandom } from "@mcard/adapters";
import { Hello } from "@mcard/ui";
import { createWalletCore } from "../src/walletCore";

// Placeholder home. The shell's one core, picked by the environment's `core` switch (MockCore until the dev key is pinned).
const reporter = createErrorReporter();
const core = createWalletCore(getEnvironment("dev"), { reportError: (e) => reporter.capture(e) });

function randomCheck(): string {
  try {
    const bytes = getSecureRandom().randomBytes(8);
    return `Secure random: ${bytes.length} bytes (${core.kind})`;
  } catch (e) {
    // The native adapter is a stub in 2.1.
    return `Secure random: ${e instanceof Error ? e.message : "unavailable"}`;
  }
}

export default function HomeScreen() {
  return <Hello detail={randomCheck()} />;
}
