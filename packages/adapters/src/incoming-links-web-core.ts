import { parseIncomingLink, type IncomingRoute } from "@mcard/core";
import type { IncomingLinks } from "./incoming-links";

/** The few browser objects the web implementation needs, injected so tests need no DOM. */
export interface WebLinkEnv {
  readonly location: { readonly href: string; readonly origin: string; readonly pathname: string; readonly search: string; readonly hash: string };
  readonly history: { replaceState(state: unknown, unused: string, url?: string | null): void };
  addEventListener(type: "hashchange", listener: () => void): void;
  removeEventListener(type: "hashchange", listener: () => void): void;
  /** Extra origins to accept besides the page's own (for example a preview deployment). Rarely needed. */
  readonly extraOrigins?: readonly string[];
}

export function createWebIncomingLinks(env: WebLinkEnv): IncomingLinks {
  const parse = (): IncomingRoute =>
    // The wallet is only ever opened on its own origin, so that is the one origin a link on this page can name.
    parseIncomingLink(env.location.href, { walletOrigins: [env.location.origin, ...(env.extraOrigins ?? [])] });
  return {
    current: parse,
    subscribe(listener) {
      const on = () => {
        const route = parse();
        if (route.kind !== "none") listener(route);
      };
      env.addEventListener("hashchange", on);
      return () => env.removeEventListener("hashchange", on);
    },
    consume() {
      if (env.location.hash === "" || env.location.hash === "#") return;
      env.history.replaceState(null, "", env.location.pathname + env.location.search);
    },
  };
}
