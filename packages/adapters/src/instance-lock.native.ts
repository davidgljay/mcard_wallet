import { createInProcessLock } from "./in-process-lock";
import type { InstanceLock } from "./instance-lock-shared";

let shared: InstanceLock | undefined;

/**
 * Native: an in-process mutex keyed by name (app_sdk.md §4.6). There is no second tab. One JS runtime can still run
 * a background handler and a foreground flow against the same storage, and this serialises them. It does not
 * coordinate across processes such as an app extension.
 */
export function getInstanceLock(): InstanceLock {
  shared ??= createInProcessLock();
  return shared;
}
