import { describe, expect, it } from "vitest";
import { tokens } from "../theme/tokens.generated";
import { cardFaceStatus, granterForCard } from "./cardMapping";

describe("cardFaceStatus", () => {
  it("maps every core status kind", () => {
    expect(cardFaceStatus({ kind: "checking" })).toBe("checking");
    expect(cardFaceStatus({ kind: "could-not-check" })).toBe("checking");
    expect(cardFaceStatus({ kind: "could-not-check", lastCheckedAt: "2026-12-01T00:00:00Z" })).toBe("checking");
    expect(cardFaceStatus({ kind: "verified", checkedAt: "2026-12-01T00:00:00Z" })).toBe("verified");
    expect(cardFaceStatus({ kind: "limited", checkedAt: "2026-12-01T00:00:00Z" })).toBe("verified");
    expect(cardFaceStatus({ kind: "ended", reason: "revoked", since: "2026-12-01T00:00:00Z" })).toBe("ended");
    expect(cardFaceStatus({ kind: "ended", reason: "expired", since: "2026-12-01T00:00:00Z" })).toBe("ended");
  });
});

describe("granterForCard", () => {
  const ids = Array.from({ length: 60 }, (_, i) => `0x${(i * 7919 + 12345).toString(16).padStart(40, "a")}`);
  it("is deterministic and always a token granter name", () => {
    const names = new Set<string>(tokens.granter.map((g) => g.name));
    for (const id of ids) {
      expect(granterForCard(id)).toBe(granterForCard(id));
      expect(names.has(granterForCard(id))).toBe(true);
    }
  });
  it("spreads ids over several colours", () => {
    expect(new Set(ids.map((i) => granterForCard(i))).size).toBeGreaterThan(5);
  });
  it("copes with an empty id", () => {
    expect(typeof granterForCard("")).toBe("string");
  });
});
