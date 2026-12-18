/**
 * Lock names SdkCore hands to the app's instance lock (adapters' `getInstanceLock()`).
 *
 * The app lock accepts only identifier-like names (adapters instance-lock-shared.ts `assertLockName`), but wallet-sdk
 * names its locks with slashes (for example `membership-card-protocol/card-key/keyring`, `KeyringWriteOptions.lock`).
 * `appLockName` maps any SDK lock name to one the app lock accepts: a readable prefix plus a hash of the original name,
 * so two different SDK names never map to the same app lock (replacing characters alone could make them collide).
 */
import { keccak256 } from "@membership-card-protocol/app-sdk";
import { utf8Encode } from "./encoding";

/**
 * The names the app lock accepts. The same pattern as adapters' `assertLockName` (core may not import adapters):
 * packages/adapters/src/instance-lock.test.ts checks that the two stay equal.
 */
export const APP_LOCK_NAME_SHAPE = /^[A-Za-z0-9:._-]{1,200}$/;

const MAX_READABLE = 120;

/** `mcard:sdk:<name with other characters as _, at most 120>:<16 hex of keccak256(name)>`: at most 147 characters. */
export function appLockName(sdkName: string): string {
  const readable = sdkName.replace(/[^A-Za-z0-9:._-]/g, "_").slice(0, MAX_READABLE);
  const tag = keccak256(utf8Encode(`mcard-sdk-lock:${sdkName}`)).replace(/^0x/, "").slice(0, 16);
  return `mcard:sdk:${readable}:${tag}`;
}
