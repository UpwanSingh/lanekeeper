import { describe, expect, it } from "vitest";
import { costOf, DEFAULT_PRICING, rateFor, withOverrides } from "../src/pricing.ts";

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

describe("withOverrides", () => {
  it("lays configured rates over the built-in ones, by model id or id prefix", () => {
    const rate = { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 2.5 };
    const pricing = withOverrides(DEFAULT_PRICING, { "claude-sonnet-5-5": rate, "gpt-5": rate });
    expect(rateFor(pricing, "claude-sonnet-5-5")).toEqual(rate);
    expect(rateFor(pricing, "gpt-5-mini-2026-01-01")).toEqual(rate);
    // Models nobody overrode keep their built-in rate, and the built-in table is untouched.
    expect(rateFor(pricing, "claude-opus-5-5")).toEqual(DEFAULT_PRICING.models["claude-opus-5-5"]);
    expect(rateFor(DEFAULT_PRICING, "gpt-5")).toBeNull();
    expect(withOverrides(DEFAULT_PRICING, {})).toBe(DEFAULT_PRICING);
  });
});

describe("rateFor prefixes", () => {
  it("picks the longest configured id that prefixes the model, whatever order the table lists them in", () => {
    const short = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
    const long = { input: 2, output: 2, cacheRead: 0, cacheWrite: 0 };
    const longFirst = { version: 1, models: { "claude-sonnet-5": long, claude: short } };
    const shortFirst = { version: 1, models: { claude: short, "claude-sonnet-5": long } };
    expect(rateFor(longFirst, "claude-sonnet-5-5-2026")).toEqual(long);
    expect(rateFor(shortFirst, "claude-sonnet-5-5-2026")).toEqual(long);
    expect(rateFor(shortFirst, "claude-haiku")).toEqual(short);
  });
});
