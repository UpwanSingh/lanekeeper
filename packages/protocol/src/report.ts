// Error reports and product analytics (PLAN.md §31; ADR 0017), as wire formats only: the API, the self-hosted server
// and the dashboard send them with `fetch`. Instead of vendor SDKs, which by default collect user identity, IP
// addresses, headers, bodies and query strings, these builders send exactly what is listed here: an exception's type,
// message and stack frames with a route pattern and request id; an anonymous pageview with a URL that has no query
// and no token-like path segments.

/** `{scheme}://{key}[:{secret}]@{host}{path}/{project}` (plain string parsing: this package uses no runtime APIs). */
const DSN = /^(https?):\/\/([^:@/]+)(?::[^@/]*)?@([^/?#]+)((?:\/[^/?#]+)*)\/([^/?#]+)\/?$/;

/** A DSN as its envelope endpoint, with the public key in the query. */
export function parseDsn(dsn: string): { endpoint: string } | null {
  const m = DSN.exec(dsn.trim());
  if (!m) return null;
  const [, scheme, key, host, path, project] = m;
  return {
    endpoint: `${scheme}://${host}${path}/api/${project}/envelope/?sentry_version=7&sentry_key=${key}`,
  };
}

export interface StackFrame {
  function: string;
  filename: string;
  lineno: number;
  colno: number;
}

const V8 = /^\s*at (?:async )?(?:(.+?) \()?(.+?):(\d+):(\d+)\)?$/;
const FIREFOX = /^(.*?)@(.+?):(\d+):(\d+)$/;

/** Stack frames from a V8 or Firefox stack, oldest call first (Sentry's order), without query strings; at most 50. */
export function stackFrames(stack: string | undefined): StackFrame[] {
  if (!stack) return [];
  const frames: StackFrame[] = [];
  for (const line of stack.split("\n")) {
    const m = V8.exec(line) ?? FIREFOX.exec(line);
    if (!m) continue;
    frames.push({
      function: m[1] || "?",
      filename: m[2]!.replace(/\?.*$/, ""),
      lineno: Number(m[3]),
      colno: Number(m[4]),
    });
  }
  return frames.slice(0, 50).reverse();
}

export interface ErrorReport {
  /** 32 hex characters. */
  eventId: string;
  /** ISO 8601. */
  timestamp: string;
  error: { type: string; message: string; stack?: string };
  platform: "javascript" | "node";
  release?: string;
  environment?: string;
  /** Short, non-identifying context: a route pattern, a request id. */
  tags: Record<string, string>;
}

/** One Sentry envelope with one error event. */
export function errorEnvelope(r: ErrorReport): string {
  const frames = stackFrames(r.error.stack);
  const event = {
    event_id: r.eventId,
    timestamp: r.timestamp,
    platform: r.platform,
    level: "error",
    ...(r.release ? { release: r.release } : {}),
    ...(r.environment ? { environment: r.environment } : {}),
    tags: r.tags,
    exception: {
      values: [
        {
          type: r.error.type,
          value: r.error.message.slice(0, 1000),
          ...(frames.length ? { stacktrace: { frames } } : {}),
        },
      ],
    },
  };
  const payload = JSON.stringify(event);
  const header = JSON.stringify({ event_id: r.eventId, sent_at: r.timestamp });
  const item = JSON.stringify({ type: "event", length: new TextEncoder().encode(payload).length });
  return `${header}\n${item}\n${payload}\n`;
}

/** A path segment that looks like an id or a secret (long, letters and digits) rather than a page name. */
const TOKEN_LIKE = /^[A-Za-z0-9_-]{20,}$/;

/** A URL without its query and fragment, with id- or token-like path segments replaced by `:id`. */
export function safeUrl(url: string): string {
  const m = /^(https?:\/\/[^/?#\s]+)([^?#\s]*)/.exec(url);
  if (!m) return "";
  const path = m[2]!
    .split("/")
    .map((s) => (TOKEN_LIKE.test(s) ? ":id" : s))
    .join("/");
  return `${m[1]}${path}`;
}

/** An anonymous PostHog `$pageview` (no person profile) for `POST {host}/i/v0/e/`. */
export function pageviewEvent(p: { apiKey: string; distinctId: string; url: string }) {
  return {
    api_key: p.apiKey,
    event: "$pageview",
    distinct_id: p.distinctId,
    properties: { $current_url: safeUrl(p.url), $process_person_profile: false },
  };
}
