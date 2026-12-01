// The Landing view (M16): the queue in landing order, recent landings and removals, and the empty state.
import { type LandingQueue, LandingQueueSchema } from "@lanekeeper/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { focusNote, holdUps, LandingList, movePath } from "../src/pages/landing.tsx";

const at = "2026-12-01T10:00:00.000Z";
const sha = (c: string) => c.repeat(40);

const queue: LandingQueue = {
  repoId: "r1",
  baseRef: "main",
  version: 7,
  updatedAt: at,
  entries: [
    {
      pr: 3,
      headSha: sha("a"),
      state: "testing",
      via: "label",
      tier: "coordinated",
      enqueuedAt: at,
      updatedAt: at,
      attempts: 1,
      runUrl: "https://github.com/acme/app/actions/runs/123",
    },
    {
      pr: 7,
      headSha: sha("b"),
      state: "queued",
      via: "auto",
      tier: "contained",
      enqueuedAt: at,
      updatedAt: at,
      attempts: 0,
      after: [3],
    },
    {
      pr: 9,
      headSha: sha("c"),
      state: "waiting_approval",
      via: "label",
      tier: "needs_human",
      enqueuedAt: at,
      updatedAt: at,
      attempts: 0,
    },
    {
      pr: 2,
      headSha: sha("d"),
      state: "landed",
      via: "dashboard",
      tier: "contained",
      enqueuedAt: at,
      updatedAt: at,
      attempts: 1,
      approvedBy: "octocat",
    },
    {
      pr: 5,
      headSha: sha("e"),
      state: "removed",
      via: "label",
      tier: "coordinated",
      enqueuedAt: at,
      updatedAt: at,
      attempts: 2,
      removedBecause: "failed_together",
      failure: { step: "build", exitCode: 1, with: [3] },
    },
  ],
};

describe("LandingList", () => {
  it("lists the live entries in landing order with their state, tier and how they joined", () => {
    const html = renderToStaticMarkup(<LandingList queue={queue} />);
    const order = [...html.matchAll(/data-pr="(\d+)"/g)].map((m) => m[1]);
    expect(order.slice(0, 3)).toEqual(["3", "7", "9"]);
    expect(html).toContain("Testing on the base branch");
    expect(html).toContain("Queued");
    expect(html).toContain("Waits for approval");
    expect(html).toContain("Needs a human");
    expect(html).toContain("joined automatically");
    expect(html).toContain("1 combined run");
  });

  it("shows recent landings, who approved, and why a pull request was removed, in Lanekeeper's own words", () => {
    const html = renderToStaticMarkup(<LandingList queue={queue} />);
    expect(html).toContain("Landed");
    expect(html).toContain("approved by @octocat");
    expect(html).toContain("Failed to build or test on the base branch as it is now");
    expect(html).toContain("build failed after #3 landed (exit 1)");
    expect(html).toContain("2 combined runs");
  });

  it("says what a queued pull request waits for and links the running workflow", () => {
    const html = renderToStaticMarkup(<LandingList queue={queue} />);
    expect(html).toContain("waits for #3");
    expect(html).toContain('href="https://github.com/acme/app/actions/runs/123"');
  });

  it("uses a fixture the real schema accepts", () => {
    expect(LandingQueueSchema.safeParse(queue).success).toBe(true);
  });

  it("explains how pull requests join an empty queue", () => {
    const html = renderToStaticMarkup(<LandingList queue={{ ...queue, entries: [] }} />);
    expect(html).toContain("lanekeeper:land");
    expect(html).toContain("mode: land");
    // land: auto isn't built yet (ADR 0032); the page mustn't promise it.
    expect(html).not.toContain("land: auto");
    expect(html).not.toContain("data-pr=");
  });

  it("offers no moves when it only shows the queue", () => {
    const html = renderToStaticMarkup(<LandingList queue={queue} />);
    expect(html).not.toContain("<button");
    expect(html).not.toContain("<form");
  });

  it("lets admins approve a waiting pull request, and anyone take out one that hasn't started merging", () => {
    const move = async () => {};
    const html = renderToStaticMarkup(<LandingList queue={queue} move={move} canApprove />);
    const row = (pr: number) => html.match(new RegExp(`<tr data-pr="${pr}">.*?</tr>`))?.[0] ?? "";
    expect(row(9)).toContain(">Approve</button>");
    expect(row(3)).toContain(">Take out</button>");
    expect(row(7)).toContain(">Take out</button>");
    expect(row(9)).toContain(">Take out</button>");
    expect(row(7)).not.toContain("Approve");
    expect(row(2)).not.toContain("<button");
    expect(row(5)).not.toContain("<button");
    expect(html).toContain("Land a pull request");
  });

  it("hides Approve from members; the API refuses them anyway", () => {
    const html = renderToStaticMarkup(<LandingList queue={queue} move={async () => {}} canApprove={false} />);
    expect(html).not.toContain(">Approve</button>");
    expect(html).toContain(">Take out</button>");
  });

  it("offers the land form on an empty queue too", () => {
    const html = renderToStaticMarkup(
      <LandingList queue={{ ...queue, entries: [] }} move={async () => {}} canApprove />,
    );
    expect(html).toContain("Land a pull request");
  });
});

describe("movePath", () => {
  it("names the pull request, the move and the base branch", () => {
    expect(movePath("r1", 7, "approve", "release/1.x")).toBe("/repos/r1/queue/7/approve?base=release%2F1.x");
  });
});

describe("holdUps", () => {
  const base = { enqueuedAt: at, updatedAt: at, attempts: 0, via: "label" as const };
  const q = (entries: LandingQueue["entries"]): LandingQueue => ({ ...queue, entries });

  it("says what each pull request waits for, in the state it's in, and who holds up the most", () => {
    const lines = holdUps(
      q([
        { ...base, pr: 3, headSha: sha("a"), state: "testing", tier: "coordinated" },
        { ...base, pr: 7, headSha: sha("b"), state: "queued", tier: "contained", after: [3] },
        { ...base, pr: 8, headSha: sha("c"), state: "queued", tier: "contained", after: [3, 12] },
        { ...base, pr: 9, headSha: sha("d"), state: "waiting_approval", tier: "needs_human" },
      ]),
    );
    expect(lines).toEqual([
      "#3 holds up 2 pull requests: #7, #8",
      "#7 waits for #3, which is being tested on the base branch",
      "#8 waits for #3, which is being tested on the base branch, and #12, which isn't in the queue: it lands after #12 merges",
      "#9 waits for an approval: its blast radius needs a human. Anyone with write access can approve its current head on GitHub, or an admin here",
    ]);
  });

  it("has nothing to say when nothing waits", () => {
    expect(holdUps(q([{ ...base, pr: 3, headSha: sha("a"), state: "queued", tier: "contained" }]))).toEqual(
      [],
    );
    expect(holdUps(q([]))).toEqual([]);
  });

  it("shows the hold-ups above the queue, and only for live pull requests", () => {
    const html = renderToStaticMarkup(<LandingList queue={queue} />);
    expect(html).toMatch(/What(&#x27;|')s holding things up/);
    expect(html).toContain("#7 waits for #3, which is being tested on the base branch");
    // #5 was removed: whatever it waited for no longer matters.
    expect(html).not.toContain("#5 waits");
  });
});

describe("focusNote (a link from Slack: ?pr=&action=)", () => {
  it("asks to confirm a move that still applies", () => {
    expect(focusNote(queue, 9, "approve", true)).toEqual({ text: "Approve #9?", move: "approve" });
    expect(focusNote(queue, 7, "remove", false)).toEqual({
      text: "Take #7 out of the landing queue?",
      move: "remove",
    });
  });

  it("explains, without a button, a move that no longer applies or isn't yours to make", () => {
    expect(focusNote(queue, 9, "approve", false)).toEqual({
      text: "Only owners and admins approve here; anyone with write access can approve #9's current head on GitHub.",
    });
    expect(focusNote(queue, 7, "approve", true)).toEqual({
      text: "#7 isn't waiting for an approval: it is queued.",
    });
    expect(focusNote(queue, 2, "remove", true)).toEqual({
      text: "#2 isn't waiting to land any more: it has landed.",
    });
    expect(focusNote(queue, 44, "remove", true)).toEqual({ text: "#44 isn't in the landing queue." });
  });

  it("shows the question above the queue, marks the row, and offers the move only with moves", () => {
    const withMoves = renderToStaticMarkup(
      <LandingList queue={queue} move={async () => {}} canApprove focus={{ pr: 9, action: "approve" }} />,
    );
    expect(withMoves).toContain("Approve #9?");
    expect(withMoves).toContain(">Approve #9</button>");
    expect(withMoves).toMatch(/<tr data-pr="9" class="row-focus"/);
    const readOnly = renderToStaticMarkup(<LandingList queue={queue} focus={{ pr: 9, action: "approve" }} />);
    expect(readOnly).not.toContain(">Approve #9</button>");
  });
});
