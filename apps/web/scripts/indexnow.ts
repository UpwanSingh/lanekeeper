// IndexNow (indexnow.org; ADR 0027): tells the participating search engines (Bing, Yandex, Seznam, Naver, Yep,
// Amazon; not Google) which pages a deploy changed. The protocol asks for changed URLs only, so `snapshot` runs
// before the deploy and lists every sitemap page whose built HTML differs from the live one, plus pages the deploy
// removes; `submit` runs after a successful deploy and sends that list. Both fail open: they log and exit 0.
//   node apps/web/scripts/indexnow.ts snapshot <file>
//   node apps/web/scripts/indexnow.ts submit <file>
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { siteHost, siteUrl } from "./site-url.ts";

/** Public by design: engines check that `/<KEY>.txt` on the host holds it (apps/web/public). */
export const KEY = "101ad597ac7022ae9c7fb0ebc9901b8d";
const ENDPOINT = "https://api.indexnow.org/indexnow";
const TIMEOUT_MS = 10_000;
const MAX_URLS = 10_000;

// Node gives each address 250 ms when a host has IPv4 and IPv6 addresses; on a network without IPv6 a cold IPv4
// connect can take longer, and then every attempt is dropped (AggregateError ETIMEDOUT) though the host is up.
setDefaultAutoSelectFamilyAttemptTimeout(2_000);

const dist = fileURLToPath(new URL("../dist/", import.meta.url));

const locs = (xml: string) =>
  [...xml.matchAll(/<loc>([^<]*)<\/loc>/g)].map((m) => m[1] ?? "").filter(Boolean);

/** The built file for a sitemap URL (build.format "file", trailingSlash "never"). */
function builtFile(url: string): string {
  const path = new URL(url).pathname;
  return join(dist, path === "/" ? "index.html" : `${path.slice(1)}.html`);
}

/** The page's HTML, or undefined if the host doesn't serve it; a network error gets one retry. */
async function fetchText(url: string, retries = 1): Promise<string | undefined> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "manual" });
    return res.ok ? await res.text() : undefined;
  } catch (err) {
    if (retries === 0) throw err;
    console.warn(`indexnow: retrying ${url}:`, err instanceof Error ? err.message : err);
    return fetchText(url, retries - 1);
  }
}

/** Sitemap pages whose built HTML differs from what the host serves now, and live pages the build no longer has. */
export async function changedUrls(): Promise<string[]> {
  const built = locs(readFileSync(join(dist, "sitemap-0.xml"), "utf8"));
  const live = locs((await fetchText(`${siteUrl()}/sitemap-0.xml`)) ?? "");
  const changed = await Promise.all(
    built.map(async (url) =>
      (await fetchText(url)) === readFileSync(builtFile(url), "utf8") ? undefined : url,
    ),
  );
  const removed = live.filter((url) => !built.includes(url));
  return [...changed.filter((u): u is string => u !== undefined), ...removed];
}

/** One bulk request; returns a line for the log. */
export async function submit(urls: string[]): Promise<string> {
  const host = siteHost();
  const own = urls.filter((u) => new URL(u).host === host).slice(0, MAX_URLS);
  if (own.length === 0) return "nothing changed; no submission";
  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({ host, key: KEY, keyLocation: `${siteUrl()}/${KEY}.txt`, urlList: own }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  // 200 received, 202 received with the key check pending; 400/403/422 a request or key problem; 429 too many.
  const retry = res.headers.get("retry-after");
  return `${own.length} URL(s) → HTTP ${res.status}${retry ? ` (retry after ${retry})` : ""}`;
}

async function main(): Promise<void> {
  const [command, file] = process.argv.slice(2);
  if (!file || (command !== "snapshot" && command !== "submit")) {
    console.warn("indexnow: usage: indexnow.ts snapshot|submit <file>");
    return;
  }
  if (command === "snapshot") {
    const urls = await changedUrls();
    writeFileSync(file, JSON.stringify(urls));
    console.log(`indexnow: ${urls.length} changed page(s) to submit after the deploy`);
    return;
  }
  if (!existsSync(file) || readFileSync(file, "utf8").trim() === "") {
    console.warn("indexnow: no snapshot from before the deploy; not submitting");
    return;
  }
  const urls = z.array(z.url()).parse(JSON.parse(readFileSync(file, "utf8")));
  console.log(`indexnow: ${await submit(urls)}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => console.warn("indexnow: skipped (the deploy is unaffected):", err));
}
