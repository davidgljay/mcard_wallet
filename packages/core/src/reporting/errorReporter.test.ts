import { describe, expect, it } from "vitest";
import { createErrorReporter, noopTransport } from "./errorReporter";
import { isSanitizedReport, sanitizeError, type SanitizedReport } from "./sanitizeError";

/** Values that must never appear anywhere in what leaves the device. */
const PLANTED = {
  cardHash: "0x9f2c1a7be4d05e6c3b8a1f0d2e4c6a8b0d1e3f5a7c9b1d3e5f708192a3b4c5d6",
  primaryKeyHex: "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90",
  seedWords: "abandon ability able about above absent absorb abstract",
  decryptionKey: "DECRYPTION-KEY-VALUE-7788",
  passkeyId: "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA",
  token: "tok_live_5f3a9c1e77",
  requestUri: "https://site.example/r/SINGLE-USE-REQUEST-ID",
  email: "alice@example.com",
  holderName: "Alice Holder",
};
const VALUES = Object.values(PLANTED);

function expectClean(out: unknown) {
  const s = JSON.stringify(out);
  for (const [k, v] of Object.entries(PLANTED)) expect(s, `leaked ${k}`).not.toContain(v);
  for (const word of PLANTED.seedWords.split(" ")) expect(s, `leaked seed word ${word}`).not.toContain(word);
  // The same values percent-encoded must not appear either.
  for (const v of VALUES) expect(s).not.toContain(encodeURIComponent(v));
}

const dirty = `
${PLANTED.cardHash} ${PLANTED.primaryKeyHex} ${PLANTED.seedWords} decryption_key=${PLANTED.decryptionKey}
passkey ${PLANTED.passkeyId} ${PLANTED.requestUri}?token=${PLANTED.token} ${PLANTED.email} ${PLANTED.holderName}`;

function makeError(): Error {
  const e = new TypeError(`bad thing ${dirty}`);
  e.stack =
    `TypeError: bad thing ${dirty}\n` +
    `    at decryptCard (https://my.membershipcard.io/_expo/static/js/web/entry-fdd952c65ee9929d76b71e48b31641c6.js?token=${PLANTED.token}#${PLANTED.passkeyId}:1204:33)\n` +
    `    at Object.run (https://my.membershipcard.io:8443/_expo/static/js/web/index-ef5023ec8fcffb33ddb5d57718885046.js:88:5)\n` +
    `    at async https://my.membershipcard.io/login/${PLANTED.cardHash}/app.js:7:1`;
  (e as unknown as Record<string, unknown>).cause = { key: PLANTED.primaryKeyHex };
  (e as unknown as Record<string, unknown>).extra = { decryption_key: PLANTED.decryptionKey };
  return e;
}

describe("sanitizeError", () => {
  it("keeps the type and file:line frames of an Error, and nothing else", () => {
    const out = sanitizeError(makeError());
    expect(out.type).toBe("TypeError");
    expect(out.frames).toEqual([
      "entry-fdd952c65ee9929d76b71e48b31641c6.js:1204",
      "index-ef5023ec8fcffb33ddb5d57718885046.js:88",
      "app.js:7",
    ]);
    expect(Object.keys(out).sort()).toEqual(["frames", "type"]);
    expectClean(out);
    expect(isSanitizedReport(out)).toBe(true);
  });

  it("reduces a Sentry-style event full of private data to type and frames", () => {
    const event = {
      event_id: "abc",
      message: dirty,
      level: "error",
      user: { id: PLANTED.passkeyId, email: PLANTED.email, username: PLANTED.holderName },
      request: { url: `${PLANTED.requestUri}?token=${PLANTED.token}`, headers: { Authorization: `Bearer ${PLANTED.token}` }, cookies: PLANTED.token },
      breadcrumbs: [{ message: `opened ${PLANTED.cardHash}`, data: { url: `https://x.example/#request_uri=${PLANTED.requestUri}` } }],
      extra: { decryption_key: PLANTED.decryptionKey, seed: PLANTED.seedWords, primaryKey: PLANTED.primaryKeyHex },
      contexts: { device: { name: PLANTED.holderName } },
      tags: { card: PLANTED.cardHash },
      fingerprint: [PLANTED.cardHash],
      transaction: `/card/${PLANTED.cardHash}`,
      server_name: PLANTED.holderName,
      exception: {
        values: [
          {
            type: "RangeError",
            value: dirty,
            mechanism: { data: { key: PLANTED.primaryKeyHex } },
            stacktrace: {
              frames: [
                { filename: `https://my.membershipcard.io/_expo/static/js/web/entry-aaaa.js?x=${PLANTED.token}`, lineno: 5, colno: 9, function: `decrypt_${PLANTED.cardHash}`, vars: { decryptionKey: PLANTED.decryptionKey }, context_line: PLANTED.seedWords, pre_context: [PLANTED.seedWords], post_context: [PLANTED.seedWords] },
                { filename: `/app/${PLANTED.cardHash}/x.js`, lineno: 1 },
              ],
            },
          },
        ],
      },
    };
    const out = sanitizeError(event);
    expectClean(out);
    expect(out.type).toBe("RangeError");
    // Sentry orders oldest first; ours is innermost first. A directory made of a hash is not a file name we keep.
    expect(out.frames).toEqual(["x.js:1", "entry-aaaa.js:5"]);
    expect(Object.keys(out).sort()).toEqual(["frames", "type"]);
  });

  it("cuts a message that imitates stack frames", () => {
    const e = new Error(`boom\n    at fake (https://evil.example/${PLANTED.cardHash}.js:1:1)\n    at ${PLANTED.seedWords.replace(/ /g, "_")} (abandon.js:3:1)`);
    e.stack = `Error: ${e.message}\n    at real (https://my.membershipcard.io/entry-1.js:10:2)`;
    const out = sanitizeError(e);
    expect(out.frames).toEqual(["entry-1.js:10"]);
    expectClean(out);
  });

  it("never lets a custom error name carry data", () => {
    for (const name of [`Error: ${PLANTED.decryptionKey}`, PLANTED.cardHash, PLANTED.seedWords, `${PLANTED.token}Error`, "lowercaseError", "My Error", "Error\nat evil (x.js:1:1)", "A".repeat(500) + "Error"]) {
      const e = new Error("m");
      e.name = name;
      const out = sanitizeError(e);
      expect(out.type, name).toBe("Error");
      expectClean(out);
    }
    const ok = new Error("m");
    ok.name = "NotAllowedError";
    expect(sanitizeError(ok).type).toBe("NotAllowedError");
    ok.name = "CardLookupError";
    expect(sanitizeError(ok).type).toBe("CardLookupError");
  });

  // Frames with spaces in the "file" (data: URLs with text) or with a scheme prefix like blob: are not read at all.
  it("drops frames whose file is not a plain script name", () => {
    const e = new Error("x");
    e.stack = [
      "Error: x",
      `    at a (data:text/javascript,${PLANTED.seedWords}:1:1)`,
      `    at b (blob:https://my.membershipcard.io/${PLANTED.passkeyId}:2:2)`,
      `    at c (https://h.example/${PLANTED.cardHash}:3:3)`,
      `    at d (https://h.example/${"a".repeat(64)}.js:4:4)`,
      "    at e (https://h.example/ok.js:abc:5)",
      "    at f (https://h.example/ok.js:99999999999:5)",
      "    at g (https://h.example/fine.js:6:1)",
      "    at <anonymous>",
    ].join("\n");
    const out = sanitizeError(e);
    expect(out.frames).toEqual(["unknown:3", "unknown:4", "unknown:5", "fine.js:6"]);
    expectClean(out);
  });

  it("reads Gecko / WebKit style frames and Hermes style frames", () => {
    const e = new Error("x");
    e.stack = ["decrypt@https://h.example/entry-1.js?k=SECRET:12:3", "@https://h.example/entry-2.js:5:6", "at foo (address at index.android.bundle:1:2)"].join("\n");
    const out = sanitizeError(e);
    expect(out.frames).toEqual(["entry-1.js:12", "entry-2.js:5", "index.android.bundle:1"]);
    expect(JSON.stringify(out)).not.toContain("SECRET");
  });

  it("caps the number of frames", () => {
    const e = new Error("x");
    e.stack = "Error: x\n" + Array.from({ length: 500 }, (_, i) => `    at f (https://h.example/a.js:${i}:1)`).join("\n");
    expect(sanitizeError(e).frames).toHaveLength(50);
  });

  it("survives hostile inputs without throwing or leaking", () => {
    const hostile = {
      get name(): string {
        throw new Error(PLANTED.decryptionKey);
      },
      get stack(): string {
        throw new Error(PLANTED.cardHash);
      },
    };
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const cyc: Record<string, unknown> = { name: "Error" };
    cyc.self = cyc;
    for (const input of [hostile, revoked.proxy, cyc, null, undefined, 42, dirty, [dirty], { stack: 5, name: 7 }, () => dirty, Symbol("x")]) {
      const out = sanitizeError(input);
      expect(Object.keys(out).sort()).toEqual(["frames", "type"]);
      expectClean(out);
    }
    expect(sanitizeError(dirty)).toEqual({ type: "Error", frames: [] });
  });

  it("does not take a plain string's text as a stack", () => {
    expect(sanitizeError(`at x (https://h.example/a.js:1:1) ${dirty}`)).toEqual({ type: "Error", frames: [] });
  });
});

describe("isSanitizedReport", () => {
  it("rejects extra keys and bad frames", () => {
    expect(isSanitizedReport({ type: "Error", frames: [] })).toBe(true);
    expect(isSanitizedReport({ type: "Error", frames: [], message: "x" })).toBe(false);
    expect(isSanitizedReport({ type: "Error: x", frames: [] })).toBe(false);
    expect(isSanitizedReport({ type: "Error", frames: ["https://h/a.js:1"] })).toBe(false);
    expect(isSanitizedReport({ type: "Error", frames: [`${"a".repeat(45)}.js:1`] })).toBe(false);
    expect(isSanitizedReport(null)).toBe(false);
  });
});

describe("createErrorReporter", () => {
  it("hands the transport only a sanitised report, never the input", () => {
    const sent: SanitizedReport[] = [];
    const r = createErrorReporter({ transport: { send: (x) => void sent.push(x) } });
    r.capture(makeError());
    expect(sent).toHaveLength(1);
    expectClean(sent);
    expect(Object.keys(sent[0]!).sort()).toEqual(["frames", "type"]);
    expect(Object.isFrozen(sent[0])).toBe(true);
  });

  it("beforeSend returns the sanitised report for a vendor SDK to forward", () => {
    const r = createErrorReporter();
    const out = r.beforeSend({ message: dirty, extra: { k: PLANTED.primaryKeyHex }, exception: { values: [{ type: "TypeError", value: dirty }] } });
    expect(out).toEqual({ type: "TypeError", frames: [] });
  });

  it("defaults to a no-op transport", () => {
    expect(() => createErrorReporter().capture(makeError())).not.toThrow();
    expect(noopTransport.send({ type: "Error", frames: [] })).toBeUndefined();
  });

  it("never throws into the app, even if the transport throws or rejects", async () => {
    const throwing = createErrorReporter({ transport: { send: () => { throw new Error(PLANTED.cardHash); } } });
    expect(() => throwing.capture(new Error("a"))).not.toThrow();
    const rejecting = createErrorReporter({ transport: { send: () => Promise.reject(new Error(PLANTED.cardHash)) } });
    expect(() => rejecting.capture(new Error("a"))).not.toThrow();
    await new Promise((r) => setTimeout(r, 0)); // an unhandled rejection would fail the run
  });

  it("de-duplicates the same error at the same place and caps a flood", () => {
    const sent: SanitizedReport[] = [];
    const r = createErrorReporter({ transport: { send: (x) => void sent.push(x) }, maxPerSession: 3 });
    const e = makeError();
    r.capture(e);
    r.capture(e);
    expect(sent).toHaveLength(1);
    for (let i = 0; i < 10; i++) {
      const x = new Error("m");
      x.stack = `Error: m\n    at f (https://h.example/a.js:${i}:1)`;
      r.capture(x);
    }
    expect(sent).toHaveLength(3);
  });
});
