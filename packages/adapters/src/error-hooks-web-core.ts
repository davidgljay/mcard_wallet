import type { ErrorReporter } from "@mcard/core";

export interface ErrorEventTarget {
  addEventListener(type: "error" | "unhandledrejection", listener: (event: unknown) => void): void;
  removeEventListener(type: "error" | "unhandledrejection", listener: (event: unknown) => void): void;
}

interface ErrorEventLike {
  readonly error?: unknown;
  readonly filename?: unknown;
  readonly lineno?: unknown;
}
interface RejectionEventLike {
  readonly reason?: unknown;
}

/** Hook `error` and `unhandledrejection` on `target`. Never calls `preventDefault`, so the browser console still shows them. */
export function installWebErrorHandlers(target: ErrorEventTarget, reporter: ErrorReporter): () => void {
  const onError = (ev: ErrorEventLike) => {
    // A thrown Error carries its own stack. A bare event (cross-origin script, syntax error) carries only a location,
    // which becomes a one-frame stack; the message is never read.
    if (ev.error !== undefined && ev.error !== null) reporter.capture(ev.error);
    else reporter.capture({ name: "Error", stack: `Error\n    at anonymous (${String(ev.filename)}:${Number(ev.lineno)}:0)` });
  };
  const onRejection = (ev: RejectionEventLike) => {
    const r = ev.reason;
    // A rejection with a non-Error reason (a string, an object) says nothing safe to keep except that it happened.
    if (r !== null && typeof r === "object" && "stack" in r) reporter.capture(r);
    else reporter.capture({ name: "UnhandledRejection" });
  };
  target.addEventListener("error", onError as (e: unknown) => void);
  target.addEventListener("unhandledrejection", onRejection as (e: unknown) => void);
  return () => {
    target.removeEventListener("error", onError as (e: unknown) => void);
    target.removeEventListener("unhandledrejection", onRejection as (e: unknown) => void);
  };
}
