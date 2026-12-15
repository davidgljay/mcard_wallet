import type { BackupStatus, CardView, RecoveryState, StartupState, WalletCore } from "../wallet-core";

/**
 * What the app keeps in memory. Every field is a `WalletCore` view type, so a key cannot get in by construction:
 * the views carry none (wallet-sdk README, Custody Invariants), and nothing else is stored here.
 * `assertNoKeyMaterial` checks this at run time in tests.
 */
export interface AppState {
  /** `undefined` until `getStartupState` has answered. */
  readonly startup: StartupState | undefined;
  readonly cards: readonly CardView[];
  /** `undefined` until the first backup status arrives. */
  readonly backup: BackupStatus | undefined;
  readonly recovery: RecoveryState;
  readonly loading: { readonly startup: boolean; readonly cards: boolean; readonly backup: boolean; readonly recovery: boolean };
}

export interface AppStore {
  /** The current state. The same object is returned until something changes. */
  getState(): AppState;
  /** Calls `listener` after each change. Returns an unsubscribe that is safe to call more than once. */
  subscribe(listener: (state: AppState) => void): () => void;
  /** Reads the startup state and starts watching cards, backup and recovery. Safe to call twice. Resolves once startup is read. */
  start(): Promise<void>;
  /** Reads the startup state again (it depends on cards and recovery). Called for you when either changes. */
  refreshStartup(): Promise<void>;
  /** Stops watching. The state stays as it was. */
  stop(): void;
}

const INITIAL: AppState = {
  startup: undefined,
  cards: [],
  backup: undefined,
  recovery: { kind: "idle" },
  loading: { startup: true, cards: true, backup: true, recovery: true },
};

export function createAppStore(core: WalletCore): AppStore {
  let state: AppState = INITIAL;
  const listeners = new Set<(state: AppState) => void>();
  let unwatch: (() => void)[] = [];
  let started: Promise<void> | undefined;
  let running = false;

  const set = (patch: (s: AppState) => AppState): void => {
    state = patch(state);
    for (const l of [...listeners]) l(state);
  };

  const refreshStartup = async (): Promise<void> => {
    const startup = await core.getStartupState();
    if (!running) return;
    set((s) => ({ ...s, startup, loading: { ...s.loading, startup: false } }));
  };

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refreshStartup,
    start() {
      if (started) return started;
      running = true;
      unwatch = [
        core.watchCards((cards) => {
          set((s) => ({ ...s, cards, loading: { ...s.loading, cards: false } }));
          // Startup depends on how many cards there are; skip the first call, `start` reads it below.
          if (started) void refreshStartup();
        }),
        core.watchBackupStatus((backup) => set((s) => ({ ...s, backup, loading: { ...s.loading, backup: false } }))),
        core.watchRecovery((recovery) => {
          set((s) => ({ ...s, recovery, loading: { ...s.loading, recovery: false } }));
          if (started) void refreshStartup();
        }),
      ];
      started = refreshStartup();
      return started;
    },
    stop() {
      running = false;
      for (const u of unwatch) u();
      unwatch = [];
      started = undefined;
    },
  };
}
