// A GitHub-like setup for Action tests: a bare "origin" with pull request heads under refs/pull/N/head, a
// workspace cloned from it (what actions/checkout leaves), and a local HTTP server standing in for the REST
// API (pulls, issue comments, check runs). Nothing touches the network.
import { execFileSync } from "node:child_process";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { FixtureRepo } from "./make-repo.ts";

export interface FakePull {
  number: number;
  title: string;
  branch: string;
  draft?: boolean;
  /** Head in another repository (a fork). */
  fork?: boolean;
  labels?: string[];
  /** When it was opened (default: day N of January 2026). */
  createdAt?: string;
}

export interface GitHubFixture {
  repository: string;
  origin: string;
  workspace: string;
  apiUrl: string;
  /** Pull request payload as the REST API (and the event) returns it. */
  pull(n: number): Record<string, unknown>;
  /** Comments by pull request; the Action's own are by github-actions[bot]. */
  comments: Map<number, { id: number; body: string; user: { login: string; type: string } }[]>;
  checkRuns: { id: number; body: Record<string, unknown>; patches: Record<string, unknown>[] }[];
  requests: string[];
  /** Make POST /check-runs answer 403, as for a fork's read-only token. */
  denyChecks: boolean;
  /** Reviews by pull request, oldest first, as GET /pulls/N/reviews lists them. */
  reviews: Map<number, { user: { login: string }; state: string; commit_id: string }[]>;
  /** Repository permission by login (GET /collaborators/:login/permission); unknown logins have "read". */
  permissions: Record<string, string>;
  /** Merges made with PUT /pulls/N/merge; a merged pull request is closed and the origin's main moves. */
  merges: { pr: number; sha: string; method: string }[];
  /** Answer PUT /pulls/N/merge with this status instead of merging. */
  mergeStatus: number | null;
  /** Sets a pull request's labels. */
  label(n: number, labels: string[]): void;
  close(): Promise<void>;
}

const REPO = "acme/app";

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let data = "";
  for await (const chunk of req) data += String(chunk);
  return data ? (JSON.parse(data) as Record<string, unknown>) : {};
}

/**
 * Publishes `repo`'s main branch and each pull request branch to a bare origin, clones the workspace and
 * starts the fake API. `pulls` must name branches that exist in `repo`.
 */
export async function githubFixture(
  repo: FixtureRepo,
  pulls: FakePull[],
  root: string,
): Promise<GitHubFixture> {
  const origin = join(root, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  repo.git("push", "-q", origin, "main:refs/heads/main");
  const heads = new Map<number, string>();
  for (const p of pulls) {
    repo.git("push", "-q", origin, `${p.branch}:refs/heads/${p.branch}`);
    repo.git("push", "-q", origin, `${p.branch}:refs/pull/${p.number}/head`);
    heads.set(p.number, repo.git("rev-parse", p.branch));
  }
  const workspace = join(root, "workspace");
  // actions/checkout makes a shallow clone by default; the Action must deepen it itself.
  execFileSync("git", ["clone", "-q", "--depth", "1", `file://${origin}`, workspace]);

  const payload = (p: FakePull) => ({
    number: p.number,
    title: p.title,
    draft: p.draft ?? false,
    created_at: p.createdAt ?? `2026-01-${String(p.number).padStart(2, "0")}T00:00:00Z`,
    user: { login: `dev${p.number}` },
    head: {
      sha: heads.get(p.number),
      ref: p.branch,
      repo: { full_name: p.fork ? `someone/app` : REPO },
    },
    base: { ref: "main" },
    labels: (p.labels ?? []).map((name) => ({ name })),
  });
  const closed = new Set<number>();

  const state: GitHubFixture = {
    repository: REPO,
    origin,
    workspace,
    apiUrl: "",
    pull: (n) => payload(pulls.find((p) => p.number === n)!),
    comments: new Map(),
    checkRuns: [],
    requests: [],
    denyChecks: false,
    reviews: new Map(),
    permissions: {},
    merges: [],
    mergeStatus: null,
    label: (n, labels) => {
      pulls.find((p) => p.number === n)!.labels = labels;
    },
    close: async () => {},
  };
  let nextId = 100;
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    state.requests.push(`${req.method} ${url.pathname}${url.search}`);
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "Content-Type": "application/json", ...headers });
      res.end(JSON.stringify(body));
    };
    if (req.headers.authorization !== "Bearer test-token") return json(401, { message: "Bad credentials" });
    const base = `/repos/${REPO}`;
    const id = (pattern: string) => {
      const m = new RegExp(`^${base}${pattern}$`).exec(url.pathname);
      return m ? Number(m[1]) : null;
    };
    const commentsOf = id("/issues/(\\d+)/comments");
    const commentId = id("/issues/comments/(\\d+)");
    const checkRunId = id("/check-runs/(\\d+)");
    if (req.method === "GET" && url.pathname === `${base}/pulls`) {
      // Two pages, to exercise Link pagination.
      const all =
        url.searchParams.get("base") === "main"
          ? pulls.filter((p) => !closed.has(p.number)).map(payload)
          : [];
      const page = Number(url.searchParams.get("page") ?? "1");
      const size = Math.ceil(all.length / 2) || 1;
      const link: Record<string, string> =
        page * size < all.length
          ? {
              Link: `<http://${req.headers.host}${base}/pulls?state=open&base=main&page=${page + 1}>; rel="next"`,
            }
          : {};
      return json(200, all.slice((page - 1) * size, page * size), link);
    }
    if (req.method === "GET" && url.pathname === base) return json(200, { default_branch: "main" });
    const reviewsOf = id("/pulls/(\\d+)/reviews");
    if (req.method === "GET" && reviewsOf !== null) return json(200, state.reviews.get(reviewsOf) ?? []);
    const perm = new RegExp(`^${base}/collaborators/([^/]+)/permission$`).exec(url.pathname);
    if (req.method === "GET" && perm)
      return json(200, { permission: state.permissions[decodeURIComponent(perm[1]!)] ?? "read" });
    const pullOf = id("/pulls/(\\d+)");
    if (req.method === "GET" && pullOf !== null) {
      const p = pulls.find((x) => x.number === pullOf);
      if (!p) return json(404, { message: "Not Found" });
      const merged = state.merges.some((m) => m.pr === pullOf);
      return json(200, { ...payload(p), state: closed.has(pullOf) ? "closed" : "open", merged });
    }
    const mergeOf = id("/pulls/(\\d+)/merge");
    if (req.method === "PUT" && mergeOf !== null) {
      const body = await readBody(req);
      if (state.mergeStatus) return json(state.mergeStatus, { message: "Pull Request is not mergeable" });
      const head = heads.get(mergeOf);
      if (body.sha !== head) return json(409, { message: "Head branch was modified." });
      // A real merge on the origin, as GitHub's merge button makes it.
      const git = (...args: string[]) =>
        execFileSync("git", ["-C", origin, ...args], { encoding: "utf8" }).trim();
      const tree = git("merge-tree", "--write-tree", "main", head!);
      const env = {
        ...process.env,
        GIT_AUTHOR_NAME: "gh",
        GIT_AUTHOR_EMAIL: "gh@example.com",
        GIT_COMMITTER_NAME: "gh",
        GIT_COMMITTER_EMAIL: "gh@example.com",
      };
      const commit = execFileSync(
        "git",
        ["-C", origin, "commit-tree", tree, "-p", "main", "-p", head!, "-m", `Merge #${mergeOf}`],
        { encoding: "utf8", env },
      ).trim();
      git("update-ref", "refs/heads/main", commit);
      closed.add(mergeOf);
      state.merges.push({ pr: mergeOf, sha: String(body.sha), method: String(body.merge_method) });
      return json(200, { merged: true, sha: commit, message: "Pull Request successfully merged" });
    }
    if (commentsOf !== null) {
      const list = state.comments.get(commentsOf) ?? [];
      if (req.method === "GET") return json(200, list);
      const body = await readBody(req);
      list.push({
        id: nextId++,
        body: String(body.body),
        user: { login: "github-actions[bot]", type: "Bot" },
      });
      state.comments.set(commentsOf, list);
      return json(201, list.at(-1));
    }
    if (req.method === "PATCH" && commentId !== null) {
      const body = await readBody(req);
      for (const list of state.comments.values())
        for (const c of list) if (c.id === commentId) c.body = String(body.body);
      return json(200, {});
    }
    if (req.method === "POST" && url.pathname === `${base}/check-runs`) {
      if (state.denyChecks) return json(403, { message: "Resource not accessible by integration" });
      const run = { id: nextId++, body: await readBody(req), patches: [] };
      state.checkRuns.push(run);
      return json(201, { id: run.id });
    }
    if (req.method === "PATCH" && checkRunId !== null) {
      state.checkRuns.find((r) => r.id === checkRunId)?.patches.push(await readBody(req));
      return json(200, {});
    }
    return json(404, { message: "Not Found" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  state.apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  state.close = () => new Promise((resolve) => server.close(() => resolve()));
  return state;
}
