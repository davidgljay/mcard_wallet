import { describe, expect, it } from "vitest";
import { createAppStore } from "../state/appStore";
import type { WalletCore } from "../wallet-core";
import { MockCore } from "../mock";
import { assertNoKeyMaterial } from "./assertNoKeyMaterial";
import { withKeyAudit } from "./keyAudit";

describe("assertNoKeyMaterial catches planted leaks", () => {
  it("bytes", () => {
    expect(() => assertNoKeyMaterial({ primaryKey: new Uint8Array(32) })).toThrow(/primaryKey/);
    expect(() => assertNoKeyMaterial({ a: { b: [new Uint8Array(4).buffer] } })).toThrow(/binary/);
    expect(() => assertNoKeyMaterial({ a: Array.from({ length: 32 }, (_, i) => i) })).toThrow(/byte/);
  });
  it("names, hex and base64 strings", () => {
    expect(() => assertNoKeyMaterial([{ card: "x", mnemonic: "a b c" }])).toThrow(/mnemonic/);
    expect(() => assertNoKeyMaterial({ note: "ab".repeat(32) })).toThrow(/hex/);
    expect(() => assertNoKeyMaterial({ note: "Qk3vT9aLx2Zp0mN8sR4uY7wE1cH5gJ6dKfBnVoXqA9tI2" })).toThrow(/hex or base64/);
    expect(() => assertNoKeyMaterial({ wrappingKeyId: "x" })).toThrow();
    expect(() => assertNoKeyMaterial({ deep: new Map([["k", { seedPhrase: "x" }]]) })).toThrow();
  });
  it("allows legitimate names, addresses and normal text", () => {
    expect(() => assertNoKeyMaterial({ keyProtection: "software", securityKey: "added", id: `0x${"ab".repeat(20)}`, text: "A long ordinary sentence with spaces that is well over forty characters." })).not.toThrow();
  });
  it("allows bytes only where told to", () => {
    expect(() => assertNoKeyMaterial({ screenshotPng: new Uint8Array(8) }, "report", { allowBinaryAt: (p) => p === "report.screenshotPng" })).not.toThrow();
  });
  it("a leaky fake core fails through the audit wrapper and the app store", async () => {
    const real = new MockCore({ latencyMs: 0 });
    const bad = new Proxy(real, {
      get(t, p, r) {
        if (p === "listCards") return async () => ({ primaryKey: new Uint8Array(32) });
        if (p === "watchCards") return (l: (v: unknown) => void) => (l([{ id: "0x1", sessionToken: "x" }]), () => undefined);
        const v = Reflect.get(t, p, r) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    }) as unknown as WalletCore;
    const audit = withKeyAudit(bad);
    await expect(audit.core.listCards()).rejects.toThrow();
    expect(audit.violations.length).toBe(1);
    expect(() => audit.core.watchCards(() => undefined)).toThrow();
    const store = createAppStore({ ...real, getStartupState: () => real.getStartupState(), watchCards: (l: (v: never) => void) => (l([{ id: "0x1", primaryKey: new Uint8Array(32) }] as never), () => undefined), watchBackupStatus: (l: never) => real.watchBackupStatus(l), watchRecovery: (l: never) => real.watchRecovery(l) } as unknown as WalletCore);
    await store.start();
    expect(() => assertNoKeyMaterial(store.getState(), "appState")).toThrow(/primaryKey/);
  });
});
