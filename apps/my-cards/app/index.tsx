import type { WalletCore } from "@mcard/core";
import { getSecureRandom } from "@mcard/adapters";
import { Hello } from "@mcard/ui";

// Placeholder core, to show the app can use @mcard/core.
const core: WalletCore = { kind: "hello" };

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
