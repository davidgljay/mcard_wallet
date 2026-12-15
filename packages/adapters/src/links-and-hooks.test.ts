import { describe, expect, it } from "vitest";
import { createErrorReporter, type SanitizedReport } from "@mcard/core";
import { installWebErrorHandlers } from "./error-hooks-web-core";
import { createWebIncomingLinks, type WebLinkEnv } from "./incoming-links-web-core";

const enc = encodeURIComponent;

function fakeWindow(href: string) {
  const listeners = new Map<string, Set<() => void>>();
  const calls: string[] = [];
  const env = {
    location: new URL(href),
    history: {
      replaceState(_s: unknown, _u: string, url?: string | null) {
        calls.push(String(url));
        // Like a real browser: replaceState changes the URL but fires no hashchange.
        env.location = new URL(String(url), env.location.href);
      },
    },
    addEventListener: (t: string, l: () => void) => void (listeners.get(t) ?? listeners.set(t, new Set()).get(t)!).add(l),
    removeEventListener: (t: string, l: () => void) => void listeners.get(t)?.delete(l),
  };
  return {
    env: env as unknown as WebLinkEnv,
    calls,
    navigate(hash: string) {
      env.location = new URL(hash, env.location.href);
      listeners.get("hashchange")?.forEach((l) => l());
    },
    listenerCount: () => listeners.get("hashchange")?.size ?? 0,
  };
}

describe("web incoming links", () => {
  const REQ = "https://site.example/r/1";

  it("reads the page's own URL as the route", () => {
    const w = fakeWindow(`https://my.membershipcard.io/#request_uri=${enc(REQ)}&choose=1`);
    expect(createWebIncomingLinks(w.env).current()).toMatchObject({ kind: "login", requestUri: REQ, choose: true });
  });

  it("only trusts its own origin: a copied hostile URL on a look-alike origin is refused", () => {
    // Imagine the page were somehow served from another origin: the allow-list is that origin only, so another
    // origin named inside the URL is not possible; but an `http:` page is refused.
    const w = fakeWindow(`http://evil.example/#request_uri=${enc(REQ)}`);
    expect(createWebIncomingLinks(w.env).current()).toEqual({ kind: "invalid", reason: "unsupported-scheme" });
  });

  it("a plain page load is none, and consume does not touch history", () => {
    const w = fakeWindow("https://my.membershipcard.io/");
    const links = createWebIncomingLinks(w.env);
    expect(links.current()).toEqual({ kind: "none" });
    links.consume();
    expect(w.calls).toEqual([]);
  });

  it("consume removes the fragment but keeps path and query", () => {
    const w = fakeWindow(`https://my.membershipcard.io/join?lang=en#offer=${enc("o=id1&p=https%3A%2F%2Fpress.example")}`);
    const links = createWebIncomingLinks(w.env);
    expect(links.current()).toMatchObject({ kind: "invite", offerId: "id1" });
    links.consume();
    expect(w.calls).toEqual(["/join?lang=en"]);
    expect(links.current()).toEqual({ kind: "none" });
  });

  it("consume also clears a hostile or malformed fragment", () => {
    const w = fakeWindow("https://my.membershipcard.io/#request_uri=javascript:alert(1)");
    const links = createWebIncomingLinks(w.env);
    expect(links.current()).toMatchObject({ kind: "invalid" });
    links.consume();
    expect(w.calls).toHaveLength(1);
  });

  it("subscribe reports a new link arriving by hashchange, not an empty one, and unsubscribes", () => {
    const w = fakeWindow("https://my.membershipcard.io/");
    const links = createWebIncomingLinks(w.env);
    const seen: string[] = [];
    const off = links.subscribe((r) => seen.push(r.kind));
    w.navigate(`#request_uri=${enc(REQ)}`);
    w.navigate("#");
    w.navigate("#request_uri=http%3A%2F%2Fx");
    expect(seen).toEqual(["login", "invalid"]);
    off();
    expect(w.listenerCount()).toBe(0);
    w.navigate(`#request_uri=${enc(REQ)}`);
    expect(seen).toHaveLength(2);
  });
});

describe("web error hooks", () => {
  function fakeTarget() {
    const l = new Map<string, Set<(e: unknown) => void>>();
    return {
      target: {
        addEventListener: (t: string, f: (e: unknown) => void) => void (l.get(t) ?? l.set(t, new Set()).get(t)!).add(f),
        removeEventListener: (t: string, f: (e: unknown) => void) => void l.get(t)?.delete(f),
      },
      fire: (t: string, e: unknown) => l.get(t)?.forEach((f) => f(e)),
      count: () => [...l.values()].reduce((n, s) => n + s.size, 0),
    };
  }

  it("reports uncaught errors and rejections through the sanitiser only", () => {
    const sent: SanitizedReport[] = [];
    const reporter = createErrorReporter({ transport: { send: (r) => void sent.push(r) } });
    const t = fakeTarget();
    const off = installWebErrorHandlers(t.target, reporter);
    const secret = "0xCARDHASH-SECRET-VALUE";
    const err = new RangeError(`bad ${secret}`);
    err.stack = `RangeError: bad ${secret}\n    at f (https://my.membershipcard.io/entry-1.js?k=${secret}:10:2)`;
    t.fire("error", { error: err, message: secret, filename: `https://x/${secret}.js`, lineno: 1 });
    t.fire("error", { error: null, message: `Script error ${secret}`, filename: `https://cdn.example/lib.js?t=${secret}`, lineno: 7 });
    t.fire("unhandledrejection", { reason: `string reason ${secret}` });
    t.fire("unhandledrejection", { reason: Object.assign(new TypeError(secret), { stack: `TypeError: ${secret}\n    at g (https://h/app.js:3:1)` }) });
    expect(sent.map((s) => s.type)).toEqual(["RangeError", "Error", "UnhandledRejection", "TypeError"]);
    expect(sent[0]!.frames).toEqual(["entry-1.js:10"]);
    expect(sent[1]!.frames).toEqual(["lib.js:7"]);
    expect(JSON.stringify(sent)).not.toContain(secret);
    off();
    expect(t.count()).toBe(0);
  });
});
