// Content Security Policy for the web build: build it, parse it, and judge it. Pure functions, no I/O,
// so `csp.test.mjs` can prove the checker fails on every unsafe shape.
import { createHash } from "node:crypto";

// ---------------------------------------------------------------------------------------------------------------------
// _headers parsing (Cloudflare Pages format: a path line, then indented `Name: value` lines)

/** @returns {{ path: string, headers: Array<[string, string]> }[]} header names keep their order; repeated names stay repeated. */
export function parseHeadersFile(text) {
  const rules = [];
  let current = null;
  for (const raw of text.split(/\r?\n/)) {
    if (raw.trim() === "" || raw.trim().startsWith("#")) continue;
    if (!/^\s/.test(raw)) {
      current = { path: raw.trim(), headers: [] };
      rules.push(current);
      continue;
    }
    if (!current) throw new Error("_headers: header line before any path");
    const line = raw.trim();
    if (line.startsWith("!")) {
      current.headers.push([line.slice(1).trim().toLowerCase(), "!detach"]);
      continue;
    }
    const i = line.indexOf(":");
    if (i === -1) throw new Error(`_headers: not a header line: ${line.slice(0, 40)}`);
    current.headers.push([line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim()]);
  }
  return rules;
}

/** `default-src 'none'; script-src 'self'` -> Map(directive -> tokens). A repeated directive is an error (browsers ignore the second, which hides mistakes). */
export function parseCsp(value) {
  const out = new Map();
  for (const part of value.split(";")) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    const name = tokens[0].toLowerCase();
    if (out.has(name)) throw new Error(`CSP: directive repeated: ${name}`);
    out.set(name, tokens.slice(1));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Judging

const SCRIPT_DIRECTIVES = ["default-src", "script-src", "script-src-elem", "script-src-attr", "worker-src"];
const FETCH_DIRECTIVES = ["default-src", "connect-src", "img-src", "font-src", "media-src", "manifest-src", "frame-src", "child-src", "worker-src", "prefetch-src"];

function sourceProblems(directive, tokens, { allowWasm }) {
  const problems = [];
  for (const t of tokens) {
    const l = t.toLowerCase();
    if (l === "'unsafe-eval'") problems.push(`${directive}: 'unsafe-eval'`);
    if (l === "'wasm-unsafe-eval'" && !allowWasm) problems.push(`${directive}: 'wasm-unsafe-eval' (add it only when the crypto runtime needs WebAssembly, and say why)`);
    if (l === "'unsafe-hashes'" && SCRIPT_DIRECTIVES.includes(directive)) problems.push(`${directive}: 'unsafe-hashes'`);
    if (l === "'unsafe-inline'" && directive !== "style-src-attr") problems.push(`${directive}: 'unsafe-inline' (allowed only in style-src-attr)`);
    const broadScheme = l === "http:" || l === "ws:" || l === "wss:" || (l === "https:" && directive !== "form-action");
    if (l === "*" || /^\*\./.test(l) || broadScheme) problems.push(`${directive}: broad source ${t}`);
    if (/^http:\/\//i.test(l) && !/^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(l)) problems.push(`${directive}: plain http source ${t}`);
    if ((l === "data:" || l === "blob:" || l === "filesystem:") && SCRIPT_DIRECTIVES.includes(directive)) problems.push(`${directive}: ${t} source`);
    if ((l === "blob:" || l === "filesystem:") && FETCH_DIRECTIVES.includes(directive)) problems.push(`${directive}: ${t} source`);
    if (l === "data:" && directive !== "img-src" && directive !== "font-src" && FETCH_DIRECTIVES.includes(directive)) problems.push(`${directive}: data: source`);
  }
  return problems;
}

/**
 * @param {ReturnType<typeof parseHeadersFile>} rules
 * @param {{ allowWasm?: boolean }} [options]
 * @returns {string[]} one line per problem; empty means the file passes
 */
export function findHeaderProblems(rules, options = {}) {
  const problems = [];
  const allowWasm = options.allowWasm === true;
  const all = rules.find((r) => r.path === "/*");
  if (!all) return ["no `/*` rule: every path must get the security headers"];

  for (const rule of rules) {
    const seen = new Map();
    for (const [name, value] of rule.headers) {
      if (/[\r\n]/.test(value)) problems.push(`${rule.path}: ${name}: newline in value`);
      if (value === "!detach") problems.push(`${rule.path}: header ${name} is detached (removed) by a rule`);
      seen.set(name, (seen.get(name) ?? 0) + 1);
    }
    for (const [name, n] of seen) {
      if (n > 1 && name !== "set-cookie") problems.push(`${rule.path}: ${name} appears ${n} times (values are joined, and the strictest is not guaranteed)`);
    }
    const csp = rule.headers.filter(([n]) => n === "content-security-policy");
    if (rule !== all && csp.length > 0) problems.push(`${rule.path}: a second Content-Security-Policy would be combined with the \`/*\` one; keep one policy`);
  }

  const get = (name) => all.headers.find(([n]) => n === name)?.[1];

  // --- CSP
  const raw = get("content-security-policy");
  if (raw === undefined) problems.push("Content-Security-Policy is missing");
  else {
    let csp;
    try {
      csp = parseCsp(raw);
    } catch (e) {
      return [...problems, String(e.message)];
    }
    const dir = (n) => csp.get(n);
    for (const [name, tokens] of csp) problems.push(...sourceProblems(name, tokens, { allowWasm }));

    if (!dir("default-src")) problems.push("default-src is missing (use 'none')");
    else if (dir("default-src").join(" ") !== "'none'") problems.push("default-src must be exactly 'none'");
    if (!dir("script-src")) problems.push("script-src is missing");
    else if (!dir("script-src").includes("'self'")) problems.push("script-src must include 'self'");
    if (dir("object-src")?.join(" ") !== "'none'") problems.push("object-src must be 'none'");
    if (dir("base-uri")?.join(" ") !== "'none'") problems.push("base-uri must be 'none'");
    if (dir("frame-ancestors")?.join(" ") !== "'none'") problems.push("frame-ancestors must be 'none'");
    if (!dir("form-action")) problems.push("form-action is missing");
    else if (!dir("form-action").every((t) => ["'none'", "'self'", "https:"].includes(t))) problems.push("form-action may only be 'none', 'self' or https:");
    if (!dir("connect-src")) problems.push("connect-src is missing");
    if (!dir("style-src")) problems.push("style-src is missing");
    if (!dir("img-src")) problems.push("img-src is missing");
    if (!dir("font-src")) problems.push("font-src is missing");
    if (!csp.has("upgrade-insecure-requests")) problems.push("upgrade-insecure-requests is missing");
    // Anything inline for scripts must be a hash, never a keyword.
    for (const t of dir("script-src") ?? []) {
      if (!/^('self'|'sha(256|384|512)-[A-Za-z0-9+/=_-]+')$/.test(t) && !(allowWasm && t === "'wasm-unsafe-eval'")) problems.push(`script-src: unexpected source ${t}`);
    }
    // connect-src: only 'self' and exact https/wss origins (no path wildcards).
    for (const t of dir("connect-src") ?? []) {
      if (t !== "'self'" && !/^(https|wss):\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(t)) problems.push(`connect-src: source must be 'self' or an exact https/wss origin, got ${t}`);
    }
    // A style-src with 'unsafe-inline' is already reported; style-src-attr may carry it (inline style="" attributes from the static render).
  }

  // --- the rest
  const need = (name, test, hint) => {
    const v = get(name);
    if (v === undefined) problems.push(`${name} is missing`);
    else if (!test(v)) problems.push(`${name}: ${hint}`);
  };
  need("referrer-policy", (v) => v.toLowerCase() === "no-referrer", "must be no-referrer");
  need("x-content-type-options", (v) => v.toLowerCase() === "nosniff", "must be nosniff");
  need("x-frame-options", (v) => v.toUpperCase() === "DENY", "must be DENY");
  need("cross-origin-opener-policy", (v) => v.toLowerCase() === "same-origin", "must be same-origin");
  need("strict-transport-security", (v) => Number(/max-age=(\d+)/i.exec(v)?.[1] ?? 0) >= 15552000, "max-age must be at least 180 days (15552000)");
  need(
    "permissions-policy",
    (v) => ["geolocation", "microphone", "payment", "usb"].every((f) => new RegExp(`(^|[ ,])${f}=\\(\\)`).test(v)),
    "must switch off geolocation, microphone, payment and usb with `feature=()`",
  );
  return problems;
}

// ---------------------------------------------------------------------------------------------------------------------
// Inline content in the exported HTML

export const sha256Source = (text) => `'sha256-${createHash("sha256").update(text, "utf8").digest("base64")}'`;

/**
 * What an HTML page carries that a CSP has to account for.
 * Regex based on purpose: it only reads the static HTML Expo exports, and `check-csp` also fails on shapes it cannot read.
 */
export function scanHtml(html) {
  const scripts = [];
  const styles = [];
  const problems = [];
  for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    const attrs = m[1];
    const src = /\ssrc\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
    if (src) {
      const url = src[2] ?? src[3] ?? src[4] ?? "";
      if (!/^\/(?!\/)/.test(url)) problems.push(`script src is not a same-origin path: ${url.slice(0, 80)}`);
      if (m[2].trim() !== "") problems.push("script has both src and inline content");
      continue;
    }
    const type = /\stype\s*=\s*["']?([^"'\s>]+)/i.exec(attrs)?.[1]?.toLowerCase();
    if (type && !["module", "text/javascript", "application/javascript"].includes(type)) {
      if (type === "importmap" || type === "speculationrules") problems.push(`inline <script type=${type}> needs its own policy decision`);
      continue; // a data block (application/json, ld+json) never executes
    }
    scripts.push(m[2]);
  }
  for (const m of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)) styles.push(m[1]);
  if (/\son[a-z]+\s*=/i.test(html.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, ""))) problems.push("inline event handler attribute (onclick=...) found");
  const noInline = html.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, "");
  if (/(?:href|src|action|formaction|data)\s*=\s*["']?\s*(?:javascript|vbscript):/i.test(noInline)) problems.push("javascript:/vbscript: URL in an attribute");
  if (/(?:href|action|formaction)\s*=\s*["']?\s*data:/i.test(noInline)) problems.push("data: URL in href/action (only <img src> may use data:)");
  if (/<(iframe|object|embed|applet|base|frame|frameset)\b/i.test(html)) problems.push("iframe/object/embed/base element found");
  if (/<meta[^>]+http-equiv\s*=\s*["']?(refresh|content-security-policy)/i.test(html)) problems.push("meta refresh / meta CSP found");
  for (const m of html.matchAll(/<(?:link|img|source|video|audio|track)\b[^>]*?\s(?:href|src|srcset)\s*=\s*"([^"]*)"/gi)) {
    if (/^(?:https?:)?\/\//i.test(m[1])) problems.push(`external resource referenced: ${m[1].slice(0, 80)}`);
  }
  return { scripts, styles, problems };
}

// ---------------------------------------------------------------------------------------------------------------------
// Building

const PERMISSIONS_POLICY = [
  "accelerometer=()",
  "camera=(self)", // QR scan of a login or invite code (v1.1); the browser still asks the person
  "display-capture=()",
  "geolocation=()",
  "gyroscope=()",
  "hid=()",
  "identity-credentials-get=()",
  "magnetometer=()",
  "microphone=()",
  "midi=()",
  "otp-credentials=()",
  "payment=()",
  "publickey-credentials-create=(self)",
  "publickey-credentials-get=(self)",
  "screen-wake-lock=()",
  "serial=()",
  "usb=()",
  "xr-spatial-tracking=()",
].join(", ");

/** Service addresses that the app calls with `fetch`/SSE. The login router is only navigated to, never fetched. */
export function connectOriginsFromEnvironment(env) {
  const origins = new Set();
  for (const [key, value] of Object.entries(env)) {
    if (!/Url$/.test(key) || key === "loginRouterUrl" || typeof value !== "string") continue;
    const u = new URL(value);
    if (u.protocol !== "https:") throw new Error(`environment ${key} is not https`);
    origins.add(u.origin);
    // The relay also has a WebSocket path (app_sdk.md 4.5, `openCardWebSocket`).
    if (key === "relayUrl") origins.add(`wss://${u.host}`);
  }
  return [...origins].sort();
}

/** @param {{ scriptHashes: string[], styleHashes: string[], connectOrigins: string[] }} input */
export function buildCsp({ scriptHashes, styleHashes, connectOrigins }) {
  const uniq = (xs) => [...new Set(xs)].sort();
  return [
    "default-src 'none'",
    `script-src 'self' ${uniq(scriptHashes).join(" ")}`.trim(),
    `style-src 'self' ${uniq(styleHashes).join(" ")}`.trim(),
    // The static render writes `style="..."` attributes (react-native-web). An attribute cannot run script, and with
    // img-src / font-src / connect-src closed it cannot send data out either. Hashing hundreds of attributes is not viable.
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    `connect-src 'self' ${connectOrigins.join(" ")}`.trim(),
    "manifest-src 'self'",
    "worker-src 'self'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    // Card login answers by form POST to the site's `response_uri` (card_login.md step 21, `form_post`): any https site.
    "form-action https:",
    "frame-ancestors 'none'",
    "upgrade-insecure-requests",
  ].join("; ");
}

export function buildHeadersFile(csp) {
  const lines = [
    "# Generated by tools/csp/write-headers.mjs after `expo export`. Do not edit; change tools/csp/csp-lib.mjs.",
    "/*",
    `  Content-Security-Policy: ${csp}`,
    "  Referrer-Policy: no-referrer",
    "  X-Content-Type-Options: nosniff",
    "  X-Frame-Options: DENY",
    "  Cross-Origin-Opener-Policy: same-origin",
    "  Cross-Origin-Resource-Policy: same-origin",
    "  Strict-Transport-Security: max-age=31536000; includeSubDomains",
    `  Permissions-Policy: ${PERMISSIONS_POLICY}`,
    "",
  ];
  return lines.join("\n");
}
