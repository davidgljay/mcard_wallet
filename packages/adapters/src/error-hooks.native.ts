import type { ErrorReporter } from "@mcard/core";

/**
 * Native: no hook yet (plan 2.5, native half: React Native's `ErrorUtils.setGlobalHandler`, chained to the previous
 * handler). Returns a no-op uninstall. Until then native builds report nothing, which is the safe default.
 */
export function installGlobalErrorHandlers(reporter: ErrorReporter): () => void {
  void reporter;
  return () => {};
}
