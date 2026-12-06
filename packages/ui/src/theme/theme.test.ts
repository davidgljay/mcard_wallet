// Pure TypeScript: loads only the generated file, tokens.json and the pure typography module (no react-native).
import { describe, expect, it } from "vitest";
import appJson from "../../../../apps/my-cards/app.json";
import upstream from "./tokens.json";
import { cardRadius, tokens } from "./tokens.generated";
import { fontFamilies, fonts, textStyle, type TypeRole } from "./typography";

const generated = tokens as Record<string, unknown>;
const source = upstream as Record<string, unknown>;

describe("vendored theme matches tokens.json", () => {
  it("has tokens in the generated file", () => {
    expect(Object.keys(generated).length).toBeGreaterThan(5);
  });

  for (const key of Object.keys(generated)) {
    it(`tokens.${key} equals tokens.json "${key}"`, () => {
      expect(key in source, `"${key}" is in the generated file but not in tokens.json`).toBe(true);
      expect(generated[key]).toEqual(source[key]);
    });
  }

  it("light and dark define the same colour roles", () => {
    expect(Object.keys(tokens.color.dark).sort()).toEqual(Object.keys(tokens.color.light).sort());
  });

  it("every colour is a 6-digit hex", () => {
    for (const mode of ["light", "dark"] as const) {
      for (const [role, value] of Object.entries(tokens.color[mode])) {
        expect(value, `${mode}.${role}`).toMatch(/^#[0-9A-Fa-f]{6}$/);
      }
    }
  });

  it("exposes the card radius for a real-card proportion", () => {
    expect(cardRadius(300)).toBe(11.1);
  });
});

describe("typography", () => {
  const roles = Object.keys(tokens.type) as TypeRole[];

  it("maps each face to the shared family names", () => {
    expect(fonts).toEqual({
      display: "Overpass-Bold",
      body: "Overpass-Regular",
      bold: "Overpass-Bold",
      mono: "OverpassMono-Regular",
    });
    expect([...fontFamilies].sort()).toEqual(["Overpass-Bold", "Overpass-Regular", "OverpassMono-Regular"]);
  });

  for (const role of roles) {
    it(`textStyle("${role}") follows the type scale`, () => {
      const { size, line } = tokens.type[role];
      const style = textStyle(role);
      expect(style.fontSize).toBe(size);
      expect(style.lineHeight).toBe(Math.round(size * line));
      expect(style.lineHeight).toBeGreaterThanOrEqual(size);
      expect(style.fontFamily).toBe(["display", "h1", "h2", "h3"].includes(role) ? fonts.display : fonts.body);
    });
  }

  it("covers every type role in the guide", () => {
    expect([...roles].sort()).toEqual(["body", "display", "h1", "h2", "h3", "lead", "meta", "small"]);
  });
});

describe("font naming contract with the shell", () => {
  const plugin = appJson.expo.plugins.find((p) => Array.isArray(p) && p[0] === "expo-font") as
    | [string, { ios: { fonts: string[] }; android: { fonts: { fontFamily: string }[] } }]
    | undefined;

  it("app.json loads the expo-font plugin", () => {
    expect(plugin).toBeDefined();
  });

  it("Android registers exactly the family names the theme uses", () => {
    const families = plugin?.[1].android.fonts.map((f) => f.fontFamily).sort();
    expect(families).toEqual([...fontFamilies].sort());
  });

  it("iOS embeds files named after those families (PostScript names)", () => {
    const names = plugin?.[1].ios.fonts.map((f) => f.replace(/^.*\//, "").replace(/\.ttf$/, "")).sort();
    expect(names).toEqual([...fontFamilies].sort());
  });
});
