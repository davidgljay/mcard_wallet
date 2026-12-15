// Font budget (visual guide section 9): the woff2 files the built web app preloads must total no more than
// tokens.font.budgetKB. Run after `pnpm build:web`:  node tools/check-font-budget.mjs [dist dir]
// KB here is 1000 bytes, the unit the guide used when it measured 47.7 KB.
import { readFileSync, statSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const dist = resolve(process.argv[2] ?? join(root, "apps", "my-cards", "dist"));
const tokens = JSON.parse(readFileSync(join(root, "packages", "ui", "src", "theme", "tokens.json"), "utf8"));
const budgetKB = tokens.font.budgetKB;

function fail(msg) {
  console.error(`FAIL  ${msg}`);
  process.exit(1);
}

const indexPath = join(dist, "index.html");
if (!existsSync(indexPath)) fail(`${indexPath} not found. Run pnpm build:web first.`);
const html = readFileSync(indexPath, "utf8");

// Guard against a custom +html root that forgets Expo Router's head/body nodes: the page would ship with no
// react-native-web styles and no JS bundles, yet still look fine in a source check.
if (!html.includes('id="react-native-stylesheet"') || !/<script defer="" src="\/_expo\/static\/js\//.test(html)) {
  fail("index.html is missing the react-native-web stylesheet or the JS bundles; +html.tsx must render headNodes and bodyNodes");
}

const preloads = [...html.matchAll(/<link\b[^>]*>/g)]
  .map((m) => m[0])
  .filter((tag) => /\brel="preload"/.test(tag) && /\bas="font"/.test(tag))
  .map((tag) => /\bhref="([^"]+)"/.exec(tag)?.[1])
  .filter(Boolean);

if (preloads.length !== 3) fail(`expected 3 preloaded fonts (Overpass 400, 700, Overpass Mono 400), found ${preloads.length}`);
if (preloads.some((p) => p.includes("latin-ext"))) fail("Latin Extended must not be preloaded; it loads via unicode-range only");

let bytes = 0;
for (const href of preloads) {
  const file = join(dist, href.replace(/^\//, ""));
  if (!existsSync(file) || !statSync(file).isFile()) fail(`preloaded ${href} is missing from ${dist}`);
  const size = statSync(file).size;
  bytes += size;
  console.log(`  ${href}  ${(size / 1000).toFixed(1)} KB`);
}

// Latin Extended must be declared behind unicode-range.
const extFaces = html.match(/@font-face\{[^}]*latin-ext[^}]*\}/g) ?? [];
if (extFaces.length !== 3 || extFaces.some((f) => !f.includes("unicode-range"))) {
  fail("every Latin Extended @font-face must carry a unicode-range");
}
// The built output must actually contain every woff2 the CSS refers to.
for (const [, href] of html.matchAll(/url\((\/fonts\/[^)]+\.woff2)\)/g)) {
  if (!existsSync(join(dist, href))) fail(`@font-face refers to ${href}, which is not in ${dist}`);
}

const totalKB = bytes / 1000;
console.log(`First-load fonts: ${totalKB.toFixed(1)} KB (budget ${budgetKB} KB, guide measured ${tokens.font.measuredLatinKB} KB)`);
if (totalKB > budgetKB) fail(`font budget exceeded: ${totalKB.toFixed(1)} KB > ${budgetKB} KB`);
console.log("ok    font budget");
