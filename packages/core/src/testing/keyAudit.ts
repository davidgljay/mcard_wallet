import type { WalletCore } from "../wallet-core";
import { assertNoKeyMaterial } from "./assertNoKeyMaterial";

/**
 * Wraps a core so every resolved result, and every value a watch listener receives, goes through `assertNoKeyMaterial`.
 * A leak rejects the call (or is recorded for listeners, which the core may swallow); `violations` lists them all.
 */
export function withKeyAudit(core: WalletCore): { core: WalletCore; violations: string[] } {
  const violations: string[] = [];
  const check = (name: string, value: unknown): void => {
    try {
      assertNoKeyMaterial(value, name);
    } catch (e) {
      violations.push(e instanceof Error ? e.message : String(e));
      throw e;
    }
  };
  const wrapped = new Proxy(core, {
    get(target, prop, receiver) {
      const original = Reflect.get(target, prop, receiver) as unknown;
      if (typeof original !== "function" || typeof prop !== "string") return original;
      return (...args: unknown[]) => {
        if (prop.startsWith("watch")) {
          const [listener, ...rest] = args as [(v: unknown) => void, ...unknown[]];
          return (original as (...a: unknown[]) => unknown).call(target, (v: unknown) => {
            check(`${prop}(listener)`, v);
            listener(v);
          }, ...rest);
        }
        const out = (original as (...a: unknown[]) => unknown).apply(target, args);
        return out instanceof Promise ? out.then((r) => (check(`${prop}()`, r), r)) : out;
      };
    },
  });
  return { core: wrapped, violations };
}
