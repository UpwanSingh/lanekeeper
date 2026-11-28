// Security headers for Cloudflare Pages (ADR 0020): after the build, every inline script in the output is
// hashed and a `_headers` file is written next to the pages, so the Content-Security-Policy allows exactly the
// scripts this build contains and nothing else. Pages reads `_headers` from the output directory; other static
// hosts can apply the same values from their own config.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AstroIntegration } from "astro";

/** Base64 SHA-256 of every inline, executable `<script>` under `dir` (JSON-LD data blocks don't execute). */
export function inlineScriptHashes(dir: string): string[] {
  const hashes = new Set<string>();
  const walk = (d: string) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const path = join(d, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".html"))
        for (const m of readFileSync(path, "utf8").matchAll(/<script(\s[^>]*)?>([\s\S]*?)<\/script>/g)) {
          const attrs = m[1] ?? "";
          if (/\ssrc=/.test(attrs) || /type=["']application\/ld\+json["']/.test(attrs)) continue;
          hashes.add(
            createHash("sha256")
              .update(m[2] ?? "")
              .digest("base64"),
          );
        }
    }
  };
  walk(dir);
  return [...hashes].sort();
}

/**
 * The header rules. Styles are inlined by the build (`inlineStylesheets: "always"`), so `style-src` allows
 * inline styles; scripts are hashed. The site loads nothing from elsewhere (the audit checks that), so every other
 * source is the site itself; `media-src` also allows the demo video's host when one is configured.
 */
export function headersFile(scriptHashes: string[]): string {
  const csp = [
    "default-src 'none'",
    `script-src 'self'${scriptHashes.map((h) => ` 'sha256-${h}'`).join("")}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "media-src 'self' https:",
    "connect-src 'self'",
    "manifest-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "upgrade-insecure-requests",
  ].join("; ");
  return [
    "# Written by scripts/headers.ts at build time; edit that file, not this one.",
    "/*",
    `  Content-Security-Policy: ${csp}`,
    "  Strict-Transport-Security: max-age=31536000; includeSubDomains",
    "  X-Content-Type-Options: nosniff",
    "  X-Frame-Options: DENY",
    "  Referrer-Policy: strict-origin-when-cross-origin",
    "  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=(), browsing-topics=()",
    "  Cross-Origin-Opener-Policy: same-origin",
    // no-transform: Cloudflare injects nothing into the pages (its analytics beacon, which the CSP would block and
    // the privacy policy rules out). max-age=0 + must-revalidate keeps HTML fresh, as the host's default does.
    "  Cache-Control: public, max-age=0, must-revalidate, no-transform",
    "/_astro/*",
    // Fingerprinted files never change: replace the rule above's value (Cloudflare would join the two).
    "  ! Cache-Control",
    "  Cache-Control: public, max-age=31536000, immutable, no-transform",
    "/*.md",
    "  Content-Type: text/markdown; charset=utf-8",
    "  X-Robots-Tag: noindex",
    "/install",
    "  Content-Type: text/x-shellscript; charset=utf-8",
    "",
  ].join("\n");
}

export default function headers(): AstroIntegration {
  return {
    name: "lanekeeper:headers",
    hooks: {
      "astro:build:done": ({ dir }) => {
        const out = fileURLToPath(dir);
        writeFileSync(join(out, "_headers"), headersFile(inlineScriptHashes(out)));
      },
    },
  };
}
