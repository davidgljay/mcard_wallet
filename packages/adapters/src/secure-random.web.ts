import type { SecureRandom } from "./secure-random";

/** Web implementation: WebCrypto CSPRNG. */
export function getSecureRandom(): SecureRandom {
  return {
    randomBytes(length: number): Uint8Array {
      const out = new Uint8Array(length);
      globalThis.crypto.getRandomValues(out);
      return out;
    },
  };
}
