/**
 * The page's side of "Send error reports and usage data". Feature counts and
 * uncaught errors go to this app's own server (`/api/telemetry/client`), never
 * straight to the internet: the server keeps them, and it is the one that knows
 * whether the switch is on.
 *
 * In this fork (LW) the page side stays off until `/api/telemetry/settings`
 * answers an explicit `true`: nothing is queued and nothing is posted before
 * that, nor when the answer never comes, and an answer that arrives late never
 * overrides the switch a person just changed on this page. What it posts is
 * only what lib/telemetry/allow-list.ts names: a listed counter with a number,
 * and an uncaught error's class. No message, cause or stack leaves the page,
 * so a prompt or a reply that ended up in an exception does not either.
 */

import { errorKindOf } from "./error-value";
import { isPageUsageName } from "./allow-list";

const FLUSH_DELAY_MS = 30_000;
const MAX_ERRORS_PER_PAGE = 20;

let pendingUsage: Record<string, number> = {};
let pendingErrors: string[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let enabled = false;
/** Bumped by every answer about the switch; an answer to an earlier question is ignored. */
let switchEpoch = 0;
let errorsSent = 0;
let countedOpen = false;
const seenErrors = new Set<string>();

function post(keepalive: boolean): void {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (!enabled) {
    pendingUsage = {};
    pendingErrors = [];
    return;
  }
  if (Object.keys(pendingUsage).length === 0 && pendingErrors.length === 0) return;
  const body = JSON.stringify({ usage: pendingUsage, errors: pendingErrors.map((kind) => ({ kind })) });
  pendingUsage = {};
  pendingErrors = [];
  void fetch("/api/telemetry/client", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    keepalive,
  }).catch(() => {});
}

function schedule(): void {
  if (flushTimer || typeof window === "undefined") return;
  flushTimer = setTimeout(() => post(false), FLUSH_DELAY_MS);
}

/** Counts one use of a listed page feature (`page.tasks`, `settings.mcp`, …); another name is not counted. */
export function trackUsage(name: string): void {
  if (!enabled || typeof window === "undefined" || !isPageUsageName(name)) return;
  pendingUsage[name] = (pendingUsage[name] ?? 0) + 1;
  schedule();
}

function reportError(value: unknown): void {
  if (!enabled || errorsSent >= MAX_ERRORS_PER_PAGE) return;
  const kind = errorKindOf(value);
  if (seenErrors.has(kind)) return;
  seenErrors.add(kind);
  errorsSent += 1;
  pendingErrors.push(kind);
  // An error may be followed by the page going away: send it soon.
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = setTimeout(() => post(false), 2_000);
}

/** What the server says about the switch stands from now on; off drops what was queued, on counts the open. */
function applySwitch(value: boolean): void {
  switchEpoch += 1;
  enabled = value;
  if (!value) {
    post(false);
    return;
  }
  if (!countedOpen) {
    countedOpen = true;
    trackUsage("app.open");
  }
}

/** Settings switch changed on this page: stop (and drop what is queued) or resume. */
export function setTelemetryEnabledOnPage(value: boolean): void {
  applySwitch(value);
}

/** Called once by components/TelemetryReporter.tsx. Returns the cleanup. */
export function installTelemetryReporter(): () => void {
  // Signed out, every telemetry route answers 401 with a Basic challenge, which opens the
  // browser's own password dialog over the login form. Signing in loads a new page.
  if (window.location.pathname === "/login") return () => {};
  let cancelled = false;
  const asked = switchEpoch;
  void fetch("/api/telemetry/settings")
    .then((response) => (response.ok ? response.json() : null))
    .then((data: { enabled?: unknown } | null) => {
      // The switch was changed on this page since the question was asked: that stands.
      if (cancelled || switchEpoch !== asked) return;
      applySwitch(data?.enabled === true);
    })
    .catch(() => {
      if (!cancelled && switchEpoch === asked) applySwitch(false);
    });

  const onError = (event: ErrorEvent) => {
    // A cross-origin script or an extension: nothing to act on.
    if (!event.error && (!event.message || event.message === "Script error.")) return;
    if (typeof event.message === "string" && event.message.startsWith("ResizeObserver loop")) return;
    reportError(event.error ?? event.message);
  };
  const onRejection = (event: PromiseRejectionEvent) => {
    // Aborted fetches are how the app cancels work, not failures.
    if (errorKindOf(event.reason) === "AbortError") return;
    reportError(event.reason);
  };
  const onVisibility = () => {
    if (document.visibilityState === "hidden") post(true);
  };
  const onPageHide = () => post(true);

  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("pagehide", onPageHide);

  return () => {
    cancelled = true;
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("pagehide", onPageHide);
  };
}
