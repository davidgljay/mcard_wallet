import { IndexedDBStorageProvider, WebAuthnPasskeyProvider, WebCryptoSecureKeyProvider } from "@membership-card-protocol/sdk-providers-web";
import type { SdkProviders } from "./sdk-providers";

/** IndexedDB namespace for everything the wallet stores in this browser. */
const STORAGE_NAMESPACE = "mcard-wallet";

let shared: SdkProviders | undefined;

interface StorageManagerLike {
  persisted?: () => Promise<boolean>;
  persist?: () => Promise<boolean>;
}

const navigatorStorage = (): StorageManagerLike | undefined => (globalThis.navigator as { storage?: StorageManagerLike } | undefined)?.storage;

/**
 * Web: sdk-providers-web. Keys are WebCrypto keys (software protection: the browser holds them, not a secure element),
 * storage is IndexedDB, and passkeys are WebAuthn with the PRF extension, for this page's own origin as the RP id.
 * One instance per page, so every caller shares the same providers.
 */
export function createSdkProviders(): SdkProviders {
  shared ??= {
    storageProvider: new IndexedDBStorageProvider(STORAGE_NAMESPACE),
    secureKeyProvider: new WebCryptoSecureKeyProvider(),
    passkeyProvider: new WebAuthnPasskeyProvider({ rpName: "My Cards", userName: "My Cards" }),
    keyProtection: "software",
    storageDurability: async () => {
      const storage = navigatorStorage();
      if (typeof storage?.persisted !== "function") return "unknown";
      return (await storage.persisted()) ? "durable" : "may-be-cleared";
    },
    // Asked for when a wallet is set up or recovered here: without it the browser may clear IndexedDB (and with it the
    // only copy of a card key accepted after the backup) under storage pressure. The browser may say no; that is fine.
    requestDurableStorage: async () => {
      const storage = navigatorStorage();
      if (typeof storage?.persist !== "function") return false;
      return storage.persist();
    },
  };
  return shared;
}
