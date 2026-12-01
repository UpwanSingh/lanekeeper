// The few GitHub REST calls the Action makes, over fetch (contract: docs/decisions/0009-github-action.md).
// Responses are validated with zod; a call the token isn't allowed to make throws GitHubError with the status.
import { z } from "zod";
import { type Pull, PullSchema, toPull } from "./inputs.ts";

/** Supported until 2028-03-10 (docs.github.com/en/rest/about-the-rest-api/api-versions). */
const API_VERSION = "2022-11-28";
/** Comment and check-run text limit is 65,535/65,536 characters; stay clear of it. */
export const MAX_BODY = 60_000;
const ANNOTATIONS_PER_REQUEST = 50;

export class GitHubError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "GitHubError";
    this.status = status;
  }
}

export interface Annotation {
  path: string;
  start_line: number;
  end_line: number;
  annotation_level: "notice" | "warning" | "failure";
  message: string;
  title?: string;
}

export interface CheckRun {
  name: string;
  headSha: string;
  conclusion: "success" | "neutral" | "failure";
  title: string;
  summary: string;
  text?: string;
  annotations: Annotation[];
}

const CommentSchema = z.object({
  id: z.number(),
  body: z.string().nullable().default(""),
  user: z.object({ type: z.string() }).nullable().default(null),
});
export type Comment = { id: number; body: string; byBot: boolean };

const ReviewSchema = z.object({
  user: z.object({ login: z.string() }).nullable().default(null),
  state: z.string(),
  commit_id: z.string().nullable().default(null),
});
export type Review = { login: string; state: string; commitId: string | null };

export class GitHub {
  private readonly api: string;
  private readonly token: string;
  private readonly repo: string;
  private readonly fetch: typeof fetch;

  constructor(opts: { apiUrl: string; token: string; repository: string; fetch?: typeof fetch }) {
    this.api = opts.apiUrl;
    this.token = opts.token;
    this.repo = opts.repository;
    this.fetch = opts.fetch ?? globalThis.fetch;
  }

  private async request(method: string, url: string, body?: unknown): Promise<Response> {
    const res = await this.fetch(url.startsWith("http") ? url : `${this.api}${url}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${this.token}`,
        "X-GitHub-Api-Version": API_VERSION,
        "User-Agent": "lanekeeper-action",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new GitHubError(res.status, `${method} ${url}: ${res.status} ${text.slice(0, 300)}`);
    }
    return res;
  }

  /** Every page of a list endpoint, following `Link: rel="next"`, up to `limit` items. */
  private async list<T>(path: string, item: z.ZodType<T>, limit: number): Promise<T[]> {
    const out: T[] = [];
    let url: string | null = path;
    while (url && out.length < limit) {
      const res = await this.request("GET", url);
      out.push(...z.array(item).parse(await res.json()));
      url = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get("link") ?? "")?.[1] ?? null;
    }
    return out.slice(0, limit);
  }

  /** Open pull requests into `base`, most recently updated first. */
  async openPulls(base: string, limit = 50): Promise<Pull[]> {
    const q = new URLSearchParams({
      state: "open",
      base,
      sort: "updated",
      direction: "desc",
      per_page: "100",
    });
    const pulls = await this.list(`/repos/${this.repo}/pulls?${q}`, PullSchema, limit);
    return pulls.map((p) => toPull(p, this.repo));
  }

  async comments(pr: number): Promise<Comment[]> {
    const list = await this.list(
      `/repos/${this.repo}/issues/${pr}/comments?per_page=100`,
      CommentSchema,
      1000,
    );
    return list.map((c) => ({ id: c.id, body: c.body ?? "", byBot: c.user?.type === "Bot" }));
  }

  /**
   * The report comment: carries `marker` and was written by a bot (github-actions or an app token), so a
   * person pasting the marker into their own comment can't take it over.
   */
  async findComment(pr: number, marker: string): Promise<Comment | null> {
    return (await this.comments(pr)).find((c) => c.byBot && c.body.includes(marker)) ?? null;
  }

  /**
   * Creates the report comment, or edits `existing` (from findComment). Returns what happened; "unchanged"
   * when the existing comment already has this body.
   */
  async writeComment(
    pr: number,
    existing: Comment | null,
    body: string,
  ): Promise<"created" | "updated" | "unchanged"> {
    if (existing?.body === body) return "unchanged";
    if (existing) {
      await this.request("PATCH", `/repos/${this.repo}/issues/comments/${existing.id}`, { body });
      return "updated";
    }
    await this.request("POST", `/repos/${this.repo}/issues/${pr}/comments`, { body });
    return "created";
  }

  /** Whether a pull request was merged (after it left the open list). */
  async merged(pr: number): Promise<boolean> {
    const res = await this.request("GET", `/repos/${this.repo}/pulls/${pr}`);
    return z.object({ merged: z.boolean().default(false) }).parse(await res.json()).merged;
  }

  /** The repository's default branch. */
  async defaultBranch(): Promise<string> {
    const res = await this.request("GET", `/repos/${this.repo}`);
    return z.object({ default_branch: z.string() }).parse(await res.json()).default_branch;
  }

  /** Reviews of a pull request, oldest first. */
  async reviews(pr: number): Promise<Review[]> {
    const list = await this.list(`/repos/${this.repo}/pulls/${pr}/reviews?per_page=100`, ReviewSchema, 1000);
    return list.flatMap((r) =>
      r.user ? [{ login: r.user.login, state: r.state, commitId: r.commit_id }] : [],
    );
  }

  /** Whether `login` can push to the repository (write, maintain or admin): whose approving review counts. */
  async canWrite(login: string): Promise<boolean> {
    const res = await this.request(
      "GET",
      `/repos/${this.repo}/collaborators/${encodeURIComponent(login)}/permission`,
    );
    const { permission } = z.object({ permission: z.string() }).parse(await res.json());
    return permission === "admin" || permission === "write" || permission === "maintain";
  }

  /**
   * Merges a pull request at exactly `sha` (GitHub refuses with 409 when the head moved, 405 when it can't merge, for
   * example a required check or review is missing). GitHub's branch protection still applies.
   */
  async merge(pr: number, sha: string, method: "merge" | "squash" | "rebase"): Promise<void> {
    await this.request("PUT", `/repos/${this.repo}/pulls/${pr}/merge`, { sha, merge_method: method });
  }

  /** Creates a completed check run; annotations beyond the first 50 are appended in further requests. */
  async createCheckRun(run: CheckRun): Promise<void> {
    const batches: Annotation[][] = [];
    for (let i = 0; i < run.annotations.length; i += ANNOTATIONS_PER_REQUEST)
      batches.push(run.annotations.slice(i, i + ANNOTATIONS_PER_REQUEST));
    const output = (annotations: Annotation[]) => ({
      title: run.title,
      summary: run.summary.slice(0, MAX_BODY),
      ...(run.text ? { text: run.text.slice(0, MAX_BODY) } : {}),
      annotations,
    });
    const res = await this.request("POST", `/repos/${this.repo}/check-runs`, {
      name: run.name,
      head_sha: run.headSha,
      status: "completed",
      conclusion: run.conclusion,
      output: output(batches[0] ?? []),
    });
    const { id } = z.object({ id: z.number() }).parse(await res.json());
    for (const batch of batches.slice(1))
      await this.request("PATCH", `/repos/${this.repo}/check-runs/${id}`, { output: output(batch) });
  }
}
