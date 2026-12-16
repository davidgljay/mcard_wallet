/**
 * Turns an exception from an SDK, provider or the network into an enum, so no error text ever reaches a result
 * (screen-core-map.md A2). Only `name` and SDK `code` fields are read; messages are never looked at.
 */

export type FailureKind = "passkey-cancelled" | "passkey-unsupported" | "network" | "storage" | "service" | "unknown";

const field = (e: unknown, k: string): unknown => (typeof e === "object" && e !== null ? (e as Record<string, unknown>)[k] : undefined);

export function classifyFailure(e: unknown): FailureKind {
  const name = field(e, "name");
  const code = field(e, "code");
  // WebAuthn: the person dismissed the prompt, or it timed out (both surface as NotAllowedError), or it was aborted.
  if (name === "NotAllowedError" || name === "AbortError") return "passkey-cancelled";
  if (name === "NotSupportedError" || name === "SecurityError") return "passkey-unsupported";
  // wallet-sdk DeviceAccessError: the authenticator gave no PRF output, so this browser cannot hold the wallet key.
  if (name === "DeviceAccessError" && code === "prf_unavailable") return "passkey-unsupported";
  if (name === "PasskeyPrfUnavailableError") return "passkey-unsupported";
  if (name === "QuotaExceededError" || name === "DataError" || name === "UnknownError" || name === "InvalidStateError") return "storage";
  if (name === "ObliviousFetchError" || name === "RecoveryInitiationError" || name === "DeviceAccessError" || name === "PinnedKeyConfigMismatchError") return "service";
  // fetch() rejects with a TypeError when the network is down or CORS/CSP refuses the request.
  if (name === "TypeError") return "network";
  return "unknown";
}

/** The `code` of an SDK error (`RecoveryInitiationError`, `DeviceAccessError`, ...), if it has a string one. */
export function errorCode(e: unknown): string | undefined {
  const code = field(e, "code");
  return typeof code === "string" ? code : undefined;
}

/** Thrown by SdkCore's passkey wrapper when a new passkey comes back without a PRF output (the wallet key needs it). */
export class PasskeyPrfUnavailableError extends Error {
  constructor() {
    super("This authenticator did not return a PRF output.");
    this.name = "PasskeyPrfUnavailableError";
  }
}
