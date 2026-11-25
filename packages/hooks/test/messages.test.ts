import type { Clash } from "@lanekeeper/protocol";
import { describe, expect, it } from "vitest";
import { clashMessage, sessionBrief } from "../src/messages.ts";

const clash: Clash = {
  id: "abcdef1234567890",
  rule: "R2",
  severity: "high",
  confidence: 0.95,
  lanes: ["A", "B"],
  symbols: ["ts:src/auth.ts#login"],
  files: ["src/auth.ts", "src/report.ts"],
  summary:
    "login's signature is changing in lane moscow; the new call at src/report.ts:3 in lane berlin uses the old form.",
  detail: "Lane moscow changes ts:src/auth.ts#login: function login(user: string, opts: Opts): boolean.",
  suggestion:
    "Update the call at src/report.ts:3 to the new signature of login, or coordinate with lane moscow before merging.",
  firstSeenAt: "t",
  lastSeenAt: "t",
  state: "open",
  locations: [
    { laneId: "A", file: "src/auth.ts", line: 1 },
    { laneId: "B", file: "src/report.ts", line: 3 },
  ],
};

describe("agent messages", () => {
  it("puts the problem first, then where, then one instruction, without emoji or tables", () => {
    const text = clashMessage(clash, { A: "moscow", B: "berlin" });
    const lines = text.split("\n");
    expect(lines[0]).toBe(`Lanekeeper: ${clash.summary}`);
    expect(text).toContain("Rule: R2 SIGNATURE_BREAK (high, confidence 0.95)");
    expect(text).toContain("moscow: src/auth.ts:1");
    expect(text).toContain("berlin: src/report.ts:3");
    // the detail carries what changed (e.g. the new signature) so the agent can actually fix its call
    expect(text).toContain(
      "Details: Lane moscow changes ts:src/auth.ts#login: function login(user: string, opts: Opts): boolean.",
    );
    expect(lines.at(-1)).toBe(`Do this: ${clash.suggestion}`);
    expect(text).not.toMatch(/\p{Extended_Pictographic}|\|/u);
  });

  it("writes a session brief under 1,500 characters with other lanes, clashes, claims and the three rules", () => {
    const brief = sessionBrief({
      laneId: "B",
      lanes: [
        {
          id: "A",
          label: "moscow",
          agents: [{ kind: "claude-code", intent: "Add remember-me to login" }],
          changedSymbols: 3,
          changedFiles: 2,
        },
        { id: "B", label: "berlin", agents: [], changedSymbols: 0, changedFiles: 0 },
        { id: "C", label: "lima", agents: [], changedSymbols: 0, changedFiles: 0 },
      ],
      clashes: Array.from({ length: 30 }, (_, i) => ({ ...clash, id: `id${i}` })),
      claims: [
        {
          id: "c1",
          laneId: "A",
          target: { type: "path", glob: "src/auth/**" },
          intent: "rework sessions",
          mode: "exclusive",
          createdAt: "t",
          expiresAt: "t",
        },
      ],
    });
    expect(brief.length).toBeLessThanOrEqual(1500);
    expect(brief).toContain("moscow");
    expect(brief).toContain("Add remember-me to login");
    expect(brief).toContain("src/auth/** (exclusive)");
    expect(brief).toMatch(/check before editing shared APIs/i);
    expect(brief).toMatch(/claim before large refactors/i);
    expect(brief).toMatch(/lk status/);
    expect(brief).not.toContain("lima");
  });

  it("says so when the lane has nothing to worry about", () => {
    const brief = sessionBrief({
      laneId: "B",
      lanes: [{ id: "B", label: "berlin", agents: [], changedSymbols: 0, changedFiles: 0 }],
      clashes: [],
      claims: [],
    });
    expect(brief).toMatch(/No other lane is active/);
  });
});

describe("brief budget", () => {
  it("keeps the working rules and the lane's clashes even with many busy lanes and long claims", () => {
    const lanes = Array.from({ length: 12 }, (_, i) => ({
      id: `L${i}`,
      label: `lane-${i}`,
      agents: [{ kind: "claude-code", intent: "x".repeat(200) }],
      changedSymbols: 9,
      changedFiles: 9,
    }));
    const claims = Array.from({ length: 8 }, (_, i) => ({
      id: `c${i}`,
      laneId: `L${i}`,
      target: {
        type: "symbol" as const,
        symbolId: `ts:${"very/long/path/".repeat(10)}f.ts#Some.Long.Name${i}`,
      },
      intent: "y".repeat(300),
      mode: "soft" as const,
      createdAt: "t",
      expiresAt: "t",
    }));
    const brief = sessionBrief({
      laneId: "B",
      lanes: [...lanes, { id: "B", label: "berlin", agents: [], changedSymbols: 0, changedFiles: 0 }],
      clashes: [{ ...clash, lanes: ["L1", "B"] }],
      claims,
    });
    expect(brief.length).toBeLessThanOrEqual(1500);
    expect(brief).toMatch(/Working rules/);
    expect(brief).toMatch(/lk status/);
    expect(brief).toMatch(/HIGH R2/);
  });
});
