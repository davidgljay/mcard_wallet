import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInProcessLock } from "./in-process-lock";
import { APP_LOCK_NAME_SHAPE, appLockName } from "@mcard/core/sdk";
import { LOCK_NAME_SHAPE, LockAbortedError, LockTimeoutError, assertLockName, cardLockName, walletLockName, type InstanceLock } from "./instance-lock";
import { createWebInstanceLock, type ChannelLike, type LockManagerLike, type StorageLike, type WebLockDeps } from "./instance-lock-web-core";

const tick = () => new Promise<void>((r) => setImmediate(r));
async function flush(n = 5) {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

/** Resolves true if `p` is already settled after a few microtask turns. */
async function settled(p: Promise<unknown>): Promise<boolean> {
  let done = false;
  p.then(() => (done = true), () => (done = true));
  await flush(20);
  return done;
}

describe("in-process lock (native default, and the queue in front of the web lock)", () => {
  it("is exclusive per name and FIFO", async () => {
    const lock = createInProcessLock();
    const order: string[] = [];
    const a = await lock.acquire("x");
    const b = lock.acquire("x").then((h) => (order.push("b"), h));
    const c = lock.acquire("x").then((h) => (order.push("c"), h));
    await flush();
    expect(order).toEqual([]);
    a.release();
    const hb = await b;
    await flush();
    expect(order).toEqual(["b"]);
    hb.release();
    (await c).release();
    expect(order).toEqual(["b", "c"]);
  });

  it("different names do not block each other", async () => {
    const lock = createInProcessLock();
    const a = await lock.acquire("a");
    const b = await lock.acquire("b");
    expect(a.isHeld() && b.isHeld()).toBe(true);
  });

  it("release is idempotent and a stale release cannot free someone else's hold", async () => {
    const lock = createInProcessLock();
    const a = await lock.acquire("x");
    const pending = lock.acquire("x");
    a.release();
    const b = await pending;
    a.release(); // second call on the old handle
    const third = lock.acquire("x");
    expect(await settled(third)).toBe(false);
    expect(b.isHeld()).toBe(true);
    b.release();
    (await third).release();
  });

  it("times out and leaves the queue", async () => {
    vi.useFakeTimers();
    try {
      const lock = createInProcessLock();
      const a = await lock.acquire("x");
      const waiting = lock.acquire("x", { timeoutMs: 100 });
      const caught = waiting.catch((e) => e);
      await vi.advanceTimersByTimeAsync(101);
      expect(await caught).toBeInstanceOf(LockTimeoutError);
      a.release();
      const next = await lock.acquire("x", { timeoutMs: 100 }); // the timed-out waiter did not keep the lock
      expect(next.isHeld()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts a waiter, and an already-aborted signal rejects at once", async () => {
    const lock = createInProcessLock();
    const a = await lock.acquire("x");
    const ac = new AbortController();
    const waiting = lock.acquire("x", { signal: ac.signal });
    ac.abort();
    await expect(waiting).rejects.toBeInstanceOf(LockAbortedError);
    await expect(lock.acquire("x", { signal: ac.signal })).rejects.toBeInstanceOf(LockAbortedError);
    a.release();
    expect((await lock.acquire("x")).isHeld()).toBe(true);
  });

  it("withLock releases when the function throws", async () => {
    const lock = createInProcessLock();
    await expect(lock.withLock("x", () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect((await lock.acquire("x")).isHeld()).toBe(true);
  });

  it("rejects names that are not plain identifiers", async () => {
    const lock = createInProcessLock();
    for (const bad of ["", "has space", "a/b", "x".repeat(201), "\u0000", "a\nb"]) {
      await expect(Promise.resolve().then(() => lock.acquire(bad)), JSON.stringify(bad)).rejects.toThrow(TypeError);
    }
    expect(cardLockName("card-1")).toBe("mcard:card:card-1");
    expect(() => cardLockName("a b")).toThrow(TypeError);
    expect(walletLockName).toBe("mcard:wallet");
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Web Locks path

/** One browser's lock manager, shared by its "tabs". `dropTab` imitates the browser dropping a closed tab's locks. */
class FakeLockManager {
  private held = new Map<string, { tab: string; release: () => void }>();
  private queue = new Map<string, Array<() => void>>();
  forTab(tab: string): LockManagerLike {
    return {
      request: (name, options, cb) =>
        new Promise((resolve, reject) => {
          const run = () => {
            if (options.signal?.aborted) return reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
            let finish!: () => void;
            const gone = new Promise<void>((r) => (finish = r));
            this.held.set(name, { tab, release: finish });
            Promise.resolve(cb()).then(finish, finish);
            gone.then(() => {
              if (this.held.get(name)?.release === finish) this.held.delete(name);
              this.queue.get(name)?.shift()?.();
              resolve(undefined);
            });
          };
          if (options.signal?.aborted) return reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          if (!this.held.has(name)) return run();
          const q = this.queue.get(name) ?? [];
          this.queue.set(name, q);
          q.push(run);
          options.signal?.addEventListener("abort", () => {
            const i = q.indexOf(run);
            if (i !== -1) {
              q.splice(i, 1);
              reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
            }
          });
        }),
    };
  }
  dropTab(tab: string) {
    for (const h of [...this.held.values()]) if (h.tab === tab) h.release();
  }
}

function baseDeps(over: Partial<WebLockDeps> = {}): WebLockDeps {
  return {
    now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    randomId: (() => {
      let n = 0;
      return () => `tab${++n}`;
    })(),
    onPageHide: () => () => {},
    ...over,
  };
}

describe("web lock: Web Locks path", () => {
  const mk = () => {
    const mgr = new FakeLockManager();
    const tabA = createWebInstanceLock(baseDeps({ locks: mgr.forTab("A") }));
    const tabB = createWebInstanceLock(baseDeps({ locks: mgr.forTab("B") }));
    return { mgr, tabA, tabB };
  };

  it("two tabs contend; the second gets it only after the first releases", async () => {
    const { tabA, tabB } = mk();
    const a = await tabA.acquire("mcard:wallet");
    const b = tabB.acquire("mcard:wallet");
    expect(await settled(b)).toBe(false);
    a.release();
    expect(a.isHeld()).toBe(false);
    const hb = await b;
    expect(hb.isHeld()).toBe(true);
    hb.release();
  });

  it("is per name: a card lock does not block the wallet lock or another card", async () => {
    const { tabA, tabB } = mk();
    await tabA.acquire(cardLockName("c1"));
    expect(await settled(tabB.acquire(cardLockName("c2")))).toBe(true);
    expect(await settled(tabB.acquire(walletLockName))).toBe(true);
    expect(await settled(tabB.acquire(cardLockName("c1")))).toBe(false);
  });

  it("is released when the tab closes", async () => {
    const { mgr, tabA, tabB } = mk();
    const a = await tabA.acquire("mcard:wallet");
    const b = tabB.acquire("mcard:wallet");
    expect(await settled(b)).toBe(false);
    mgr.dropTab("A"); // the browser drops a closed tab's locks
    expect((await b).isHeld()).toBe(true);
    void a;
  });

  it("times out without taking the lock later", async () => {
    vi.useFakeTimers();
    try {
      const { tabA, tabB } = mk();
      const a = await tabA.acquire("mcard:wallet");
      const caught = tabB.acquire("mcard:wallet", { timeoutMs: 50 }).catch((e) => e);
      await vi.advanceTimersByTimeAsync(60);
      expect(await caught).toBeInstanceOf(LockTimeoutError);
      a.release();
      await vi.advanceTimersByTimeAsync(10);
      const again = await tabB.acquire("mcard:wallet", { timeoutMs: 50 });
      expect(again.isHeld()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts via signal", async () => {
    const { tabA, tabB } = mk();
    await tabA.acquire("mcard:wallet");
    const ac = new AbortController();
    const p = tabB.acquire("mcard:wallet", { signal: ac.signal });
    ac.abort();
    await expect(p).rejects.toBeInstanceOf(LockAbortedError);
    await expect(tabB.acquire("mcard:wallet", { signal: ac.signal })).rejects.toBeInstanceOf(LockAbortedError);
  });

  it("withLock serialises a critical section across tabs, including when it throws", async () => {
    const { tabA, tabB } = mk();
    let inside = 0;
    let maxInside = 0;
    const section = (lock: InstanceLock, fail = false) =>
      lock.withLock("mcard:wallet", async () => {
        inside++;
        maxInside = Math.max(maxInside, inside);
        await tick();
        inside--;
        if (fail) throw new Error("x");
      });
    const results = await Promise.allSettled([section(tabA), section(tabB, true), section(tabA), section(tabB)]);
    expect(maxInside).toBe(1);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled", "fulfilled"]);
  });

  it("release is idempotent", async () => {
    const { tabA, tabB } = mk();
    const a = await tabA.acquire("mcard:wallet");
    a.release();
    a.release();
    const b = await tabB.acquire("mcard:wallet");
    a.release(); // stale handle must not free b
    expect(await settled(tabA.acquire("mcard:wallet"))).toBe(false);
    b.release();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Fallback path

class FakeStorage implements StorageLike {
  data = new Map<string, string>();
  getItem(k: string) {
    return this.data.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.data.set(k, v);
  }
  removeItem(k: string) {
    this.data.delete(k);
  }
}

class FakeBus {
  private chans = new Set<{ listeners: Set<(e: { data: unknown }) => void> }>();
  open(): ChannelLike {
    const me = { listeners: new Set<(e: { data: unknown }) => void>() };
    this.chans.add(me);
    return {
      postMessage: (m) => {
        for (const c of this.chans) if (c !== me) queueMicrotask(() => c.listeners.forEach((l) => l({ data: m })));
      },
      addEventListener: (_t, l) => void me.listeners.add(l),
      removeEventListener: (_t, l) => void me.listeners.delete(l),
      close: () => void this.chans.delete(me),
    };
  }
}

describe("web lock: localStorage lease + BroadcastChannel fallback", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const world = (pollMs = 250) => {
    const storage = new FakeStorage();
    const bus = new FakeBus();
    const hides = new Map<string, Set<() => void>>();
    const frozen = new Set<string>();
    const tab = (id: string, over: Partial<WebLockDeps> = {}) =>
      createWebInstanceLock(
        baseDeps({
          storage,
          openChannel: () => bus.open(),
          pollMs,
          randomId: () => id,
          onPageHide: (fn) => {
            const set = hides.get(id) ?? new Set();
            hides.set(id, set);
            set.add(fn);
            return () => set.delete(fn);
          },
          // A frozen tab runs no timers (heartbeat included).
          setTimeout: (fn, ms) => setTimeout(() => (frozen.has(id) ? undefined : fn()), ms),
          ...over,
        }),
      );
    return { storage, bus, tab, closeTab: (id: string) => hides.get(id)?.forEach((f) => f()), freeze: (id: string) => frozen.add(id) };
  };

  it("grants the lock to one tab and the other waits", async () => {
    const w = world();
    const A = w.tab("A");
    const B = w.tab("B");
    const a = A.acquire("mcard:wallet");
    await vi.advanceTimersByTimeAsync(40);
    const ha = await a;
    const b = B.acquire("mcard:wallet");
    await vi.advanceTimersByTimeAsync(2000);
    expect(await settled(b)).toBe(false);
    expect(ha.isHeld()).toBe(true);
    ha.release();
    await vi.advanceTimersByTimeAsync(300);
    expect((await b).isHeld()).toBe(true);
  });

  it("a release wakes a waiter through the channel without waiting for the poll", async () => {
    const w = world(60_000); // polling effectively off
    const A = w.tab("A");
    const B = w.tab("B");
    const a = A.acquire("mcard:wallet");
    await vi.advanceTimersByTimeAsync(40);
    const ha = await a;
    let got = false;
    void B.acquire("mcard:wallet").then(() => (got = true));
    await vi.advanceTimersByTimeAsync(100);
    expect(got).toBe(false);
    ha.release();
    await vi.advanceTimersByTimeAsync(40 + 5); // wake, then the verify pause
    expect(got).toBe(true);
  });

  it("when two tabs both read \"free\" and both write, exactly one wins", async () => {
    const w = world();
    const A = w.tab("A");
    // B's first read is stale (it happened before A's write), the interleaving localStorage cannot prevent.
    let stale = true;
    const bStorage: StorageLike = {
      getItem: (k) => (stale ? ((stale = false), null) : w.storage.getItem(k)),
      setItem: (k, v) => w.storage.setItem(k, v),
      removeItem: (k) => w.storage.removeItem(k),
    };
    const B = w.tab("B", { storage: bStorage });
    let a = false;
    let b = false;
    void A.acquire("mcard:wallet").then(() => (a = true));
    await vi.advanceTimersByTimeAsync(5); // A has written and is verifying
    void B.acquire("mcard:wallet").then(() => (b = true)); // B writes over A's lease
    await vi.advanceTimersByTimeAsync(200);
    expect([a, b].filter(Boolean)).toHaveLength(1);
    expect(b).toBe(true); // the later writer's value survived
  });

  it("keeps mutual exclusion under contention from three tabs", async () => {
    const w = world(50);
    const tabs = ["A", "B", "C"].map((id) => w.tab(id));
    let inside = 0;
    let maxInside = 0;
    let completed = 0;
    for (const t of tabs)
      for (let i = 0; i < 3; i++)
        void t.withLock("mcard:wallet", async () => {
          inside++;
          maxInside = Math.max(maxInside, inside);
          await new Promise((r) => setTimeout(r, 20));
          inside--;
          completed++;
        });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(completed).toBe(9);
    expect(maxInside).toBe(1);
  });

  it("two flows in one tab queue behind each other", async () => {
    const w = world();
    const A = w.tab("A");
    const first = A.acquire("mcard:wallet");
    const second = A.acquire("mcard:wallet");
    await vi.advanceTimersByTimeAsync(100);
    const h1 = await first;
    expect(await settled(second)).toBe(false);
    h1.release();
    await vi.advanceTimersByTimeAsync(100);
    expect((await second).isHeld()).toBe(true);
  });

  it("is released when the tab closes (pagehide)", async () => {
    const w = world();
    const A = w.tab("A");
    const B = w.tab("B");
    const a = A.acquire("mcard:wallet");
    await vi.advanceTimersByTimeAsync(40);
    const ha = await a;
    const b = B.acquire("mcard:wallet");
    await vi.advanceTimersByTimeAsync(100);
    expect(await settled(b)).toBe(false);
    w.closeTab("A");
    expect(ha.isHeld()).toBe(false);
    await vi.advanceTimersByTimeAsync(300);
    expect((await b).isHeld()).toBe(true);
  });

  it("a tab that dies without events loses the lock when its lease runs out", async () => {
    const w = world();
    const A = w.tab("A", { leaseMs: 1000 });
    const B = w.tab("B", { leaseMs: 1000 });
    const a = A.acquire("mcard:wallet");
    await vi.advanceTimersByTimeAsync(40);
    const ha = await a;
    w.freeze("A"); // no more heartbeats, no events
    const b = B.acquire("mcard:wallet");
    await vi.advanceTimersByTimeAsync(500);
    expect(await settled(b)).toBe(false); // lease still valid
    await vi.advanceTimersByTimeAsync(1500);
    expect((await b).isHeld()).toBe(true);
    expect(ha.isHeld()).toBe(false); // the old holder can see it lost the lock
  });

  it("the heartbeat keeps a live holder's lease alive far past one lease", async () => {
    const w = world();
    const A = w.tab("A", { leaseMs: 1000 });
    const B = w.tab("B", { leaseMs: 1000 });
    const ha = await (async () => {
      const p = A.acquire("mcard:wallet");
      await vi.advanceTimersByTimeAsync(40);
      return p;
    })();
    const b = B.acquire("mcard:wallet");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await settled(b)).toBe(false);
    expect(ha.isHeld()).toBe(true);
  });

  it("times out and aborts while waiting, and a timed-out waiter does not take the lock later", async () => {
    const w = world();
    const A = w.tab("A");
    const B = w.tab("B");
    const a = A.acquire("mcard:wallet");
    await vi.advanceTimersByTimeAsync(40);
    const ha = await a;
    const timed = B.acquire("mcard:wallet", { timeoutMs: 500 }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(800);
    expect(await timed).toBeInstanceOf(LockTimeoutError);
    const ac = new AbortController();
    const aborted = B.acquire("mcard:wallet", { signal: ac.signal }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(100);
    ac.abort();
    await vi.advanceTimersByTimeAsync(10);
    expect(await aborted).toBeInstanceOf(LockAbortedError);
    ha.release();
    await vi.advanceTimersByTimeAsync(500);
    expect(w.storage.data.size).toBe(0); // nobody grabbed it behind our back
  });

  it("treats a corrupt lease as free", async () => {
    const w = world();
    w.storage.setItem("mcard-lock:mcard:wallet", "{not json");
    const p = w.tab("A").acquire("mcard:wallet");
    await vi.advanceTimersByTimeAsync(40);
    expect((await p).isHeld()).toBe(true);
  });

  it("works without BroadcastChannel (polling only)", async () => {
    const w = world(100);
    const A = w.tab("A", { openChannel: undefined });
    const B = w.tab("B", { openChannel: undefined });
    const a = A.acquire("mcard:wallet");
    await vi.advanceTimersByTimeAsync(40);
    const ha = await a;
    const b = B.acquire("mcard:wallet");
    await vi.advanceTimersByTimeAsync(300);
    ha.release();
    await vi.advanceTimersByTimeAsync(400);
    expect((await b).isHeld()).toBe(true);
  });

  it("does not hold a lease when the waiter was aborted during the verify step", async () => {
    const w = world();
    const A = w.tab("A");
    const ac = new AbortController();
    const p = A.acquire("mcard:wallet", { signal: ac.signal }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(5);
    ac.abort();
    await vi.advanceTimersByTimeAsync(100);
    expect(await p).toBeInstanceOf(LockAbortedError);
    expect(w.storage.data.size).toBe(0);
  });
});

describe("web lock: no browser support at all", () => {
  it("falls back to a single-tab mutex", async () => {
    const lock = createWebInstanceLock(baseDeps());
    const a = await lock.acquire("mcard:wallet");
    expect(await settled(lock.acquire("mcard:wallet"))).toBe(false);
    a.release();
  });
});

describe("SdkCore's lock names (wallet-sdk's names mapped for this lock)", () => {
  it("core's copy of the name pattern is this lock's (core may not import adapters, so it keeps its own)", () => {
    expect(APP_LOCK_NAME_SHAPE.source).toBe(LOCK_NAME_SHAPE.source);
    expect(APP_LOCK_NAME_SHAPE.flags).toBe(LOCK_NAME_SHAPE.flags);
  });

  it("wallet-sdk's keyring lock name is refused as is, and accepted once mapped; distinct names stay distinct", async () => {
    const sdkName = "membership-card-protocol/card-key/keyring";
    expect(() => assertLockName(sdkName)).toThrow(TypeError);
    const mapped = appLockName(sdkName);
    expect(() => assertLockName(mapped)).not.toThrow();
    expect(await createInProcessLock().withLock(mapped, () => "ran")).toBe("ran");
    // Names that differ only in characters the mapping replaces still map apart; a long one stays within 200.
    expect(appLockName("a/b")).not.toBe(appLockName("a_b"));
    expect(appLockName("a/b")).not.toBe(appLockName("a b"));
    const long = appLockName("x/".repeat(500));
    expect(long.length).toBeLessThanOrEqual(200);
    expect(() => assertLockName(long)).not.toThrow();
  });
});
