import { LanePlanSchema, type Task } from "@lanekeeper/protocol";
import { describe, expect, it } from "vitest";
import { mentionsIn, type PlanResolver, planLanes } from "../src/plan.ts";

const SYMBOLS: Record<string, string[]> = {
  login: ["ts:src/auth.ts#login"],
  "AuthService.logout": ["ts:src/svc.ts#AuthService.logout"],
  get: ["ts:src/a.ts#get", "ts:src/b.ts#get"],
  report: ["ts:src/report.ts#report"],
  parseConfig: ["ts:src/config.ts#parseConfig", "ts:src/legacy.ts#parseConfig"],
};
const FILES = ["src/auth.ts", "src/report.ts", "README.md", "src/svc.ts"];
const COCHANGES = [
  { path: "src/auth.ts", with: "src/session.ts", times: 5 },
  { path: "src/auth.ts", with: "src/rare.ts", times: 2 },
];

function resolver(): PlanResolver & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async symbols({ names, paths }) {
      calls.push("symbols");
      return {
        baseCommit: "f4436e1",
        byName: Object.fromEntries(names.map((n) => [n, SYMBOLS[n] ?? []])),
        files: paths.filter((p) => FILES.includes(p)),
      };
    },
    async coChanges(paths) {
      calls.push("coChanges");
      return { pairs: COCHANGES.filter((c) => paths.includes(c.path)) };
    },
  };
}

const task = (id: string, text: string): Task => ({ id, title: text.split("\n")[0]!, text });
const now = new Date("2026-12-01T10:00:00.000Z");

describe("mentionsIn", () => {
  it("finds backticked code, paths and code-shaped names, and keeps bare words apart", () => {
    const m = mentionsIn(
      "Change `AuthService.logout()` and src/report.ts so parse_config and login work in README.md",
    );
    expect(m.code).toEqual(["AuthService.logout", "parse_config"]);
    expect(m.paths).toEqual(["src/report.ts", "README.md"]);
    expect(m.words).toContain("login");
    expect(m.words).toContain("Change");
    expect(m.words).not.toContain("and");
  });

  it("finds route paths", () => {
    expect(mentionsIn("Add GET /users/{user_id}/items and DELETE /items/:id, not and/or or page /2").routes).toEqual([
      "/users/{user_id}/items",
      "/items/:id",
    ]);
  });

  it("recognises dotfiles, and names paths the way the repository does", () => {
    expect(
      mentionsIn("Set REDIS_URL in .env and ignore it in .gitignore, see ./docs/setup.md").paths,
    ).toEqual([".env", ".gitignore", "docs/setup.md"]);
  });
});

describe("planLanes", () => {
  it("predicts footprints from mentions, runs tasks that change the same symbol in order, and claims up front", async () => {
    const r = resolver();
    const plan = await planLanes(
      [
        task("login-options", "Add a remember-me option to `login`"),
        task("weekly-report", "Weekly report in src/report.ts that calls login"),
        task("docs", "Fix a typo in README.md"),
        task("faster", "Make everything faster"),
      ],
      r,
      { now },
    );
    expect(LanePlanSchema.safeParse(plan).success).toBe(true);
    expect(plan.baseCommit).toBe("f4436e1");
    expect(plan.usedModel).toBe(false);
    expect(plan.waves).toEqual([["login-options", "docs"], ["weekly-report"], ["faster"]]);
    expect(plan.unknown).toEqual(["faster"]);
    expect(plan.overlaps).toEqual([
      {
        tasks: ["login-options", "weekly-report"],
        targets: [{ type: "symbol", symbolId: "ts:src/auth.ts#login" }],
        severity: "high",
        suggested: false,
      },
    ]);
    const claims = Object.fromEntries(plan.tasks.map((t) => [t.id, t.claims]));
    expect(claims["login-options"]).toEqual([
      { target: { type: "symbol", symbolId: "ts:src/auth.ts#login" }, mode: "exclusive" },
    ]);
    expect(claims.docs).toEqual([{ target: { type: "path", glob: "README.md" }, mode: "soft" }]);
    // One lookup for all tasks, not one per task.
    expect(r.calls.filter((c) => c === "symbols")).toHaveLength(1);
  });

  it("counts a bare word only when it names exactly one symbol, and backticked code when it names a few", async () => {
    const plan = await planLanes(
      [task("a", "get the report"), task("b", "Rename `parseConfig`"), task("c", "`get` it")],
      resolver(),
      { now },
    );
    const targets = (id: string) => plan.tasks.find((t) => t.id === id)!.footprint.map((f) => f.target);
    // "get" names two symbols: as a bare word it counts for nothing; "report" names one.
    expect(targets("a")).toEqual([{ type: "symbol", symbolId: "ts:src/report.ts#report" }]);
    expect(targets("b")).toEqual([
      { type: "symbol", symbolId: "ts:src/config.ts#parseConfig" },
      { type: "symbol", symbolId: "ts:src/legacy.ts#parseConfig" },
    ]);
    expect(targets("c")).toHaveLength(2);
  });

  it("adds files that often change together with a mentioned one, as weaker evidence it doesn't claim", async () => {
    const plan = await planLanes([task("auth", "Harden src/auth.ts")], resolver(), { now });
    const t = plan.tasks[0]!;
    expect(t.footprint).toContainEqual({
      target: { type: "path", glob: "src/session.ts" },
      evidence: [{ kind: "cochange", with: "src/auth.ts", times: 5 }],
    });
    // Twice isn't often enough.
    expect(t.footprint.map((f) => f.target)).not.toContainEqual({ type: "path", glob: "src/rare.ts" });
    expect(t.claims.map((c) => c.target)).toEqual([{ type: "path", glob: "src/auth.ts" }]);
  });

  it("counts co-changed files for overlaps, and a task that names a file is never unknown", async () => {
    const plan = await planLanes(
      [task("auth", "Harden src/auth.ts"), task("session", "Tidy src/session.ts")],
      {
        ...resolver(),
        // src/session.ts exists here too.
        async symbols({ paths }) {
          return { baseCommit: "f4436e1", byName: {}, files: paths };
        },
      },
      { now },
    );
    // auth predicts src/session.ts from co-change; session names it: a shared file, not a shared symbol.
    expect(plan.overlaps).toEqual([
      {
        tasks: ["auth", "session"],
        targets: [{ type: "path", glob: "src/session.ts" }],
        severity: "warn",
        suggested: false,
      },
    ]);
    // A co-change only comes from a file the task names, which is in its footprint too.
    expect(plan.unknown).toEqual([]);
    expect(plan.tasks[0]!.claims.map((c) => c.target)).toEqual([{ type: "path", glob: "src/auth.ts" }]);
  });

  it("treats a symbol and its file as overlapping, but only as the same file, not the same symbol", async () => {
    const plan = await planLanes(
      [task("one", "Change `login`"), task("two", "Tidy src/auth.ts")],
      resolver(),
      { now },
    );
    expect(plan.overlaps).toEqual([expect.objectContaining({ tasks: ["one", "two"], severity: "warn" })]);
    expect(plan.waves).toEqual([["one", "two"]]);
  });

  it("returns a valid plan with every task unknown when nothing resolves, without a co-change lookup", async () => {
    const r = resolver();
    const plan = await planLanes([task("x", "Think about it")], r, { now });
    expect(plan.waves).toEqual([["x"]]);
    expect(plan.unknown).toEqual(["x"]);
    expect(r.calls).toEqual(["symbols"]);
  });

  it("handles the edges: repeats, backticked paths, missing files and names, vague code, ties and capped evidence", async () => {
    const same = ["ts:src/auth.ts#login"];
    const r: PlanResolver = {
      async symbols({ names, paths }) {
        const byName: Record<string, string[]> = {};
        for (const n of names) {
          if (["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "login"].includes(n))
            byName[n] = same;
          if (n === "vague") byName[n] = ["ts:a#vague", "ts:b#vague", "ts:c#vague", "ts:d#vague"];
          // Other names are left out entirely, as an older daemon might.
        }
        return { baseCommit: "f4436e1", byName, files: paths.filter((p) => p !== "src/missing.ts") };
      },
      async coChanges() {
        return {
          pairs: [
            { path: "src/auth.ts", with: "src/token.ts", times: 4 },
            { path: "src/auth.ts", with: "src/b.ts", times: 6 },
            { path: "src/auth.ts", with: "src/a.ts", times: 6 },
          ],
        };
      },
    };
    const plan = await planLanes(
      [
        task("x", "`src/auth.ts` and `login` and login login alpha bravo charlie delta echo foxtrot"),
        task("y", "`vague` `notThere` src/missing.ts nothing"),
      ],
      r,
    );
    const x = plan.tasks[0]!;
    expect(x.footprint.map((f) => f.target)).toEqual([
      { type: "path", glob: "src/auth.ts" },
      { type: "symbol", symbolId: "ts:src/auth.ts#login" },
      { type: "path", glob: "src/a.ts" },
      { type: "path", glob: "src/b.ts" },
      { type: "path", glob: "src/token.ts" },
    ]);
    // Many names for one symbol: its evidence stops at five.
    expect(x.footprint[1]!.evidence).toHaveLength(5);
    // Code naming four symbols is too vague to claim, and a file that doesn't exist isn't predicted.
    expect(plan.unknown).toEqual(["y"]);
    expect(Date.parse(plan.createdAt)).not.toBeNaN();
  });

  it("predicts the files that hold a route, an env var or a dependency it names, as their own targets", async () => {
    const special: Record<string, string[]> = {
      "/health": ["src/app.ts"],
      REDIS_URL: [".env", "src/cache.ts"],
      sqlmodel: ["backend/pyproject.toml"],
      Redis: ["backend/pyproject.toml", "frontend/package.json"],
    };
    const plan = await planLanes(
      [
        task("health", "Add GET /health"),
        task("cache", "Read REDIS_URL for the cache"),
        task("bump", "Raise the sqlmodel floor"),
        task("pin", "Pin sqlmodel, and talk to Redis"),
      ],
      {
        ...resolver(),
        async symbols({ names }) {
          return {
            baseCommit: "f4436e1",
            byName: {},
            files: [],
            special: Object.fromEntries(names.filter((n) => special[n]).map((n) => [n, special[n]!])),
          };
        },
      },
      { now },
    );
    const targets = (id: string) => plan.tasks.find((t) => t.id === id)!.footprint.map((f) => f.target);
    expect(targets("health")).toEqual([{ type: "path", glob: "src/app.ts" }]);
    expect(targets("cache")).toEqual([
      { type: "path", glob: ".env" },
      { type: "path", glob: "src/cache.ts" },
    ]);
    // A bare word naming two files counts for nothing; the dependency's manifest is shared.
    expect(targets("pin")).toEqual([{ type: "path", glob: "backend/pyproject.toml" }]);
    expect(plan.overlaps).toEqual([
      {
        tasks: ["bump", "pin"],
        targets: [{ type: "path", glob: "backend/pyproject.toml" }],
        severity: "warn",
        suggested: false,
      },
    ]);
    expect(plan.tasks.find((t) => t.id === "health")!.claims).toEqual([
      { target: { type: "path", glob: "src/app.ts" }, mode: "soft" },
    ]);
  });
});
