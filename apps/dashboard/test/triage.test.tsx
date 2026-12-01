// The PR checks blast-radius panel (M15): what it says for each tier, and that names from pull requests stay text.
import type { TriageReport } from "@lanekeeper/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CiReport } from "../src/api.ts";
import { VerdictLine } from "../src/ui/marks.tsx";
import { TriagePanel } from "../src/ui/triage.tsx";

const EVIL = "src/<img src=x onerror=alert(1)>.ts";

const human: TriageReport = {
  subject: { kind: "pr", id: "7" },
  baseCommit: "f4436e1",
  computedAt: "2026-12-01T10:00:00.000Z",
  tier: "needs_human",
  reasons: [
    { code: "breaking_api_change_with_users_elsewhere", symbolId: "ts:src/auth.ts#login" },
    { code: "special_change_migration" },
  ],
  apiChanges: [
    {
      symbolId: "ts:src/auth.ts#login",
      kind: "function",
      changeType: "signature_changed",
      file: "src/auth.ts",
      usersUpdatedHere: 2,
      usersElsewhere: [
        { where: "base", file: EVIL, line: 9 },
        { where: "lane", laneId: "pr-8", file: "src/report.ts", line: 4 },
      ],
      usersElsewhereTotal: 9,
    },
  ],
  special: [
    { kind: "migration", file: "db/0042_add.sql", seq: "0042", seqType: "number", tables: ["orders"] },
  ],
  clashes: { high: 0, warn: 0 },
  policyTags: ["auth"],
};

describe("TriagePanel", () => {
  it("shows the tier, why, where the API is still used and the special changes", () => {
    const html = renderToStaticMarkup(<TriagePanel triage={human} />);
    expect(html).toContain("Needs a human");
    expect(html).toContain("Review this one before it lands.");
    expect(html).toContain("Breaks an API that other code still uses");
    expect(html).toContain("<code>ts:src/auth.ts#login</code>");
    expect(html).toContain("Adds or edits a database migration.");
    expect(html).toContain("#8");
    expect(html).toContain("and 7 more");
    expect(html).toContain("<code>db/0042_add.sql</code>");
    expect(html).toContain("auth");
  });

  it("renders a hostile path as text, never markup", () => {
    const html = renderToStaticMarkup(<TriagePanel triage={human} />);
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });

  it("says a contained pull request can land on green CI", () => {
    const contained: TriageReport = {
      ...human,
      tier: "contained",
      reasons: [{ code: "no_api_change" }],
      apiChanges: [],
      special: [],
      policyTags: [],
    };
    const html = renderToStaticMarkup(<TriagePanel triage={contained} />);
    expect(html).toContain("Contained");
    expect(html).toContain("Safe to land on green CI.");
    expect(html).not.toContain("<table");
  });
});

describe("CiReport", () => {
  const row = { pr_number: 7, head_sha: "c".repeat(40), verdict: "safe", created_at: "t", report: {} };

  it("reads a report's triage, and drops a malformed one instead of failing the list", () => {
    expect(CiReport.parse({ ...row, triage: human }).triage?.tier).toBe("needs_human");
    expect(CiReport.parse(row).triage).toBeUndefined();
    expect(CiReport.parse({ ...row, triage: { ...human, tier: "contained" } }).triage).toBeUndefined();
  });
});

describe("VerdictLine with triage", () => {
  it("says no clashes, not safe to merge, when the blast radius isn't contained", () => {
    expect(renderToStaticMarkup(<VerdictLine verdict="safe" tier="needs_human" />)).toContain("No clashes");
    expect(renderToStaticMarkup(<VerdictLine verdict="safe" tier="coordinated" />)).toContain("No clashes");
    expect(renderToStaticMarkup(<VerdictLine verdict="safe" tier="contained" />)).toContain("Safe to merge");
    expect(renderToStaticMarkup(<VerdictLine verdict="safe" />)).toContain("Safe to merge");
    expect(renderToStaticMarkup(<VerdictLine verdict="breaks" tier="contained" />)).toContain(
      "Breaks with another PR",
    );
  });
});
