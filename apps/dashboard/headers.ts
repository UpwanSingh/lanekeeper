// Security headers for the dashboard on Cloudflare Pages (ADR 0021), the same approach as the website's
// (apps/web/scripts/headers.ts, ADR 0020): after the build, the inline theme script in index.html is hashed and
// `dist/_headers` is written, so the Content-Security-Policy allows this build's scripts and the one API it talks
// to, and nothing else. The dashboard holds a signed-in session, so it must never be framed (clickjacking) or
// indexed. Other static hosts apply the same values from their own config.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Plugin } from "vite";

export interface HeaderOptions {
  /** VITE_API_URL: the API's origin for fetches, the room WebSocket and the SSO form post. */
  apiUrl: string;
  /** VITE_SENTRY_DSN and VITE_POSTHOG_HOST, when error reports or pageviews are switched on. */
  sentryDsn?: string | undefined;
  posthogHost?: string | undefined;
}

/** Base64 SHA-256 of every inline, executable `<script>` in an HTML page. */
export function inlineScriptHashes(html: string): string[] {
  const hashes = new Set<string>();
  for (const m of html.matchAll(/<script(\s[^>]*)?>([\s\S]*?)<\/script>/g)) {
    if (/\ssrc=/.test(m[1] ?? "")) continue;
    hashes.add(
      createHash("sha256")
        .update(m[2] ?? "")
        .digest("base64"),
    );
  }
  return [...hashes].sort();
}

const originOf = (url: string) => new URL(url).origin;

/** The `_headers` file for a build whose index.html has these inline script hashes. */
export function headersFile(scriptHashes: string[], o: HeaderOptions): string {
  const api = originOf(o.apiUrl);
  const ws = api.replace(/^http/, "ws");
  const reports = [o.sentryDsn, o.posthogHost].filter((u): u is string => Boolean(u)).map(originOf);
  const csp = [
    "default-src 'none'",
    `script-src 'self'${scriptHashes.map((h) => ` 'sha256-${h}'`).join("")}`,
    // React sets inline style attributes (lane map geometry), which need 'unsafe-inline' for styles only.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    ["connect-src 'self'", api, ws, ...reports].join(" "),
    // The SSO form posts to the API, which redirects to the org's identity provider; browsers check redirects
    // after a form post against form-action too, and each org picks its own IdP, so any HTTPS target is allowed.
    `form-action 'self' ${api} https:`,
    "manifest-src 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    ...(api.startsWith("https:") ? ["upgrade-insecure-requests"] : []),
  ].join("; ");
  return [
    "# Written by headers.ts at build time; edit that file, not this one.",
    "/*",
    `  Content-Security-Policy: ${csp}`,
    "  Strict-Transport-Security: max-age=31536000; includeSubDomains",
    "  X-Content-Type-Options: nosniff",
    "  X-Frame-Options: DENY",
    // Not no-referrer: under it a form post sends `Origin: null`, and the API's SSO start requires the dashboard's.
    "  Referrer-Policy: strict-origin-when-cross-origin",
    "  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=()",
    "  Cross-Origin-Opener-Policy: same-origin",
    "  X-Robots-Tag: noindex, nofollow",
    "/assets/*",
    "  Cache-Control: public, max-age=31536000, immutable",
    "",
  ].join("\n");
}

/** Vite plugin: writes `_headers` next to the built index.html. */
export function securityHeaders(o: HeaderOptions): Plugin {
  let outDir = "dist";
  return {
    name: "lanekeeper:dashboard-headers",
    apply: "build",
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      const html = readFileSync(join(outDir, "index.html"), "utf8");
      writeFileSync(join(outDir, "_headers"), headersFile(inlineScriptHashes(html), o));
    },
  };
}
