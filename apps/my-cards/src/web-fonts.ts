// Web font faces, self-hosted from public/fonts (copied by scripts/copy-fonts.mjs from @fontsource).
// Family names are the shared contract with packages/ui (`fonts`) and the native expo-font plugin config in app.json.
// Latin is preloaded; Latin Extended is declared with unicode-range only, so it downloads when a page needs it.
import { fonts } from "@mcard/ui";

// unicode-range values as published by fontsource (Google Fonts subsets).
export const LATIN_RANGE =
  "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD";
export const LATIN_EXT_RANGE =
  "U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF";

type Face = { family: string; weight: number; file: string };
const FACES: readonly Face[] = [
  { family: fonts.body, weight: 400, file: "overpass-%-400-normal.woff2" },
  { family: fonts.bold, weight: 700, file: "overpass-%-700-normal.woff2" },
  { family: fonts.mono, weight: 400, file: "overpass-mono-%-400-normal.woff2" },
];

const url = (face: Face, subset: "latin" | "latin-ext") => `/fonts/${face.file.replace("%", subset)}`;

/** Files to preload: Latin only. */
export const preloadUrls: string[] = FACES.map((f) => url(f, "latin"));

/** The @font-face rules (Latin, then Latin Extended behind unicode-range). */
export const fontFaceCss: string = FACES.flatMap((f) =>
  (["latin", "latin-ext"] as const).map(
    (subset) =>
      `@font-face{font-family:"${f.family}";font-style:normal;font-weight:${f.weight};font-display:swap;` +
      `src:url(${url(f, subset)}) format("woff2");unicode-range:${subset === "latin" ? LATIN_RANGE : LATIN_EXT_RANGE}}`,
  ),
).join("\n");
