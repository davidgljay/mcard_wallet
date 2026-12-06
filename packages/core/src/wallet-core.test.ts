import { describe, expect, it } from "vitest";
import type { WalletCore } from "./index";

describe("WalletCore placeholder", () => {
  it("can be implemented by a plain object", () => {
    const core: WalletCore = { kind: "mock" };
    expect(core.kind).toBe("mock");
  });
});
