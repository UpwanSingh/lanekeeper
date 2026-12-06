// A pull request's own page (M19, PLAN-V3 F5): its latest check, blast radius and place in the landing queue.
import type { LandingQueue } from "@lanekeeper/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { CiReport } from "../src/api.ts";
import { PrView } from "../src/pages/pr.tsx";

const at = "2026-12-01T10:00:00.000Z";
const report: CiReport = {
  pr_number: 7,
  head_sha: "b".repeat(40),
  verdict: "breaks",
  created_at: at,
  triage: {
    subject: { kind: "pr", id: "7" },
    baseCommit: "f4436e1",
    computedAt: at,
    tier: "needs_human",
    reasons: [{ code: "breaking_api_change_with_users_elsewhere", symbolId: "ts:src/auth.ts#login" }],
    apiChanges: [],
    special: [],
    clashes: { high: 1, warn: 0 },
    policyTags: [],
  },
  report: {
    summary: "#7 breaks #3",
    clashes: [{ rule: "R2", severity: "high", summary: "login's signature is changing <b>here</b>" }],
  },
};
const queue: LandingQueue = {
  repoId: "r1",
  baseRef: "main",
  version: 4,
  updatedAt: at,
  entries: [
    {
      pr: 3,
      headSha: "a".repeat(40),
      state: "testing",
      via: "label",
      tier: "coordinated",
      enqueuedAt: at,
      updatedAt: at,
      attempts: 1,
    },
    {
      pr: 7,
      headSha: "b".repeat(40),
      state: "queued",
      via: "label",
      tier: "contained",
      enqueuedAt: at,
      updatedAt: at,
      attempts: 0,
      after: [3],
    },
  ],
};
const view = (props: Partial<Parameters<typeof PrView>[0]> = {}) =>
  renderToStaticMarkup(<PrView pr={7} report={report} queue={queue} orgSlug="acme" repoId="r1" {...props} />);

describe("PrView", () => {
  it("shows the latest check: verdict, blast radius, clashes and the commit", () => {
    const html = view();
    expect(html).toContain("Pull request #7");
    expect(html).toContain("Needs a human");
    expect(html).toContain("R2");
    // A clash summary comes from analysis of pull requests: text, never markup.
    expect(html).toContain("&lt;b&gt;here&lt;/b&gt;");
    expect(html).toContain("bbbbbbb");
    expect(html).toContain("Breaks an API that other code still uses");
  });

  it("shows its place in the landing queue and what it waits for", () => {
    const html = view();
    expect(html).toContain("2nd in line to land on");
    expect(html).toContain("#7 waits for #3, which is being tested on the base branch");
    expect(html).toContain('href="/acme/repos/r1/landing"');
  });

  it("says so when it isn't in the queue, has no check yet, or the queue isn't available", () => {
    expect(view({ queue: { ...queue, entries: [] } })).toContain("Not in the landing queue");
    expect(view({ report: undefined })).toMatch(/Lanekeeper hasn(&#x27;|')t checked #7 yet/);
    expect(view({ queue: null })).not.toContain("landing queue");
  });
});
