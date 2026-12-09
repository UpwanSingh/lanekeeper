// Sends a pull request's verdict to Lanekeeper Team (the dashboard's PR checks page) when a `cloud-token` is set.
// The token is org-scoped; the repository must already be linked (`lk sync on`, or the dashboard). Fails open:
// a reporting problem is a notice, never a failed check. No code leaves the runner — names, paths and the verdict.
import { createChangeContext, repoSurface } from "@lanekeeper/analysis";
import { gitLine } from "@lanekeeper/analysis/git";
import {
  fitSurface,
  type LandingQueue,
  LandingQueueSchema,
  type LanekeeperConfig,
  type RepoConsumers,
  RepoConsumersSchema,
} from "@lanekeeper/protocol";
import { repoIdFromRemote } from "@lanekeeper/protocol/ids";
import { z } from "zod";
import type { Analysis } from "./analyze.ts";
import type { Pull } from "./inputs.ts";
import { verdictOf } from "./report.ts";

const OrgsSchema = z.object({ orgs: z.array(z.object({ slug: z.string() })) });
const ReposSchema = z.object({ repos: z.array(z.object({ id: z.string(), repo_key: z.string() })) });

/** Where the team service is and which repository this run is for. */
export interface CloudLink {
  apiBase: string;
  token: string;
  /** The repository's canonical remote, e.g. `https://github.com/acme/app`. */
  remote: string;
  fetch?: typeof fetch;
  write: (line: string) => void;
}

export interface CloudOptions extends CloudLink {
  pull: Pull;
  analysis: Analysis;
}

/** The report body the dashboard reads (apps/dashboard CiReport): a summary, the clashes, no code. */
export function cloudReport(a: Analysis, pull: Pull): Record<string, unknown> {
  const prOf = (laneId: string) => Number(a.labels[laneId]?.replace("#", "")) || null;
  const clashes = a.clashes.map((c) => ({
    rule: c.rule,
    severity: c.severity,
    summary: c.summary,
    with: c.lanes.map(prOf).filter((n): n is number => n !== null && n !== pull.number),
  }));
  const failures = a.combined.filter((r) => r.outcome === "failed-together");
  const verdict = verdictOf(a);
  const summary =
    verdict === "safe"
      ? "No clashes with the other open pull requests."
      : failures.length
        ? `Fails to build or test together with ${failures.map((r) => `#${r.other}`).join(", ")}.`
        : `${a.clashes.length} ${a.clashes.length === 1 ? "clash" : "clashes"} with other open pull requests.`;
  return { summary, clashes };
}

/** Resolves the linked repository (its id and org) from the token's orgs by matching the remote's key, once per run. */
export function resolveRepo(o: CloudLink, f: typeof fetch): Promise<{ id: string; org: string } | null> {
  // One lookup per run: the policy, the report, the surface and the consumers all need it. Keyed by the fetch in use
  // as well, so separate callers (and tests) with their own fetch never share an answer. An answer of "not linked"
  // (or a refusal) is kept for the run, so its notice appears once; a lookup that throws isn't kept.
  const byLink = resolved.get(f) ?? new Map<string, Promise<{ id: string; org: string } | null>>();
  resolved.set(f, byLink);
  const link = `${o.apiBase}\u0000${o.token}\u0000${o.remote}`;
  let found = byLink.get(link);
  if (!found) {
    found = lookUpRepo(o, f);
    byLink.set(link, found);
    found.catch(() => byLink.delete(link));
  }
  return found;
}

const resolved = new WeakMap<typeof fetch, Map<string, Promise<{ id: string; org: string } | null>>>();

async function lookUpRepo(o: CloudLink, f: typeof fetch): Promise<{ id: string; org: string } | null> {
  const key = repoIdFromRemote(o.remote);
  const call = async <T>(path: string, schema: z.ZodType<T>): Promise<T | null> => {
    const res = await f(`${o.apiBase}/v1${path}`, { headers: { Authorization: `Bearer ${o.token}` } });
    if (!res.ok) {
      o.write(`::notice::Lanekeeper cloud: ${path} returned ${res.status}; not reporting to the dashboard.`);
      return null;
    }
    return schema.parse(await res.json());
  };
  const orgs = await call("/orgs", OrgsSchema);
  if (!orgs) return null;
  for (const org of orgs.orgs) {
    const repos = await call(`/orgs/${encodeURIComponent(org.slug)}/repos`, ReposSchema);
    const match = repos?.repos.find((r) => r.repo_key === key);
    if (match) return { id: match.id, org: org.slug };
  }
  o.write(
    "::notice::Lanekeeper cloud: this repository isn't linked to your org yet; skipping the dashboard report.",
  );
  return null;
}

/**
 * Uploads the repository's surface at `commit` (a push to the default branch) for clashes across repositories (ADR
 * 0037): the packages it builds and its uses of packages from elsewhere, trimmed to the route's limit. In hashed mode
 * the Action has no team key, so it leaves the upload to developers' machines. Never throws; problems are notices.
 */
export async function uploadSurface(
  o: CloudLink & { repoDir: string; commit: string; config: LanekeeperConfig },
): Promise<void> {
  const f = o.fetch ?? fetch;
  try {
    if (o.config.sync.hashedSymbols) {
      o.write(
        "::notice::Lanekeeper cloud: hashed sync is on and the Action holds no team key, so developers' machines upload the repository's surface.",
      );
      return;
    }
    const repoId = (await resolveRepo(o, f))?.id;
    if (!repoId) return;
    const ctx = await createChangeContext(o.repoDir, o.commit, o.config);
    const at = await gitLine(["show", "-s", "--format=%cI", o.commit], { cwd: o.repoDir });
    const r = await repoSurface(ctx);
    const { surface, trimmed } = fitSurface({
      baseCommit: o.commit,
      baseCommittedAt: new Date(at).toISOString(),
      hashed: false,
      produces: r.produces,
      consumes: r.consumes,
    });
    const res = await f(`${o.apiBase}/v1/repos/${repoId}/surface`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${o.token}`, "Content-Type": "application/json" },
      body: JSON.stringify(surface),
    });
    if (!res.ok) {
      o.write(
        `::notice::Lanekeeper cloud: the surface upload returned ${res.status}${await reason(res, o.write)}`,
      );
      return;
    }
    const kept = r.truncated || trimmed ? " (over the upload's limits: the most-used part was sent)" : "";
    o.write(
      `Lanekeeper: uploaded the repository's surface (${surface.produces.length} packages built, ${surface.consumes.length} uses of others)${kept}.`,
    );
  } catch (err) {
    o.write(
      `::warning::Lanekeeper cloud: could not upload the repository's surface: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * A Lanekeeper token for this run from its GitHub OIDC token (ADR 0038): asks GitHub for one meant for `lanekeeper`,
 * then exchanges it for a short-lived token for `org`. Null on any problem, said in a notice: no `id-token: write`
 * (or a fork, which never gets one), a repository not linked yet, or one an admin hasn't approved.
 */
export async function oidcToken(o: {
  apiBase: string;
  org: string;
  write: (line: string) => void;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
}): Promise<string | null> {
  const env = o.env ?? process.env;
  const f = o.fetch ?? fetch;
  const url = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const bearer = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!url || !bearer) {
    o.write(
      "::notice::Lanekeeper cloud: GitHub gave this run no OIDC token, so nothing is sent to the team server. Add `permissions: id-token: write` to the job (pull requests from forks never get one), or set cloud-token.",
    );
    return null;
  }
  try {
    const issued = await f(`${url}${url.includes("?") ? "&" : "?"}audience=lanekeeper`, {
      headers: { Authorization: `Bearer ${bearer}`, Accept: "application/json" },
    });
    if (!issued.ok) {
      o.write(`::notice::Lanekeeper cloud: GitHub didn't issue an OIDC token (${issued.status}).`);
      return null;
    }
    const value = z.object({ value: z.string().min(20) }).parse(await issued.json()).value;
    const res = await f(`${o.apiBase}/v1/auth/github-oidc`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ org: o.org, token: value }),
    });
    if (!res.ok) {
      o.write(
        `::notice::Lanekeeper cloud: signing in with GitHub Actions returned ${res.status}${await reason(res, o.write)}`,
      );
      return null;
    }
    return z.object({ token: z.string().startsWith("lk_gha_") }).parse(await res.json()).token;
  } catch (err) {
    o.write(
      `::warning::Lanekeeper cloud: could not sign in with GitHub Actions: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

/** ": <the server's message>" from an error answer, or "." when it has none. */
async function reason(res: Response, write: (l: string) => void): Promise<string> {
  const why = z.object({ error: z.object({ message: z.string() }) }).safeParse(
    await res.json().catch((err: unknown) => {
      write(
        `::debug::Lanekeeper cloud: the refusal wasn't JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }),
  );
  return why.success ? `: ${why.data.error.message.slice(0, 300)}` : ".";
}

/**
 * The org's other repositories that use packages this one builds (`GET /v1/repos/:id/consumers`, ADR 0037), for R11 on
 * a pull request; null on any problem (a notice says what), so the check goes on without it.
 */
export async function fetchConsumers(o: CloudLink): Promise<RepoConsumers["consumers"] | null> {
  const f = o.fetch ?? fetch;
  try {
    const repoId = (await resolveRepo(o, f))?.id;
    if (!repoId) return null;
    const res = await f(`${o.apiBase}/v1/repos/${repoId}/consumers`, {
      headers: { Authorization: `Bearer ${o.token}` },
    });
    if (!res.ok) {
      o.write(
        `::notice::Lanekeeper cloud: other repositories' imports returned ${res.status}${await reason(res, o.write)}`,
      );
      return null;
    }
    return RepoConsumersSchema.parse(await res.json()).consumers;
  } catch (err) {
    o.write(
      `::warning::Lanekeeper cloud: could not read other repositories' imports: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

/** Reports the verdict to the dashboard; never throws. */
export async function reportToCloud(o: CloudOptions): Promise<void> {
  const f = o.fetch ?? fetch;
  try {
    const repoId = (await resolveRepo(o, f))?.id;
    if (!repoId) return;
    const verdict = verdictOf(o.analysis);
    const res = await f(`${o.apiBase}/v1/repos/${repoId}/ci-report`, {
      method: "POST",
      headers: { Authorization: `Bearer ${o.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        prNumber: o.pull.number,
        headSha: o.pull.headSha,
        verdict,
        report: cloudReport(o.analysis, o.pull),
        // The blast radius (PLAN-V3 F1): names and counts the engine computed, no code.
        ...(o.analysis.triage ? { triage: o.analysis.triage } : {}),
      }),
    });
    if (!res.ok) {
      // The server's own words when it has them ("CI reports in the dashboard need the Team plan.").
      const why = z.object({ error: z.object({ message: z.string() }) }).safeParse(
        await res.json().catch((err: unknown) => {
          o.write(
            `::debug::Lanekeeper cloud: the refusal wasn't JSON: ${err instanceof Error ? err.message : String(err)}`,
          );
          return null;
        }),
      );
      o.write(
        `::notice::Lanekeeper cloud: the dashboard report returned ${res.status}${why.success ? `: ${why.data.error.message.slice(0, 300)}` : "."}`,
      );
      return;
    }
    o.write(`Dashboard: reported #${o.pull.number} (${verdict}).`);
  } catch (err) {
    o.write(
      `::warning::Lanekeeper cloud: could not report to the dashboard: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * The organization's policy YAML for the linked repository's org (null when there is none, or on any problem: the
 * repository's own policy still applies, and the problem is a notice).
 */
export async function orgPolicyYaml(o: CloudLink): Promise<string | null> {
  const f = o.fetch ?? fetch;
  try {
    const repo = await resolveRepo(o, f);
    if (!repo) return null;
    const res = await f(`${o.apiBase}/v1/orgs/${encodeURIComponent(repo.org)}/policy`, {
      headers: { Authorization: `Bearer ${o.token}` },
    });
    if (!res.ok) {
      o.write(
        `::notice::Lanekeeper cloud: the organization policy returned ${res.status}; using the repository's.`,
      );
      return null;
    }
    return z.object({ yaml: z.string().nullable() }).parse(await res.json()).yaml;
  } catch (err) {
    o.write(
      `::warning::Lanekeeper cloud: could not read the organization policy: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

/** What the team service said to a queue read or write. */
export type QueueAnswer =
  | { kind: "ok"; queue: LandingQueue }
  /** Someone wrote first (stale_version) or a move was refused (bad_move); the stored queue comes with it. */
  | { kind: "conflict"; code: string; message: string; queue: LandingQueue }
  /** Not available (no Team plan, not linked, the service down); said in the log. */
  | { kind: "unavailable" };

const ConflictSchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
  queue: LandingQueueSchema,
});

/** Reads (no `write`) or writes the landing queue of `base`; never throws. */
export async function queueCall(
  o: CloudLink,
  repoId: string,
  base: string,
  write?: LandingQueue,
): Promise<QueueAnswer> {
  const f = o.fetch ?? fetch;
  const url = `${o.apiBase}/v1/repos/${encodeURIComponent(repoId)}/queue${write ? "" : `?base=${encodeURIComponent(base)}`}`;
  try {
    const res = await f(url, {
      method: write ? "PUT" : "GET",
      headers: {
        Authorization: `Bearer ${o.token}`,
        ...(write ? { "Content-Type": "application/json" } : {}),
      },
      ...(write ? { body: JSON.stringify(write) } : {}),
    });
    if (res.status === 409) {
      const c = ConflictSchema.parse(await res.json());
      return { kind: "conflict", code: c.error.code, message: c.error.message, queue: c.queue };
    }
    if (!res.ok) {
      const why = await res.text().catch(() => "");
      o.write(`::notice::Lanekeeper cloud: the landing queue returned ${res.status}. ${why.slice(0, 300)}`);
      return { kind: "unavailable" };
    }
    return { kind: "ok", queue: LandingQueueSchema.parse(await res.json()) };
  } catch (err) {
    o.write(
      `::warning::Lanekeeper cloud: could not reach the landing queue: ${err instanceof Error ? err.message : String(err)}`,
    );
    return { kind: "unavailable" };
  }
}
