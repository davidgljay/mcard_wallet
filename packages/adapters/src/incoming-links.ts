import type { IncomingRoute } from "@mcard/core";

/**
 * Adapter interface: how a link reaches the wallet.
 *
 * - web: the page's own URL (the login router forwards to the wallet with `#request_uri=` or `#offer=`; the fragment
 *   never reaches a server). `incoming-links.web.ts`.
 * - native: universal links, App Links and the `mcard:` scheme. `incoming-links.native.ts` (not built yet).
 *
 * Parsing and validation are the same everywhere (`parseIncomingLink` in `@mcard/core`); only the way the raw string
 * arrives differs.
 */
export interface IncomingLinks {
  /** The route for the link this page or app was opened with. `{ kind: "none" }` for a plain open. */
  current(): IncomingRoute;
  /** Called when a new link arrives while the wallet is already open (web: `hashchange`). Returns an unsubscribe. */
  subscribe(listener: (route: IncomingRoute) => void): () => void;
  /**
   * Call once the route has been handed on. Web: removes the fragment from the address bar and history
   * (`history.replaceState`), so a single-use request or offer does not stay in history, bookmarks or a screenshot.
   */
  consume(): void;
}

/** Fallback for tools that do not pick a platform (typecheck, Node): fails loudly rather than guessing. */
export function getIncomingLinks(): IncomingLinks {
  throw new Error("incoming-links: no platform implementation was selected");
}
