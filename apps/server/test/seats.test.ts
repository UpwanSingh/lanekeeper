// The license's seat count on the self-hosted server (ADR 0029): a trigger on the server's own database refuses to
// add a person to an organization once that many distinct people belong to one; members keep working, and removing
// a member frees the seat.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EVALUATION } from "../src/license.ts";
import { describeLicense, type RunningServer, readLicenseText, startServer } from "../src/main.ts";

let server: RunningServer;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

beforeAll(async () => {
  const port = await freePort();
  server = await startServer({
    port,
    databasePath: ":memory:",
    apiUrl: `http://127.0.0.1:${port}`,
    appUrl: "http://localhost:4321",
    env: { DEV_LOGIN: "1" },
    seatSyncIntervalMs: 0,
    seatLimit: 2,
  });
}, 60_000);
afterAll(async () => {
  await server?.close();
});

/** Dev sign-in; returns a caller bound to the new session. */
async function signIn(githubId: number, login: string) {
  const res = await fetch(`${server.url}/v1/auth/dev-login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ githubId, login }),
  });
  expect(res.status).toBe(200);
  const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0]!;
  const { csrf } = (await res.json()) as { csrf: string };
  return (method: string, path: string, body?: unknown) =>
    fetch(`${server.url}${path}`, {
      method,
      headers: {
        Cookie: cookie,
        "X-CSRF-Token": csrf,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
}

describe("license seats", () => {
  it("lets people into organizations up to the seat count, then refuses a new person with 403 seat_limit", async () => {
    const ana = await signIn(1001, "ana");
    const dana = await signIn(1002, "dana");
    const omar = await signIn(1003, "omar");
    expect((await ana("POST", "/v1/orgs", { slug: "acme", name: "Acme" })).status).toBe(201);
    expect((await dana("POST", "/v1/orgs", { slug: "beta", name: "Beta" })).status).toBe(201);
    const third = await omar("POST", "/v1/orgs", { slug: "gamma", name: "Gamma" });
    expect(third.status).toBe(403);
    expect(await third.json()).toMatchObject({ error: { code: "seat_limit" } });
  });

  it("doesn't count a person twice: a member can still create another org", async () => {
    const ana = await signIn(1001, "ana");
    expect((await ana("POST", "/v1/orgs", { slug: "acme-two", name: "Acme Two" })).status).toBe(201);
  });
});

describe("license source and start-up line", () => {
  const dir = mkdtempSync(join(tmpdir(), "lk-license-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("reads LANEKEEPER_LICENSE first, then LANEKEEPER_LICENSE_FILE, then license.key beside the database", () => {
    const db = join(dir, "lanekeeper.sqlite");
    expect(readLicenseText({}, db)).toBeUndefined();
    writeFileSync(join(dir, "license.key"), "LK1.from-file.x\n");
    expect(readLicenseText({}, db)).toBe("LK1.from-file.x\n");
    writeFileSync(join(dir, "other.key"), "LK1.other.x");
    expect(readLicenseText({ LANEKEEPER_LICENSE_FILE: join(dir, "other.key") }, db)).toBe("LK1.other.x");
    expect(readLicenseText({ LANEKEEPER_LICENSE: "LK1.env.x" }, db)).toBe("LK1.env.x");
    expect(() => readLicenseText({ LANEKEEPER_LICENSE_FILE: join(dir, "missing.key") }, db)).toThrow(
      /doesn't exist/,
    );
  });

  it("says when the server runs as an evaluation, or under whose license and until when", () => {
    expect(describeLicense(EVALUATION)).toMatch(/evaluation \(at most 3 users\)/);
    const lic = { id: "lic_1", licensee: "Acme", seats: 25, issued: "2027-01-01", expires: "2027-12-31" };
    expect(describeLicense({ ...lic, state: "valid" })).toBe(
      "license: Acme, 25 users, until 2027-12-31 (lic_1)",
    );
    expect(describeLicense({ ...lic, state: "grace" })).toMatch(/EXPIRED on 2027-12-31/);
  });
});
