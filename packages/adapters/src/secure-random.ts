/**
 * Adapter interface for secure random bytes.
 *
 * Metro and the web bundler resolve `import "./secure-random"` to
 * `secure-random.web.ts` or `secure-random.native.ts` first. This file is the
 * shared contract and the fallback for tools that do not pick a platform
 * (typecheck, Node), where it fails loudly rather than guessing.
 */
export interface SecureRandom {
  /** Returns `length` cryptographically secure random bytes. */
  randomBytes(length: number): Uint8Array;
}

export function getSecureRandom(): SecureRandom {
  throw new Error("secure-random: no platform implementation was selected");
}
