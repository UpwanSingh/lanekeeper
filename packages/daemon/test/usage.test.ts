import { describe, expect, it } from "vitest";
import { parseUsageChunk, parseUsageImport } from "../src/usage.ts";

const assistant = (model: string, u: Record<string, number>, id?: string) =>
  JSON.stringify({ type: "assistant", message: { ...(id ? { id } : {}), model, usage: u } });

describe("parseUsageChunk", () => {
  it("sums usage per model from assistant lines, ignoring everything else", () => {
    const text = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "s", model: "claude-opus-5-5" }),
      assistant(
        "claude-haiku-5-5",
        { input_tokens: 2, output_tokens: 6, cache_read_input_tokens: 10, cache_creation_input_tokens: 15 },
        "m1",
      ),
      JSON.stringify({ type: "user", message: { role: "user" } }),
      "this is not json",
      assistant("claude-haiku-5-5", { input_tokens: 3, output_tokens: 4 }, "m2"),
      assistant("claude-opus-5-5", { input_tokens: 100, output_tokens: 200 }, "m3"),
      "",
    ].join("\n");
    const { usage, consumed } = parseUsageChunk(text);
    expect(usage).toContainEqual({
      model: "claude-haiku-5-5",
      inputTokens: 5,
      outputTokens: 10,
      cacheRead: 10,
      cacheWrite: 15,
    });
    expect(usage).toContainEqual({
      model: "claude-opus-5-5",
      inputTokens: 100,
      outputTokens: 200,
      cacheRead: 0,
      cacheWrite: 0,
    });
    expect(consumed).toBe(Buffer.byteLength(text, "utf8"));
  });

  it("leaves a partial trailing line unconsumed so the next read completes it", () => {
    const whole = `${assistant("claude-haiku-5-5", { input_tokens: 1 }, "a")}\n`;
    const partial = assistant("claude-haiku-5-5", { input_tokens: 9 }, "b"); // no trailing newline
    const r = parseUsageChunk(whole + partial);
    expect(r.consumed).toBe(Buffer.byteLength(whole, "utf8"));
    expect(r.usage).toEqual([
      { model: "claude-haiku-5-5", inputTokens: 1, outputTokens: 0, cacheRead: 0, cacheWrite: 0 },
    ]);
  });

  it("counts a repeated message id once", () => {
    const line = assistant("claude-haiku-5-5", { input_tokens: 5 }, "dup");
    const { usage } = parseUsageChunk(`${line}\n${line}\n`);
    expect(usage).toEqual([
      { model: "claude-haiku-5-5", inputTokens: 5, outputTokens: 0, cacheRead: 0, cacheWrite: 0 },
    ]);
  });

  it("never throws on garbage and returns nothing useful", () => {
    expect(parseUsageChunk("\n\n{bad}\n").usage).toEqual([]);
  });
});

describe("parseUsageImport", () => {
  it("reads Claude Code transcript lines and plain usage lines, summed per model", () => {
    const text = [
      JSON.stringify({
        type: "assistant",
        message: { id: "m1", model: "claude-opus-5-5", usage: { input_tokens: 10, output_tokens: 5 } },
      }),
      JSON.stringify({ model: "gpt-5", inputTokens: 100, outputTokens: 50 }),
      JSON.stringify({ model: "gpt-5", inputTokens: 1, outputTokens: 2, cacheRead: 3, cacheWrite: 4 }),
      "not json",
      JSON.stringify({ model: "gpt-5", inputTokens: -1, outputTokens: 2 }),
      JSON.stringify({ hello: "world" }),
    ].join("\n");
    const { usage, skipped } = parseUsageImport(text);
    expect(usage).toEqual([
      { model: "claude-opus-5-5", inputTokens: 10, outputTokens: 5, cacheRead: 0, cacheWrite: 0 },
      { model: "gpt-5", inputTokens: 101, outputTokens: 52, cacheRead: 3, cacheWrite: 4 },
    ]);
    // A line that is neither (bad JSON, a negative count, an unrelated object) is counted, never thrown on.
    expect(skipped).toBe(3);
  });
});
