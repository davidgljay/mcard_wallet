/**
 * Placeholder for the shared core contract (layer 1). Real members arrive in Phase 2.
 * Plain TypeScript only: no React Native, DOM or platform imports.
 */
export interface WalletCore {
  /** Identifies the core implementation (e.g. "mock", "sdk"). */
  readonly kind: string;
}
