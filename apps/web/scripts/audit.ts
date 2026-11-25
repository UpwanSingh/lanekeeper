// DESIGN.md §10–11 checks on the built site (run `pnpm build` first):
// - axe (WCAG 2.2 AA rules) on every page in the light and dark themes;
// - full-page screenshots of every page at 375, 768, 1280 and 1920 px into screenshots/;
// - no request leaves the site (fonts self-hosted, no trackers);
// - every internal link resolves.
// Exits 1 on any axe violation or external request.
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import AxeBuilder from "@axe-core/playwright";
import { chromium } from "playwright";

const root = fileURLToPath(new URL("..", import.meta.url));
const PORT = 4329;
const BASE = `http://127.0.0.1:${PORT}`;
const WIDTHS = [375, 768, 1280, 1920];
const shots = process.argv.includes("--no-screenshots") ? [] : WIDTHS;

/** Every page in the sitemap (plus the 404 page), as paths. */
function pages(): string[] {
  const xml = readFileSync(join(root, "dist/sitemap-0.xml"), "utf8");
  const paths = [...xml.matchAll(/<loc>https:\/\/lanekeeper\.dev([^<]*)<\/loc>/g)].map((m) => m[1] || "/");
  return [...new Set([...paths, "/404"])];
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
  `audit passed: ${pages().length} pages, light and dark, axe clean, ${checked.size} internal links ok${shots.length ? `, screenshots at ${shots.join("/")} px` : ""}`,
);
