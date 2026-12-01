// Paths and names in the sticky comment come from pull requests (forks included): they must render as text.
import type { Clash, TriageReport } from "@lanekeeper/protocol";
import { describe, expect, it } from "vitest";
import type { Analysis } from "../src/analyze.ts";
import type { Pull } from "../src/inputs.ts";
import { cell, code, commentBody, stateOf } from "../src/report.ts";

const EVIL = "a`b[x](https://evil)!<img src=x>";

const pull: Pull = {
  number: 7,
  title: "t",
  draft: false,
  createdAt: "2026-11-25T00:00:00Z",
  author: "sam",
  headSha: "c".repeat(40),
  headRef: "b",
  baseRef: "main",
  sameRepo: false,
  labels: [],
};

const clash: Clash = {
  id: "k1",
  rule: "R4",
  severity: "high",
  confidence: 1,
  lanes: ["pr-7", "pr-8"],
  symbols: [],
  files: [EVIL],
  summary: `Lanes #7 and #8 have conflicting edits in ${EVIL}; git cannot merge them.`,
  detail: "d",
  suggestion: `Keep your edit to ${EVIL} small | @octocat`,
  firstSeenAt: "t",
  lastSeenAt: "t",
  state: "open",
  locations: [{ laneId: "pr-7", file: EVIL, line: 3 }],
};

const analysis: Analysis = {
  clashes: [clash],
  plan: { order: [], edges: [], cycles: [], notes: [] },
  changeSets: [],
  labels: { "pr-7": "#7", "pr-8": "#8" },
  combined: [],
};

describe("the sticky comment", () => {
  it("renders a hostile path as text: no link, image, HTML or broken code span", () => {
    const body = commentBody(analysis, pull, 1);
    const row = body.split("\n").find((l) => l.startsWith("| high |"))!;
    expect(row).toBe(
      "| high | **R4 TEXT_OVERLAP**: Lanes #7 and #8 have conflicting edits in a\\`b\\[x\\]\\(https:\\/\\/evil\\)\\!&lt;img src=x&gt;; git cannot merge them. | #8 | ``a`b[x](https://evil)!<img src=x>:3`` |",
    );
    expect(body).toContain(
      "- **R4** (#8): Keep your edit to a\\`b\\[x\\]\\(https:\\/\\/evil\\)\\!&lt;img src=x&gt; small \\| @​octocat",
    );
    // Outside code spans nothing can open a link, an image or a tag.
    const prose = body.replace(/``[^\n]*?``/g, "");
    expect(prose).not.toMatch(/(^|[^\\])\]\(|<img|https:\/\//);
  });
});

describe("code", () => {
  it("fences with more backticks than the text holds, and pads a leading or trailing one", () => {
    expect(code("plain")).toBe("`plain`");
    expect(code("a``b")).toBe("```a``b```");
    expect(code("`x")).toBe("`` `x ``");
    expect(code("a|b", true)).toBe("`a\\|b`");
    expect(code("line\nbreak")).toBe("`line break`");
  });
});

describe("cell", () => {
  it("escapes emphasis, HTML entities and autolinks", () => {
    expect(cell("*a* _b_ ~c~ &amp; www.evil.example")).toBe(
      "\\*a\\* \\_b\\_ \\~c\\~ &amp;amp; www\\.evil.example",
    );
  });
});

describe("the blast-radius section (M15 triage)", () => {
  const safe: Analysis = { ...analysis, clashes: [] };
  const contained: TriageReport = {
    subject: { kind: "pr", id: "7" },
    baseCommit: "f4436e1",
    computedAt: "2026-12-01T10:00:00.000Z",
    tier: "contained",
    reasons: [{ code: "no_api_change" }],
    apiChanges: [],
    special: [],
    clashes: { high: 0, warn: 0 },
    policyTags: [],
  };
  const human: TriageReport = {
    ...contained,
    tier: "needs_human",
    reasons: [
      { code: "breaking_api_change_with_users_elsewhere", symbolId: `ts:${EVIL}#login` },
      { code: "special_change_migration" },
    ],
    apiChanges: [
      {
        symbolId: `ts:${EVIL}#login`,
        kind: "function",
        changeType: "signature_changed",
        file: EVIL,
        usersUpdatedHere: 1,
        usersElsewhere: [
          { where: "base", file: "src/profile.ts", line: 9 },
          { where: "lane", laneId: "pr-8", file: "src/report.ts", line: 4 },
        ],
        usersElsewhereTotal: 7,
      },
    ],
    special: [
      { kind: "migration", file: "db/0042_add.sql", seq: "0042", seqType: "number", tables: ["orders"] },
    ],
  };

  it("says a contained pull request can land on green CI", () => {
    const body = commentBody(safe, pull, 1, { triage: contained });
    expect(body).toContain("**Blast radius: contained**");
    expect(body).toContain("No API that other code uses changes.");
  });

  it("lists why it needs a human, the API's users elsewhere and the special changes, all as text", () => {
    const body = commentBody(safe, pull, 1, { triage: human });
    expect(body).toContain("**Blast radius: needs a human**");
    expect(body).toContain("Breaks an API that other code still uses");
    expect(body).toContain("Adds or edits a database migration.");
    expect(body).toContain("| Symbol | Change | Updated here | Still used in |");
    expect(body).toContain("`src/profile.ts:9` (base)");
    expect(body).toContain("`src/report.ts:4` (#8)");
    expect(body).toContain("and 5 more");
    expect(body).toContain("migration `db/0042_add.sql`");
    const prose = body.replace(/``[^\n]*?``|`[^`\n]*`/g, "");
    expect(prose).not.toMatch(/(^|[^\\])\]\(|<img|https:\/\//);
  });

  it("never says safe to merge above a blast radius that needs a human or a look", () => {
    expect(commentBody(safe, pull, 1, { triage: human })).toContain(
      "⚠️ **Needs review**: no clashes with the 1 other open pull request, but its blast radius needs a human.",
    );
    const coordinated: TriageReport = {
      ...contained,
      tier: "coordinated",
      reasons: [{ code: "special_change_route" }],
    };
    expect(commentBody(safe, pull, 1, { triage: coordinated })).toContain(
      "✅ **No clashes** with the 1 other open pull request into this base; its blast radius is coordinated.",
    );
    expect(commentBody(safe, pull, 1, { triage: contained })).toContain("✅ **Safe to merge**");
    expect(commentBody(safe, pull, 1)).toContain("✅ **Safe to merge**");
  });

  it("leaves the comment and its fingerprint as before when there is no triage", () => {
    const before = commentBody(safe, pull, 1);
    expect(before).not.toContain("Blast radius");
    expect(stateOf(safe, undefined)).toBe(stateOf(safe));
    expect(stateOf(safe, contained)).not.toBe(stateOf(safe));
    expect(stateOf(safe, contained)).not.toBe(stateOf(safe, human));
  });
});
