// Parse agent cost from a Claude Code transcript (PLAN.md §25). The format is unstable, so parsing is defensive:
// unknown or malformed lines are skipped, never thrown on. Assistant message lines carry `message.model` and
// `message.usage` (input/output/cache tokens); we sum them per model. Reading is incremental by byte offset, so a
// Stop/SessionEnd that fires repeatedly never double-counts.

import { ReportedUsageSchema } from "@lanekeeper/protocol";
import type { TokenUsage } from "@lanekeeper/rules";
import { z } from "zod";

const UsageLine = z.object({
  type: z.literal("assistant"),
  message: z.object({
    id: z.string().optional(),
    model: z.string().optional(),
    usage: z.object({
      input_tokens: z.number().optional(),
      output_tokens: z.number().optional(),
      cache_read_input_tokens: z.number().optional(),
      cache_creation_input_tokens: z.number().optional(),
    }),
  }),
});

/**
 * Sums per-model token usage from a chunk of transcript text. `consumed` is the number of bytes up to the last
 * complete line, so a partial trailing line is left for the next read.
 */
export function parseUsageChunk(chunk: string): { usage: TokenUsage[]; consumed: number } {
  const lastNewline = chunk.lastIndexOf("\n");
  const complete = lastNewline === -1 ? "" : chunk.slice(0, lastNewline + 1);
  const consumed = Buffer.byteLength(complete, "utf8");
  const byModel = new Map<string, TokenUsage>();
  const seenIds = new Set<string>();
  for (const line of complete.split("\n")) {
    if (!line.trim()) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      continue; // a truncated or non-JSON line: skip it
    }
    const parsed = UsageLine.safeParse(raw);
    if (!parsed.success) continue;
    const { id, model, usage } = parsed.data.message;
    // A message id can repeat across a resumed transcript; count each once per chunk.
    if (id) {
      if (seenIds.has(id)) continue;
      seenIds.add(id);
    }
    const key = model ?? "unknown";
    const agg = byModel.get(key) ?? {
      model: key,
      inputTokens: 0,
      outputTokens: 0,
      cacheRead: 0,
      cacheWrite: 0,
    };
    agg.inputTokens += usage.input_tokens ?? 0;
    agg.outputTokens += usage.output_tokens ?? 0;
    agg.cacheRead += usage.cache_read_input_tokens ?? 0;
    agg.cacheWrite += usage.cache_creation_input_tokens ?? 0;
    byModel.set(key, agg);
  }
  return { usage: [...byModel.values()], consumed };
}

/**
 * Usage from a file someone imports (`lk usage import`): Claude Code transcript lines, and plain lines in the shape
 * agents report through MCP (`{ model, inputTokens, outputTokens, cacheRead?, cacheWrite? }`), summed per model.
 * Lines that are neither are counted in `skipped`, never thrown on.
 */
export function parseUsageImport(text: string): { usage: TokenUsage[]; skipped: number } {
  const byModel = new Map<string, TokenUsage>();
  const add = (u: TokenUsage) => {
    const agg = byModel.get(u.model) ?? {
      model: u.model,
      inputTokens: 0,
      outputTokens: 0,
      cacheRead: 0,
      cacheWrite: 0,
    };
    agg.inputTokens += u.inputTokens;
    agg.outputTokens += u.outputTokens;
    agg.cacheRead += u.cacheRead;
    agg.cacheWrite += u.cacheWrite;
    byModel.set(u.model, agg);
  };
  let skipped = 0;
  const transcriptLines: string[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      skipped++;
      continue;
    }
    if (UsageLine.safeParse(raw).success) {
      transcriptLines.push(line);
      continue;
    }
    const reported = ReportedUsageSchema.safeParse(raw);
    if (reported.success) add(reported.data);
    else skipped++;
  }
  // Transcript lines go through the transcript parser, which also drops repeated message ids.
  for (const u of parseUsageChunk(`${transcriptLines.join("\n")}\n`).usage) add(u);
  return { usage: [...byModel.values()].sort((a, b) => a.model.localeCompare(b.model)), skipped };
}
