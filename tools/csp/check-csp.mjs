// CSP check for the web build. Run after `pnpm build:web`:
//   node tools/csp/check-csp.mjs [--dist apps/my-cards/dist] [--browser] [--require-browser]
//
// 1. Parses `dist/_headers` and fails on any unsafe or missing directive/header (rules in csp-lib.mjs).
// 2. Reads every exported .html and fails if an inline script or style is not covered by a hash in the policy, or the
//    page has inline event handlers, javascript: URLs, iframes/objects, external resources.
// 3. With --browser (CI uses --require-browser): serves dist with those exact headers, opens pages in headless Chrome and
//    fails on any CSP violation or uncaught error, on a blank page, and if the policy is not actually enforced.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findHeaderProblems, parseCsp, parseHeadersFile, scanHtml, sha256Source } from "./csp-lib.mjs";
import { arg, walkHtml } from "./write-headers.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** Static checks. Returns problem strings. */
export function checkDist(dist) {
  const headersPath = join(dist, "_headers");
  if (!existsSync(headersPath)) return [`${headersPath} not found (run \`pnpm build:web\`)`];
  const text = readFileSync(headersPath, "utf8");
  const rules = parseHeadersFile(text);
  const problems = findHeaderProblems(rules);
  const csp = (() => {
    try {
      return parseCsp(rules.find((r) => r.path === "/*")?.headers.find(([n]) => n === "content-security-policy")?.[1] ?? "");
    } catch {
      return new Map();
    }
  })();
  const scriptSrc = csp.get("script-src") ?? [];
  const styleSrc = csp.get("style-src") ?? [];
  let pages = 0;
  for (const file of walkHtml(dist)) {
    pages++;
    const page = scanHtml(readFileSync(file, "utf8"));
    for (const p of page.problems) problems.push(`${file}: ${p}`);
    for (const s of page.scripts) if (!scriptSrc.includes(sha256Source(s))) problems.push(`${file}: inline script not covered by a script-src hash: ${s.slice(0, 60)}`);
    for (const s of page.styles) if (s.trim() !== "" && !styleSrc.includes(sha256Source(s))) problems.push(`${file}: inline <style> not covered by a style-src hash`);
  }
  if (pages === 0) problems.push(`no .html files under ${dist}`);
  return problems;
}

// ---------------------------------------------------------------------------------------------------------------------
// Browser check

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".woff2": "font/woff2", ".png": "image/png", ".ico": "image/x-icon", ".svg": "image/svg+xml", ".ttf": "font/ttf" };

function serve(dist) {
  const rules = parseHeadersFile(readFileSync(join(dist, "_headers"), "utf8"));
  const headers = Object.fromEntries(rules.find((r) => r.path === "/*").headers);
  // http://localhost is not https: drop the two headers that only make sense over TLS. Everything else is served as written.
  headers["content-security-policy"] = headers["content-security-policy"].replace(/;?\s*upgrade-insecure-requests/, "");
  delete headers["strict-transport-security"];
  const server = createServer((req, res) => {
    const path = decodeURIComponent((req.url ?? "/").split(/[?#]/)[0]);
    const candidates = [path, `${path}.html`, join(path, "index.html")].map((p) => join(dist, p));
    const file = candidates.find((p) => p.startsWith(dist) && existsSync(p) && statSync(p).isFile());
    const h = { ...headers };
    if (!file) {
      res.writeHead(404, h);
      return res.end("not found");
    }
    res.writeHead(200, { ...h, "content-type": MIME[extname(file)] ?? "application/octet-stream" });
    res.end(readFileSync(file));
  });
  return new Promise((ok) => server.listen(0, "127.0.0.1", () => ok(server)));
}

function findChrome() {
  for (const c of [process.env.CHROME_BIN, "google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "/usr/bin/google-chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]) {
    if (!c) continue;
    if (c.includes("/") ? existsSync(c) : (process.env.PATH ?? "").split(":").some((d) => existsSync(join(d, c)))) return c;
  }
  return null;
}

async function browserCheck(dist, chrome, paths) {
  const problems = [];
  const server = await serve(dist);
  const base = `http://127.0.0.1:${server.address().port}`;
  const profile = mkdtempSync(join(tmpdir(), "mcard-csp-"));
  const proc = spawn(chrome, ["--headless=new", "--no-sandbox", "--disable-gpu", "--disable-extensions", "--no-first-run", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"], detached: true });
  try {
    const wsUrl = await new Promise((ok, fail) => {
      let buf = "";
      const t = setTimeout(() => fail(new Error("Chrome did not start")), 20000);
      proc.stderr.on("data", (d) => {
        buf += d;
        const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf);
        if (m) {
          clearTimeout(t);
          ok(m[1]);
        }
      });
      proc.on("exit", () => fail(new Error("Chrome exited early")));
    });
    const ws = new WebSocket(wsUrl);
    await new Promise((ok, fail) => {
      ws.onopen = ok;
      ws.onerror = fail;
    });
    let id = 0;
    const pending = new Map();
    const events = [];
    ws.onmessage = (m) => {
      const msg = JSON.parse(m.data);
      if (msg.id && pending.has(msg.id)) {
        const { ok, fail } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) fail(new Error(msg.error.message));
        else ok(msg.result);
      } else if (msg.method) events.push(msg);
    };
    const send = (method, params = {}, sessionId) =>
      new Promise((ok, fail) => {
        const i = ++id;
        pending.set(i, { ok, fail });
        ws.send(JSON.stringify({ id: i, method, params, sessionId }));
      });
    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    for (const d of ["Page", "Runtime", "Log", "Network"]) await send(`${d}.enable`, {}, sessionId);
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    for (const path of paths) {
      events.length = 0;
      await send("Page.navigate", { url: base + path }, sessionId);
      await sleep(3500); // load, hydrate, run effects
      const rootInfo = await send("Runtime.evaluate", { expression: `JSON.stringify({ hasRoot: !!document.getElementById("root"), text: (document.body.innerText || "").trim().length, scripts: document.scripts.length })`, returnByValue: true }, sessionId);
      const info = JSON.parse(rootInfo.result.value);
      if (!info.hasRoot || info.text === 0) problems.push(`${path}: page rendered nothing (${rootInfo.result.value})`);
      for (const ev of events) {
        if (ev.method === "Log.entryAdded") {
          const e = ev.params.entry;
          if (e.level === "error" || e.source === "security") problems.push(`${path}: ${e.source} ${e.level}: ${String(e.text).slice(0, 200)}`);
        }
        if (ev.method === "Runtime.exceptionThrown") problems.push(`${path}: uncaught: ${ev.params.exceptionDetails.exception?.description?.split("\n")[0] ?? ev.params.exceptionDetails.text}`);
        if (ev.method === "Network.loadingFailed" && !ev.params.canceled) problems.push(`${path}: request failed: ${ev.params.errorText} ${ev.params.blockedReason ?? ""}`);
        if (ev.method === "Network.responseReceived" && ev.params.response.status >= 400) problems.push(`${path}: ${ev.params.response.status} for ${ev.params.response.url}`);
      }
    }

    // Negative control: the policy must actually be enforced, or the checks above prove nothing.
    events.length = 0;
    await send("Runtime.evaluate", { expression: `(() => { const s = document.createElement("script"); s.textContent = "window.__csp_probe = 1"; document.body.appendChild(s); })()` }, sessionId);
    await sleep(300);
    const probe = await send("Runtime.evaluate", { expression: "String(window.__csp_probe)", returnByValue: true }, sessionId);
    if (probe.result.value !== "undefined") problems.push("negative control failed: an injected inline script ran, so the CSP is not being enforced");
    ws.close();
  } finally {
    // kill() only sends the signal: wait for Chrome to exit, or its last writes to the
    // profile race the removal (ENOTEMPTY in CI). Retries cover child processes that
    // outlive the browser by a moment.
    // Chrome runs in its own process group (detached), so this kills its helper
    // processes too (renderer, crashpad), which otherwise keep writing to the profile.
    const exited = proc.exitCode !== null || proc.signalCode !== null ? Promise.resolve() : new Promise((r) => proc.once("exit", r));
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {
      proc.kill("SIGKILL");
    }
    await Promise.race([exited, new Promise((r) => setTimeout(r, 5000).unref())]);
    server.close();
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    } catch (e) {
      // Removing the throwaway profile is housekeeping, not part of the check.
      console.warn(`check-csp: could not remove ${profile}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return problems;
}

async function main() {
  const dist = resolve(arg("dist") ?? join(root, "apps/my-cards/dist"));
  const problems = checkDist(dist);
  let mode = "headers and HTML";
  if (problems.length === 0 && (process.argv.includes("--browser") || process.argv.includes("--require-browser"))) {
    const chrome = findChrome();
    if (!chrome) {
      if (process.argv.includes("--require-browser")) problems.push("--require-browser: no Chrome/Chromium found (set CHROME_BIN)");
      else console.warn("check-csp: Chrome not found, skipping the browser check");
    } else {
      problems.push(...(await browserCheck(dist, chrome, ["/", "/tokens", "/kit", "/kit-flow"])));
      mode += " and headless Chrome";
    }
  }
  if (problems.length) {
    console.error(`check-csp FAILED:\n- ${problems.join("\n- ")}`);
    process.exit(1);
  }
  console.log(`check-csp OK (${mode})`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
