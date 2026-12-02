// The landing queue's Slack messages (M16): who landed and who left, in Lanekeeper's own words, never code or output.
import type { LandingEntry } from "@lanekeeper/protocol";
import { describe, expect, it } from "vitest";
import { approvalMessage, landingMessage, landingNotifies } from "../src/slack.ts";

const at = "2026-12-01T10:00:00.000Z";
const entry = (extra: Partial<LandingEntry>): LandingEntry => ({
  pr: 12,
  headSha: "a".repeat(40),
  state: "landed",
  via: "label",
  tier: "coordinated",
  enqueuedAt: at,
  updatedAt: at,
  attempts: 1,
  ...extra,
});
const repo = { displayName: "acme/<app>" };
const link = "https://app.lanekeeper.dev/acme/repos/r1/landing";
const all = (m: { text: string; blocks: unknown[] }) => `${m.text}\n${JSON.stringify(m.blocks)}`;

describe("landingNotifies", () => {
  it("tells the channel about landings and about removals nobody chose; a person taking one out stays quiet", () => {
    expect(landingNotifies(entry({}))).toBe(true);
    const removed = (removedBecause: LandingEntry["removedBecause"], extra: Partial<LandingEntry> = {}) =>
      landingNotifies(entry({ state: "removed", removedBecause, ...extra }));
    expect(removed("failed_together", { failure: { step: "test", exitCode: 1, with: [] } })).toBe(true);
    expect(removed("conflicts", { failure: { step: "merge", with: [] } })).toBe(true);
    expect(removed("rejected")).toBe(true);
    expect(removed("dequeued")).toBe(false);
    expect(removed("closed")).toBe(false);
    expect(landingNotifies(entry({ state: "queued" }))).toBe(false);
  });
});

describe("landingMessage", () => {
  it("says a pull request landed, on which branch, who approved it, with a link to the queue", () => {
    const m = landingMessage(repo, "main", entry({ approvedBy: "octocat" }), link);
    expect(m.text).toBe("#12 landed on main in acme/<app>");
    const s = all(m);
    expect(s).toContain("*#12* landed on `main` in *acme/&lt;app&gt;*");
    expect(s).toContain("approved by @octocat");
    expect(s).toContain(link);
  });

  it("says why a pull request left the queue and links its workflow run, without any output", () => {
    const m = landingMessage(
      repo,
      "main",
      entry({
        state: "removed",
        removedBecause: "failed_together",
        failure: { step: "build", exitCode: 1, with: [3] },
        runUrl: "https://github.com/acme/app/actions/runs/9",
      }),
      link,
    );
    expect(m.text).toBe(
      "#12 left the landing queue for main in acme/<app>: build failed after #3 landed (exit 1)",
    );
    const s = all(m);
    expect(s).toContain("Failed to build or test on the base branch as it is now");
    expect(s).toContain("https://github.com/acme/app/actions/runs/9");
  });
});

describe("approvalMessage", () => {
  it("says a pull request waits for an approval, who can give it, and links straight to the approve step", () => {
    const m = approvalMessage(
      repo,
      "main",
      entry({ pr: 9, state: "waiting_approval", tier: "needs_human" }),
      link,
    );
    expect(m.text).toBe(
      "#9 waits for an approval to land on main in acme/<app>: its blast radius needs a human",
    );
    const s = all(m);
    expect(s).toContain("*#9* waits for an approval to land on `main` in *acme/&lt;app&gt;*");
    expect(s).toContain("Anyone with write access can approve its current head on GitHub");
    expect(s).toContain(`${link}?pr=9&action=approve`);
    expect(s).toContain('"Approve #9"');
    expect(s).toContain('"Open the landing queue"');
  });
});
