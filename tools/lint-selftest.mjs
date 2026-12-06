// `pnpm lint:selftest`: lint deliberately-bad fixtures and fail if any of them does NOT produce an error.
// Each fixture starts with `// expect: <ruleId>[, <ruleId>...]`, or `// expect: none` for a control file
// that must lint clean (proves we did not just block everything).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";

const root = fileURLToPath(new URL("..", import.meta.url));
const fixtureDir = join(root, "tools", "lint-fixtures");

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

const files = walk(fixtureDir).filter((f) => /\.(ts|tsx)$/.test(f));
// `ignore: false` so the fixtures, which the normal config ignores, are linted here.
const eslint = new ESLint({ cwd: root, ignore: false });

let failures = 0;
for (const file of files) {
  const rel = relative(root, file);
  const header = readFileSync(file, "utf8").split("\n", 1)[0] ?? "";
  const m = header.match(/^\/\/ expect: (.+)$/);
  if (!m) {
    console.log(`FAIL  ${rel}: missing "// expect:" header`);
    failures++;
    continue;
  }
  const expected = m[1].split(",").map((s) => s.trim());
  const [result] = await eslint.lintFiles([file]);
  const errors = result.messages.filter((x) => x.severity === 2);

  if (expected[0] === "none") {
    if (errors.length === 0) console.log(`ok    ${rel}: clean as expected`);
    else {
      console.log(`FAIL  ${rel}: expected no errors, got ${errors.map((e) => `${e.ruleId}: ${e.message}`).join(" | ")}`);
      failures++;
    }
    continue;
  }

  const ids = new Set(errors.map((e) => e.ruleId));
  const missing = expected.filter((id) => !ids.has(id));
  if (errors.length === 0) {
    console.log(`FAIL  ${rel}: produced NO error (expected ${expected.join(", ")})`);
    failures++;
  } else if (missing.length) {
    console.log(`FAIL  ${rel}: missing expected rule(s) ${missing.join(", ")}; got ${[...ids].join(", ")}`);
    failures++;
  } else {
    console.log(`ok    ${rel}: errors as intended (${errors[0].ruleId}: ${errors[0].message})`);
  }
}

console.log(`\n${files.length} fixtures, ${failures} failure(s)`);
process.exit(failures ? 1 : 0);
