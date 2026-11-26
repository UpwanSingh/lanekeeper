// Token-bucket rate limiter and the device-start route that uses it (apps/cloud/src/ratelimit.ts).
import { describe, expect, it } from "vitest";
import { tokenBucket } from "../src/ratelimit.ts";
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
