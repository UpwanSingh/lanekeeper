// The repository's surface upload (ADR 0037): sent once per base commit, hashed with the team key in hashed mode,
// trimmed to the route's limit, and retried later when the server can't take it.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHasher, type RepoSurface } from "@lanekeeper/protocol";
import { Store } from "@lanekeeper/store";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Engine } from "../src/engine.ts";
import { hashSurface } from "../src/surface.ts";
import { SyncClient } from "../src/sync.ts";

const KEY = "ab".repeat(32);
const surface = (commit: string): RepoSurface => ({
  baseCommit: commit.padStart(40, "0"),
  baseCommittedAt: "2026-12-08T10:00:00.000Z",
  hashed: false,
  produces: [
    {
      name: "@acme/auth",
      language: "ts",
      version: "2.1.0",
      symbols: [{ name: "login", kind: "function", entry: ".", arity: { min: 1, max: 2 } }],
    },
  ],
  consumes: [
    {
      package: "@acme/db",
      entry: "./pool",
      symbol: "connect",
      usage: "call",
      argCounts: { min: 1, max: 1 },
      count: 3,
      paths: ["src/server/db.ts"],
      range: "^1.4.0",
    },
  ],
});

let dir: string;
let store: Store;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lk-surface-"));
  store = Store.open(dir);
});
afterEach(() => {
  vi.unstubAllGlobals();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function client(base: () => RepoSurface, opts: { hashed?: boolean } = {}) {
  const logs: string[] = [];
  const engine = {
    baseSurface: async () => ({ surface: base(), truncated: false }),
    setClaimArbiter: () => {},
  } as unknown as Engine;
  const sync = new SyncClient({
    link: { apiUrl: "http://127.0.0.1:9/", org: "acme", repoId: "r1" },
    token: "t",
    machineId: "mac",
    clientVersion: "0.0.0",
    engine,
    store,
    log: (m: string) => logs.push(m),
    shareIntents: false,
    usageDelayMs: { debounce: 10, retry: 60_000 },
    ...(opts.hashed ? { hasher: createHasher(KEY) } : {}),
  });
  return { sync, logs };
}

describe("surface upload", () => {
  it("sends the base branch's surface once per base commit", async () => {
    const sent: { url: string; method: string; body: RepoSurface }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      sent.push({ url, method: String(init.method), body: JSON.parse(String(init.body)) as RepoSurface });
      return new Response('{"ok":true,"stored":true}', { status: 200 });
    });
    let commit = "1";
    const { sync } = client(() => surface(commit));
    expect(await sync.uploadSurface()).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe("http://127.0.0.1:9/v1/repos/r1/surface");
    expect(sent[0]!.method).toBe("PUT");
    expect(sent[0]!.body).toEqual(surface("1"));
    // The same base again: nothing to send. A new base: sent.
    expect(await sync.uploadSurface()).toBe(true);
    expect(sent).toHaveLength(1);
    commit = "2";
    await sync.uploadSurface();
    expect(sent.map((s) => s.body.baseCommit.slice(-1))).toEqual(["1", "2"]);
  });

  it("hashes names and paths with the team key in hashed mode, keeping versions, ranges and counts", async () => {
    let body: RepoSurface | null = null;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body)) as RepoSurface;
      return new Response("{}", { status: 200 });
    });
    const { sync } = client(() => surface("1"), { hashed: true });
    await sync.uploadSurface();
    const sentBody = body as unknown as RepoSurface;
    expect(sentBody).toEqual(hashSurface(createHasher(KEY), surface("1")));
    expect(sentBody.hashed).toBe(true);
    const text = JSON.stringify(sentBody);
    for (const plain of ["acme", "auth", "login", "connect", "pool", "server"])
      expect(text).not.toContain(plain);
    expect(sentBody.produces[0]!.version).toBe("2.1.0");
    expect(sentBody.consumes[0]).toMatchObject({ range: "^1.4.0", count: 3, argCounts: { min: 1, max: 1 } });
    expect(sentBody.consumes[0]!.entry.startsWith("./")).toBe(true);
    expect(sentBody.produces[0]!.symbols[0]!.entry).toBe(".");
    // Two repositories hashing with the same key agree on a package's token: that's what lets them match.
    expect(hashSurface(createHasher(KEY), surface("9")).produces[0]!.name).toBe(sentBody.produces[0]!.name);
  });

  it("logs a refused upload and tries again later instead of marking the base as sent", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", async () => {
      calls++;
      return new Response('{"error":{"code":"internal","message":"down"}}', { status: 500 });
    });
    const { sync, logs } = client(() => surface("1"));
    expect(await sync.uploadSurface()).toBe(false);
    expect(logs.some((l) => /surface upload failed, will retry: the server answered 500/.test(l))).toBe(true);
    // Not marked as sent: the next attempt sends it again.
    expect(await sync.uploadSurface()).toBe(false);
    expect(calls).toBe(2);
    sync.stop();
  });
});
