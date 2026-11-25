import { describe, expect, it } from "vitest";
import {
  clashId,
  laneId,
  normalizeRemoteUrl,
  repoIdFromCommonDir,
  repoIdFromRemote,
  symbolId,
} from "../src/ids.js";

describe("normalizeRemoteUrl", () => {
  it("treats https, ssh and scp-like forms of the same repo as equal", () => {
    const forms = [
      "https://github.com/Acme/Widgets.git",
      "https://github.com/acme/widgets",
      "git@github.com:acme/widgets.git",
      "ssh://git@github.com/acme/widgets.git",
      "https://user:token@github.com/acme/widgets.git/",
    ];
    const normalized = new Set(forms.map(normalizeRemoteUrl));
    expect(normalized).toEqual(new Set(["github.com/acme/widgets"]));
  });
  it("keeps non-github hosts and ports", () => {
    expect(normalizeRemoteUrl("ssh://git@git.example.com:2222/team/repo.git")).toBe(
      "git.example.com:2222/team/repo",
    );
  });
});

describe("repo ids", () => {
  it("are stable sha256 of the normalized remote", () => {
    expect(repoIdFromRemote("git@github.com:acme/widgets.git")).toBe(
      repoIdFromRemote("https://github.com/acme/widgets"),
    );
    expect(repoIdFromRemote("https://github.com/acme/widgets")).toMatch(/^[0-9a-f]{64}$/);
  });
  it("local repos get a local: prefix", () => {
    expect(repoIdFromCommonDir("/home/me/proj/.git")).toMatch(/^local:[0-9a-f]{64}$/);
  });
});

describe("laneId", () => {
  it("is 16 hex chars and depends on repo, worktree and branch", () => {
    const a = laneId("repo", "/wt/a", "feat");
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(laneId("repo", "/wt/a", "feat")).toBe(a);
    expect(laneId("repo", "/wt/b", "feat")).not.toBe(a);
    expect(laneId("repo", "/wt/a", null)).not.toBe(a);
  });
});

describe("symbolId", () => {
  it("formats as lang:path#qualifiedName", () => {
    expect(symbolId("ts", "src/auth.ts", "AuthService.login")).toBe("ts:src/auth.ts#AuthService.login");
  });
  it("normalizes windows separators", () => {
    expect(symbolId("py", "pkg\\mod.py", "f")).toBe("py:pkg/mod.py#f");
  });
});

describe("clashId", () => {
  it("is deterministic and independent of lane order and symbol order", () => {
    const a = clashId("R2", ["lane1", "lane2"], ["ts:a.ts#x", "ts:b.ts#y"]);
    const b = clashId("R2", ["lane2", "lane1"], ["ts:b.ts#y", "ts:a.ts#x"]);
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(clashId("R1", ["lane1", "lane2"], ["ts:a.ts#x"])).not.toBe(a);
  });
});
