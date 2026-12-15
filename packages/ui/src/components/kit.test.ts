// Pure modules only: no react-native import in anything loaded here.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { cardRadius, tokens } from "../theme/tokens.generated";
import { blend, contrastRatio } from "./contrast";
import { cardGeometry, cardTextStrip, cardTitleSize, fadeGradient, parseCubicBezier, REFERENCE_CARD_WIDTH } from "./cardGeometry";
import { stackOffsets } from "./stackOffsets";
import { FORBIDDEN_STAMP_WORDS, limitStamps, stampPlacement, stampWords, type StampSpec } from "./stampSpec";

describe("cardGeometry", () => {
  it("derives everything from the width and the tokens", () => {
    const g = cardGeometry(284);
    expect(g.height).toBeCloseTo(284 / 1.586, 6);
    expect(g.radius).toBe(cardRadius(284)); // 3.7% of the width, rounded to one decimal by the theme
    expect(g.radius).toBeCloseTo(284 * 0.037, 1);
    expect(g.logo).toBeCloseTo(28.4, 6);
    expect(g.inset).toBeCloseTo(11.36, 6);
  });
  it("scales linearly with width", () => {
    const a = cardGeometry(100);
    const b = cardGeometry(300);
    for (const k of ["height", "radius", "logo", "inset"] as const) expect(b[k]).toBeCloseTo(a[k] * 3, 6);
  });
  it("has credit-card proportions", () => {
    const g = cardGeometry(1012);
    expect(g.width / g.height).toBeCloseTo(1.586, 6);
  });
  it("handles a zero width without NaN", () => {
    const g = cardGeometry(0);
    expect(Object.values(g).every((v) => v === 0)).toBe(true);
  });
});

describe("cardTitleSize", () => {
  it("is the h3 size at the reference width and above", () => {
    expect(cardTitleSize(REFERENCE_CARD_WIDTH)).toBe(tokens.type.h3.size);
    expect(cardTitleSize(1000)).toBe(tokens.type.h3.size);
  });
  it("scales down for small widths but never below the small size", () => {
    expect(cardTitleSize(160)).toBeLessThan(tokens.type.h3.size);
    expect(cardTitleSize(160)).toBeGreaterThanOrEqual(tokens.type.small.size);
    expect(cardTitleSize(10)).toBe(tokens.type.small.size);
  });
  it("never decreases as the card widens", () => {
    let prev = 0;
    for (let w = 0; w <= 400; w += 8) {
      const s = cardTitleSize(w);
      expect(s).toBeGreaterThanOrEqual(prev);
      prev = s;
    }
  });
});

describe("stackOffsets", () => {
  it("overlaps from the top, each back card showing its strip", () => {
    const { offsets, height, strip } = stackOffsets(4, 200, 0.25);
    expect(strip).toBeCloseTo(50, 6);
    expect(offsets).toEqual([0, 50, 100, 150].map((v) => expect.closeTo(v, 6)));
    expect(height).toBeCloseTo(150 + 200, 6);
  });
  it("one card is just the card; none is empty", () => {
    expect(stackOffsets(1, 200, tokens.card.stackPeek)).toMatchObject({ offsets: [0], height: 200 });
    expect(stackOffsets(0, 200, tokens.card.stackPeek)).toMatchObject({ offsets: [], height: 0 });
  });
  it("ignores negative and fractional counts", () => {
    expect(stackOffsets(-3, 200, tokens.card.stackPeek).offsets).toEqual([]);
    expect(stackOffsets(2.9, 200, tokens.card.stackPeek).offsets).toHaveLength(2);
  });
  it("makes every back-card strip a tap target at the 284 px card width", () => {
    const { strip } = stackOffsets(4, cardGeometry(284).height, tokens.card.stackPeek);
    expect(strip).toBeGreaterThanOrEqual(tokens.size.target);
  });
  for (const w of [200, 240, 284, 320, 343, 400]) {
    it(`shows each back card's full name and type line at ${w} px wide`, () => {
      const g = cardGeometry(w);
      const { strip } = stackOffsets(4, g.height, tokens.card.stackPeek, cardTextStrip(w));
      const textBottom = g.inset + Math.round(cardTitleSize(w) * tokens.type.h3.line) + Math.round(tokens.type.meta.size * tokens.type.meta.line);
      expect(strip).toBeGreaterThanOrEqual(textBottom + tokens.space[2]);
      expect(strip).toBeGreaterThanOrEqual(g.logo + g.inset);
      expect(strip).toBeLessThan(g.height);
    });
  }
  it("uses the token peek when it is already taller than the text", () => {
    expect(stackOffsets(3, 1000, 0.25, 50).strip).toBe(250);
    expect(stackOffsets(3, 100, 0.25, 50).strip).toBe(50);
  });
  it("keeps the strip under the card height for the token peek", () => {
    expect(tokens.card.stackPeek).toBeGreaterThan(0);
    expect(tokens.card.stackPeek).toBeLessThan(1);
  });
});

describe("motion and fade helpers", () => {
  it("parses the easing token", () => {
    expect(parseCubicBezier(tokens.motion.easing)).toEqual([0.2, 0.7, 0.2, 1]);
    expect(() => parseCubicBezier("ease-in")).toThrow();
  });
  it("builds the fade gradient from the cardFade stops", () => {
    expect(fadeGradient()).toBe("linear-gradient(to bottom, rgba(0,0,0,0.75) 0%, rgba(0,0,0,0.62) 34%, rgba(0,0,0,0) 62%)");
  });
});

describe("contrast helper", () => {
  it("matches known WCAG values", () => {
    expect(contrastRatio("#000000", "#FFFFFF")).toBeCloseTo(21, 1);
    expect(contrastRatio("#777777", "#FFFFFF")).toBeCloseTo(4.48, 1);
  });
  it("blend is a plain source-over mix", () => {
    expect(blend("#000000", 0.5, "#FFFFFF")).toEqual({ r: 127.5, g: 127.5, b: 127.5 });
    expect(blend("#102030", 0, "#FFFFFF")).toEqual({ r: 255, g: 255, b: 255 });
  });
});

describe("background stamps", () => {
  const stamps: StampSpec[] = [
    { kind: "member", year: "2026", word: "FARM" },
    { kind: "library", label: "TOOL LIBRARY", date: "14 JAN 2027" },
    { kind: "member", year: "2026", word: "OPEN" },
  ];
  it("shows at most maxStampsPerScreen", () => {
    expect(limitStamps(stamps, tokens.ephemera.maxStampsPerScreen)).toHaveLength(tokens.ephemera.maxStampsPerScreen);
    expect(limitStamps(stamps, 0)).toEqual([]);
  });
  for (const w of [320, 375, 414, 768, 1024, 1440]) {
    it(`never puts a visible stamp behind the content column at ${w} px wide`, () => {
      const column = Math.min(w - 2 * tokens.layout.pageMargin, tokens.layout.maxContent);
      const left = (w - column) / 2;
      const right = left + column;
      const placed = stampPlacement(w, 800, left, right, ["member", "library", "member"], tokens.ephemera.maxStampsPerScreen);
      expect(placed.length).toBeLessThanOrEqual(tokens.ephemera.maxStampsPerScreen);
      for (const p of placed) {
        expect(p.visibleRight).toBeGreaterThan(p.visibleLeft);
        if (p.behindText) continue; // phone layout: checked below and per screen in review
        expect(p.visibleLeft).toBeGreaterThanOrEqual(0);
        expect(p.visibleRight).toBeLessThanOrEqual(w);
        // Disjoint from the content column, with the clearance to spare.
        const intersects = p.visibleLeft < right && p.visibleRight > left;
        expect(intersects, `stamp ${p.index} visible ${p.visibleLeft}..${p.visibleRight} vs column ${left}..${right}`).toBe(false);
      }
    });
  }
  it("keeps stamps clear of the column on wide screens", () => {
    const wide = stampPlacement(1440, 800, 440, 1000);
    expect(wide).toHaveLength(2);
    expect(wide.every((p) => !p.behindText)).toBe(true);
  });
  it("on phones runs both stamps off opposite edges, less than half showing, marked behindText", () => {
    const phone = stampPlacement(375, 800, 16, 359);
    expect(phone).toHaveLength(2);
    const [a, b] = phone;
    expect(phone.every((p) => p.behindText)).toBe(true);
    expect(a!.visibleRight).toBe(375); // first runs off the right edge
    expect(b!.visibleLeft).toBe(0); // second runs off the left edge
    for (const p of phone) expect(p.visibleRight - p.visibleLeft).toBeLessThan(375 / 2);
    expect(a!.top).toBeLessThan(b!.top); // on a diagonal
  });
  it("tilts the two stamps in opposite directions", () => {
    const [a, b] = stampPlacement(1440, 800, 440, 1000);
    expect(Math.sign(a!.rotateDeg)).toBe(-Math.sign(b!.rotateDeg));
  });
  it("uses no celebratory or status words", () => {
    for (const s of stamps)
      for (const w of stampWords(s)) expect(FORBIDDEN_STAMP_WORDS.some((f) => w.toLowerCase().includes(f))).toBe(false);
  });
});

// ---- source scans -------------------------------------------------------------------------------------------------

const SRC = join(__dirname, "..");
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}
const tsx = walk(SRC).filter((p) => p.endsWith(".tsx"));

describe("vocabulary: words never on screen (design brief 03, visual guide 7b)", () => {
  const NEVER = [
    "wallet", "blockchain", "chain", "token", "crypto", "mint", "signature", "hash", "seed", "gas", "protocol",
    "decentralized", "web3", "nft", "airdrop", "claim", "key", "cid", "ipfs", "on-chain", "keypair",
  ];
  /** String literals and JSX text: everything between quotes or `>...<`, minus import paths and identifiers. */
  function onScreenStrings(source: string): string[] {
    const out: string[] = [];
    for (const m of source.matchAll(/(["'`])((?:\\.|(?!\1).)*)\1/g)) out.push(m[2]!);
    for (const m of source.matchAll(/>([^<>{}\n]+)</g)) out.push(m[1]!);
    return out;
  }
  const IGNORE = [
    // Import specifiers and module names are not screen text.
    /^(\.{1,2}\/|react|@mcard|phosphor|node:)/,
  ];
  const ALLOWED_PHRASES = ["passkey", "security key"];

  // TokenTest is the developer token page: "token" is its subject, and it is not a member-facing screen.
  const DEV_ONLY = ["TokenTest.tsx"];
  for (const file of tsx.filter((f) => !DEV_ONLY.some((d) => f.endsWith(d)))) {
    it(`${relative(SRC, file)} has no forbidden words in its strings`, () => {
      const hits: string[] = [];
      for (const raw of onScreenStrings(readFileSync(file, "utf8"))) {
        if (IGNORE.some((re) => re.test(raw.trim()))) continue;
        let text = raw.toLowerCase();
        for (const ok of ALLOWED_PHRASES) text = text.split(ok).join(" ");
        for (const word of NEVER) if (new RegExp(`(?<![a-z-])${word}(?![a-z-])`).test(text)) hits.push(`"${word}" in "${raw}"`);
      }
      expect(hits).toEqual([]);
    });
  }
});

describe("tap targets (44 px)", () => {
  it("Pressable is used only inside Tap, which applies the minimum target from the token", () => {
    const users = tsx.filter((p) => /<Pressable[\s>]/.test(readFileSync(p, "utf8")) && !p.endsWith("TokenTest.tsx"));
    expect(users.map((p) => relative(SRC, p))).toEqual([join("components", "Tap.tsx")]);
    const tap = readFileSync(join(SRC, "components", "Tap.tsx"), "utf8");
    expect(tap).toMatch(/minHeight: tokens\.size\.target/);
    expect(tap).toMatch(/minWidth: tokens\.size\.target/);
  });
  it("Header and BottomSheet controls are Tap or Button (which wraps Tap)", () => {
    const header = readFileSync(join(SRC, "components", "Header.tsx"), "utf8");
    expect(header.match(/<Tap\b/g)?.length).toBeGreaterThanOrEqual(3); // back, messages, settings
    const sheet = readFileSync(join(SRC, "components", "BottomSheet.tsx"), "utf8");
    expect(sheet).toMatch(/<Button\b/);
    expect(readFileSync(join(SRC, "components", "Button.tsx"), "utf8")).toMatch(/<Tap\b/);
  });
  it("the target token is 44", () => {
    expect(tokens.size.target).toBeGreaterThanOrEqual(44);
  });
});

describe("layer rules in the kit", () => {
  it("has no Platform usage", () => {
    for (const p of walk(join(SRC, "components")).filter((f) => !f.endsWith(".test.ts"))) expect(readFileSync(p, "utf8")).not.toMatch(/\bPlatform\b/);
  });
  it("hardcodes no hex colours outside the sample image", () => {
    for (const p of walk(join(SRC, "components")).filter((f) => f.endsWith(".tsx") || f.endsWith(".ts")))
      if (!p.endsWith(".test.ts")) expect(readFileSync(p, "utf8"), relative(SRC, p)).not.toMatch(/#[0-9a-fA-F]{6}\b/);
  });
});
