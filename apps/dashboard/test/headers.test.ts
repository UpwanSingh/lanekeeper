// The dashboard's security headers (headers.ts, ADR 0021).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { headersFile, inlineScriptHashes } from "../headers.ts";

const csp = (file: string) => /Content-Security-Policy: (.*)/.exec(file)?.[1] ?? "";

describe("dashboard headers", () => {
  it("allows exactly the inline theme script of index.html, and no other inline script", () => {
    const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
    const hashes = inlineScriptHashes(html);
    expect(hashes).toHaveLength(1);
    const policy = csp(headersFile(hashes, { apiUrl: "https://api.lanekeeper.dev" }));
    expect(policy).toContain(`script-src 'self' 'sha256-${hashes[0]}'`);
    expect(policy).not.toContain("'unsafe-inline' 'unsafe-eval'");
    expect(policy).not.toMatch(/script-src[^;]*unsafe-inline/);
  });

  it("lets the page reach only its API (HTTP and WebSocket) and the report hosts that are switched on", () => {
    const off = csp(headersFile([], { apiUrl: "https://api.lanekeeper.dev/" }));
    expect(off).toContain("connect-src 'self' https://api.lanekeeper.dev wss://api.lanekeeper.dev;");
    expect(off).toContain("form-action 'self' https://api.lanekeeper.dev https:");
    expect(off).toContain("upgrade-insecure-requests");
    const on = csp(
      headersFile([], {
        apiUrl: "https://api.lanekeeper.dev",
        sentryDsn: "https://key@o1.ingest.sentry.io/2",
        posthogHost: "https://eu.i.posthog.com",
      }),
    );
    expect(on).toContain("wss://api.lanekeeper.dev https://o1.ingest.sentry.io https://eu.i.posthog.com;");
    // A local API stays reachable over plain http.
    expect(csp(headersFile([], { apiUrl: "http://localhost:8787" }))).not.toContain(
      "upgrade-insecure-requests",
    );
  });

  it("never lets another site frame the signed-in dashboard, and keeps it out of search", () => {
    const file = headersFile([], { apiUrl: "https://api.lanekeeper.dev" });
    expect(csp(file)).toContain("frame-ancestors 'none'");
    expect(file).toContain("X-Frame-Options: DENY");
    expect(file).toContain("X-Robots-Tag: noindex, nofollow");
    // The SSO form post must carry the dashboard's Origin (no-referrer would make it "null").
    expect(file).toContain("Referrer-Policy: strict-origin-when-cross-origin");
  });
});
