// After `expo export -p web`: read the exported HTML, hash the inline scripts and styles, and write `dist/_headers`.
//   node tools/csp/write-headers.mjs [--dist apps/my-cards/dist] [--env dev|prod]
// `--env` (or MCARD_ENV) picks which service addresses go into connect-src; default dev.
// Needs Node 22.18+ (it imports the TypeScript environment file directly, type stripping).
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildCsp, buildHeadersFile, connectOriginsFromEnvironment, scanHtml, sha256Source } from "./csp-lib.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

export function* walkHtml(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* walkHtml(p);
    else if (name.endsWith(".html")) yield p;
  }
}

export function arg(name, argv = process.argv) {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? undefined : argv[i + 1];
}

async function main() {
  const dist = resolve(arg("dist") ?? join(root, "apps/my-cards/dist"));
  const envName = arg("env") ?? process.env.MCARD_ENV ?? "dev";
  if (envName !== "dev" && envName !== "prod") throw new Error(`--env must be dev or prod, got ${envName}`);
  const { getEnvironment } = await import(join(root, "packages/core/src/config/environment.ts"));
  const connectOrigins = connectOriginsFromEnvironment(getEnvironment(envName));

  const scriptHashes = new Set();
  const styleHashes = new Set();
  const problems = [];
  let pages = 0;
  for (const file of walkHtml(dist)) {
    pages++;
    const page = scanHtml(readFileSync(file, "utf8"));
    for (const p of page.problems) problems.push(`${file}: ${p}`);
    for (const s of page.scripts) scriptHashes.add(sha256Source(s));
    for (const s of page.styles) if (s.trim() !== "") styleHashes.add(sha256Source(s));
  }
  if (pages === 0) throw new Error(`no .html files under ${dist}; run \`pnpm build:web\` first`);
  if (problems.length) {
    console.error(`write-headers: the export contains content that cannot be covered by a strict CSP:\n- ${problems.join("\n- ")}`);
    process.exit(1);
  }
  const csp = buildCsp({ scriptHashes: [...scriptHashes], styleHashes: [...styleHashes], connectOrigins });
  writeFileSync(join(dist, "_headers"), buildHeadersFile(csp));
  console.log(`write-headers: ${envName}; ${pages} pages, ${scriptHashes.size} inline script hash(es), ${styleHashes.size} inline style hash(es), connect-src: ${connectOrigins.join(" ") || "'self' only"}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
