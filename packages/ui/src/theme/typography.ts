// Pure TypeScript (no react-native import) so the drift tests can load it in Node.
import { tokens } from "./tokens.generated";

export type TypeRole = keyof typeof tokens.type;
export type TextStyleValue = { fontSize: number; lineHeight: number; fontFamily: string };

const WEIGHT_NAMES: Record<number, string> = { 400: "Regular", 700: "Bold" };

/**
 * The React Native family name for one face: one family per weight, so native needs no weight synthesis.
 * This string is the naming contract shared with the shell's font loading (expo-font plugin on native,
 * `@font-face` on web). Throws if tokens.json asks for a weight we do not ship.
 */
function faceName(family: string, weight: number): string {
  const name = WEIGHT_NAMES[weight];
  if (!name) throw new Error(`No font file shipped for ${family} at weight ${weight}`);
  return `${family.replace(/\s+/g, "")}-${name}`;
}

export const fonts = {
  display: faceName(tokens.font.display.family, tokens.font.display.weight),
  body: faceName(tokens.font.body.family, tokens.font.body.weight),
  bold: faceName(tokens.font.body.family, tokens.font.body.bold),
  mono: faceName(tokens.font.mono.family, tokens.font.mono.weight),
} as const;

/** Every family name the shell must load (for the font tests and loaders). */
export const fontFamilies: readonly string[] = [...new Set(Object.values(fonts))];

/** Guide section 2: display, h1, h2 and h3 use the display face; everything else uses the body face. */
const DISPLAY_ROLES: readonly string[] = ["display", "h1", "h2", "h3"];

export function textStyle(role: TypeRole): TextStyleValue {
  const { size, line } = tokens.type[role];
  return {
    fontSize: size,
    lineHeight: Math.round(size * line),
    fontFamily: DISPLAY_ROLES.includes(role) ? fonts.display : fonts.body,
  };
}
