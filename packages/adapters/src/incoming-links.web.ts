import { createWebIncomingLinks } from "./incoming-links-web-core";
import type { IncomingLinks } from "./incoming-links";

/** Web: reads `window.location` (see `incoming-links-web-core.ts`). */
export function getIncomingLinks(): IncomingLinks {
  return createWebIncomingLinks({
    // Live getters: `location` changes under us on every navigation.
    get location() {
      return globalThis.location;
    },
    history: globalThis.history,
    addEventListener: (t, l) => globalThis.addEventListener(t, l),
    removeEventListener: (t, l) => globalThis.removeEventListener(t, l),
  });
}
