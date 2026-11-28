// Anonymous usage events (PLAN.md §31; docs/privacy): one per command, only after `lk telemetry on`, never when
// DO_NOT_TRACK=1. The event is TelemetryEventSchema and nothing else. Sending is best effort with a short timeout,
// so a slow or unreachable endpoint never holds up the CLI. There is no hosted endpoint yet, so nothing is sent
// unless LANEKEEPER_TELEMETRY_URL names one: a built-in default on a domain the project doesn't own would send
// events to whoever registers it.
import { arch, platform } from "node:os";
import { type TelemetryEvent, TelemetryEventSchema } from "@lanekeeper/protocol";

const TIMEOUT_MS = 800;

/** Long-running processes (the daemon, the MCP server) don't report: they aren't commands someone typed. */
const NOT_REPORTED = new Set(["daemon run", "mcp"]);

/** Where events go, or null when no endpoint is configured (then nothing is sent). */
export function telemetryUrl(): string | null {
  const base = process.env.LANEKEEPER_TELEMETRY_URL;
  return base ? `${base.replace(/\/+$/, "")}/v1/telemetry` : null;
}

/** The event for a finished command, or null when it isn't reported or doesn't fit the schema. */
export function telemetryEvent(
  command: string,
  durationMs: number,
  exitCode: number,
  version: string,
): TelemetryEvent | null {
  if (NOT_REPORTED.has(command)) return null;
  const os = platform();
  const cpu = arch();
  const parsed = TelemetryEventSchema.safeParse({
    v: 1,
    command,
    durationMs: Math.round(durationMs),
    exitCode,
    version,
    os: os === "darwin" || os === "linux" || os === "win32" ? os : "other",
    arch: cpu === "arm64" || cpu === "x64" ? cpu : "other",
  });
  return parsed.success ? parsed.data : null;
}

export async function sendTelemetry(event: TelemetryEvent, f: typeof fetch = fetch): Promise<void> {
  const url = telemetryUrl();
  if (!url) return;
  try {
    await f(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(event),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    // Usage stats must never get in the way: report the failure only when debugging.
    if (process.env.LANEKEEPER_DEBUG)
      process.stderr.write(
        `lanekeeper: telemetry not sent: ${err instanceof Error ? err.message : String(err)}\n`,
      );
  }
}
