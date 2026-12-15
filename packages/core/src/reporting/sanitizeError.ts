/**
 * Error report sanitiser. This is the `beforeSend` for every target.
 *
 * What may leave the device: the error TYPE (its `name`, from a fixed vocabulary) and a stack reduced to
 * `file:line` frames. Nothing else, ever: no message, no function names, no column numbers, no locals, no
 * breadcrumbs, no `extra` / `context` / `tags` / `user` / `request`, no URL query, fragment, host or directory.
 *
 * It works by BUILDING the report from two validated pieces, never by deleting fields from the input. Whatever shape
 * the input has (an `Error`, a Sentry-style event, a plain object, a string, a hostile object with getters that
 * throw), the output has exactly the shape of `SanitizedReport`.
 *
 * Plain TypeScript; no platform code.
 */

export interface SanitizedReport {
  /** Error type, e.g. `TypeError`. Always from `ALLOWED_TYPES` or matching `XxxError`; otherwise `Error`. */
  readonly type: string;
  /** `bundle-file.js:123`, innermost frame first. */
  readonly frames: readonly string[];
}

export const MAX_FRAMES = 50;

/** Standard names. Anything else must look like `<Letters>Error` (no digits, `-`, `_`, `:` or spaces). */
export const ALLOWED_TYPES: ReadonlySet<string> = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "EvalError",
  "URIError",
  "AggregateError",
  "DOMException",
  "AbortError",
  "NotAllowedError",
  "InvalidStateError",
  "SecurityError",
  "NetworkError",
  "QuotaExceededError",
  "NotSupportedError",
  "UnknownError",
  "UnhandledRejection",
]);
const TYPE_SHAPE = /^[A-Z][A-Za-z]{0,40}Error$/;

/** Last path segment of a script. Only plain source/bundle file names survive. */
const FILE_NAME = /^[A-Za-z0-9._-]{1,80}\.(?:js|mjs|cjs|jsx|ts|tsx|bundle|hbc)$/;
/** Long runs look like a hash, key or token; the build's own file hashes are 32 hex characters. */
const LONG_RUN = /[A-Za-z0-9]{40,}/;
const UNKNOWN_FILE = "unknown";
const MAX_LINE = 10_000_000;

function sanitizeType(name: unknown): string {
  if (typeof name !== "string") return "Error";
  if (ALLOWED_TYPES.has(name) || TYPE_SHAPE.test(name)) return name;
  return "Error";
}

/** `https://host/a/b/entry-abc.js?token=x#y` -> `entry-abc.js`; anything unexpected -> `unknown`. */
function sanitizeFile(raw: unknown): string {
  if (typeof raw !== "string") return UNKNOWN_FILE;
  // Cut query and fragment first so a token there can never be mistaken for the file name.
  const noQuery = raw.split(/[?#]/, 1)[0] ?? "";
  const base = noQuery.split(/[\\/]/).pop() ?? "";
  if (!FILE_NAME.test(base) || LONG_RUN.test(base)) return UNKNOWN_FILE;
  return base;
}

function sanitizeLine(raw: unknown): number | null {
  const n = typeof raw === "string" ? Number(raw) : raw;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > MAX_LINE) return null;
  return n;
}

const frame = (file: unknown, line: unknown): string | null => {
  const l = sanitizeLine(line);
  return l === null ? null : `${sanitizeFile(file)}:${l}`;
};

// `at fn (url:line:col)`, `at url:line:col`, `fn@url:line:col`, `url:line:col` (V8, JavaScriptCore, Hermes, SpiderMonkey).
// Greedy on the URL so `https://host:8081/x.js:12:3` keeps its port inside the file part.
const FRAME_LINE = /(?:^|[\s(@])((?:[A-Za-z][A-Za-z0-9+.-]*:\/\/|\/|[A-Za-z]:\\|[A-Za-z0-9._-]+\.)[^\s()]*?):(\d+)(?::\d+)?\)?\s*$/;

/**
 * Frames from a stack string. Only lines shaped like a frame are read. The leading "Name: message" line(s) are cut
 * off first, using the error's own message when we have it, so a message that imitates a frame cannot add one.
 */
function framesFromStack(stack: string, message: unknown): string[] {
  let text = stack;
  if (typeof message === "string" && message !== "") {
    // V8/Hermes stacks open with "Name: message". Cut exactly that, and only when it is there: a short message must not
    // match inside a later frame (Gecko/WebKit stacks have no message line).
    const at = text.indexOf(message);
    if (at !== -1 && at <= 120 && /^[^\n]*: ?$/.test(text.slice(0, at))) text = text.slice(at + message.length);
  }
  const out: string[] = [];
  for (const rawLine of text.split("\n")) {
    if (out.length >= MAX_FRAMES) break;
    if (rawLine.length > 2000) continue;
    const line = rawLine.trim();
    // Only V8/Hermes (`at ...`) and Gecko/WebKit (`fn@...`) frame shapes. A `Name: message` line is neither.
    if (!line.startsWith("at ") && !line.includes("@")) continue;
    const m = FRAME_LINE.exec(line);
    if (!m) continue;
    const f = frame(m[1], m[2]);
    if (f) out.push(f);
  }
  return out;
}

/** Read a property without ever throwing (hostile getters, revoked proxies). */
function read(obj: unknown, key: string): unknown {
  try {
    if (obj !== null && typeof obj === "object") return (obj as Record<string, unknown>)[key];
    if (typeof obj === "function") return (obj as unknown as Record<string, unknown>)[key];
  } catch {
    /* ignore */
  }
  return undefined;
}

function framesFromStructured(stacktrace: unknown): string[] {
  const list = read(stacktrace, "frames");
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  // Sentry orders frames oldest first; our report is innermost first.
  for (let i = list.length - 1; i >= 0 && out.length < MAX_FRAMES; i--) {
    const f = frame(read(list[i], "filename") ?? read(list[i], "abs_path") ?? read(list[i], "file"), read(list[i], "lineno") ?? read(list[i], "lineNumber") ?? read(list[i], "line"));
    if (f) out.push(f);
  }
  return out;
}

/**
 * Reduce anything an error handler can be given to a `SanitizedReport`. Never throws and never returns more than
 * `{ type, frames }`.
 *
 * Accepted: an `Error` (or anything with `name` / `stack`), a Sentry-style event
 * (`{ exception: { values: [{ type, value, stacktrace: { frames } }] } }`), or anything else (reported as a bare `Error`).
 */
export function sanitizeError(input: unknown): SanitizedReport {
  try {
    const first = read(read(read(input, "exception"), "values"), "0");
    if (first !== undefined && first !== null && typeof first === "object") {
      const frames = framesFromStructured(read(first, "stacktrace"));
      const stack = read(first, "stack");
      return {
        type: sanitizeType(read(first, "type") ?? read(first, "name")),
        frames: frames.length > 0 ? frames : typeof stack === "string" ? framesFromStack(stack, read(first, "value")) : [],
      };
    }
    const stack = read(input, "stack");
    const structured = framesFromStructured(read(input, "stacktrace"));
    return {
      type: sanitizeType(read(input, "name") ?? read(input, "type")),
      frames: structured.length > 0 ? structured : typeof stack === "string" ? framesFromStack(stack, read(input, "message")) : [],
    };
  } catch {
    return { type: "Error", frames: [] };
  }
}

/** True when `value` has exactly the `SanitizedReport` shape and passes the same validators. A transport may assert this before sending. */
export function isSanitizedReport(value: unknown): value is SanitizedReport {
  if (value === null || typeof value !== "object") return false;
  const keys = Object.keys(value).sort();
  if (keys.length !== 2 || keys[0] !== "frames" || keys[1] !== "type") return false;
  const { type, frames } = value as { type: unknown; frames: unknown };
  if (typeof type !== "string" || sanitizeType(type) !== type) return false;
  if (!Array.isArray(frames) || frames.length > MAX_FRAMES) return false;
  return frames.every((f) => typeof f === "string" && /^[A-Za-z0-9._-]{1,80}:\d{1,8}$/.test(f) && (f.startsWith("unknown:") || !LONG_RUN.test(f)));
}
