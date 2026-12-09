// The cloud reporter resolves the linked repository by its remote key and posts the verdict; it never throws.
import { DEFAULT_CONFIG, type RepoSurface } from "@lanekeeper/protocol";
import { repoIdFromRemote } from "@lanekeeper/protocol/ids";
import { afterAll, describe, expect, it } from "vitest";
import { makeRepo } from "../../../e2e/fixtures/make-repo.ts";
import type { Analysis } from "../src/analyze.ts";
import {
  cloudReport,
  oidcToken,
  orgPolicyYaml,
  reportToCloud,
  resolveRepo,
  uploadSurface,
} from "../src/cloud.ts";
import type { Pull } from "../src/inputs.ts";

const pull: Pull = {
  number: 7,
  title: "add report",
  draft: false,
  createdAt: "2026-11-25T00:00:00Z",
  author: "sam",
  headSha: "c".repeat(40),
  headRef: "weekly-report",
  baseRef: "main",
  sameRepo: true,
  labels: [],
};

const analysis: Analysis = {
  clashes: [
    {
      id: "k1",
      rule: "R2",
      severity: "high",
      confidence: 0.9,
      lanes: ["pr-7", "pr-8"],
      symbols: ["ts:src/auth.ts#login"],
      files: ["src/auth.ts"],
      summary: "login's signature changed",
      detail: "d",
      suggestion: "s",
      firstSeenAt: "2026-11-25T00:00:00Z",
      lastSeenAt: "2026-11-25T00:00:00Z",
      state: "open",
    },
  ],
  plan: { order: [], edges: [], cycles: [], notes: [] },
  changeSets: [],
  labels: { "pr-7": "#7", "pr-8": "#8" },
  combined: [{ other: 8, outcome: "failed-together", failure: "boom" }],
};

const remote = "https://github.com/acme/app";
const key = repoIdFromRemote(remote);

/** Records requests and answers from a route table. */
function mockFetch(routes: Record<string, { status?: number; body: unknown }>) {
  const calls: { url: string; method: string; body?: unknown }[] = [];
  const fetchFn: typeof globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    calls.push({
      url: u,
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    const path = u.replace(/^https?:\/\/[^/]+/, "");
    const r = routes[path];
    if (!r) return new Response("not found", { status: 404 });
    return new Response(JSON.stringify(r.body), {
      status: r.status ?? 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as unknown as typeof globalThis.fetch;
  return { fetch: fetchFn, calls };
}

describe("cloudReport", () => {
  it("summarises the verdict and names the pull requests a clash is with, never the code", () => {
    const body = cloudReport(analysis, pull);
    expect(body.summary).toBe("Fails to build or test together with #8.");
    expect(body.clashes).toEqual([
      { rule: "R2", severity: "high", summary: "login's signature changed", with: [8] },
    ]);
    expect(JSON.stringify(body)).not.toContain("function");
  });
});

describe("reportToCloud", () => {
  it("finds the repo by its remote key across the token's orgs and posts the report", async () => {
    const { fetch, calls } = mockFetch({
      "/v1/orgs": { body: { orgs: [{ slug: "other" }, { slug: "acme" }] } },
      "/v1/orgs/other/repos": { body: { repos: [{ id: "r0", repo_key: "deadbeef" }] } },
      "/v1/orgs/acme/repos": { body: { repos: [{ id: "repo-1", repo_key: key }] } },
      "/v1/repos/repo-1/ci-report": { status: 201, body: { ok: true } },
    });
    const lines: string[] = [];
    await reportToCloud({
      apiBase: "https://api.example",
      token: "lk_live_x",
      remote,
      pull,
      analysis,
      fetch,
      write: (l) => lines.push(l),
    });
    const post = calls.find((c) => c.method === "POST");
    expect(post?.url).toBe("https://api.example/v1/repos/repo-1/ci-report");
    expect(post?.body).toMatchObject({ prNumber: 7, headSha: "c".repeat(40), verdict: "breaks" });
    expect(post?.body).not.toHaveProperty("triage");
    expect(lines.some((l) => l.includes("reported #7"))).toBe(true);
  });

  it("says what the server said when it refuses the report (no Team plan), and doesn't fail", async () => {
    const { fetch } = mockFetch({
      "/v1/orgs": { body: { orgs: [{ slug: "acme" }] } },
      "/v1/orgs/acme/repos": { body: { repos: [{ id: "repo-1", repo_key: key }] } },
      "/v1/repos/repo-1/ci-report": {
        status: 403,
        body: {
          error: {
            code: "plan_required",
            message: "CI reports in the dashboard need the Team plan.",
            plan: "team",
          },
        },
      },
    });
    const lines: string[] = [];
    await reportToCloud({
      apiBase: "https://api.example",
      token: "t",
      remote,
      pull,
      analysis,
      fetch,
      write: (l) => lines.push(l),
    });
    expect(lines).toContain(
      "::notice::Lanekeeper cloud: the dashboard report returned 403: CI reports in the dashboard need the Team plan.",
    );
  });

  it("sends the pull request's triage with the report when it has one (PLAN-V3 F1)", async () => {
    const { fetch, calls } = mockFetch({
      "/v1/orgs": { body: { orgs: [{ slug: "acme" }] } },
      "/v1/orgs/acme/repos": { body: { repos: [{ id: "repo-1", repo_key: key }] } },
      "/v1/repos/repo-1/ci-report": { status: 201, body: { ok: true } },
    });
    const triage = {
      subject: { kind: "pr" as const, id: "7" },
      baseCommit: "b".repeat(40),
      computedAt: "2026-02-01T00:00:00.000Z",
      tier: "needs_human" as const,
      reasons: [{ code: "high_clash" as const }],
      apiChanges: [],
      special: [],
      clashes: { high: 1, warn: 0 },
      policyTags: [],
    };
    await reportToCloud({
      apiBase: "https://api.example",
      token: "t",
      remote,
      pull,
      analysis: { ...analysis, triage },
      fetch,
      write: () => {},
    });
    expect(calls.find((c) => c.method === "POST")?.body).toMatchObject({ triage });
  });

  it("notices and gives up when the repository isn't linked, without posting or throwing", async () => {
    const { fetch, calls } = mockFetch({
      "/v1/orgs": { body: { orgs: [{ slug: "acme" }] } },
      "/v1/orgs/acme/repos": { body: { repos: [] } },
    });
    const lines: string[] = [];
    await reportToCloud({
      apiBase: "https://api.example",
      token: "t",
      remote,
      pull,
      analysis,
      fetch,
      write: (l) => lines.push(l),
    });
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    expect(lines.some((l) => l.includes("isn't linked"))).toBe(true);
  });

  it("never throws when the API is unreachable", async () => {
    const fetchFn = (() => Promise.reject(new Error("network down"))) as unknown as typeof globalThis.fetch;
    const lines: string[] = [];
    await reportToCloud({
      apiBase: "https://api.example",
      token: "t",
      remote,
      pull,
      analysis,
      fetch: fetchFn,
      write: (l) => lines.push(l),
    });
    expect(lines.some((l) => l.includes("could not report"))).toBe(true);
  });
});

describe("orgPolicyYaml", () => {
  it("reads the policy of the org the repository is linked in, and is null on any problem", async () => {
    const linked = {
      "/v1/orgs": { body: { orgs: [{ slug: "acme" }] } },
      "/v1/orgs/acme/repos": { body: { repos: [{ id: "repo-1", repo_key: key }] } },
    };
    const lines: string[] = [];
    const base = { apiBase: "https://api.example", token: "t", remote, write: (l: string) => lines.push(l) };
    const ok = mockFetch({ ...linked, "/v1/orgs/acme/policy": { body: { yaml: "rules: []\n" } } });
    expect(await orgPolicyYaml({ ...base, fetch: ok.fetch })).toBe("rules: []\n");
    const none = mockFetch({ ...linked, "/v1/orgs/acme/policy": { body: { yaml: null } } });
    expect(await orgPolicyYaml({ ...base, fetch: none.fetch })).toBeNull();
    const denied = mockFetch({ ...linked, "/v1/orgs/acme/policy": { status: 403, body: {} } });
    expect(await orgPolicyYaml({ ...base, fetch: denied.fetch })).toBeNull();
    expect(lines.some((l) => l.includes("organization policy returned 403"))).toBe(true);
    const down = (() => Promise.reject(new Error("network down"))) as unknown as typeof globalThis.fetch;
    expect(await orgPolicyYaml({ ...base, fetch: down })).toBeNull();
  });
});

describe("uploadSurface (ADR 0037)", () => {
  const repo = makeRepo({
    "package.json": JSON.stringify({
      name: "@acme/app",
      version: "1.0.0",
      dependencies: { "@acme/auth": "^2.0.0" },
    }),
    "src/use.ts": 'import { login } from "@acme/auth";\n\nexport const go = () => login("a");\n',
  });
  afterAll(() => repo.cleanup());
  const commit = repo.git("rev-parse", "HEAD").trim();
  const routes = (put: { status?: number; body: unknown }) => ({
    "/v1/orgs": { body: { orgs: [{ slug: "acme" }] } },
    "/v1/orgs/acme/repos": { body: { repos: [{ id: "r1", repo_key: key }] } },
    "/v1/repos/r1/surface": put,
  });
  const link = (f: typeof fetch, out: string[], hashed = false) => ({
    apiBase: "https://lk.example",
    token: "lk_t",
    remote,
    fetch: f,
    write: (l: string) => out.push(l),
    repoDir: repo.dir,
    commit,
    config: { ...DEFAULT_CONFIG, sync: { ...DEFAULT_CONFIG.sync, hashedSymbols: hashed } },
  });

  it("uploads the default branch's surface at the pushed commit to the linked repository", async () => {
    const m = mockFetch(routes({ body: { ok: true, stored: true } }));
    const out: string[] = [];
    await uploadSurface(link(m.fetch, out));
    const put = m.calls.find((c) => c.method === "PUT")!;
    expect(put.url).toBe("https://lk.example/v1/repos/r1/surface");
    const body = put.body as RepoSurface;
    expect(body).toMatchObject({ baseCommit: commit, hashed: false });
    expect(Date.parse(body.baseCommittedAt)).not.toBeNaN();
    expect(body.consumes).toContainEqual(expect.objectContaining({ package: "@acme/auth", symbol: "login" }));
    expect(out.some((l) => /uploaded the repository's surface/.test(l))).toBe(true);
  });

  it("leaves the upload to machines in hashed mode, since the Action has no team key", async () => {
    const m = mockFetch(routes({ body: {} }));
    const out: string[] = [];
    await uploadSurface(link(m.fetch, out, true));
    expect(m.calls).toEqual([]);
    expect(out.join("\n")).toMatch(/holds no team key/);
  });

  it("turns a refusal into a notice with the server's reason, never a failure", async () => {
    const m = mockFetch(
      routes({
        status: 403,
        body: {
          error: { code: "plan_required", message: "Clashes across repositories need the Team plan." },
        },
      }),
    );
    const out: string[] = [];
    await uploadSurface(link(m.fetch, out));
    expect(out.join("\n")).toMatch(
      /::notice::.*surface upload returned 403: Clashes across repositories need the Team plan\./,
    );
  });
});

describe("resolveRepo", () => {
  it("looks the repository up once per run, whatever needs it, and not across separate fetches", async () => {
    const routes = {
      "/v1/orgs": { body: { orgs: [{ slug: "acme" }] } },
      "/v1/orgs/acme/repos": { body: { repos: [{ id: "r1", repo_key: key }] } },
    };
    const m = mockFetch(routes);
    const link = { apiBase: "https://lk.example", token: "lk_once", remote, write: () => {} };
    expect(await resolveRepo(link, m.fetch)).toEqual({ id: "r1", org: "acme" });
    expect(await resolveRepo(link, m.fetch)).toEqual({ id: "r1", org: "acme" });
    expect(m.calls.filter((c) => c.url.endsWith("/v1/orgs"))).toHaveLength(1);
    // Another caller with its own fetch asks again.
    const other = mockFetch(routes);
    await resolveRepo(link, other.fetch);
    expect(other.calls.filter((c) => c.url.endsWith("/v1/orgs"))).toHaveLength(1);
  });
});

describe("oidcToken (ADR 0038)", () => {
  const ENV = {
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://gh.test/token?api-version=2.0",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "rt",
  };
  const GH_JWT = "eyJhbGciOiJSUzI1NiJ9.e30.c2lnbmF0dXJlc2lnbmF0dXJl";

  it("says what to add when GitHub gave the run no OIDC token, and asks nothing", async () => {
    const lines: string[] = [];
    let called = false;
    const f = (async () => {
      called = true;
      return new Response("{}");
    }) as unknown as typeof fetch;
    expect(
      await oidcToken({
        apiBase: "https://lk.test",
        org: "acme",
        write: (l) => lines.push(l),
        env: {},
        fetch: f,
      }),
    ).toBeNull();
    expect(called).toBe(false);
    expect(lines[0]).toMatch(/permissions: id-token: write/);
  });

  it("asks GitHub for a token meant for lanekeeper and exchanges it for one for the named org", async () => {
    const seen: { url: string; body?: string; auth?: string | null }[] = [];
    const f = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      seen.push({
        url,
        ...(init?.body ? { body: String(init.body) } : {}),
        auth: new Headers(init?.headers).get("authorization"),
      });
      if (url.startsWith("https://gh.test/")) return new Response(JSON.stringify({ value: GH_JWT }));
      return new Response(JSON.stringify({ token: "lk_gha_abc.def", expiresAt: "t", repoId: "r1" }));
    }) as unknown as typeof fetch;
    const token = await oidcToken({
      apiBase: "https://lk.test",
      org: "acme",
      write: () => {},
      env: ENV,
      fetch: f,
    });
    expect(token).toBe("lk_gha_abc.def");
    expect(seen[0]).toMatchObject({
      url: "https://gh.test/token?api-version=2.0&audience=lanekeeper",
      auth: "Bearer rt",
    });
    expect(seen[1]!.url).toBe("https://lk.test/v1/auth/github-oidc");
    expect(JSON.parse(seen[1]!.body!)).toEqual({ org: "acme", token: GH_JWT });
  });

  it("passes on why the server refused (not approved yet), and goes on without the cloud", async () => {
    const lines: string[] = [];
    const f = (async (input: string | URL) =>
      String(input).startsWith("https://gh.test/")
        ? new Response(JSON.stringify({ value: GH_JWT }))
        : new Response(
            JSON.stringify({
              error: { code: "oidc_not_approved", message: "acme/app's GitHub Actions asked to sign in." },
            }),
            { status: 403 },
          )) as unknown as typeof fetch;
    expect(
      await oidcToken({
        apiBase: "https://lk.test",
        org: "acme",
        write: (l) => lines.push(l),
        env: ENV,
        fetch: f,
      }),
    ).toBeNull();
    expect(lines).toContain(
      "::notice::Lanekeeper cloud: signing in with GitHub Actions returned 403: acme/app's GitHub Actions asked to sign in.",
    );
  });
});
