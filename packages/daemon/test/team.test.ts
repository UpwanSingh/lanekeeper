import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  apiUrl,
  HOSTED_API_URL,
  NO_SERVER_MESSAGE,
  saveToken,
  shareIntents,
  teamSyncMode,
  trimSlashes,
} from "../src/team.ts";

const dirs: string[] = [];
const savedEnv = { home: process.env.LANEKEEPER_HOME, api: process.env.LANEKEEPER_API_URL };
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const [k, v] of [
    ["LANEKEEPER_HOME", savedEnv.home],
    ["LANEKEEPER_API_URL", savedEnv.api],
  ] as const)
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
});

describe("apiUrl", () => {
  const isolated = () => {
    const home = mkdtempSync(join(tmpdir(), "lk-home-"));
    dirs.push(home);
    process.env.LANEKEEPER_HOME = home;
    delete process.env.LANEKEEPER_API_URL;
  };

  it("uses the hosted service when nothing else is chosen and this machine is signed in nowhere", () => {
    isolated();
    expect(apiUrl()).toBe(HOSTED_API_URL);
    expect(HOSTED_API_URL).toBe("https://api.lanekeeper.dev");
  });

  it("takes --server, then LANEKEEPER_API_URL, then the one server this machine is signed in to", () => {
    isolated();
    saveToken("https://lanekeeper.internal", "t", "sam");
    expect(apiUrl()).toBe("https://lanekeeper.internal");
    process.env.LANEKEEPER_API_URL = "https://env.example/";
    expect(apiUrl()).toBe("https://env.example");
    expect(apiUrl("http://127.0.0.1:8787//")).toBe("http://127.0.0.1:8787");
    // Signed in to two servers, neither is picked for you, and the hosted service isn't either.
    delete process.env.LANEKEEPER_API_URL;
    saveToken("https://other.example", "t", "sam");
    expect(() => apiUrl()).toThrow(NO_SERVER_MESSAGE);
    expect(NO_SERVER_MESSAGE).toMatch(/--server <url>.*LANEKEEPER_API_URL/);
  });

  it("trims slashes in linear time, whatever the input", () => {
    const hostile = `http://a${"/".repeat(200_000)}x`;
    const started = performance.now();
    expect(trimSlashes(hostile)).toBe(hostile);
    expect(trimSlashes(`x${"/".repeat(200_000)}`)).toBe("x");
    expect(performance.now() - started).toBeLessThan(100);
  });
});

describe("shareIntents", () => {
  const link = { apiUrl: "https://lanekeeper.internal", org: "acme", repoId: "r1" };

  it("is the developer's own opt-in in the sync link; the committed config can't turn it on", () => {
    const log: string[] = [];
    expect(shareIntents("/repo-a", true, link, (m) => log.push(m))).toBe(false);
    expect(shareIntents("/repo-a", true, link, (m) => log.push(m))).toBe(false);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatch(/sync\.shareIntents in \.lanekeeper\/config\.yml is ignored/);
    expect(shareIntents("/repo-a", false, { ...link, shareIntents: true }, (m) => log.push(m))).toBe(true);
    expect(shareIntents("/repo-a", true, { ...link, shareIntents: true }, (m) => log.push(m))).toBe(true);
    expect(log).toHaveLength(1);
  });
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
