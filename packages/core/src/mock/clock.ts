/**
 * Time source for MockCore. Injected so tests move time by hand instead of sleeping.
 * Plain TypeScript: no DOM or Node typings are needed (the system clock reaches `setTimeout` through `globalThis`).
 */
export interface MockClock {
  /** Milliseconds since the Unix epoch. */
  now(): number;
  /** Runs `fn` after `ms`. Returns a function that cancels it (safe to call more than once). */
  setTimer(fn: () => void, ms: number): () => void;
}

interface TimerApi {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** The real clock. Timers are unref'd where the host supports it, so a pending 72 h wait never keeps a Node script alive. */
export const systemClock: MockClock = {
  now: () => Date.now(),
  setTimer(fn, ms) {
    const api = globalThis as unknown as TimerApi;
    const handle = api.setTimeout(fn, ms);
    (handle as { unref?: () => void } | undefined)?.unref?.();
    return () => api.clearTimeout(handle);
  },
};

/** Lets pending promise continuations run. */
async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 25; i++) await Promise.resolve();
}

/** A clock that only moves when told to. `advance` fires due timers in order and lets awaiting code run between them. */
export class ManualClock implements MockClock {
  private current: number;
  private nextId = 1;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();

  constructor(startMs: number = Date.UTC(2026, 11, 6, 12, 0, 0)) {
    this.current = startMs;
  }

  now(): number {
    return this.current;
  }

  setTimer(fn: () => void, ms: number): () => void {
    const id = this.nextId++;
    this.timers.set(id, { at: this.current + Math.max(0, ms), fn });
    return () => {
      this.timers.delete(id);
    };
  }

  /** Timers still waiting. */
  get pending(): number {
    return this.timers.size;
  }

  async advance(ms: number): Promise<void> {
    const target = this.current + ms;
    await flushMicrotasks();
    for (;;) {
      let next: { id: number; at: number } | undefined;
      for (const [id, t] of this.timers) {
        if (t.at <= target && (!next || t.at < next.at)) next = { id, at: t.at };
      }
      if (!next) break;
      const timer = this.timers.get(next.id);
      this.timers.delete(next.id);
      this.current = Math.max(this.current, next.at);
      timer?.fn();
      await flushMicrotasks();
    }
    this.current = target;
    await flushMicrotasks();
  }
}
