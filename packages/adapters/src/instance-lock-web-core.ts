import { createInProcessLock } from "./in-process-lock";
import { LockAbortedError, LockTimeoutError, assertLockName, withLockVia, type InstanceLock, type LockHandle, type LockOptions } from "./instance-lock-shared";

/**
 * Cross-tab lock for the web build, with every browser API injected so it can be tested with fakes.
 * `instance-lock.web.ts` is the only place that binds the real `navigator.locks`, `localStorage` and `BroadcastChannel`.
 *
 * Path 1, Web Locks (`navigator.locks`): the browser grants the lock to one holder per origin and name, and drops it
 * when the tab closes or crashes. This is exact.
 *
 * Path 2, fallback for browsers without Web Locks: a lease in `localStorage` (`{ owner, expires }`) kept alive by a
 * heartbeat, with a `BroadcastChannel` message to wake waiters when the lock is released, and polling as the safety
 * net. It is best effort, not exact: `localStorage` has no compare-and-set, so after writing the lease the tab waits
 * `verifyMs` and re-reads it, and only the writer whose value survived proceeds. A tab that is frozen for longer than
 * `leaseMs` can lose its lease; `handle.isHeld()` then returns false. Released when the tab closes (`pagehide`) and,
 * if the tab dies without events, when the lease expires.
 *
 * In both paths an in-process mutex sits in front, so two flows in one tab queue instead of fighting.
 */

export interface LockManagerLike {
  request(name: string, options: { mode: "exclusive"; signal?: AbortSignal }, callback: () => Promise<void> | void): Promise<unknown>;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface ChannelLike {
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  removeEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  close(): void;
}

export interface WebLockDeps {
  /** `navigator.locks`, when the browser has it. */
  readonly locks?: LockManagerLike | undefined;
  /** `localStorage`, used only by the fallback. */
  readonly storage?: StorageLike | undefined;
  /** A `BroadcastChannel` factory, used only by the fallback. Without one the fallback polls. */
  readonly openChannel?: ((name: string) => ChannelLike) | undefined;
  readonly now: () => number;
  readonly setTimeout: (fn: () => void, ms: number) => unknown;
  readonly clearTimeout: (handle: unknown) => void;
  /** A fresh unguessable-enough id for this tab (not a secret; it only tells tabs apart). */
  readonly randomId: () => string;
  /** Call `fn` when the page is going away (`pagehide`). Returns an unsubscribe. */
  readonly onPageHide: (fn: () => void) => () => void;
  /** Fallback tuning. Defaults: lease 10 s, verify 30 ms, poll 250 ms. */
  readonly leaseMs?: number;
  readonly verifyMs?: number;
  readonly pollMs?: number;
}

const KEY_PREFIX = "mcard-lock:";
const CHANNEL_NAME = "mcard-lock";

function mapWebLocksError(e: unknown, timedOut: boolean, signal?: AbortSignal): Error {
  const name = (e as { name?: unknown } | null)?.name;
  if (name === "AbortError") return timedOut ? new LockTimeoutError() : new LockAbortedError();
  if (signal?.aborted) return new LockAbortedError();
  return e instanceof Error ? e : new Error("instance-lock: Web Locks request failed");
}

function acquireViaWebLocks(deps: WebLockDeps, locks: LockManagerLike, name: string, options?: LockOptions): Promise<LockHandle> {
  const ac = new AbortController();
  let timedOut = false;
  let timer: unknown;
  const outer = options?.signal;
  const onOuterAbort = () => ac.abort();
  if (outer) {
    if (outer.aborted) return Promise.reject(new LockAbortedError());
    outer.addEventListener("abort", onOuterAbort, { once: true });
  }
  if (options?.timeoutMs !== undefined) {
    timer = deps.setTimeout(() => {
      timedOut = true;
      ac.abort();
    }, options.timeoutMs);
  }
  return new Promise<LockHandle>((resolve, reject) => {
    let release!: () => void;
    const released = new Promise<void>((r) => {
      release = r;
    });
    let live = true;
    const handle: LockHandle = {
      isHeld: () => live,
      release() {
        if (!live) return;
        live = false;
        release();
      },
    };
    const done = () => {
      if (timer !== undefined) deps.clearTimeout(timer);
      outer?.removeEventListener("abort", onOuterAbort);
    };
    locks
      .request(name, { mode: "exclusive", signal: ac.signal }, async () => {
        done();
        resolve(handle);
        await released; // holding the callback open holds the lock
      })
      .catch((e: unknown) => {
        done();
        live = false;
        reject(mapWebLocksError(e, timedOut, outer));
      });
  });
}

interface Lease {
  readonly o: string;
  readonly e: number;
}

function readLease(storage: StorageLike, key: string): Lease | null {
  try {
    const raw = storage.getItem(key);
    if (raw === null) return null;
    const v: unknown = JSON.parse(raw);
    if (v && typeof v === "object" && typeof (v as Lease).o === "string" && typeof (v as Lease).e === "number") return v as Lease;
  } catch {
    /* corrupt value: treat as free */
  }
  return null;
}

function createLeaseLock(deps: WebLockDeps, storage: StorageLike): InstanceLock {
  const leaseMs = deps.leaseMs ?? 10_000;
  const verifyMs = deps.verifyMs ?? 30;
  const pollMs = deps.pollMs ?? 250;
  const tabId = deps.randomId();
  let counter = 0;
  const local = createInProcessLock();

  let channel: ChannelLike | undefined;
  const wakers = new Set<() => void>();
  const wakeAll = () => [...wakers].forEach((w) => w());
  const ensureChannel = () => {
    if (channel || !deps.openChannel) return;
    try {
      channel = deps.openChannel(CHANNEL_NAME);
      channel.addEventListener("message", (ev) => {
        if ((ev.data as { t?: unknown } | null)?.t === "released") wakeAll();
      });
    } catch {
      channel = undefined; // polling still works
    }
  };

  /** Wait `ms`, or less if a release is announced or `signal` aborts. */
  const sleep = (ms: number, signal?: AbortSignal) =>
    new Promise<void>((resolve) => {
      const t = deps.setTimeout(() => finish(), ms);
      function finish() {
        deps.clearTimeout(t);
        wakers.delete(finish);
        signal?.removeEventListener("abort", finish);
        resolve();
      }
      wakers.add(finish);
      signal?.addEventListener("abort", finish, { once: true });
    });
  /** Wait exactly `ms`. The verify step must not be cut short by other tabs' release messages. */
  const pause = (ms: number) => new Promise<void>((resolve) => deps.setTimeout(resolve, ms));

  async function acquireLease(name: string, options?: LockOptions): Promise<LockHandle> {
    ensureChannel();
    const key = KEY_PREFIX + name;
    const deadline = options?.timeoutMs !== undefined ? deps.now() + options.timeoutMs : Infinity;
    const token = `${tabId}:${++counter}`;
    for (;;) {
      if (options?.signal?.aborted) throw new LockAbortedError();
      if (deps.now() >= deadline) throw new LockTimeoutError();
      const cur = readLease(storage, key);
      if (cur === null || cur.e <= deps.now()) {
        storage.setItem(key, JSON.stringify({ o: token, e: deps.now() + leaseMs } satisfies Lease));
        await pause(verifyMs);
        if (readLease(storage, key)?.o === token) {
          if (options?.signal?.aborted) {
            storage.removeItem(key);
            throw new LockAbortedError();
          }
          return startHeld(name, key, token);
        }
        continue; // another tab wrote after us; look again
      }
      const remaining = deadline - deps.now();
      await sleep(Math.max(0, Math.min(pollMs, cur.e - deps.now(), remaining)), options?.signal);
    }
  }

  function startHeld(name: string, key: string, token: string): LockHandle {
    let live = true;
    let beat: unknown;
    const stopPageHide = deps.onPageHide(() => handle.release());
    const stop = () => {
      live = false;
      deps.clearTimeout(beat);
      stopPageHide();
    };
    const tick = () => {
      if (!live) return;
      if (readLease(storage, key)?.o !== token) {
        stop(); // another tab took over (we were frozen past the lease)
        return;
      }
      try {
        storage.setItem(key, JSON.stringify({ o: token, e: deps.now() + leaseMs } satisfies Lease));
      } catch {
        /* quota or private mode: the lease simply runs out */
      }
      beat = deps.setTimeout(tick, Math.max(1, Math.floor(leaseMs / 3)));
    };
    beat = deps.setTimeout(tick, Math.max(1, Math.floor(leaseMs / 3)));
    const handle: LockHandle = {
      isHeld: () => live && readLease(storage, key)?.o === token,
      release() {
        if (!live) return;
        stop();
        try {
          if (readLease(storage, key)?.o === token) storage.removeItem(key);
        } catch {
          /* ignore */
        }
        try {
          channel?.postMessage({ t: "released", name });
        } catch {
          /* ignore */
        }
        wakeAll(); // same-tab waiters are served by `local`, but other waiters on other names just re-check
      },
    };
    return handle;
  }

  const lock: InstanceLock = {
    async acquire(name, options) {
      assertLockName(name);
      // Same-tab queue first; the lease is only taken by the head of the queue.
      const tabHandle = await local.acquire(name, options);
      try {
        const lease = await acquireLease(name, options);
        return {
          isHeld: () => lease.isHeld(),
          release() {
            lease.release();
            tabHandle.release();
          },
        };
      } catch (e) {
        tabHandle.release();
        throw e;
      }
    },
    withLock: (name, fn, options) => withLockVia(lock, name, fn, options),
  };
  return lock;
}

/** The web lock: Web Locks if present, else the localStorage lease. With neither, an in-process mutex (single tab only). */
export function createWebInstanceLock(deps: WebLockDeps): InstanceLock {
  if (deps.locks) {
    const locks = deps.locks;
    const lock: InstanceLock = {
      acquire(name, options) {
        assertLockName(name);
        return acquireViaWebLocks(deps, locks, name, options);
      },
      withLock: (name, fn, options) => withLockVia(lock, name, fn, options),
    };
    return lock;
  }
  if (deps.storage) return createLeaseLock(deps, deps.storage);
  return createInProcessLock();
}
