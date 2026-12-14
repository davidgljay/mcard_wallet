import { isSanitizedReport, sanitizeError, type SanitizedReport } from "./sanitizeError";

/**
 * Where sanitised reports go. The default does nothing. A real transport (a first-party endpoint, or a vendor SDK
 * wrapped behind this interface) receives ONLY a `SanitizedReport`: the reporter never hands it the original error.
 * No third-party analytics SDK on any target.
 */
export interface ReportTransport {
  send(report: SanitizedReport): void | Promise<void>;
}

export const noopTransport: ReportTransport = { send() {} };

export interface ErrorReporter {
  /**
   * The `beforeSend` hook. Takes whatever the capture layer has (an `Error`, a Sentry-style event, anything) and
   * returns the only thing allowed to leave the device. A vendor SDK's `beforeSend` should return
   * `toVendorEvent(reporter.beforeSend(event))`, never the original event.
   */
  beforeSend(event: unknown): SanitizedReport;
  /** Sanitise and hand to the transport. Never throws, never awaits the transport, and drops reports past `maxPerSession`. */
  capture(error: unknown): void;
}

export interface ErrorReporterOptions {
  readonly transport?: ReportTransport;
  /** Cap per page load or app run, so a render loop cannot flood the endpoint. Default 20. */
  readonly maxPerSession?: number;
}

export function createErrorReporter(options: ErrorReporterOptions = {}): ErrorReporter {
  const transport = options.transport ?? noopTransport;
  const max = options.maxPerSession ?? 20;
  let sent = 0;
  const seen = new Set<string>();
  return {
    beforeSend: sanitizeError,
    capture(error) {
      try {
        if (sent >= max) return;
        const report = sanitizeError(error);
        // A transport is third-party-shaped code: give it a frozen copy that has passed the shape check, and nothing else.
        if (!isSanitizedReport(report)) return;
        const key = `${report.type}|${report.frames.join(",")}`;
        if (seen.has(key)) return; // same error at the same place
        seen.add(key);
        sent += 1;
        const result = transport.send(Object.freeze({ type: report.type, frames: Object.freeze([...report.frames]) as readonly string[] }));
        if (result && typeof (result as Promise<void>).catch === "function") (result as Promise<void>).catch(() => {});
      } catch {
        /* reporting must never throw into the app */
      }
    },
  };
}
