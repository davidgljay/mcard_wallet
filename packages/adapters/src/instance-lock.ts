import { createInProcessLock } from "./in-process-lock";
import type { InstanceLock } from "./instance-lock-shared";

export * from "./instance-lock-shared";

// Metro and the web bundler resolve `import "./instance-lock"` to `instance-lock.web.ts` or `.native.ts` first (see
// instance-lock-shared.ts for the contract). This file is the fallback for Node (tests, typecheck): an in-process mutex.
let shared: InstanceLock | undefined;
/** The platform's lock. Here (Node): an in-process mutex. */
export function getInstanceLock(): InstanceLock {
  shared ??= createInProcessLock();
  return shared;
}
