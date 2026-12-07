// Surfaces across repositories (ADR 0037) through the real Worker and D1: uploads keyed by base commit, the org's
// consumer index (same hashed mode only, never the producer itself), the Team gate, and deletion with the org.
import type { RepoSurface } from "@lanekeeper/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "../src/auth.ts";
import { type Db, d1 } from "../src/db.ts";
import { api, type Cloud, type Session, startCloud } from "./harness.ts";

let cloud: Cloud;
let db: Db;
let owner: Session;
let sync: string;
const repo: Record<string, string> = {};

const base = (n: number) => String(n).padStart(40, "0");
const at = (day: number) => `2026-12-0${day}T10:00:00.000Z`;
const surface = (extra: Partial<RepoSurface>): RepoSurface => ({
  baseCommit: base(1),
  baseCommittedAt: at(1),
  hashed: false,
  produces: [],
  consumes: [],
  ...extra,
});
const use = (pkg: string, symbol: string, paths = ["src/a.ts"]) => ({
  package: pkg,
  entry: ".",
  symbol,
  usage: "call" as const,
  argCounts: { min: 1, max: 1 },
  count: 2,
  paths,
});
const put = (name: string, s: RepoSurface, token = sync) =>
  api(cloud, token, "PUT", `/v1/repos/${repo[name]}/surface`, s);

beforeAll(async () => {
  cloud = await startCloud();
  db = d1((await cloud.env()).DB as unknown as Database);
  owner = await cloud.signIn(9401, "surf-owner");
  expect((await owner.call("POST", "/v1/orgs", { slug: "surf", name: "Surf" })).status).toBe(201); // on the trial
  sync = (
    (await (await owner.call("POST", "/v1/tokens", { name: "s", scopes: ["sync"], org: "surf" })).json()) as {
      token: string;
    }
  ).token;
  for (const [i, name] of ["lib", "web", "billing", "secret"].entries()) {
    const r = (await (
      await api(cloud, sync, "POST", "/v1/orgs/surf/repos", {
        repoKey: `${i}f`.repeat(16),
        displayName: `acme/${name}`,
      })
    ).json()) as { repo: { id: string } };
    repo[name] = r.repo.id;
  }
}, 120_000);
afterAll(() => cloud?.close());

describe("surfaces across repositories", () => {
  it("indexes who builds and who imports each package, and gives a producer its consumers' uses of it", async () => {
    const lib = surface({
      produces: [
        {
          name: "@acme/auth",
          language: "ts",
          symbols: [{ name: "login", kind: "function", entry: ".", arity: { min: 1, max: 1 } }],
        },
      ],
    });
    expect(await (await put("lib", lib)).json()).toEqual({ ok: true, stored: true });
    await put("web", surface({ consumes: [use("@acme/auth", "login"), use("left-pad", "pad")] }));
    await put(
      "billing",
      surface({ consumes: [use("@acme/auth", "login", ["svc/pay.ts", "svc/refund.ts"])] }),
    );
    // A hashed repository never matches a plain one (its names are keyed hashes).
    await put("secret", surface({ hashed: true, consumes: [use("@acme/auth", "login")] }));

    const res = (await (await api(cloud, sync, "GET", `/v1/repos/${repo.lib}/consumers`)).json()) as {
      consumers: {
        displayName: string;
        baseCommittedAt: string;
        uses: { package: string; paths: string[] }[];
      }[];
    };
    const byName = Object.fromEntries(res.consumers.map((c) => [c.displayName, c]));
    expect(Object.keys(byName).sort()).toEqual(["acme/billing", "acme/web"]);
    // Only uses of what the producer builds: web's left-pad stays out.
    expect(byName["acme/web"]!.uses.map((u) => u.package)).toEqual(["@acme/auth"]);
    expect(byName["acme/billing"]!.uses[0]!.paths).toEqual(["svc/pay.ts", "svc/refund.ts"]);
    expect(byName["acme/web"]!.baseCommittedAt).toBe(at(1));
    // A repository that builds nothing others import has no consumers.
    expect(await (await api(cloud, sync, "GET", `/v1/repos/${repo.web}/consumers`)).json()).toEqual({
      consumers: [],
    });
  });

  it("keeps the newest base commit's upload: an older one or the same commit again changes nothing", async () => {
    const consumersOfLib = async () =>
      (
        (await (await api(cloud, sync, "GET", `/v1/repos/${repo.lib}/consumers`)).json()) as {
          consumers: { displayName: string }[];
        }
      ).consumers.map((c) => c.displayName);
    // web moves on (day 3) and stops importing @acme/auth.
    expect(
      await (await put("web", surface({ baseCommit: base(3), baseCommittedAt: at(3), consumes: [] }))).json(),
    ).toEqual({
      ok: true,
      stored: true,
    });
    expect(await consumersOfLib()).toEqual(["acme/billing"]);
    // A machine still on the day-2 base uploads late: ignored. The same commit again: a no-op.
    const late = surface({
      baseCommit: base(2),
      baseCommittedAt: at(2),
      consumes: [use("@acme/auth", "login")],
    });
    expect(await (await put("web", late)).json()).toEqual({ ok: true, stored: false });
    expect(
      await (await put("web", surface({ baseCommit: base(3), baseCommittedAt: at(3), consumes: [] }))).json(),
    ).toEqual({
      ok: true,
      stored: false,
    });
    expect(await consumersOfLib()).toEqual(["acme/billing"]);
  });

  it("refuses an upload over the caps or with a malformed commit", async () => {
    const tooMany = surface({ consumes: Array.from({ length: 20_001 }, (_, i) => use(`p${i}`, "x")) });
    // About 2.5 MB: past the API's usual 1 MiB, inside the surface route's own limit, so zod answers (400, not 413).
    expect(JSON.stringify(tooMany).length).toBeGreaterThan(1024 * 1024);
    expect((await put("billing", tooMany)).status).toBe(400);
    expect((await put("billing", { ...surface({}), baseCommit: "nope" })).status).toBe(400);
  });

  it("is a Team feature: below it uploads are dropped and consumers refused", async () => {
    // The owner's second org starts on Free (one trial per person).
    expect((await owner.call("POST", "/v1/orgs", { slug: "surf-free", name: "Free" })).status).toBe(201);
    const t = (
      (await (
        await owner.call("POST", "/v1/tokens", { name: "f", scopes: ["sync"], org: "surf-free" })
      ).json()) as {
        token: string;
      }
    ).token;
    const r = (await (
      await api(cloud, t, "POST", "/v1/orgs/surf-free/repos", {
        repoKey: "9a".repeat(16),
        displayName: "free/app",
      })
    ).json()) as { repo: { id: string } };
    const res = await api(
      cloud,
      t,
      "PUT",
      `/v1/repos/${r.repo.id}/surface`,
      surface({ consumes: [use("x", "y")] }),
    );
    expect(await res.json()).toEqual({ ok: true, stored: false });
    expect(await db.first("SELECT 1 FROM repo_surfaces WHERE repo_id = ?", r.repo.id)).toBeNull();
    const refused = await api(cloud, t, "GET", `/v1/repos/${r.repo.id}/consumers`);
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: { plan: string } }).error.plan).toBe("team");
  });

  it("goes with the org when it is deleted", async () => {
    const orgId = (await db.first<{ id: string }>("SELECT id FROM orgs WHERE slug = 'surf'"))!.id;
    expect((await owner.call("DELETE", "/v1/orgs/surf", { confirm: "surf" })).status).toBe(200);
    for (const table of ["repo_surfaces", "org_producers", "org_consumers"])
      expect(await db.first(`SELECT 1 FROM ${table} WHERE org_id = ?`, orgId), table).toBeNull();
  });
});
