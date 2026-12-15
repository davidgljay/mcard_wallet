/**
 * Incoming link parser: turns a URL the wallet was opened with into a typed route (or a refusal).
 *
 * Pure TypeScript, no platform code. A platform adapter (web: `window.location`; native: universal links) reads the
 * raw string and calls this. Formats come from `specs/object_specs/login_router.md` §3, §3a, §3b and
 * `card_login.md` / `open_offer_creation.md`:
 *
 *   login   `<wallet origin>/<path>#request_uri=<enc https URL>[&fallback_uri=<enc https URL>][&choose=1]`   (router hand-off, §3 step 4)
 *           `mcard://auth?r=<enc https URL>`                                                                (QR / deep link)
 *   invite  `<wallet origin>/<path>#offer=<enc( o=<id>&p=<https origin>[&w=<https origin>][&wallet_hint=..] )>`  (router hand-off, §3a step 4)
 *           `mcard://claim?o=<base64url offer>[&w=<https origin>]`                                          (short form)
 *
 * The parser never fetches anything and never trusts a field: every URL must be `https:`, have no credentials, and be
 * inside a hard size limit. Anything else becomes `{ kind: "invalid" }` with a reason code (never the offending value,
 * so the reason can be logged).
 */

/** Hard limits. A real request URI is a few hundred bytes; these are generous and still small. */
export const LINK_LIMITS = {
  /** The whole input string. */
  total: 8192,
  /** One `https:` URL (`request_uri`, `fallback_uri`, `next`). */
  url: 2048,
  /** The offer ID `o` in router form. */
  offerId: 128,
  /** The base64url offer carried inline by `mcard://claim`. */
  inlineOffer: 6144,
  /** Number of `&` separated parameters read from any one part. */
  params: 16,
} as const;

export type InvalidLinkReason =
  | "empty"
  | "too-long"
  | "control-characters"
  | "unsupported-scheme"
  | "foreign-origin"
  | "no-parameters"
  | "unknown-action"
  | "missing-parameter"
  | "duplicate-parameter"
  | "too-many-parameters"
  | "parameter-too-long"
  | "bad-encoding"
  | "bad-url"
  | "not-https"
  | "credentials-in-url"
  | "bad-offer-id"
  | "bad-inline-offer";

export interface LoginRoute {
  readonly kind: "login";
  /** Hand this to `WalletCore.openLoginRequest`. `url` is the validated, normalised `mcard://auth?r=` form. */
  readonly link: { readonly url: string };
  /** The `https:` URL of the `AuthenticationRequest`. */
  readonly requestUri: string;
  /** Present only when it is an `https:` URL on the same host as `requestUri` (router spec §3: "on the site"). */
  readonly fallbackUri?: string;
  /** The router's `choose=1`: the person asked to pick another wallet. Passed through, never acted on here. */
  readonly choose: boolean;
  /** Parameters that were present but dropped (never the values). */
  readonly dropped: readonly "fallback_uri"[];
}

export interface InviteRoute {
  readonly kind: "invite";
  /** Hand this to `WalletCore.reviewInvite`. The canonical `mcard://claim?...` form, rebuilt from validated parts. */
  readonly link: string;
  /** Router form: the offer ID. Short form: absent (the offer travels inline). */
  readonly offerId?: string;
  /** Router form: the press origin that hosts the offer. */
  readonly pressOrigin?: string;
  /** Short form: the base64url offer. */
  readonly inlineOffer?: string;
  /** Wallet service origin a new wallet is set up with. */
  readonly walletServiceOrigin?: string;
  readonly choose: boolean;
}

export type IncomingRoute =
  | LoginRoute
  | InviteRoute
  | { readonly kind: "none" }
  | { readonly kind: "invalid"; readonly reason: InvalidLinkReason };

export interface ParseOptions {
  /**
   * Origins (`https://host`, no path) this wallet is served from. A link with a `https:` origin outside this list is
   * refused: a page on another origin must not be able to push a request through us. Links that are only a fragment
   * (`#...`) or use the `mcard:` scheme carry no origin and skip this check.
   * Local development may add `http://localhost:8081`.
   */
  readonly walletOrigins: readonly string[];
}

const NONE: IncomingRoute = { kind: "none" };
const invalid = (reason: InvalidLinkReason): IncomingRoute => ({ kind: "invalid", reason });

// eslint-disable-next-line no-control-regex
const CONTROL_OR_SPACE = /[\x00-\x20\x7f-\x9f\u2028\u2029]/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const OFFER_ID = /^[A-Za-z0-9._:-]+$/;

class Refusal extends Error {
  constructor(readonly reason: InvalidLinkReason) {
    super(reason);
  }
}

/** Splits `a=b&c=d` into a map. Rejects duplicates (ambiguity is an attack surface) and over-long or too many parameters. */
function readParams(raw: string): Map<string, string> {
  const out = new Map<string, string>();
  if (raw === "") return out;
  const parts = raw.split("&");
  if (parts.length > LINK_LIMITS.params) throw new Refusal("too-many-parameters");
  for (const part of parts) {
    if (part === "") continue;
    const eq = part.indexOf("=");
    const rawName = eq === -1 ? part : part.slice(0, eq);
    const rawValue = eq === -1 ? "" : part.slice(eq + 1);
    let name: string;
    let value: string;
    try {
      // `+` stays a literal plus: encodeURIComponent never produces it as a space.
      name = decodeURIComponent(rawName);
      value = decodeURIComponent(rawValue);
    } catch {
      throw new Refusal("bad-encoding");
    }
    if (out.has(name)) throw new Refusal("duplicate-parameter");
    out.set(name, value);
  }
  return out;
}

function need(params: Map<string, string>, name: string): string {
  const v = params.get(name);
  if (v === undefined || v === "") throw new Refusal("missing-parameter");
  return v;
}

/** An `https:` URL with no credentials, inside the size limit. Returns the parsed URL. */
function httpsUrl(value: string, max: number = LINK_LIMITS.url): URL {
  if (value.length > max) throw new Refusal("parameter-too-long");
  if (CONTROL_OR_SPACE.test(value)) throw new Refusal("control-characters");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Refusal("bad-url");
  }
  // `javascript:`, `data:`, `blob:`, `file:`, `http:` and everything else that is not https.
  if (url.protocol !== "https:") throw new Refusal("not-https");
  if (url.username !== "" || url.password !== "") throw new Refusal("credentials-in-url");
  if (url.hostname === "") throw new Refusal("bad-url");
  return url;
}

/** `https://host[:port]` only: no path, query or fragment. Returns the normalised origin. */
function httpsOrigin(value: string): string {
  const url = httpsUrl(value);
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "" || /^https:\/\/[^/]*\/./.test(value)) {
    throw new Refusal("bad-url");
  }
  return url.origin;
}

function loginRoute(requestUriRaw: string, fallbackRaw: string | undefined, chooseRaw: string | undefined): LoginRoute {
  const requestUrl = httpsUrl(requestUriRaw);
  const dropped: "fallback_uri"[] = [];
  let fallbackUri: string | undefined;
  if (fallbackRaw !== undefined && fallbackRaw !== "") {
    try {
      const fb = httpsUrl(fallbackRaw);
      if (fb.hostname === requestUrl.hostname) fallbackUri = fb.href;
      else dropped.push("fallback_uri");
    } catch {
      // A bad fallback only loses "Use my phone"; the login itself still works.
      dropped.push("fallback_uri");
    }
  }
  const route: LoginRoute = {
    kind: "login",
    link: { url: `mcard://auth?r=${encodeURIComponent(requestUrl.href)}` },
    requestUri: requestUrl.href,
    choose: chooseRaw === "1",
    dropped,
    ...(fallbackUri !== undefined ? { fallbackUri } : {}),
  };
  return route;
}

function inviteRouterForm(inner: string, choose: boolean): InviteRoute {
  if (inner.length > LINK_LIMITS.url) throw new Refusal("parameter-too-long");
  const p = readParams(inner);
  const offerId = need(p, "o");
  if (offerId.length > LINK_LIMITS.offerId) throw new Refusal("parameter-too-long");
  if (!OFFER_ID.test(offerId)) throw new Refusal("bad-offer-id");
  const pressOrigin = httpsOrigin(need(p, "p"));
  const w = p.get("w");
  const walletServiceOrigin = w !== undefined && w !== "" ? httpsOrigin(w) : undefined;
  const link =
    `mcard://claim?o=${encodeURIComponent(offerId)}&p=${encodeURIComponent(pressOrigin)}` +
    (walletServiceOrigin ? `&w=${encodeURIComponent(walletServiceOrigin)}` : "");
  return {
    kind: "invite",
    link,
    offerId,
    pressOrigin,
    choose: choose || p.get("choose") === "1",
    ...(walletServiceOrigin ? { walletServiceOrigin } : {}),
  };
}

function inviteShortForm(p: Map<string, string>): InviteRoute {
  const o = need(p, "o");
  if (o.length > LINK_LIMITS.inlineOffer) throw new Refusal("parameter-too-long");
  if (!BASE64URL.test(o)) throw new Refusal("bad-inline-offer");
  const w = p.get("w");
  const walletServiceOrigin = w !== undefined && w !== "" ? httpsOrigin(w) : undefined;
  const link = `mcard://claim?o=${o}` + (walletServiceOrigin ? `&w=${encodeURIComponent(walletServiceOrigin)}` : "");
  return {
    kind: "invite",
    link,
    inlineOffer: o,
    choose: p.get("choose") === "1",
    ...(walletServiceOrigin ? { walletServiceOrigin } : {}),
  };
}

/** Plain `http:` is accepted only for local development, and only when the origin is on the allow-list. */
function isLoopback(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
}

function fromFragment(fragment: string): IncomingRoute {
  const p = readParams(fragment);
  const hasRequest = p.has("request_uri");
  const hasOffer = p.has("offer");
  if (hasRequest && hasOffer) throw new Refusal("unknown-action"); // ambiguous: never guess which one was meant
  if (hasRequest) return loginRoute(need(p, "request_uri"), p.get("fallback_uri"), p.get("choose"));
  if (hasOffer) return inviteRouterForm(need(p, "offer"), p.get("choose") === "1");
  return NONE;
}

/**
 * Parse whatever the platform handed the wallet. Accepts a full `https:` URL, a bare fragment (`#...`), or an
 * `mcard:` link. Never throws.
 */
export function parseIncomingLink(input: string, options: ParseOptions): IncomingRoute {
  try {
    if (typeof input !== "string" || input === "") return invalid("empty");
    if (input.length > LINK_LIMITS.total) return invalid("too-long");
    // Whitespace or control characters are never legitimate and are the usual carrier for scheme-smuggling
    // (`java\tscript:`). Leading/trailing whitespace from a copy-paste is the one thing we trim.
    const trimmed = input.trim();
    if (trimmed === "") return invalid("empty");
    if (CONTROL_OR_SPACE.test(trimmed)) return invalid("control-characters");

    if (trimmed.startsWith("#")) return fromFragment(trimmed.slice(1));

    // The `mcard:` scheme is read by hand, not with `URL`: React Native's URL support for custom schemes is partial.
    const custom = /^mcard:\/\/([a-z]+)\?([^#]*)$/.exec(trimmed);
    if (custom) {
      const params = readParams(custom[2] ?? "");
      if (custom[1] === "auth") return loginRoute(need(params, "r"), undefined, params.get("choose"));
      if (custom[1] === "claim") return inviteShortForm(params);
      return invalid("unknown-action");
    }
    if (/^mcard:/i.test(trimmed)) return invalid("bad-url");

    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      return invalid("bad-url");
    }

    if (url.protocol === "https:" || (url.protocol === "http:" && isLoopback(url.hostname) && options.walletOrigins.includes(url.origin))) {
      if (url.username !== "" || url.password !== "") return invalid("credentials-in-url");
      if (!options.walletOrigins.includes(url.origin)) return invalid("foreign-origin");
      if (url.hash === "" || url.hash === "#") return NONE;
      return fromFragment(url.hash.slice(1));
    }

    // javascript:, data:, blob:, file:, intent:, vbscript:, and plain http: outside the allow-list.
    return invalid("unsupported-scheme");
  } catch (e) {
    if (e instanceof Refusal) return invalid(e.reason);
    return invalid("bad-url");
  }
}
