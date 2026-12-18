/**
 * Custody check for tests: fails when a value that crosses the `WalletCore` boundary, or sits in app state, could
 * hold key material (wallet-sdk README, Custody Invariants). The error names the PATH of the problem, never the value.
 */

/** Property names that look secret but are legitimate view fields. Keep this list short and give a reason for each. */
export const ALLOWED_KEY_LIKE_NAMES: ReadonlySet<string> = new Set([
  // `BackupStatus.keyProtection`: "hardware" | "software". Says how the device protects keys; holds none.
  "keyProtection",
  // `BackupStatus.securityKey`: "added" | "not-added" | "unavailable". Whether a security key backup exists.
  "securityKey",
  // `BackupStatus.passkeyBackup`: "saved" | "incomplete" | "none". The name contains "key" only through "passkey"; the value is an enum.
  "passkeyBackup",
]);

/** Name patterns that must not appear as a property of anything returned or stored. */
export const FORBIDDEN_NAME = /key|secret|seed|mnemonic|private|wrapping|decrypt|token/i;

const HEX_RUN = /[0-9a-fA-F]{64,}/;
const BASE64ISH = /^[A-Za-z0-9+/_-]{41,}={0,2}$/;

export interface AssertOptions {
  /** Paths where bytes are allowed, for example an input object passed in rather than returned. */
  allowBinaryAt?: (path: string) => boolean;
}

export class KeyMaterialError extends Error {
  constructor(readonly path: string, readonly reason: string) {
    super(`Possible key material at ${path}: ${reason}`);
    this.name = "KeyMaterialError";
  }
}

function looksLikeBlob(s: string): boolean {
  if (HEX_RUN.test(s)) return true;
  if (!BASE64ISH.test(s)) return false;
  // Ordinary long words and slugs are letters only, or lower case with dashes. A blob mixes cases and digits.
  return /[a-z]/.test(s) && /[A-Z]/.test(s) && /\d/.test(s);
}

function looksLikeByteArray(a: readonly unknown[]): boolean {
  return a.length >= 16 && a.every((n) => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 255);
}

export function assertNoKeyMaterial(value: unknown, path = "value", options: AssertOptions = {}): void {
  walk(value, path, options, new WeakSet<object>());
}

function walk(value: unknown, path: string, options: AssertOptions, seen: WeakSet<object>): void {
  if (typeof value === "string") {
    if (looksLikeBlob(value)) throw new KeyMaterialError(path, "a string that looks like hex or base64 key bytes");
    return;
  }
  if (value === null || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);

  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer || (typeof SharedArrayBuffer !== "undefined" && value instanceof SharedArrayBuffer)) {
    if (options.allowBinaryAt?.(path)) return;
    throw new KeyMaterialError(path, "binary data (Uint8Array, ArrayBuffer or similar)");
  }
  if (value instanceof Date) return;
  if (value instanceof Map) {
    let i = 0;
    for (const [k, v] of value) {
      walk(k, `${path}.<key ${i}>`, options, seen);
      walk(v, `${path}.<value ${i}>`, options, seen);
      i++;
    }
    return;
  }
  if (value instanceof Set) {
    let i = 0;
    for (const v of value) walk(v, `${path}[${i++}]`, options, seen);
    return;
  }
  if (Array.isArray(value)) {
    if (looksLikeByteArray(value)) throw new KeyMaterialError(path, "an array of byte values");
    value.forEach((v, i) => walk(v, `${path}[${i}]`, options, seen));
    return;
  }
  for (const name of Reflect.ownKeys(value)) {
    if (typeof name === "symbol") continue;
    if (FORBIDDEN_NAME.test(name) && !ALLOWED_KEY_LIKE_NAMES.has(name)) {
      throw new KeyMaterialError(`${path}.${name}`, "a property name that suggests a key, secret, seed or similar");
    }
    walk((value as Record<string, unknown>)[name], `${path}.${name}`, options, seen);
  }
}
