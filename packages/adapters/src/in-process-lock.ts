import { LockAbortedError, LockTimeoutError, assertLockName, withLockVia, type InstanceLock, type LockHandle, type LockOptions } from "./instance-lock-shared";

interface Waiter {
  grant(): void;
  fail(e: Error): void;
}

/**
 * An in-process, FIFO, exclusive mutex per name. Also used in front of the web cross-tab lock so two flows in the
 * same tab queue instead of both believing they own the tab's lease.
 */
export function createInProcessLock(): InstanceLock {
  const held = new Set<string>();
  const queues = new Map<string, Waiter[]>();

  function handleFor(name: string): LockHandle {
    let live = true;
    return {
      isHeld: () => live,
      release() {
        if (!live) return;
        live = false;
        const next = queues.get(name)?.shift();
        if (next) next.grant(); // ownership passes straight on; `held` stays set
        else held.delete(name);
      },
    };
  }

  const lock: InstanceLock = {
    acquire(name, options?: LockOptions) {
      assertLockName(name);
      if (options?.signal?.aborted) return Promise.reject(new LockAbortedError());
      if (!held.has(name)) {
        held.add(name);
        return Promise.resolve(handleFor(name));
      }
      return new Promise<LockHandle>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const queue = queues.get(name) ?? [];
        queues.set(name, queue);
        const cleanup = () => {
          if (timer !== undefined) clearTimeout(timer);
          options?.signal?.removeEventListener("abort", onAbort);
          const i = queue.indexOf(waiter);
          if (i !== -1) queue.splice(i, 1);
        };
        const waiter: Waiter = {
          grant() {
            if (timer !== undefined) clearTimeout(timer);
            options?.signal?.removeEventListener("abort", onAbort);
            resolve(handleFor(name));
          },
          fail(e) {
            cleanup();
            reject(e);
          },
        };
        const onAbort = () => waiter.fail(new LockAbortedError());
        queue.push(waiter);
        options?.signal?.addEventListener("abort", onAbort, { once: true });
        if (options?.timeoutMs !== undefined) timer = setTimeout(() => waiter.fail(new LockTimeoutError()), options.timeoutMs);
      });
    },
    withLock: (name, fn, options) => withLockVia(lock, name, fn, options),
  };
  return lock;
}
