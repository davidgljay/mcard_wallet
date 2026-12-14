import type { IncomingLinks } from "./incoming-links";

/**
 * Native: STUB. Universal links, App Links and the `mcard:` scheme come with the native adapters (plan 2.5, native half),
 * through `expo-linking`, into the same `parseIncomingLink`.
 */
export function getIncomingLinks(): IncomingLinks {
  throw new Error("incoming-links.native: not implemented");
}
