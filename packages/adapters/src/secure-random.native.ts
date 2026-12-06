import type { SecureRandom } from "./secure-random";

/**
 * Native implementation: STUB. The real one is a native CSPRNG module installed
 * before anything else loads (strategic plan, "Where the platforms differ").
 */
export function getSecureRandom(): SecureRandom {
  throw new Error("secure-random.native: not implemented");
}
