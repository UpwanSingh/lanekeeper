// The M11 gate (PLAN.md §33): in Chromium, sign in → create an org → link a repository → the live view updates
// from a simulated daemon (two machines whose lanes clash), then acknowledge the clash from the panel. Every page
// is checked with axe in light and dark. Along the way: PR checks with a blast radius (M15) and the landing queue
// (M16). LK_SCREENSHOTS=1 also saves screenshots for the DESIGN.md §11 review.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { repoIdFromRemote } from "@lanekeeper/protocol/ids";
import { type Browser, chromium, type Page } from "playwright";
import { build, type PreviewServer, preview } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Cloud, startCloud } from "../../cloud/test/harness.ts";

const root = join(import.meta.dirname, "..");
const shotsDir = join(root, "screenshots");
const SHOTS = process.env.LK_SCREENSHOTS === "1";

let cloud: Cloud;
let server: PreviewServer;
let browser: Browser;
let page: Page;
let app: string;
let outDir: string;
const violations: string[] = [];
/** Stands in for Sentry and PostHog: records what the dashboard sends (and answers CORS like they do). */
let collector: Server;
const collected: { path: string; body: string }[] = [];

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

beforeAll(async () => {
  const port = await freePort();
  app = `http://localhost:${port}`;
  // SECRETS_KEY turns on per-org SSO, so its sign-in form and settings section are audited too.
  cloud = await startCloud({ APP_URL: app, SECRETS_KEY: "test-secrets-key-0123456789abcdefghij" });
  // The session cookie is per host: the dashboard and the API must both be "localhost".
  const apiUrl = cloud.url.replace("127.0.0.1", "localhost");
  outDir = mkdtempSync(join(tmpdir(), "lk-dashboard-"));
  process.env.VITE_API_URL = apiUrl;
  collector = createHttpServer((req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "content-type");
    if (req.method === "OPTIONS") return void res.writeHead(204).end();
    let body = "";
    req.on("data", (d: Buffer) => (body += d.toString()));
    req.on("end", () => {
      collected.push({ path: req.url ?? "/", body });
      res.writeHead(200, { "Content-Type": "application/json" }).end("{}");
    });
  });
  await new Promise<void>((r) => collector.listen(0, "127.0.0.1", () => r()));
  const collectorUrl = `http://127.0.0.1:${(collector.address() as { port: number }).port}`;
  process.env.VITE_SENTRY_DSN = `${collectorUrl.replace("://", "://pubkey@")}/9`;
  process.env.VITE_POSTHOG_KEY = "phc_test";
  process.env.VITE_POSTHOG_HOST = collectorUrl;
  // The production bundle (vitest sets NODE_ENV=test, which would give React's development build).
  const nodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  await build({
    root,
    mode: "production",
    logLevel: "error",
    build: { outDir, emptyOutDir: true, sourcemap: false },
  });
  process.env.NODE_ENV = nodeEnv;
  server = await preview({
    root,
    logLevel: "warn",
    build: { outDir },
    preview: { port, strictPort: true, host: "localhost" },
  });
  browser = await chromium.launch({ channel: "chrome" }).catch(() => chromium.launch());
  page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
  page.on("pageerror", (e) => violations.push(`page error: ${e.message}`));
}, 180_000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>((r) => (server ? server.httpServer.close(() => r()) : r()));
  await cloud?.close();
  await new Promise<void>((r) => (collector ? collector.close(() => r()) : r()));
  if (outDir) rmSync(outDir, { recursive: true, force: true });
});

/** axe in both themes; screenshots at the DESIGN.md widths when asked. */
async function audit(name: string) {
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    const result = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"])
      .analyze();
    for (const v of result.violations)
      violations.push(
        `${name} (${scheme}): ${v.id}: ${v.help} [${v.nodes
          .map((n) => n.target.join(" "))
          .slice(0, 3)
          .join(" | ")}]`,
      );
    if (SHOTS) {
      mkdirSync(shotsDir, { recursive: true });
      for (const width of scheme === "light" ? [375, 768, 1280, 1920] : [1280]) {
        await page.setViewportSize({ width, height: 900 });
        const height = await page.evaluate(() => document.documentElement.scrollHeight);
        await page.setViewportSize({ width, height: Math.max(900, height) });
        await page.waitForTimeout(150);
        await page.screenshot({ path: join(shotsDir, `${name}-${scheme}-${width}.png`) });
      }
      await page.setViewportSize({ width: 1280, height: 900 });
    }
  }
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "no-preference" });
}

const t = () => new Date().toISOString();
const lane = (id: string, machineId: string, label: string, agents: unknown[] = []) => ({
  id,
  machineId,
  label,
  branch: label,
  baseRef: "origin/main",
  baseCommit: "b",
  headCommit: "h",
  owner: {},
  agents,
  lastActivityAt: t(),
  status: "active",
});
const changeSet = (laneId: string, parts: object) => ({
  laneId,
  baseCommit: "b",
  computedAt: t(),
  files: [],
  symbolChanges: [],
  referencesAdded: [],
  special: [],
  ...parts,
});

/** A daemon's socket: hello, then whatever the test sends; resolves acks. */
async function machine(token: string, repoId: string) {
  const ws = new WebSocket(`${cloud.url.replace(/^http/, "ws")}/v1/repos/${repoId}/room`, {
    headers: { Authorization: `Bearer ${token}` },
  } as never);
  await new Promise((r, j) => {
    ws.addEventListener("open", r);
    ws.addEventListener("error", j);
  });
  return { ws, send: (m: unknown) => ws.send(JSON.stringify(m)) };
}

describe("dashboard", () => {
  it("signs in, creates an org, links a repo, and shows a simulated daemon's lanes and clash live", async () => {
    await page.goto(`${app}/acme`);
    await page.getByRole("heading", { name: "Sign in to Lanekeeper" }).waitFor();
    await audit("sign-in");
    await page.getByLabel("GitHub login").fill("sam");
    await page.getByRole("button", { name: "Sign in" }).click();

    // No orgs yet: the return path (/acme) isn't an org of theirs, so they're offered to create one.
    await page.getByText("There's no organization called").waitFor();
    await page.goto(`${app}/`);
    await page.getByRole("heading", { name: "Create an organization" }).waitFor();
    await audit("new-org");
    await page.getByLabel("Name", { exact: true }).fill("Acme");
    expect(await page.getByLabel(/Short name/).inputValue()).toBe("acme");
    await page.getByRole("button", { name: "Create organization" }).click();

    await page.getByRole("heading", { name: "Repositories" }).waitFor();
    // A new org is on its Team trial: the banner says how long is left (its last days show the team's numbers).
    await page.getByText(/Team trial: 14 days left/).waitFor();
    await audit("repos-empty");
    // The flow also walks the Enterprise pages (policies, audit log, cost): the org has that plan from here on.
    await cloud.setPlan("acme", "enterprise");
    await page.reload();
    await page.getByRole("heading", { name: "Repositories" }).waitFor();
    expect(await page.getByText(/Team trial/).count()).toBe(0);
    const remote = "git@github.com:acme/app.git";
    await page.getByLabel("Git remote URL").fill(remote);
    await page.getByRole("button", { name: "Link repository" }).click();
    await page.getByRole("heading", { name: "acme/app" }).waitFor();
    await page.getByText("No lanes are syncing to this repository").waitFor();
    await audit("live-empty");
    const repoId = page.url().split("/").at(-1)!;

    // The simulated daemon signs in as the same user (as `lk login` would) with a sync token.
    const cookie = (await page.context().cookies()).map((c) => `${c.name}=${c.value}`).join("; ");
    const me = (await (await fetch(`${cloud.url}/v1/me`, { headers: { Cookie: cookie } })).json()) as {
      csrf: string;
    };
    const tokenRes = await fetch(`${cloud.url}/v1/tokens`, {
      method: "POST",
      headers: { Cookie: cookie, "X-CSRF-Token": me.csrf, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "daemon", scopes: ["sync"] }),
    });
    const { token } = (await tokenRes.json()) as { token: string };
    // The dashboard computed the same key the CLI would send.
    const repos = (await (
      await fetch(`${cloud.url}/v1/orgs/acme/repos`, { headers: { Cookie: cookie } })
    ).json()) as { repos: { repo_key: string }[] };
    expect(repos.repos[0]!.repo_key).toBe(repoIdFromRemote(remote));

    const a = await machine(token, repoId);
    const b = await machine(token, repoId);
    a.send({
      id: "a1",
      type: "hello",
      protocolVersion: 1,
      machineId: "mac-a",
      clientVersion: "0.1.0",
      lanes: [lane("A", "mac-a", "moscow", [{ sessionId: "s1", kind: "claude-code" }])],
    });
    b.send({
      id: "b1",
      type: "hello",
      protocolVersion: 1,
      machineId: "mac-b",
      clientVersion: "0.1.0",
      lanes: [lane("B", "mac-b", "berlin", [{ sessionId: "s2", kind: "cursor" }])],
    });
    await page.locator("svg.map").waitFor();
    await expect.poll(() => page.locator(".lane-label").allTextContents()).toEqual(["berlin", "moscow"]);

    a.send({
      id: "a2",
      type: "claim_create",
      laneId: "A",
      target: { type: "path", glob: "src/auth.ts" },
      intent: "change login",
      mode: "exclusive",
      ttlMinutes: 10,
    });
    a.send({
      id: "a3",
      type: "lane_update",
      lane: lane("A", "mac-a", "moscow", [{ sessionId: "s1", kind: "claude-code" }]),
      changeSet: changeSet("A", {
        files: [{ path: "src/auth.ts", status: "M", hunks: [] }],
        symbolChanges: [
          {
            laneId: "A",
            symbolId: "ts:src/auth.ts#login",
            kind: "function",
            changeType: "signature_changed",
            exported: true,
            before: { signatureHash: "s0", bodyHash: "b0" },
            after: { signatureHash: "s1", bodyHash: "b1" },
            arityBefore: { min: 1, max: 1 },
            arityAfter: { min: 2, max: 2 },
          },
        ],
      }),
    });
    b.send({
      id: "b2",
      type: "lane_update",
      lane: lane("B", "mac-b", "berlin", [{ sessionId: "s2", kind: "cursor" }]),
      changeSet: changeSet("B", {
        files: [{ path: "src/report.ts", status: "A", hunks: [] }],
        referencesAdded: [
          {
            laneId: "B",
            fromSymbolId: null,
            file: "src/report.ts",
            line: 4,
            targetName: "login",
            resolved: "ts:src/auth.ts#login",
            confidence: 0.95,
            usage: "call",
            argCount: 1,
          },
        ],
      }),
    });

    // The connector appears without a reload.
    const connector = page.getByRole("button", { name: /^high clash R2/ });
    await connector.waitFor({ timeout: 5000 });
    await expect.poll(() => page.locator(".claim").count()).toBe(1);
    await audit("live");
    await connector.click();
    const panel = page.getByRole("complementary");
    await panel.getByRole("heading", { name: /login's signature is changing/ }).waitFor();
    await panel.getByRole("button", { name: "Acknowledge" }).click();
    await panel.getByText("Acknowledged, first seen").waitFor();
    await expect.poll(() => page.locator(".connector.acked").count()).toBe(1);
    await audit("live-panel");

    // The other tabs and pages render, with the room still connected.
    await page.getByRole("link", { name: "Merge plan" }).click();
    await page.locator(".plan-list li").first().waitFor();
    expect(await page.locator(".plan-list li strong").allTextContents()).toEqual(["moscow", "berlin"]);
    await audit("plan");
    await page.getByRole("link", { name: "PR checks" }).click();
    await page.getByText("No pull request has been checked yet").waitFor();
    await audit("checks-empty");
    // The Action reports a pull request with its blast radius (M15); the checks show its tier and the panel.
    const ciRes = await fetch(`${cloud.url}/v1/tokens`, {
      method: "POST",
      headers: { Cookie: cookie, "X-CSRF-Token": me.csrf, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "ci", scopes: ["ci"] }),
    });
    const ci = ((await ciRes.json()) as { token: string }).token;
    const triage = {
      subject: { kind: "pr", id: "12" },
      baseCommit: "f4436e1",
      computedAt: new Date().toISOString(),
      tier: "needs_human",
      reasons: [{ code: "breaking_api_change_with_users_elsewhere", symbolId: "ts:src/auth.ts#login" }],
      apiChanges: [
        {
          symbolId: "ts:src/auth.ts#login",
          kind: "function",
          changeType: "signature_changed",
          file: "src/auth.ts",
          usersUpdatedHere: 1,
          usersElsewhere: [{ where: "base", file: "src/profile.ts", line: 9 }],
          usersElsewhereTotal: 1,
        },
      ],
      special: [],
      clashes: { high: 0, warn: 0 },
      policyTags: [],
    };
    const post = (body: unknown) =>
      fetch(`${cloud.url}/v1/repos/${repoId}/ci-report`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ci}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const report = {
      prNumber: 12,
      headSha: "a".repeat(40),
      verdict: "safe",
      report: { summary: "No clashes." },
    };
    // A tier that hides its reasons is refused; the honest one is stored.
    expect((await post({ ...report, triage: { ...triage, tier: "contained" } })).status).toBe(400);
    expect((await post({ ...report, triage })).status).toBe(201);
    await page.reload();
    await page.getByRole("cell", { name: "#12" }).waitFor();
    expect(await page.getByRole("row", { name: /#12/ }).textContent()).toContain("Needs a human");
    expect(await page.getByRole("row", { name: /#12/ }).textContent()).toContain("No clashes");
    await page.getByRole("button", { name: "Show blast radius" }).click();
    const radius = page.getByRole("region", { name: "Blast radius" });
    await radius.getByText("Breaks an API that other code still uses").waitFor();
    await radius.getByRole("cell", { name: /src\/profile\.ts:9/ }).waitFor();
    await audit("checks-triage");

    // The landing queue (M16): add the checked pull request, approve it (its blast radius needs a human), take it out.
    await page.getByRole("link", { name: "Landing" }).click();
    await page.getByText("No pull request is waiting to land").waitFor();
    await audit("landing-empty");
    const prNumber = page.getByLabel("Land a pull request");
    // A pull request the Action hasn't reported on can't join; the API's reason shows next to the form.
    await prNumber.fill("13");
    await page.getByRole("button", { name: "Add to the queue" }).click();
    await page.getByRole("alert").filter({ hasText: "#13" }).waitFor();
    await prNumber.fill("12");
    await page.getByRole("button", { name: "Add to the queue" }).click();
    const row12 = page.locator('tr[data-pr="12"]');
    await row12.getByText("Waits for approval").waitFor();
    expect(await row12.textContent()).toContain("joined from the dashboard");
    await row12.getByRole("button", { name: "Approve" }).click();
    await row12.getByText("Queued").waitFor();
    expect(await row12.textContent()).toContain("approved by @sam");
    await audit("landing");
    page.once("dialog", (d) => void d.accept());
    await row12.getByRole("button", { name: "Take out" }).click();
    await page
      .getByRole("table", { name: "Recently landed and removed" })
      .getByText("Taken out of the queue")
      .waitFor();
    await page.reload();
    await page
      .getByRole("table", { name: "Recently landed and removed" })
      .getByText("Taken out of the queue")
      .waitFor();
    await page.getByRole("link", { name: "History" }).click();
    await page.getByText("mean time to resolve").waitFor();
    await audit("history");
    await page.getByRole("link", { name: "Overview" }).click();
    await page.getByRole("cell", { name: "acme/app", exact: true }).waitFor();
    await expect.poll(() => page.locator("td.num.alarm").count()).toBe(0);
    await audit("overview");
    // A workflow's first OIDC sign-in left a request (ADR 0038): it shows under GitHub Actions to allow once.
    await (await cloud.env()).DB.prepare(
      "INSERT INTO oidc_requests (org_id, repo_id, github_repository_id, github_owner_id, repository, workflow, last_at) SELECT id, ?, '456', '65', 'acme/app', 'Lanekeeper', ? FROM orgs WHERE slug = 'acme'",
    )
      .bind(repoId, new Date().toISOString())
      .run();
    await page.getByRole("link", { name: "Settings" }).click();
    await page.getByRole("heading", { name: "API tokens" }).waitFor();
    await page.getByRole("cell", { name: "daemon" }).waitFor();
    await page.getByRole("table", { name: "Asking to sign in" }).getByText("acme/app").waitFor();
    await audit("settings");
    await page.getByRole("button", { name: "Allow" }).click();
    await page.getByRole("table", { name: "Allowed to sign in" }).getByText("acme/app").waitFor();
    expect(await page.getByRole("table", { name: "Asking to sign in" }).count()).toBe(0);
    // Owners can delete the org (typed confirmation); the account page is one click from the header.
    await page.getByRole("heading", { name: "Delete this organization" }).waitFor();
    await page.locator("a.who").click();
    await page.getByRole("heading", { name: "Your account", exact: true }).waitFor();
    await audit("account");
    await page.getByRole("link", { name: "Back" }).click();
    await page.getByRole("link", { name: "Settings" }).waitFor();

    // Usage and cost: the daemon's uploaded usage, grouped, and a budget set from the page.
    const today = new Date().toISOString().slice(0, 10);
    const uploaded = await fetch(`${cloud.url}/v1/repos/${repoId}/usage`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        machineId: "m-a",
        days: [
          {
            day: today,
            model: "claude-opus-5-5",
            agent: "claude-code",
            inputTokens: 1_200_000,
            outputTokens: 40_000,
            cacheRead: 0,
            cacheWrite: 0,
            costUsd: 21,
          },
          {
            day: today,
            model: "gpt-5",
            agent: "codex",
            inputTokens: 300_000,
            outputTokens: 10_000,
            cacheRead: 0,
            cacheWrite: 0,
            costUsd: 0.5,
          },
        ],
      }),
    });
    expect(uploaded.status).toBe(200);
    await page.getByRole("link", { name: "Usage and cost" }).click();
    await page.getByRole("rowheader", { name: "acme/app" }).waitFor();
    await page.getByRole("button", { name: "Model" }).click();
    await page.getByRole("rowheader", { name: "claude-opus-5-5" }).waitFor();
    await page.getByLabel("Monthly amount (USD)").fill("25");
    await page.getByRole("button", { name: "Set budget" }).click();
    await page.getByText("$21.50 of $25.00").waitFor();
    await audit("usage");

    // Audit log: what this flow did is recorded, the chain verifies, retention shows.
    await page.getByRole("link", { name: "Audit log" }).click();
    await page.getByText(/The log is intact: \d+ events verified/).waitFor();
    await page.getByRole("cell", { name: /Changed a budget/ }).waitFor();
    await page
      .getByRole("cell", { name: /Clash opened/ })
      .first()
      .waitFor();
    await page.getByRole("heading", { name: "Retention" }).waitFor();
    await audit("audit");

    // Policies: start from the example, test it before saving, save it.
    await page.getByRole("link", { name: "Policies" }).click();
    await page.getByRole("button", { name: "Start from an example" }).click();
    await page.getByLabel("File path").fill("infra/secrets/key.pem");
    await page.getByRole("button", { name: "Test", exact: true }).click();
    await page.getByText(/Denied by no-agent-secrets: Agents may not edit secrets/).waitFor();
    await page.getByRole("button", { name: "Save policy" }).click();
    await page.getByText("Saved 2 rules.", { exact: false }).waitFor();
    await audit("policies");

    // Keyboard: "?" lists shortcuts, "g r" goes to repositories.
    await page.keyboard.press("?");
    await page.getByRole("dialog", { name: "Keyboard shortcuts" }).waitFor();
    await page.keyboard.press("Escape");
    await page.keyboard.press("g");
    await page.keyboard.press("r");
    await page.getByRole("heading", { name: "Repositories" }).waitFor();

    // A second org is on Free (one trial per person): its Enterprise pages say what they need, not an error.
    await page.goto(`${app}/new`);
    await page.getByLabel("Name", { exact: true }).fill("Beta");
    await page.getByRole("button", { name: "Create organization" }).click();
    await page.getByRole("heading", { name: "Repositories" }).waitFor();
    expect(await page.getByText(/Team trial/).count()).toBe(0);
    await page.getByRole("link", { name: "Usage and cost" }).click();
    await page.getByText("Team cost needs the Enterprise plan.").waitFor();
    await page.getByRole("link", { name: "Talk to us about Enterprise" }).waitFor();
    await audit("plan-notice");
    // Controls that would change nothing below the plan aren't offered.
    expect(await page.getByRole("button", { name: "Model" }).count()).toBe(0);
    // The audit log says it once, with no exports to refuse.
    await page.getByRole("link", { name: "Audit log" }).click();
    await page.getByText("The audit log needs the Enterprise plan.").waitFor();
    expect(await page.getByText("The audit log needs the Enterprise plan.").count()).toBe(1);
    expect(await page.getByRole("button", { name: /^Export / }).count()).toBe(0);
    // The account page is in the navigation too (narrow screens hide the login in the band).
    await page.getByRole("link", { name: "Your account" }).click();
    await page.getByRole("heading", { name: "Your account", exact: true }).waitFor();

    a.ws.close();
    b.ws.close();
    expect(violations).toEqual([]);
    // With LK_SCREENSHOTS (CI's Linux runner) every audited page is also captured at four widths and two themes.
  }, 240_000);

  it("sends anonymous pageviews without queries or ids, none under Global Privacy Control, and error reports", async () => {
    const pageviews = () =>
      collected
        .filter((r) => r.path === "/i/v0/e/")
        .map(
          (r) =>
            JSON.parse(r.body) as { event: string; distinct_id: string; properties: Record<string, unknown> },
        );
    // The flow above browsed many pages: each was a pageview, no person profile, no ids in the URL. The id is random
    // and lives in memory, so in-app navigation keeps it and only a full page load starts a new one.
    const seen = pageviews();
    expect(seen.length).toBeGreaterThan(5);
    const ids = new Set(seen.map((p) => p.distinct_id));
    expect(ids.size).toBeLessThan(seen.length / 2);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f-]{36}$/);
    for (const p of seen) {
      expect(p.event).toBe("$pageview");
      expect(p.properties.$process_person_profile).toBe(false);
      expect(String(p.properties.$current_url)).not.toMatch(/[?#]|[A-Za-z0-9]{20,}/);
    }
    expect(seen.map((p) => p.properties.$current_url)).toContain(`${app}/acme/repos/:id`);

    // A browser with Global Privacy Control sends no pageviews; an error is still reported (it names no one).
    const quiet = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await quiet.addInitScript(() =>
      Object.defineProperty(navigator, "globalPrivacyControl", { get: () => true }),
    );
    const p2 = await quiet.newPage();
    const before = pageviews().length;
    // (Signed out, so the dashboard shows the sign-in page.)
    await p2.goto(`${app}/acme/usage?from=email`);
    await p2.waitForLoadState("networkidle");
    await p2.evaluate(() => {
      setTimeout(() => {
        throw new Error("dashboard boom");
      });
    });
    await expect.poll(() => collected.filter((r) => r.path.startsWith("/api/9/envelope/")).length).toBe(1);
    expect(pageviews().length).toBe(before);
    const report = collected.find((r) => r.path.startsWith("/api/9/envelope/"))!;
    expect(report.path).toBe("/api/9/envelope/?sentry_version=7&sentry_key=pubkey");
    const event = JSON.parse(report.body.split("\n")[2]!) as {
      tags: Record<string, string>;
      exception: { values: { value: string }[] };
    };
    expect(event.exception.values[0]!.value).toBe("dashboard boom");
    expect(event.tags.source).toBe("window.error");
    expect(event.tags.page).toMatch(/^\/[a-z/]*$/);
    expect(report.body).not.toContain("from=email");
    await quiet.close();
  });

  it("approves a device code from a link only after the user confirms they started lk login", async () => {
    // Anyone can start a device sign-in and send the link; the signed-in victim must not approve it on one click.
    const res = await fetch(`${cloud.url}/v1/auth/device/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clientName: "lanekeeper test" }),
    });
    const start = (await res.json()) as {
      device_code: string;
      user_code: string;
      verification_uri_complete: string;
    };
    await page.goto(start.verification_uri_complete);
    await page.getByRole("heading", { name: "Confirm a device" }).waitFor();
    const code = page.getByLabel("Code from your terminal");
    expect(await code.inputValue()).toBe(start.user_code);
    await page
      .getByRole("note")
      .getByText(/Only approve if you just ran/)
      .waitFor();
    const approve = page.getByRole("button", { name: "Approve device" });
    expect(await approve.isDisabled()).toBe(true);
    await audit("device");
    // Enter in the code field doesn't submit either.
    await code.press("Enter");
    await page.waitForTimeout(300);
    expect(await page.getByRole("heading", { name: "Device signed in" }).count()).toBe(0);

    await page.getByLabel("I just ran lk login myself and this code matches my terminal").check();
    expect(await approve.isEnabled()).toBe(true);
    await approve.click();
    await page.getByRole("heading", { name: "Device signed in" }).waitFor();
    const poll = await fetch(`${cloud.url}/v1/auth/device/poll`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceCode: start.device_code }),
    });
    expect(poll.status).toBe(200);
    expect(((await poll.json()) as { token?: string }).token).toBeTruthy();
    expect(violations).toEqual([]);
  });
});
