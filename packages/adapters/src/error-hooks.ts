import type { ErrorReporter } from "@mcard/core";

/**
 * Adapter: route uncaught errors and unhandled promise rejections to an `ErrorReporter`.
 *
 * - web: `window` `error` and `unhandledrejection` events (`error-hooks.web.ts`).
 * - native: not built yet (`error-hooks.native.ts`; will use React Native's global error handler).
 *
 * The reporter sanitises everything (`sanitizeError` in `@mcard/core`); these hooks never look at messages themselves.
 * Returns an uninstall function. This base file is the Node fallback and does nothing.
 */
export function installGlobalErrorHandlers(reporter: ErrorReporter): () => void {
  void reporter;
  return () => {};
}
