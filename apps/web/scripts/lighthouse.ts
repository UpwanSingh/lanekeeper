// Lighthouse on the built site (DESIGN.md §10: ≥ 95 in every category), mobile and desktop, for the pages
// people land on, plus Lighthouse's Agentic Browsing category (can an AI agent read and use the page; ADR 0023),
// which must pass in full. Run `pnpm build` first. Exits 1 when a score is below the gate.
import { type ChildProcess, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as chromeLauncher from "chrome-launcher";
import lighthouse from "lighthouse";
// Lighthouse ships the category as its own config (no package exports to import it by name).
import agenticConfig from "lighthouse/core/config/agentic-browsing-config.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const PORT = 4331;
const BASE = `http://127.0.0.1:${PORT}`;
const PAGES = ["/", "/docs/quick-start", "/pricing", "/docs/cli", "/blog/agents-breaking-each-others-code"];
const GATE = 0.95;
const CATEGORIES = ["performance", "accessibility", "best-practices", "seo"];

async function serve(): Promise<ChildProcess> {
  const child = spawn("pnpm", ["exec", "astro", "preview", "--port", String(PORT), "--host", "127.0.0.1"], {
    cwd: root,
    stdio: "ignore",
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
const chrome = await chromeLauncher.launch({ chromeFlags: ["--headless=new"] });
const failures: string[] = [];
try {
  for (const formFactor of ["mobile", "desktop"] as const) {
    for (const path of PAGES) {
      const result = await lighthouse(
        `${BASE}${path}`,
        { port: chrome.port, output: "json", logLevel: "error", onlyCategories: CATEGORIES },
        formFactor === "desktop"
          ? {
              extends: "lighthouse:default",
              settings: {
                formFactor: "desktop",
                screenEmulation: {
                  mobile: false,
                  width: 1350,
                  height: 940,
                  deviceScaleFactor: 1,
                  disabled: false,
                },
                throttling: {
                  rttMs: 40,
                  throughputKbps: 10240,
                  cpuSlowdownMultiplier: 1,
                  requestLatencyMs: 0,
                  downloadThroughputKbps: 0,
                  uploadThroughputKbps: 0,
                },
              },
            }
          : undefined,
      );
      if (!result) throw new Error(`no result for ${path}`);
      const scores = CATEGORIES.map((c) => [c, result.lhr.categories[c]?.score ?? 0] as const);
      console.log(
        `${formFactor.padEnd(7)} ${path.padEnd(42)} ${scores.map(([c, s]) => `${c} ${Math.round(s * 100)}`).join("  ")}`,
      );
      for (const [c, s] of scores) {
        if (s >= GATE) continue;
        const audits = Object.values(result.lhr.audits)
          .filter(
            (a) =>
              a.score !== null &&
              a.score < 0.9 &&
              result.lhr.categories[c]?.auditRefs.some((r) => r.id === a.id && r.weight > 0),
          )
          .map((a) => `${a.id} (${a.displayValue ?? a.score})`);
        failures.push(`${formFactor} ${path}: ${c} ${Math.round(s * 100)} — ${audits.join(", ")}`);
      }
    }
  }
  for (const path of PAGES) {
    const result = await lighthouse(
      `${BASE}${path}`,
      { port: chrome.port, output: "json", logLevel: "error", onlyCategories: ["agentic-browsing"] },
      agenticConfig,
    );
    const category = result?.lhr.categories["agentic-browsing"];
    const failed = (category?.auditRefs ?? [])
      .map((r) => result!.lhr.audits[r.id]!)
      .filter((a) => a.score !== null && a.score < 1)
      .map((a) => `${a.id} (${a.displayValue ?? a.score})`);
    console.log(
      `agentic ${path.padEnd(42)} ${category ? `${Math.round((category.score ?? 0) * 100)}` : "missing"}`,
    );
    if (!category || failed.length)
      failures.push(`agentic ${path}: ${failed.join(", ") || "category missing"}`);
  }
} finally {
  await chrome.kill();
  server.kill();
  spawn("pnpm", ["exec", "astro", "preview", "stop"], { cwd: root, stdio: "ignore" });
}
if (failures.length) {
  console.error(`\nBelow ${GATE * 100}:\n${failures.join("\n")}`);
  process.exit(1);
}
console.log(
  `\nLighthouse ≥ ${GATE * 100} in every category on ${PAGES.length} pages, mobile and desktop; Agentic Browsing passes.`,
);
