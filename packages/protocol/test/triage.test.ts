import { describe, expect, it } from "vitest";
import {
  MAX_TRIAGE_API_CHANGES,
  MAX_TRIAGE_USERS_PER_CHANGE,
  TRIAGE_REASON_TIER,
  type TriageReport,
  TriageReportSchema,
  tierOfReasons,
} from "../src/triage.ts";

const base: TriageReport = {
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

const breaking = {
  symbolId: "ts:src/auth.ts#login",
  kind: "function" as const,
  changeType: "signature_changed" as const,
  file: "src/auth.ts",
  usersUpdatedHere: 0,
  usersElsewhere: [{ where: "lane" as const, laneId: "berlin", file: "src/report.ts", line: 4 }],
  usersElsewhereTotal: 1,
};

describe("tierOfReasons", () => {
  it("is the most cautious tier among the reasons", () => {
    expect(tierOfReasons([{ code: "no_api_change" }])).toBe("contained");
    expect(tierOfReasons([{ code: "no_api_change" }, { code: "special_change_route" }])).toBe("coordinated");
    expect(tierOfReasons([{ code: "api_change_users_updated" }, { code: "high_clash" }])).toBe("needs_human");
  });

  it("maps every reason code to a tier", () => {
    for (const tier of Object.values(TRIAGE_REASON_TIER))
      expect(["contained", "coordinated", "needs_human"]).toContain(tier);
    expect(TRIAGE_REASON_TIER.special_change_migration).toBe("needs_human");
    expect(TRIAGE_REASON_TIER.breaking_api_change_with_users_elsewhere).toBe("needs_human");
  });
});

describe("TriageReportSchema", () => {
  it("accepts a contained report and a needs-a-human report with its evidence", () => {
    expect(TriageReportSchema.parse(base)).toEqual(base);
    const human: TriageReport = {
      ...base,
      tier: "needs_human",
      reasons: [
        { code: "breaking_api_change_with_users_elsewhere", symbolId: breaking.symbolId },
        { code: "high_clash" },
      ],
      apiChanges: [breaking],
      clashes: { high: 1, warn: 0 },
    };
    expect(TriageReportSchema.parse(human).tier).toBe("needs_human");
  });

  it("refuses a tier less cautious than its reasons (never a wrong 'contained')", () => {
    const r = TriageReportSchema.safeParse({ ...base, reasons: [{ code: "special_change_migration" }] });
    expect(r.success).toBe(false);
    expect(TriageReportSchema.safeParse({ ...base, tier: "needs_human" }).success).toBe(false);
  });

  it("never lets a change the engine couldn't fully analyze claim contained", () => {
    expect(TRIAGE_REASON_TIER.analysis_shallow).toBe("coordinated");
    const shallow = { code: "analysis_shallow" as const, detail: "src/config.yaml" };
    expect(
      TriageReportSchema.safeParse({ ...base, reasons: [{ code: "no_api_change" }, shallow] }).success,
    ).toBe(false);
    expect(
      TriageReportSchema.safeParse({
        ...base,
        tier: "coordinated",
        reasons: [{ code: "no_api_change" }, shallow],
      }).success,
    ).toBe(true);
  });

  it("refuses a report that counts high clashes without the high_clash reason", () => {
    expect(TriageReportSchema.safeParse({ ...base, clashes: { high: 2, warn: 0 } }).success).toBe(false);
  });

  it("refuses a report with no reasons, unknown codes or unknown fields", () => {
    expect(TriageReportSchema.safeParse({ ...base, reasons: [] }).success).toBe(false);
    expect(TriageReportSchema.safeParse({ ...base, reasons: [{ code: "looks_fine" }] }).success).toBe(false);
    expect(TriageReportSchema.safeParse({ ...base, verdict: "ship it" }).success).toBe(false);
  });

  it("requires a lane id for users in another lane and a total at least the listed users", () => {
    const noLane = { ...breaking, usersElsewhere: [{ where: "lane", file: "src/report.ts", line: 4 }] };
    const human = {
      ...base,
      tier: "needs_human",
      reasons: [{ code: "high_clash" }],
      clashes: { high: 1, warn: 0 },
    };
    expect(TriageReportSchema.safeParse({ ...human, apiChanges: [noLane] }).success).toBe(false);
    expect(
      TriageReportSchema.safeParse({ ...human, apiChanges: [{ ...breaking, usersElsewhereTotal: 0 }] })
        .success,
    ).toBe(false);
    const onBase = { ...breaking, usersElsewhere: [{ where: "base", file: "src/cli.ts", line: 9 }] };
    expect(TriageReportSchema.safeParse({ ...human, apiChanges: [onBase] }).success).toBe(true);
  });

  it("bounds the lists it carries", () => {
    const many = Array.from({ length: MAX_TRIAGE_API_CHANGES + 1 }, () => breaking);
    const human = {
      ...base,
      tier: "needs_human",
      reasons: [{ code: "high_clash" }],
      clashes: { high: 1, warn: 0 },
    };
    expect(TriageReportSchema.safeParse({ ...human, apiChanges: many }).success).toBe(false);
    const users = Array.from({ length: MAX_TRIAGE_USERS_PER_CHANGE + 1 }, (_, i) => ({
      where: "base" as const,
      file: "a.ts",
      line: i + 1,
    }));
    const wide = { ...breaking, usersElsewhere: users, usersElsewhereTotal: users.length };
    expect(TriageReportSchema.safeParse({ ...human, apiChanges: [wide] }).success).toBe(false);
  });
});
