import { WebAuthnPasskeyProvider } from "@membership-card-protocol/sdk-providers-web";
import type { PasskeyProvider } from "@membership-card-protocol/app-sdk";

/**
 * The name the platform's passkey UI shows for every passkey this app registers (the device passkey and the synced
 * backup passkey), and the relying party's name. Always passed: sdk-providers-web would otherwise name the passkey
 * "Card Protocol Wallet", which is not this app.
 */
export const PASSKEY_NAME = "My Cards";

/** Web passkeys: WebAuthn with the PRF extension, for this page's own origin as the RP id, named {@link PASSKEY_NAME}. */
export function createWebPasskeyProvider(): PasskeyProvider {
  return new WebAuthnPasskeyProvider({ rpName: PASSKEY_NAME, userName: PASSKEY_NAME });
}
