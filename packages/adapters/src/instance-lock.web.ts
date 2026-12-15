import { createWebInstanceLock, type ChannelLike, type LockManagerLike, type StorageLike } from "./instance-lock-web-core";
import type { InstanceLock } from "./instance-lock-shared";

let shared: InstanceLock | undefined;

function safeStorage(): StorageLike | undefined {
  try {
    const s = globalThis.localStorage; // can throw in sandboxed iframes and some private modes
    s.getItem("mcard-lock:probe");
    return s;
  } catch {
    return undefined;
  }
}

/** Web: Web Locks (`navigator.locks`) with a localStorage lease and BroadcastChannel fallback. Exclusive across tabs, released on tab close. */
export function getInstanceLock(): InstanceLock {
  shared ??= createWebInstanceLock({
    locks: (globalThis.navigator as { locks?: LockManagerLike } | undefined)?.locks,
    storage: safeStorage(),
    openChannel: typeof globalThis.BroadcastChannel === "function" ? (name) => new globalThis.BroadcastChannel(name) as unknown as ChannelLike : undefined,
    now: () => Date.now(),
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (h) => globalThis.clearTimeout(h as number),
    randomId: () => {
      const b = new Uint8Array(8);
      globalThis.crypto.getRandomValues(b);
      return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
    },
    onPageHide: (fn) => {
      globalThis.addEventListener("pagehide", fn);
      return () => globalThis.removeEventListener("pagehide", fn);
    },
  });
  return shared;
}
