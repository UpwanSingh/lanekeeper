// Windows named pipes are global: the daemon's pipe name must not be guessable by another user of the machine.
// (Computed here for platform "win32" on any OS; the pipe itself is only exercised on Windows.)
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hex16 } from "@lanekeeper/protocol/hash";
import { afterEach, describe, expect, it } from "vitest";
import { daemonPaths, daemonSocket } from "../src/paths.ts";

const dirs: string[] = [];
const savedHome = process.env.LANEKEEPER_HOME;
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  if (savedHome === undefined) delete process.env.LANEKEEPER_HOME;
  else process.env.LANEKEEPER_HOME = savedHome;
});

function temp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

describe("the Windows pipe name", () => {
  it("mixes in a per-user random key, so it can't be derived from the repository path", () => {
    const common = join(temp("lk-repo-"), ".git");
    mkdirSync(common);
    process.env.LANEKEEPER_HOME = temp("lk-alice-");
    const alice = daemonPaths(common, "win32").socket;
    expect(alice).toMatch(/^\\\\\.\\pipe\\lanekeeper-[0-9a-f]{16}$/);
    expect(alice).not.toContain(hex16(realpathSync(common)));
    // Stable for this user, different for another user with their own key.
    expect(daemonPaths(common, "win32").socket).toBe(alice);
    const key = join(process.env.LANEKEEPER_HOME, "pipe.key");
    expect(readFileSync(key, "utf8").trim()).toMatch(/^[0-9a-f]{64}$/);
    if (process.platform !== "win32") expect(statSync(key).mode & 0o077).toBe(0);
    process.env.LANEKEEPER_HOME = temp("lk-mallory-");
    expect(daemonPaths(common, "win32").socket).not.toBe(alice);
  });

  it("ignores the endpoint record in .git, which other users may be able to write", () => {
    const common = join(temp("lk-repo-"), ".git");
    mkdirSync(join(common, "lanekeeper"), { recursive: true });
    process.env.LANEKEEPER_HOME = temp("lk-alice-");
    const paths = daemonPaths(common, "win32");
    writeFileSync(paths.endpointFile, "\\\\.\\pipe\\mallory\n");
    expect(daemonSocket(paths, "win32")).toBe(paths.socket);
    // Elsewhere the record still wins (a long path's socket lives in an environment-chosen directory).
    expect(daemonSocket(paths, "linux")).toBe("\\\\.\\pipe\\mallory");
  });

  it("refuses a damaged key rather than fall back to a guessable name", () => {
    const common = join(temp("lk-repo-"), ".git");
    mkdirSync(common);
    process.env.LANEKEEPER_HOME = temp("lk-alice-");
    writeFileSync(join(process.env.LANEKEEPER_HOME, "pipe.key"), "\n");
    expect(() => daemonPaths(common, "win32")).toThrow(/pipe\.key is damaged/);
  });
});
