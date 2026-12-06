// Copies the font files the app ships from the npm packages into committed locations:
//   native TTFs  -> assets/fonts/        (embedded at build time by the expo-font config plugin in app.json)
//   web woff2    -> public/fonts/        (self-hosted; Latin is preloaded, Latin Extended loads via unicode-range)
// The outputs are committed so EAS and CI builds do not depend on this script. Run `node scripts/copy-fonts.mjs`
// after bumping a font package; `--check` (used by `pnpm fonts:check`) fails if the committed files differ.
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const require = createRequire(join(root, "package.json"));
const pkgDir = (name) => dirname(require.resolve(`${name}/package.json`));
const check = process.argv.includes("--check");

const google = pkgDir("@expo-google-fonts/overpass");
const googleMono = pkgDir("@expo-google-fonts/overpass-mono");
const fsOverpass = join(pkgDir("@fontsource/overpass"), "files");
const fsMono = join(pkgDir("@fontsource/overpass-mono"), "files");

// [source, destination relative to the app]. TTF names are the React Native family names (see packages/ui theme `fonts`).
const files = [
  [join(google, "400Regular/Overpass_400Regular.ttf"), "assets/fonts/Overpass-Regular.ttf"],
  [join(google, "700Bold/Overpass_700Bold.ttf"), "assets/fonts/Overpass-Bold.ttf"],
  [join(googleMono, "400Regular/OverpassMono_400Regular.ttf"), "assets/fonts/OverpassMono-Regular.ttf"],
  [join(google, "LICENSE_FONT"), "assets/fonts/OFL.txt"],
  ...["latin", "latin-ext"].flatMap((subset) => [
    [join(fsOverpass, `overpass-${subset}-400-normal.woff2`), `public/fonts/overpass-${subset}-400-normal.woff2`],
    [join(fsOverpass, `overpass-${subset}-700-normal.woff2`), `public/fonts/overpass-${subset}-700-normal.woff2`],
    [join(fsMono, `overpass-mono-${subset}-400-normal.woff2`), `public/fonts/overpass-mono-${subset}-400-normal.woff2`],
  ]),
  [join(google, "LICENSE_FONT"), "public/fonts/OFL.txt"],
];

let stale = 0;
for (const [src, rel] of files) {
  const dest = join(root, rel);
  if (check) {
    if (!existsSync(dest) || !readFileSync(src).equals(readFileSync(dest))) {
      console.log(`DIFFERS  ${rel}`);
      stale++;
    }
  } else {
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(src, dest);
    console.log(`copied   ${rel}`);
  }
}
if (check) {
  console.log(stale ? `${stale} font file(s) differ from the npm packages. Run: node scripts/copy-fonts.mjs` : `All ${files.length} font files match the npm packages.`);
  process.exit(stale ? 1 : 0);
}
