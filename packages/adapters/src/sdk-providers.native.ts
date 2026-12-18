import type { SdkProviders } from "./sdk-providers";

/**
 * Native: STUB. TODO(Checkpoint A, sdk-providers-rn): Keychain / Keystore keys, MMKV or SQLite storage and the
 * platform passkey API, once the native device results are in. Until then the native app runs on MockCore only.
 */
export function createSdkProviders(): SdkProviders {
  throw new Error("sdk-providers.native: not implemented");
}
