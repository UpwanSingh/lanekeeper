// Error reports to Sentry (PLAN.md §31; ADR 0017) when SENTRY_DSN is set, on the Worker and the self-hosted server.
// Only the exception (type, message, stack frames) and short tags (route pattern, request id) are sent: never the
// request's query string, headers, body, user or IP. Reporting never throws; a failure is logged.
import { errorEnvelope, parseDsn } from "@lanekeeper/protocol";
import type { AppEnv } from "./auth.ts";

export async function reportError(
  env: AppEnv,
  err: unknown,
  tags: Record<string, string> = {},
): Promise<void> {
  const target = env.SENTRY_DSN ? parseDsn(env.SENTRY_DSN) : null;
  if (!target) return;
  const e = err instanceof Error ? err : new Error(String(err));
  try {
    const res = await fetch(target.endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-sentry-envelope" },
      body: errorEnvelope({
        eventId: crypto.randomUUID().replaceAll("-", ""),
        timestamp: new Date().toISOString(),
        error: { type: e.name, message: e.message, ...(e.stack ? { stack: e.stack } : {}) },
        platform: "javascript",
        ...(env.SENTRY_ENVIRONMENT ? { environment: env.SENTRY_ENVIRONMENT } : {}),
        tags,
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) console.warn(`sentry: the error report was refused (${res.status})`);
  } catch (report) {
    console.warn(`sentry: could not send an error report: ${String(report)}`);
  }
}

/** Runs `p` past the response where the host allows it (Workers' waitUntil), else lets it finish on its own. */
export function inBackground(
  ctx: { waitUntil(p: Promise<unknown>): void } | undefined,
  p: Promise<unknown>,
): void {
  if (ctx) ctx.waitUntil(p);
  else void p;
}
