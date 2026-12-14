import type { ErrorReporter } from "@mcard/core";
import { installWebErrorHandlers } from "./error-hooks-web-core";

/** Web: `window` `error` and `unhandledrejection`. */
export function installGlobalErrorHandlers(reporter: ErrorReporter): () => void {
  return installWebErrorHandlers(globalThis, reporter);
}
