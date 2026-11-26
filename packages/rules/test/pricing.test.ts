import { describe, expect, it } from "vitest";
import { costOf, DEFAULT_PRICING, rateFor } from "../src/pricing.ts";

describe("pricing", () => {
  it("has rates for the current model family", () => {
    expect(rateFor(DEFAULT_PRICING, "claude-opus-5-5")).toMatchObject({ input: 15, output: 75 });
  });

  it("matches a dated model id by its configured prefix", () => {
    expect(rateFor(DEFAULT_PRICING, "claude-haiku-5-5-20260101")).toEqual(
      rateFor(DEFAULT_PRICING, "claude-haiku-5-5"),
    );
  });

  it("estimates cost per million tokens across input, output and cache", () => {
    const cost = costOf(DEFAULT_PRICING, {
      model: "claude-sonnet-5-5",
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheRead: 1_000_000,
      cacheWrite: 1_000_000,
    });
    // 3 + 15 + 0.3 + 3.75
    expect(cost).toBeCloseTo(22.05, 5);
  });

  it("returns null for a model with no configured rate", () => {
    expect(
      costOf(DEFAULT_PRICING, {
        model: "gpt-4",
        inputTokens: 5,
        outputTokens: 5,
        cacheRead: 0,
        cacheWrite: 0,
      }),
    ).toBeNull();
  });
});
