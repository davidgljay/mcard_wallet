// Keeps the vendored theme files in packages/ui/src/theme identical to the card_protocol visual guide.
//
//   node tools/sync-theme.mjs --from <card_protocol checkout>   copy tokens.json and theme.ts from that checkout's HEAD
//                                                                and pin tools/theme-source.json to its HEAD commit
//   node tools/sync-theme.mjs --check                           download both files at the pinned commit and fail on any difference
//
// Source of truth: tokens.json upstream; build.py there generates theme.ts. Never edit the vendored copies by hand.
import { execFileSync } from "node:child_process";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const sourceFile = join(root, "tools", "theme-source.json");
const themeDir = join(root, "packages", "ui", "src", "theme");
// [name upstream, name vendored]
const FILES = [
  ["tokens.json", "tokens.json"],
  ["theme.ts", "tokens.generated.ts"],
];

// Override only to test this script against a local mirror; CI uses GitHub.
const RAW_BASE = process.env.THEME_RAW_BASE ?? "https://raw.githubusercontent.com";

const source = JSON.parse(readFileSync(sourceFile, "utf8"));
const args = process.argv.slice(2);
const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

async function check() {
  let bad = 0;
  for (const [upstream, vendored] of FILES) {
    const url = `${RAW_BASE}/${source.repo}/${source.commit}/${source.path}/${upstream}`;
    const res = await fetch(url).catch((e) => fail(`Could not reach ${url}: ${e.message}`));
    if (!res.ok) {
      fail(
        `Could not download ${url} (HTTP ${res.status}).\n` +
          `If the pinned commit ${source.commit} is not pushed to ${source.repo} yet, push it, then rerun.`,
      );
    }
    const expected = Buffer.from(await res.arrayBuffer());
    const actual = readFileSync(join(themeDir, vendored));
    if (expected.equals(actual)) {
      console.log(`ok       ${vendored} matches ${upstream} at ${source.commit.slice(0, 8)}`);
    } else {
      console.error(`DIFFERS  packages/ui/src/theme/${vendored} does not match ${upstream} at ${source.commit.slice(0, 8)}`);
      bad++;
    }
  }
  if (bad) {
    fail(
      `\nThe vendored theme drifted from ${source.repo}@${source.commit}.\n` +
        `Do not edit the vendored files. Change tokens.json upstream, run build.py, commit there, then run:\n` +
        `  pnpm theme:sync --from <card_protocol checkout>`,
    );
  }
}

function sync(checkoutArg) {
  const checkout = resolve(checkoutArg);
  const dir = join(checkout, source.path);
  const dirty = git(checkout, "status", "--porcelain", "--", source.path);
  if (dirty) fail(`Refusing to sync: uncommitted changes in ${dir}:\n${dirty}\nCommit them in card_protocol first.`);
  const sha = git(checkout, "rev-parse", "HEAD");
  for (const [upstream, vendored] of FILES) {
    copyFileSync(join(dir, upstream), join(themeDir, vendored));
    console.log(`copied   ${upstream} -> packages/ui/src/theme/${vendored}`);
  }
  writeFileSync(sourceFile, JSON.stringify({ ...source, commit: sha }, null, 2) + "\n");
  console.log(`pinned   tools/theme-source.json commit ${sha}`);
  console.log("Reminder: the pinned commit must be pushed to GitHub before `pnpm theme:check` (CI) can pass.");
}

if (args[0] === "--check") await check();
else if (args[0] === "--from" && args[1]) sync(args[1]);
else fail("Usage: node tools/sync-theme.mjs --from <card_protocol checkout> | --check");
