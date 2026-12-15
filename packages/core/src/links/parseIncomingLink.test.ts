import { describe, expect, it } from "vitest";
import { LINK_LIMITS, parseIncomingLink, type IncomingRoute } from "./parseIncomingLink";

const ORIGIN = "https://my.membershipcard.io";
const opts = { walletOrigins: [ORIGIN, "https://my-dev.membershipcard.io"] };
const REQ = "https://site.example/login/r/abc123";
const enc = encodeURIComponent;

const parse = (s: string): IncomingRoute => parseIncomingLink(s, opts);
const reason = (s: string) => {
  const r = parse(s);
  if (r.kind !== "invalid") throw new Error(`expected invalid, got ${r.kind}`);
  return r.reason;
};

describe("login links (router hand-off, login_router.md §3)", () => {
  it("parses #request_uri on the wallet origin", () => {
    const r = parse(`${ORIGIN}/#request_uri=${enc(REQ)}`);
    expect(r).toMatchObject({ kind: "login", requestUri: REQ, choose: false, dropped: [] });
    expect(r.kind === "login" && r.fallbackUri).toBeUndefined();
    expect(r.kind === "login" && r.link.url).toBe(`mcard://auth?r=${enc(REQ)}`);
  });

  it("passes fallback_uri through when it is https on the request's own site", () => {
    const fb = "https://site.example/login/qr?x=1";
    const r = parse(`${ORIGIN}/start#request_uri=${enc(REQ)}&fallback_uri=${enc(fb)}`);
    expect(r).toMatchObject({ kind: "login", fallbackUri: fb, dropped: [] });
  });

  it("drops (does not follow) a fallback_uri on another host, or not https", () => {
    for (const fb of ["https://evil.example/qr", "http://site.example/qr", "javascript:alert(1)", "data:text/html,x", "not a url"]) {
      const r = parse(`${ORIGIN}/#request_uri=${enc(REQ)}&fallback_uri=${enc(fb)}`);
      expect(r).toMatchObject({ kind: "login", dropped: ["fallback_uri"] });
      expect(r.kind === "login" && r.fallbackUri).toBeUndefined();
    }
  });

  it("surfaces choose=1 and nothing else for other values", () => {
    expect(parse(`${ORIGIN}/#request_uri=${enc(REQ)}&choose=1`)).toMatchObject({ choose: true });
    expect(parse(`${ORIGIN}/#request_uri=${enc(REQ)}&choose=0`)).toMatchObject({ choose: false });
    expect(parse(`${ORIGIN}/#request_uri=${enc(REQ)}&choose=true`)).toMatchObject({ choose: false });
  });

  it("accepts a bare fragment and the dev origin", () => {
    expect(parse(`#request_uri=${enc(REQ)}`)).toMatchObject({ kind: "login" });
    expect(parse(`https://my-dev.membershipcard.io/#request_uri=${enc(REQ)}`)).toMatchObject({ kind: "login" });
  });

  it("parses mcard://auth?r=", () => {
    expect(parse(`mcard://auth?r=${enc(REQ)}`)).toMatchObject({ kind: "login", requestUri: REQ });
  });

  it("ignores unknown parameters and trims surrounding whitespace", () => {
    expect(parse(`  ${ORIGIN}/#request_uri=${enc(REQ)}&wallet_hint=0xabc&zzz=1\n`)).toMatchObject({ kind: "login", requestUri: REQ });
  });

  it("requires request_uri", () => {
    expect(reason(`${ORIGIN}/#choose=1&fallback_uri=${enc(REQ)}`.replace("#choose=1&", "#request_uri=&"))).toBe("missing-parameter");
  });
});

describe("invite links (login_router.md §3a, open_offer_creation.md)", () => {
  const inner = `o=0xabc123&p=${enc("https://press.example")}&w=${enc("https://ws.example")}`;

  it("parses #offer=<enc(fragment)> from the router", () => {
    const r = parse(`${ORIGIN}/#offer=${enc(inner)}`);
    expect(r).toMatchObject({
      kind: "invite",
      offerId: "0xabc123",
      pressOrigin: "https://press.example",
      walletServiceOrigin: "https://ws.example",
      choose: false,
    });
  });

  it("reads choose=1 from inside the offer fragment", () => {
    expect(parse(`${ORIGIN}/#offer=${enc(inner + "&choose=1")}`)).toMatchObject({ kind: "invite", choose: true });
  });

  it("w is optional", () => {
    const r = parse(`${ORIGIN}/#offer=${enc(`o=id1&p=${enc("https://press.example")}`)}`);
    expect(r).toMatchObject({ kind: "invite", offerId: "id1" });
    expect(r.kind === "invite" && r.walletServiceOrigin).toBeUndefined();
  });

  it("parses the mcard://claim short form", () => {
    const r = parse(`mcard://claim?o=eyJhIjoxfQ&w=${enc("https://ws.example")}`);
    expect(r).toMatchObject({ kind: "invite", inlineOffer: "eyJhIjoxfQ", walletServiceOrigin: "https://ws.example" });
  });

  it("rejects a press origin that is not https or has a path", () => {
    expect(reason(`${ORIGIN}/#offer=${enc(`o=id1&p=${enc("http://press.example")}`)}`)).toBe("not-https");
    expect(reason(`${ORIGIN}/#offer=${enc(`o=id1&p=${enc("javascript:alert(1)")}`)}`)).toBe("not-https");
    expect(reason(`${ORIGIN}/#offer=${enc(`o=id1&p=${enc("https://press.example/evil/path")}`)}`)).toBe("bad-url");
    expect(reason(`${ORIGIN}/#offer=${enc(`o=id1&p=${enc("https://u:p@press.example")}`)}`)).toBe("credentials-in-url");
  });

  it("rejects a missing o or p, and a bad offer ID", () => {
    expect(reason(`${ORIGIN}/#offer=${enc("p=https%3A%2F%2Fpress.example")}`)).toBe("missing-parameter");
    expect(reason(`${ORIGIN}/#offer=${enc("o=id1")}`)).toBe("missing-parameter");
    expect(reason(`${ORIGIN}/#offer=${enc(`o=${enc("<script>")}&p=${enc("https://press.example")}`)}`)).toBe("bad-offer-id");
  });

  it("rejects non-base64url inline offers", () => {
    expect(reason("mcard://claim?o=abc%2Bdef")).toBe("bad-inline-offer");
    expect(reason("mcard://claim?o=a%20b")).toBe("bad-inline-offer");
  });
});

describe("hostile and malformed input", () => {
  it("returns none for a plain page load with no parameters", () => {
    expect(parse(`${ORIGIN}/`)).toEqual({ kind: "none" });
    expect(parse(`${ORIGIN}/#`)).toEqual({ kind: "none" });
    expect(parse(`${ORIGIN}/#unrelated=1`)).toEqual({ kind: "none" });
  });

  it("refuses dangerous schemes", () => {
    for (const s of [
      "javascript:alert(1)",
      "JaVaScRiPt:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "blob:https://my.membershipcard.io/abc",
      "file:///etc/passwd",
      "vbscript:x",
      "intent://x#Intent;scheme=https;end",
      "ftp://my.membershipcard.io/#request_uri=x",
    ]) {
      expect(reason(s), s).toBe("unsupported-scheme");
    }
  });

  it("refuses scheme smuggling with whitespace and control characters", () => {
    for (const s of ["java\tscript:alert(1)", "java\nscript:alert(1)", "\u0000javascript:x", `${ORIGIN}/#request_uri=${enc(REQ)}\r\nX: y`, "mcard://auth?r=https://a.example/\u0007"]) {
      expect(reason(s), JSON.stringify(s)).toBe("control-characters");
    }
  });

  it("refuses links on other origins, including look-alikes and http", () => {
    const frag = `#request_uri=${enc(REQ)}`;
    for (const base of [
      "https://evil.example/",
      "https://my.membershipcard.io.evil.example/",
      "https://evil.example/my.membershipcard.io/",
      "http://my.membershipcard.io/",
      "https://my.membershipcard.io:8443/",
      "https://sub.my.membershipcard.io/",
    ]) {
      expect(reason(base + frag), base).toMatch(/foreign-origin|unsupported-scheme/);
    }
    expect(reason(`https://my.membershipcard.io@evil.example/${frag}`)).toBe("credentials-in-url");
    expect(reason(`https://evil.example@my.membershipcard.io/${frag}`)).toBe("credentials-in-url");
  });

  it("accepts plain http only for an allow-listed loopback origin (local development)", () => {
    const dev = { walletOrigins: ["http://localhost:8081"] };
    expect(parseIncomingLink(`http://localhost:8081/#request_uri=${enc(REQ)}`, dev)).toMatchObject({ kind: "login" });
    expect(parseIncomingLink(`http://localhost:9999/#request_uri=${enc(REQ)}`, dev)).toMatchObject({ kind: "invalid" });
    expect(parseIncomingLink(`http://evil.example/#request_uri=${enc(REQ)}`, { walletOrigins: ["http://evil.example"] })).toMatchObject({ kind: "invalid", reason: "unsupported-scheme" });
  });

  it("refuses a request_uri that is not https", () => {
    for (const bad of ["http://site.example/r/1", "javascript:alert(1)", "data:text/plain,hi", "//site.example/r/1", "/r/1", "site.example/r/1", "ftp://site.example/"]) {
      expect(reason(`${ORIGIN}/#request_uri=${enc(bad)}`), bad).toMatch(/not-https|bad-url/);
    }
    expect(reason(`${ORIGIN}/#request_uri=${enc("https://user:pw@site.example/r/1")}`)).toBe("credentials-in-url");
    expect(reason(`mcard://auth?r=${enc("http://site.example/r/1")}`)).toBe("not-https");
  });

  it("refuses oversize input and parameters", () => {
    expect(reason(`${ORIGIN}/#request_uri=${enc("https://site.example/" + "a".repeat(LINK_LIMITS.total))}`)).toBe("too-long");
    expect(reason(`${ORIGIN}/#request_uri=${enc("https://site.example/" + "a".repeat(LINK_LIMITS.url))}`)).toBe("parameter-too-long");
    expect(reason(`mcard://claim?o=${"A".repeat(LINK_LIMITS.inlineOffer + 1)}`)).toBe("parameter-too-long");
    expect(reason(`${ORIGIN}/#offer=${enc(`o=${"a".repeat(LINK_LIMITS.offerId + 1)}&p=${enc("https://press.example")}`)}`)).toBe("parameter-too-long");
    const many = Array.from({ length: LINK_LIMITS.params + 1 }, (_, i) => `x${i}=1`).join("&");
    expect(reason(`${ORIGIN}/#${many}`)).toBe("too-many-parameters");
  });

  it("refuses duplicate parameters rather than picking one", () => {
    expect(reason(`${ORIGIN}/#request_uri=${enc(REQ)}&request_uri=${enc("https://evil.example/r")}`)).toBe("duplicate-parameter");
    expect(reason(`mcard://auth?r=${enc(REQ)}&r=${enc("https://evil.example/r")}`)).toBe("duplicate-parameter");
  });

  it("refuses a link that carries both a login and an invite", () => {
    expect(reason(`${ORIGIN}/#request_uri=${enc(REQ)}&offer=${enc("o=a&p=https%3A%2F%2Fp.example")}`)).toBe("unknown-action");
  });

  it("refuses broken percent-encoding", () => {
    expect(reason(`${ORIGIN}/#request_uri=%E0%A4%A`)).toBe("bad-encoding");
    expect(reason(`${ORIGIN}/#request_uri=%zz`)).toBe("bad-encoding");
  });

  it("refuses unknown mcard hosts and malformed mcard links", () => {
    expect(reason("mcard://export?x=1")).toBe("unknown-action");
    expect(reason("mcard://auth")).toBe("bad-url");
    expect(reason("mcard:auth?r=x")).toBe("bad-url");
    expect(reason(`mcard://auth?r=${enc(REQ)}#frag`)).toBe("bad-url");
  });

  it("refuses empty and non-string input without throwing", () => {
    expect(reason("")).toBe("empty");
    expect(reason("   ")).toBe("empty");
    expect(parseIncomingLink(undefined as unknown as string, opts)).toEqual({ kind: "invalid", reason: "empty" });
    expect(parseIncomingLink({} as unknown as string, opts)).toEqual({ kind: "invalid", reason: "empty" });
  });

  it("never echoes input back in a refusal", () => {
    const secret = "SECRET-TOKEN-123";
    const out = JSON.stringify([parse(`javascript:alert('${secret}')`), parse(`https://evil.example/#request_uri=${secret}`), parse(`${ORIGIN}/#request_uri=${enc("http://x/" + secret)}`)]);
    expect(out).not.toContain(secret);
  });

  it("does not let __proto__ style parameter names change behaviour", () => {
    const r = parse(`${ORIGIN}/#request_uri=${enc(REQ)}&__proto__=x&constructor=y`);
    expect(r).toMatchObject({ kind: "login", requestUri: REQ });
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });
});
