import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { teamSyncMode } from "../src/team.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("teamSyncMode", () => {
  it("changes when the sync settings or the key change, so a running daemon picks them up", () => {
    const root = mkdtempSync(join(tmpdir(), "lk-team-"));
    dirs.push(root);
    mkdirSync(join(root, ".lanekeeper"));
    writeFileSync(join(root, ".lanekeeper", "config.yml"), "sync:\n  enabled: true\n");
    const plain = teamSyncMode(root);
    expect(teamSyncMode(root)).toBe(plain);
    writeFileSync(join(root, ".lanekeeper", "config.yml"), "sync:\n  enabled: true\n  hashedSymbols: true\n");
    const hashedNoKey = teamSyncMode(root);
    expect(hashedNoKey).not.toBe(plain);
    writeFileSync(join(root, ".lanekeeper", "sync.key"), `${"0f".repeat(32)}\n`);
    const keyed = teamSyncMode(root);
    expect(keyed).not.toBe(hashedNoKey);
    expect(keyed).not.toContain("0f0f"); // the key itself isn't kept in the mode
    writeFileSync(join(root, ".lanekeeper", "sync.key"), `${"1e".repeat(32)}\n`);
    expect(teamSyncMode(root)).not.toBe(keyed);
    // A config that doesn't parse (half-saved) leaves sync as it is.
    writeFileSync(join(root, ".lanekeeper", "config.yml"), "sync:\n  enabled: [\n");
    expect(teamSyncMode(root)).toBeNull();
  });
});
