import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCsp, buildHeadersFile, connectOriginsFromEnvironment, findHeaderProblems, parseCsp, parseHeadersFile, scanHtml, sha256Source } from "./csp-lib.mjs";

const good = () =>
  buildHeadersFile(buildCsp({ scriptHashes: [sha256Source("a=1")], styleHashes: [sha256Source("b{}")], connectOrigins: ["https://wallet.example", "wss://relay.example"] }));
const problems = (text, opts) => findHeaderProblems(parseHeadersFile(text), opts);
const mutate = (from, to) => {
  const t = good();
  assert.ok(t.includes(from), `fixture lacks ${from}`);
  return t.replace(from, to);
};

test("the generated headers pass", () => {
  assert.deepEqual(problems(good()), []);
});

test("every unsafe CSP shape fails", () => {
  const cases = {
    "unsafe-inline in script-src": mutate("script-src 'self'", "script-src 'self' 'unsafe-inline'"),
    "unsafe-eval in script-src": mutate("script-src 'self'", "script-src 'self' 'unsafe-eval'"),
    "unsafe-inline in style-src": mutate("style-src 'self'", "style-src 'self' 'unsafe-inline'"),
    "unsafe-inline in default-src": mutate("default-src 'none'", "default-src 'none' 'unsafe-inline'"),
    "wasm-unsafe-eval without a reason": mutate("script-src 'self'", "script-src 'self' 'wasm-unsafe-eval'"),
    "unsafe-hashes in script-src": mutate("script-src 'self'", "script-src 'self' 'unsafe-hashes'"),
    "data: in script-src": mutate("script-src 'self'", "script-src 'self' data:"),
    "blob: in script-src": mutate("script-src 'self'", "script-src 'self' blob:"),
    "https: in script-src": mutate("script-src 'self'", "script-src 'self' https:"),
    "host in script-src": mutate("script-src 'self'", "script-src 'self' https://cdn.example"),
    "wildcard in script-src": mutate("script-src 'self'", "script-src *"),
    "wildcard in connect-src": mutate("connect-src 'self'", "connect-src 'self' *"),
    "scheme-only https: in connect-src": mutate("connect-src 'self'", "connect-src 'self' https:"),
    "scheme-only wss: in connect-src": mutate("connect-src 'self'", "connect-src 'self' wss:"),
    "subdomain wildcard in connect-src": mutate("connect-src 'self'", "connect-src 'self' https://*.example.com"),
    "plain http in connect-src": mutate("connect-src 'self'", "connect-src 'self' http://evil.example"),
    "path in connect-src": mutate("connect-src 'self'", "connect-src 'self' https://wallet.example/api"),
    "https: in img-src": mutate("img-src 'self' data:", "img-src 'self' data: https:"),
    "default-src self": mutate("default-src 'none'", "default-src 'self'"),
    "object-src missing": mutate("object-src 'none'; ", ""),
    "object-src self": mutate("object-src 'none'", "object-src 'self'"),
    "base-uri self": mutate("base-uri 'none'", "base-uri 'self'"),
    "base-uri missing": mutate("base-uri 'none'; ", ""),
    "frame-ancestors self": mutate("frame-ancestors 'none'", "frame-ancestors 'self'"),
    "frame-ancestors missing": mutate("; frame-ancestors 'none'", ""),
    "form-action missing": mutate("form-action https:; ", ""),
    "form-action wildcard": mutate("form-action https:", "form-action *"),
    "form-action http": mutate("form-action https:", "form-action http:"),
    "script-src missing": mutate("script-src 'self' 'sha256-", "x-src 'self' 'sha256-"),
    "connect-src missing": mutate("connect-src", "x-src"),
    "upgrade-insecure-requests missing": mutate("; upgrade-insecure-requests", ""),
    "nonce in script-src (a static site cannot use one)": mutate("script-src 'self'", "script-src 'self' 'nonce-abc'"),
    "repeated directive": mutate("object-src 'none'", "object-src 'none'; object-src 'self'"),
  };
  for (const [name, text] of Object.entries(cases)) assert.notEqual(problems(text).length, 0, `should fail: ${name}`);
});

test("style-src-attr may carry 'unsafe-inline' (inline style attributes), nothing else may", () => {
  assert.deepEqual(problems(good()), []);
  assert.ok(good().includes("style-src-attr 'unsafe-inline'"));
  assert.notEqual(problems(mutate("style-src-attr 'unsafe-inline'", "style-src-elem 'unsafe-inline'")).length, 0);
  assert.notEqual(problems(mutate("style-src-attr 'unsafe-inline'", "script-src-attr 'unsafe-inline'")).length, 0);
});

test("wasm-unsafe-eval passes only when explicitly allowed", () => {
  const t = mutate("script-src 'self'", "script-src 'self' 'wasm-unsafe-eval'");
  assert.notEqual(problems(t).length, 0);
  assert.deepEqual(problems(t, { allowWasm: true }), []);
  assert.notEqual(problems(mutate("script-src 'self'", "script-src 'self' 'unsafe-eval'"), { allowWasm: true }).length, 0);
});

test("missing or weak other headers fail", () => {
  for (const name of ["Referrer-Policy", "X-Content-Type-Options", "X-Frame-Options", "Cross-Origin-Opener-Policy", "Strict-Transport-Security", "Permissions-Policy", "Content-Security-Policy"]) {
    const lines = good().split("\n").filter((l) => !l.trim().startsWith(`${name}:`));
    assert.notEqual(problems(lines.join("\n")).length, 0, `should fail without ${name}`);
  }
  assert.notEqual(problems(mutate("Referrer-Policy: no-referrer", "Referrer-Policy: origin")).length, 0);
  assert.notEqual(problems(mutate("nosniff", "")).length, 0);
  assert.notEqual(problems(mutate("X-Frame-Options: DENY", "X-Frame-Options: SAMEORIGIN")).length, 0);
  assert.notEqual(problems(mutate("same-origin\n  Cross-Origin-Resource", "unsafe-none\n  Cross-Origin-Resource")).length, 0);
  assert.notEqual(problems(mutate("max-age=31536000", "max-age=60")).length, 0);
  assert.notEqual(problems(mutate("geolocation=()", "geolocation=*")).length, 0);
  assert.notEqual(problems(mutate("microphone=()", "microphone=(self)")).length, 0);
});

test("a rule that adds a second policy, repeats a header or detaches one fails", () => {
  assert.notEqual(problems(`${good()}\n/admin/*\n  Content-Security-Policy: default-src *\n`).length, 0);
  assert.notEqual(problems(`${good()}\n/x/*\n  ! Referrer-Policy\n`).length, 0);
  assert.notEqual(problems(good().replace("  Referrer-Policy: no-referrer", "  Referrer-Policy: no-referrer\n  Referrer-Policy: origin")).length, 0);
  assert.notEqual(problems("/other\n  X-Foo: 1\n").length, 0); // no /* rule
});

test("parsers reject malformed input", () => {
  assert.throws(() => parseHeadersFile("  X: 1"));
  assert.throws(() => parseHeadersFile("/*\n  no colon here"));
  assert.throws(() => parseCsp("a 'self'; a 'none'"));
});

test("environment origins: https only, router excluded, relay gets wss", () => {
  const origins = connectOriginsFromEnvironment({ name: "dev", chainId: 1, pressUrl: "https://p.example/path", walletServiceUrl: "https://w.example", relayUrl: "https://r.example", loginRouterUrl: "https://login.example", myCardsOrigin: "https://my.example" });
  assert.deepEqual(origins, ["https://p.example", "https://r.example", "https://w.example", "wss://r.example"]);
  assert.deepEqual(connectOriginsFromEnvironment({ pressUrl: null, loginRouterUrl: null }), []);
  assert.throws(() => connectOriginsFromEnvironment({ pressUrl: "http://p.example" }));
});

test("scanHtml: inline script and style are returned for hashing", () => {
  const html = `<html><head><style>a{}</style><style id="x">b{}</style><script id="_R_">window.x=1;</script><script src="/a.js" defer></script></head><body><img src="data:image/png;base64,AAA"/></body></html>`;
  const r = scanHtml(html);
  assert.deepEqual(r.scripts, ["window.x=1;"]);
  assert.deepEqual(r.styles, ["a{}", "b{}"]);
  assert.deepEqual(r.problems, []);
});

test("scanHtml: unsafe page content is reported", () => {
  const bad = {
    "inline handler": `<button onclick="x()">a</button>`,
    "inline handler, other event": `<img src="/a.png" onerror=alert(1)>`,
    "javascript: href": `<a href="javascript:alert(1)">x</a>`,
    "javascript: href, spaced": `<a href=" JavaScript:alert(1)">x</a>`,
    "data: href": `<a href="data:text/html,x">x</a>`,
    "external script": `<script src="https://cdn.example/x.js"></script>`,
    "protocol-relative script": `<script src="//cdn.example/x.js"></script>`,
    "external stylesheet": `<link rel="stylesheet" href="https://cdn.example/x.css">`,
    "external image": `<img src="https://tracker.example/p.gif">`,
    "iframe": `<iframe src="/x"></iframe>`,
    "object": `<object data="/x"></object>`,
    "base": `<base href="https://evil.example/">`,
    "meta refresh": `<meta http-equiv="refresh" content="0;url=https://evil.example">`,
    "src and inline body": `<script src="/a.js">alert(1)</script>`,
    "import map": `<script type="importmap">{"imports":{}}</script>`,
  };
  for (const [name, html] of Object.entries(bad)) assert.notEqual(scanHtml(html).problems.length, 0, `should report: ${name}`);
});

test("scanHtml: JSON data blocks never execute and are not counted as scripts", () => {
  assert.deepEqual(scanHtml(`<script type="application/json" id="d">{"a":1}</script>`), { scripts: [], styles: [], problems: [] });
});

test("scanHtml: handler-like text inside script and style bodies is not a false alarm", () => {
  assert.deepEqual(scanHtml(`<script>var s = "<a onclick=x>";</script><style>a[onclick=x]{}</style>`).problems, []);
});
