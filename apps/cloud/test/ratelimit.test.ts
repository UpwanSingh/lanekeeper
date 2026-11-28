// Token-bucket rate limiter and the device-start route that uses it (apps/cloud/src/ratelimit.ts).

import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { App } from "../src/auth.ts";
import { edgeRateLimit, ipBucket, isLoopback, tokenBucket } from "../src/ratelimit.ts";
import { startCloud } from "./harness.ts";

describe("tokenBucket", () => {
  it("allows the configured burst, then refills at the sustained rate", () => {
    const b = tokenBucket(3, 1); // 3 burst, 1/second
    let t = 1000;
    expect(b.allow("x", t)).toBe(0);
    expect(b.allow("x", t)).toBe(0);
    expect(b.allow("x", t)).toBe(0);
    // Fourth call at the same instant: wait one second.
    expect(b.allow("x", t)).toBe(1);
    // One second later, exactly one token has refilled.
    t += 1000;
    expect(b.allow("x", t)).toBe(0);
    expect(b.allow("x", t)).toBeGreaterThan(0);
  });

  it("keeps a separate bucket per key", () => {
    const b = tokenBucket(1, 0.1);
    expect(b.allow("a")).toBe(0);
    expect(b.allow("a")).toBeGreaterThan(0);
    expect(b.allow("b")).toBe(0);
  });

  it("stays bounded however many distinct keys arrive, even when none is ever denied", () => {
    const b = tokenBucket(5, 0.001); // slow refill: nothing is full again soon, so eviction must kick in
    for (let i = 0; i < 25_000; i++) expect(b.allow(`ip-${i}`, 1000)).toBe(0);
    expect(b.size()).toBeLessThanOrEqual(10_000);
  });
});

describe("ipBucket", () => {
  it("keys IPv4 by address and IPv6 by its /64 prefix, however it is written", () => {
    expect(ipBucket("203.0.113.7")).toBe("203.0.113.7");
    expect(ipBucket("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(ipBucket("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe("2001:db8:1:2::/64");
    expect(ipBucket("2001:DB8:1:2::99")).toBe("2001:db8:1:2::/64");
    expect(ipBucket("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(ipBucket("2001:0db8:0000:0002::1")).toBe("2001:db8:0:2::/64");
    expect(ipBucket("unknown")).toBe("unknown");
  });
});

describe("device-flow rate limit", () => {
  it("returns 429 with a Retry-After header after 5 starts in a burst", async () => {
    const cloud = await startCloud();
    try {
      const call = () =>
        fetch(`${cloud.url}/v1/auth/device/start`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ clientName: "test" }),
        });
      for (let i = 0; i < 5; i++) expect((await call()).status).toBe(200);
      const over = await call();
      expect(over.status).toBe(429);
      expect(over.headers.get("Retry-After")).toMatch(/^\d+$/);
      const body = (await over.json()) as { error: { code: string } };
      expect(body.error.code).toBe("rate_limited");
    } finally {
      await cloud.close();
    }
  }, 120_000);
});

describe("edgeRateLimit", () => {
  const appWith = () => {
    const a = new Hono<App>();
    a.use("*", edgeRateLimit());
    a.all("*", (c) => c.json({ ok: true }));
    return a;
  };
  const env = (limit: (o: { key: string }) => Promise<{ success: boolean }>) =>
    ({ EDGE_LIMITER: { limit }, CLIENT_IP: "203.0.113.9" }) as never;

  it("keys the binding on the client address and answers 429 when it says no", async () => {
    const keys: string[] = [];
    const deny = env(async ({ key }) => (keys.push(key), { success: false }));
    const r = await appWith().request("/v1/me", {}, deny);
    expect(r.status).toBe(429);
    expect(r.headers.get("retry-after")).toBe("60");
    expect(await r.json()).toMatchObject({ error: { code: "rate_limited" } });
    expect(keys).toEqual(["203.0.113.9"]);
  });

  it("lets Paddle's webhook through, and fails open without the binding or when it throws", async () => {
    const deny = env(async () => ({ success: false }));
    expect((await appWith().request("/v1/webhooks/paddle", { method: "POST" }, deny)).status).toBe(200);
    expect((await appWith().request("/v1/me", {}, {} as never)).status).toBe(200);
    const broken = env(async () => {
      throw new Error("binding down");
    });
    expect((await appWith().request("/v1/me", {}, broken)).status).toBe(200);
  });

  it("exempts only the webhook route itself, not any path that ends like it", async () => {
    const deny = env(async () => ({ success: false }));
    expect((await appWith().request("/v1/x/webhooks/paddle", {}, deny)).status).toBe(429);
    expect((await appWith().request("/v1/me/webhooks/paddle", { method: "POST" }, deny)).status).toBe(429);
    expect((await appWith().request("/v1/webhooks/paddle", {}, deny)).status).toBe(429);
  });
});

describe("isLoopback", () => {
  it("accepts IPv4, IPv6 and IPv4-mapped loopback, and nothing else", () => {
    for (const ip of ["127.0.0.1", "127.1.2.3", "::1", "::ffff:127.0.0.1", "::FFFF:127.0.0.1"])
      expect(isLoopback(ip)).toBe(true);
    for (const ip of [
      "203.0.113.7",
      "::ffff:10.0.0.5",
      "10.0.0.1",
      "::2",
      "0:0:0:0:0:0:0:2",
      "127.0.0.1.evil",
      "",
    ])
      expect(isLoopback(ip)).toBe(false);
  });
});
