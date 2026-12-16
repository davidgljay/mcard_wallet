/**
 * Errors `SdkCore` throws. Both are programming or build errors, never expected outcomes (those are result unions), so a
 * screen never sees them in normal use. Their messages are fixed text written here: no SDK error text, URL, card hash or
 * key material is ever put into them, so they are safe for the error reporter (which strips messages anyway).
 */

/** A `WalletCore` method, or one branch of it, that the SDKs or the app cannot do yet. */
export class NotImplementedError extends Error {
  /** The `WalletCore` method. */
  readonly method: string;
  /** The implementation-plan step that builds it, for example "3.4". */
  readonly planStep: string;
  /** What is missing, in a few words (fixed text, no data). */
  readonly needs: string;

  constructor(method: string, planStep: string, needs: string) {
    super(`SdkCore.${method} is not implemented yet (plan step ${planStep}): needs ${needs}`);
    this.name = "NotImplementedError";
    this.method = method;
    this.planStep = planStep;
    this.needs = needs;
  }
}

export const isNotImplementedError = (e: unknown): e is NotImplementedError =>
  e instanceof NotImplementedError || (typeof e === "object" && e !== null && (e as { name?: unknown }).name === "NotImplementedError");

/** `SdkCore` cannot start with this environment or these dependencies. */
export class SdkCoreConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SdkCoreConfigError";
  }
}
