// Error reports (Sentry) and anonymous pageviews (PostHog) for the dashboard (PLAN.md §31; ADR 0017). Both are off
// unless set at build time: VITE_SENTRY_DSN, VITE_POSTHOG_KEY (and VITE_POSTHOG_HOST, default US cloud). Pageviews
// are skipped when the browser sends Do Not Track or Global Privacy Control; each carries a random id kept in memory
// for this tab only (no cookie, no storage) and a URL without its query or ids. Error reports carry no user, cookie
// or query string.
import { errorEnvelope, pageviewEvent, parseDsn, safeUrl } from "@lanekeeper/protocol";
import { NAVIGATE } from "./router.ts";

const env = import.meta.env as Record<string, string | undefined>;
const sentry = env.VITE_SENTRY_DSN ? parseDsn(env.VITE_SENTRY_DSN) : null;
const posthogKey = env.VITE_POSTHOG_KEY;
const posthogHost = (env.VITE_POSTHOG_HOST ?? "https://us.i.posthog.com").replace(/\/$/, "");

/** Sends one error report; never throws (a failure is logged to the console). */
export function reportError(err: unknown, tags: Record<string, string> = {}): void {
  if (!sentry) return;
  const e = err instanceof Error ? err : new Error(String(err));
  // text/plain keeps this a simple request (no CORS preflight); Sentry accepts envelopes sent that way.
  fetch(sentry.endpoint, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=UTF-8" },
    keepalive: true,
    body: errorEnvelope({
      eventId: crypto.randomUUID().replaceAll("-", ""),
      timestamp: new Date().toISOString(),
      error: { type: e.name, message: e.message, ...(e.stack ? { stack: e.stack } : {}) },
      platform: "javascript",
      ...(env.VITE_SENTRY_ENVIRONMENT ? { environment: env.VITE_SENTRY_ENVIRONMENT } : {}),
      tags: { page: new URL(safeUrl(window.location.href) || window.location.origin).pathname, ...tags },
    }),
  }).catch((report: unknown) => console.warn("sentry: could not send an error report", report));
}

/** Whether the browser asked not to be tracked (Do Not Track, Global Privacy Control). */
function trackingRefused(): boolean {
  const nav = navigator as Navigator & { globalPrivacyControl?: boolean; msDoNotTrack?: string };
  return nav.doNotTrack === "1" || nav.globalPrivacyControl === true || nav.msDoNotTrack === "1";
}

function pageview(distinctId: string): void {
  if (!posthogKey) return;
  fetch(`${posthogHost}/i/v0/e/`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    keepalive: true,
    body: JSON.stringify(pageviewEvent({ apiKey: posthogKey, distinctId, url: window.location.href })),
  }).catch((err: unknown) => console.warn("posthog: could not send a pageview", err));
}

/** Installs the global error handlers and, unless tracking is refused, pageviews on every navigation. */
export function startObservability(): void {
  window.addEventListener("error", (e) => reportError(e.error ?? e.message, { source: "window.error" }));
  window.addEventListener("unhandledrejection", (e) =>
    reportError(e.reason, { source: "unhandledrejection" }),
  );
  if (!posthogKey || trackingRefused()) return;
  const distinctId = crypto.randomUUID();
  let last = "";
  const onPage = () => {
    const page = safeUrl(window.location.href);
    if (page === last) return;
    last = page;
    pageview(distinctId);
  };
  window.addEventListener(NAVIGATE, onPage);
  window.addEventListener("popstate", onPage);
  onPage();
}
