import type { SdkProviders } from "@mcard/core/sdk";

export type { SdkProviders };

/**
 * The SDK providers SdkCore runs on: storage, keys and passkeys for this platform.
 *
 * Metro and the web bundler resolve `import "./sdk-providers"` to `sdk-providers.web.ts` or `.native.ts` first. This
 * file is the fallback for tools that do not pick a platform (typecheck, Node), where it fails loudly rather than
 * guessing. Tests build SdkCore with the SDK's own test providers instead.
 */
export function createSdkProviders(): SdkProviders {
  throw new Error("sdk-providers: no platform implementation was selected");
}
