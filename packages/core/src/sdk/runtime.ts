/**
 * The few runtime globals SdkCore uses, typed locally. `core` is compiled without the DOM library (it runs in Node, the
 * browser and Hermes alike), so these are read from `globalThis` behind small structural types instead of declaring
 * globals. All three exist in every target runtime (React Native gets `URL` from the shell's polyfill, as the SDKs need).
 */

export interface UrlLike {
  readonly href: string;
  readonly protocol: string;
  readonly host: string;
  readonly hostname: string;
  readonly origin: string;
  readonly username: string;
  readonly password: string;
  readonly search: string;
  readonly hash: string;
}

type UrlCtor = new (url: string, base?: string) => UrlLike;

/** Parses an absolute URL; null when it does not parse. */
export function parseUrl(value: string): UrlLike | null {
  const Ctor = (globalThis as unknown as { URL?: UrlCtor }).URL;
  if (typeof Ctor !== "function") throw new TypeError("SdkCore: URL is not available in this runtime");
  try {
    return new Ctor(value);
  } catch {
    return null;
  }
}

/** A plain `https:` URL with no credentials; null otherwise. */
export function parseHttpsUrl(value: string): UrlLike | null {
  const u = parseUrl(value);
  return u && u.protocol === "https:" && u.username === "" && u.password === "" ? u : null;
}

export interface Timers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export const systemTimers: Timers = {
  set: (fn, ms) => (globalThis as unknown as { setTimeout(f: () => void, ms: number): unknown }).setTimeout(fn, ms),
  clear: (h) => (globalThis as unknown as { clearTimeout(h: unknown): void }).clearTimeout(h),
};
