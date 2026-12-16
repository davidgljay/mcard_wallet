/**
 * Adapter interface: a named, exclusive lock (the SDK's `MultiInstanceLock`, app_sdk.md §4.6).
 *
 * Metro and the web bundler resolve `import "./instance-lock"` to `instance-lock.web.ts` or `.native.ts` first.
 * This file holds the shared contract and the default used by Node (tests, typecheck) and React Native: an
 * in-process mutex keyed by name. It does not coordinate across processes; the web version coordinates across tabs.
 *
 * Scope: take `walletLockName` around setting up or restoring a wallet, and `cardLockName(id)` around anything that
 * writes one card's records. A read-only flow (for example approving a login) takes no lock, so a second tab can
 * still answer a login while another tab holds the wallet lock.
 */

export interface LockOptions {
  /** Give up waiting after this many ms and reject with `LockTimeoutError`. Default: wait forever. */
  readonly timeoutMs?: number;
  /** Abort waiting. Rejects with `LockAbortedError`. Has no effect once the lock is held. */
  readonly signal?: AbortSignal;
}

export interface LockHandle {
  /** Release the lock. Safe to call twice. */
  release(): void;
  /**
   * False after `release()`, and false if the lock was lost (web fallback only: another tab took over an expired
   * lease, for example after this tab was frozen). A caller that must not continue without the lock checks this.
   */
  isHeld(): boolean;
}

export interface InstanceLock {
  acquire(name: string, options?: LockOptions): Promise<LockHandle>;
  /** Acquire, run `fn`, release (also when `fn` throws). */
  withLock<T>(name: string, fn: () => Promise<T> | T, options?: LockOptions): Promise<T>;
}

export class LockTimeoutError extends Error {
  constructor() {
    super("instance-lock: timed out waiting for the lock");
    this.name = "LockTimeoutError";
  }
}

export class LockAbortedError extends Error {
  constructor() {
    super("instance-lock: wait aborted");
    this.name = "LockAbortedError";
  }
}

/**
 * The names a lock accepts. `@mcard/core/sdk` keeps the same pattern (`APP_LOCK_NAME_SHAPE`, used to map wallet-sdk's
 * lock names and by its test lock); instance-lock.test.ts checks that the two stay equal.
 */
export const LOCK_NAME_SHAPE = /^[A-Za-z0-9:._-]{1,200}$/;

/** Throws `TypeError` for a name that is not a plain identifier-like string. */
export function assertLockName(name: string): void {
  if (typeof name !== "string" || !LOCK_NAME_SHAPE.test(name)) throw new TypeError("instance-lock: invalid lock name");
}

/** One lock for wallet-wide work (setup, restore). */
export const walletLockName = "mcard:wallet";
/** One lock per card. `cardId` is the core's opaque card id; only identifier-like ids are accepted. */
export function cardLockName(cardId: string): string {
  const name = `mcard:card:${cardId}`;
  assertLockName(name);
  return name;
}

/** `withLock` in terms of `acquire`; shared by every implementation. */
export async function withLockVia<T>(lock: Pick<InstanceLock, "acquire">, name: string, fn: () => Promise<T> | T, options?: LockOptions): Promise<T> {
  const handle = await lock.acquire(name, options);
  try {
    return await fn();
  } finally {
    handle.release();
  }
}
