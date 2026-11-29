// `lk sync` turning settings on in .lanekeeper/config.yml: decided from the parsed file, written with comments kept.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LanekeeperConfigSchema } from "@lanekeeper/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { enableInConfig, hashedInConfig } from "../src/sync-config.ts";

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function repoWith(config: string | null): { root: string; read: () => string } {
  const root = mkdtempSync(join(tmpdir(), "lk-sync-config-"));
  dirs.push(root);
  const file = join(root, ".lanekeeper", "config.yml");
  if (config !== null) {
    mkdirSync(join(root, ".lanekeeper"));
    writeFileSync(file, config);
  }
  return { root, read: () => readFileSync(file, "utf8") };
}

const sync = (text: string) => LanekeeperConfigSchema.parse(parse(text) ?? {}).sync;

describe("enableInConfig", () => {
  it("isn't fooled by a rule override's `enabled: true`", () => {
    const repo = repoWith(
      "mode: warn # team default\nrules:\n  R4:\n    enabled: true\nsync:\n  shareIntents: true\n",
    );
    expect(enableInConfig(repo.root)).toMatch(/Turned on sync.enabled/);
    expect(sync(repo.read())).toMatchObject({ enabled: true });
    expect(repo.read()).toContain("# team default");
  });

  it("adds the setting to a flow-style or empty sync, and to a file without one", () => {
    const flow = repoWith("sync: { hashedSymbols: true }\n");
    expect(enableInConfig(flow.root)).toMatch(/Turned on/);
    expect(sync(flow.read())).toMatchObject({ enabled: true, hashedSymbols: true });
    const empty = repoWith("sync:\n");
    expect(enableInConfig(empty.root)).toMatch(/Turned on/);
    expect(sync(empty.read())).toMatchObject({ enabled: true });
    const none = repoWith("mode: block\n");
    expect(enableInConfig(none.root)).toMatch(/Turned on/);
    expect(sync(none.read())).toMatchObject({ enabled: true });
  });

  it("leaves a file that already decides, or can't be read, to the user", () => {
    const on = repoWith("sync:\n  enabled: true\n");
    expect(enableInConfig(on.root)).toBe("");
    const off = repoWith("sync:\n  enabled: false\n");
    expect(enableInConfig(off.root)).toMatch(/^Set sync.enabled: true/);
    expect(off.read()).toBe("sync:\n  enabled: false\n");
    const broken = repoWith("sync: [unclosed\n");
    expect(enableInConfig(broken.root)).toMatch(/^Set sync.enabled: true/);
    expect(enableInConfig(repoWith(null).root)).toMatch(/run lk init first/);
  });
});

describe("hashedInConfig", () => {
  it("turns hashing on in block or flow style, keeping comments, and says nothing when it's on", () => {
    const block = repoWith("# shared settings\nsync:\n  enabled: true # on for everyone\n");
    expect(hashedInConfig(block.root)).toMatch(/Turned on sync.hashedSymbols/);
    expect(sync(block.read())).toMatchObject({ enabled: true, hashedSymbols: true });
    expect(block.read()).toContain("# on for everyone");
    expect(hashedInConfig(block.root)).toBe("");
    const flow = repoWith("sync: {enabled: true}\n");
    expect(hashedInConfig(flow.root)).toMatch(/Turned on/);
    expect(sync(flow.read())).toMatchObject({ enabled: true, hashedSymbols: true });
    const list = repoWith("sync: [1, 2]\n");
    expect(hashedInConfig(list.root)).toMatch(/^Set sync.hashedSymbols: true/);
    expect(hashedInConfig(repoWith(null).root)).toMatch(/Run lk init first/);
  });
});
