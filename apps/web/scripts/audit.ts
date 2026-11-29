// DESIGN.md §10–11 checks on the built site (run `pnpm build` first):
// - axe (WCAG 2.2 AA rules) on every page in the light and dark themes;
// - full-page screenshots of every page at 375, 768, 1280 and 1920 px into screenshots/;
// - no request leaves the site (fonts self-hosted, no trackers);
// - every internal link resolves;
// - search metadata (ADR 0020): one h1, a unique title and a description of display length on every indexable
//   page, a canonical that matches the sitemap, structured data that parses, and a `_headers` file whose
//   Content-Security-Policy hashes every inline script the build produced.
// Exits 1 on any axe violation, external request or metadata problem.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import AxeBuilder from "@axe-core/playwright";
import { chromium } from "playwright";
import { inlineScriptHashes } from "./headers.ts";
import { siteHost, siteUrl } from "./site-url.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const PORT = 4329;
const BASE = `http://127.0.0.1:${PORT}`;
const WIDTHS = [375, 768, 1280, 1920];
const shots = process.argv.includes("--no-screenshots") ? [] : WIDTHS;

/** Every page in the sitemap (plus the 404 page), as paths. */
function pages(): string[] {
  const xml = readFileSync(join(root, "dist/sitemap-0.xml"), "utf8");
  const paths = [...xml.matchAll(/<loc>([^<]*)<\/loc>/g)].map((m) => new URL(m[1] ?? "").pathname || "/");
  return [...new Set([...paths, "/404"])];
}

/** Static checks on the built HTML; the browser checks below need a server. */
function metadataProblems(): string[] {
  const dist = join(root, "dist");
  const problems: string[] = [];
  const titles = new Map<string, string>();
  const descriptions = new Map<string, string>();
  const attr = (html: string, re: RegExp) =>
    re.exec(html)?.[1]?.replaceAll("&amp;", "&").replaceAll("&#39;", "'").replaceAll("&quot;", '"');
  for (const path of pages()) {
    const file = join(dist, path === "/" ? "index.html" : `${path.slice(1)}.html`);
    const html = readFileSync(file, "utf8");
    const noindex = /name="robots" content="[^"]*noindex/.test(html);
    const title = attr(html, /<title>([^<]*)<\/title>/) ?? "";
    const description = attr(html, /<meta name="description" content="([^"]*)"/) ?? "";
    const canonical = attr(html, /<link rel="canonical" href="([^"]*)"/);
    const h1s = html.match(/<h1[\s>]/g)?.length ?? 0;
    if (h1s !== 1) problems.push(`${path}: ${h1s} h1 elements`);
    if (!title || title.length > 70)
      problems.push(`${path}: title missing or over 70 characters (${title.length})`);
    if (!noindex) {
      if (titles.has(title)) problems.push(`${path}: same title as ${titles.get(title)}`);
      titles.set(title, path);
      if (description.length < 70 || description.length > 160)
        problems.push(`${path}: description is ${description.length} characters (70–160 shows in full)`);
      if (descriptions.has(description))
        problems.push(`${path}: same description as ${descriptions.get(description)}`);
      descriptions.set(description, path);
      if (canonical !== `${siteUrl()}${path === "/" ? "/" : path}`)
        problems.push(`${path}: canonical ${canonical} doesn't match the sitemap`);
      // A link to one of the project's other hosts is a leftover from before the site moved.
      for (const m of html.matchAll(
        /https:\/\/(?:www\.)?(?:get)?lanekeeper\.(?:dev|in|pages\.dev)(?=[/"'\s<)])/g,
      ))
        if (m[0] !== siteUrl()) problems.push(`${path}: links to ${m[0]}, not this site (${siteUrl()})`);
    }
    // Nobody owns a `lanekeeper` GitHub organization (ADR 0022): whoever registered it would serve the Action,
    // the Homebrew tap or the image a reader is told to run.
    for (const m of html.matchAll(
      /(?:github\.com\/lanekeeper\/|ghcr\.io\/lanekeeper\/|(?<![\w@/-])lanekeeper\/(?:action|tap|homebrew-tap|lanekeeper)(?![\w-]))/g,
    ))
      problems.push(`${path}: names ${m[0]}, in the unowned lanekeeper GitHub namespace`);
    // Nor is lanekeeper.dev bought: until the site moves there, no page may send a reader, a report or a token to it.
    if (!siteHost().endsWith("lanekeeper.dev"))
      for (const m of html.matchAll(/(?<![\w.-])(?:[\w-]+\.)*lanekeeper\.dev(?![\w-])/g))
        problems.push(`${path}: names ${m[0]}, a domain the project doesn't own`);
    for (const m of html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)) {
      try {
        const data = JSON.parse(m[1] ?? "") as { "@context"?: string; "@type"?: string };
        if (data["@context"] !== "https://schema.org" || !data["@type"])
          problems.push(`${path}: structured data without @context/@type`);
      } catch {
        problems.push(`${path}: structured data isn't valid JSON`);
      }
    }
  }
  const headersFile = join(dist, "_headers");
  if (!existsSync(headersFile)) problems.push("dist/_headers is missing (scripts/headers.ts didn't run)");
  else {
    const csp = /Content-Security-Policy: ([^\n]*)/.exec(readFileSync(headersFile, "utf8"))?.[1] ?? "";
    for (const hash of inlineScriptHashes(dist))
      if (!csp.includes(`'sha256-${hash}'`))
        problems.push(`_headers: an inline script's hash ${hash} is not in the CSP`);
    if (!/frame-ancestors 'none'/.test(csp) || /'unsafe-inline'/.test(csp.split("style-src")[0] ?? ""))
      problems.push("_headers: the CSP must forbid framing and inline scripts");
  }
  // RFC 9116: a contact (an https URL or a mailbox), and an Expires in the future (a stale file tells researchers
  // nobody is listening). The contact must be the one the security page links to, so reports can't be sent
  // somewhere the page doesn't name (an address on a domain nobody owns, say).
  const securityTxt = join(dist, ".well-known", "security.txt");
  const sec = existsSync(securityTxt) ? readFileSync(securityTxt, "utf8") : "";
  const expires = Date.parse(/^Expires: (.*)$/m.exec(sec)?.[1] ?? "");
  const contact = /^Contact: ((?:https:\/\/|mailto:)\S+)$/m.exec(sec)?.[1];
  if (!contact || !(expires > Date.now()))
    problems.push("/.well-known/security.txt needs an https or mailto Contact and an Expires in the future");
  else if (!readFileSync(join(dist, "security.html"), "utf8").includes(`href="${contact}"`))
    problems.push(`/.well-known/security.txt: Contact ${contact} isn't the one the security page links to`);
  return problems;
}

async function serve(): Promise<ChildProcess> {
  const child = spawn("pnpm", ["exec", "astro", "preview", "--port", String(PORT), "--host", "127.0.0.1"], {
    cwd: root,
    stdio: ["ignore", "pipe", "inherit"],
  });
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(BASE)).ok) return child;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  child.kill();
  throw new Error("astro preview did not start");
}

const metadata = metadataProblems();
if (metadata.length) {
  console.error(metadata.join("\n"));
  console.error(`\n${metadata.length} metadata problem(s)`);
  process.exit(1);
}
const server = await serve();
// The installed Chrome when there is one (CI images and dev machines have it); Playwright's own build otherwise.
const browser = await chromium.launch({ channel: "chrome" }).catch(() => chromium.launch());
const failures: string[] = [];
const checked = new Map<string, number>();
try {
  mkdirSync(join(root, "screenshots"), { recursive: true });
  for (const path of pages()) {
    const name = path === "/" ? "home" : path.slice(1).replaceAll("/", "-");
    for (const theme of ["light", "dark"] as const) {
      const context = await browser.newContext({
        viewport: { width: 1280, height: 900 },
        reducedMotion: "reduce",
      });
      await context.addInitScript((t) => localStorage.setItem("theme", t), theme);
      const page = await context.newPage();
      page.on("request", (req) => {
        if (!req.url().startsWith(BASE) && !req.url().startsWith("data:"))
          failures.push(`${path}: external request ${req.url()}`);
      });
      await page.goto(`${BASE}${path}`, { waitUntil: "networkidle" });
      if (theme === "light") {
        // Every internal link on the page must resolve.
        const hrefs = await page.$$eval("a[href^='/']", (as) => as.map((a) => a.getAttribute("href") ?? ""));
        for (const href of new Set(hrefs)) {
          const target = href.split("#")[0] ?? "";
          if (!checked.has(target)) checked.set(target, (await fetch(`${BASE}${target}`)).status);
          if (checked.get(target) !== 200)
            failures.push(`${path}: broken link ${href} (${checked.get(target)})`);
        }
      }
      const result = await new AxeBuilder({ page })
        .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"])
        .analyze();
      for (const v of result.violations)
        failures.push(
          `${path} (${theme}): ${v.id}: ${v.help} [${v.nodes
            .map((n) => n.target.join(" "))
            .slice(0, 3)
            .join(" | ")}]`,
        );
      if (theme === "light")
        for (const width of shots) {
          // A viewport as tall as the page: Chrome's stitched full-page capture repeats content.
          await page.setViewportSize({ width, height: 900 });
          const height = await page.evaluate(() => document.documentElement.scrollHeight);
          await page.setViewportSize({ width, height });
          await page.screenshot({ path: join(root, "screenshots", `${name}-${width}.png`) });
        }
      await context.close();
    }
  }
} finally {
  await browser.close();
  server.kill();
  // `astro preview` keeps a background server running; stop it explicitly.
  spawn("pnpm", ["exec", "astro", "preview", "stop"], { cwd: root, stdio: "ignore" });
}
if (failures.length) {
  console.error(failures.join("\n"));
  console.error(`\n${failures.length} problem(s)`);
  process.exit(1);
}
console.log(
  `audit passed: ${pages().length} pages, metadata and headers ok, light and dark, axe clean, ${checked.size} internal links ok${shots.length ? `, screenshots at ${shots.join("/")} px` : ""}`,
);
