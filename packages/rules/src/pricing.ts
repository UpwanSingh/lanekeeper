// Estimated agent cost (PLAN.md §25). The rates in pricing.json are placeholders and USD per million tokens;
// operators override them in config. Everything computed here is labelled "estimated" in the UI.
import { z } from "zod";
import pricingJson from "../pricing.json" with { type: "json" };

export const ModelRateSchema = z.object({
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  cacheRead: z.number().nonnegative(),
  cacheWrite: z.number().nonnegative(),
});
export type ModelRate = z.infer<typeof ModelRateSchema>;

export const PricingSchema = z.object({
  version: z.number().int(),
  models: z.record(z.string(), ModelRateSchema),
});
export type Pricing = z.infer<typeof PricingSchema>;

export const DEFAULT_PRICING: Pricing = PricingSchema.parse(pricingJson);

/** Token counts for one model, as the transcript reports them. */
export interface TokenUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheRead: number;
  cacheWrite: number;
}

/** The rate for a model: exact id, else the longest configured id that is a prefix (handles dated suffixes). */
export function rateFor(pricing: Pricing, model: string): ModelRate | null {
  if (pricing.models[model]) return pricing.models[model];
  let best: { id: string; rate: ModelRate } | null = null;
  for (const [id, rate] of Object.entries(pricing.models))
    if (model.startsWith(id) && (!best || id.length > best.id.length)) best = { id, rate };
  return best?.rate ?? null;
}

/** Estimated USD for one model's token usage; null when the model has no configured rate. */
export function costOf(pricing: Pricing, u: TokenUsage): number | null {
  const rate = rateFor(pricing, u.model);
  if (!rate) return null;
  const M = 1_000_000;
  return (
    (u.inputTokens * rate.input +
      u.outputTokens * rate.output +
      u.cacheRead * rate.cacheRead +
      u.cacheWrite * rate.cacheWrite) /
    M
  );
}

/** The pricing table with configured rates (`cost.pricing` in config) laid over it; the input isn't changed. */
export function withOverrides(base: Pricing, overrides: Record<string, ModelRate>): Pricing {
  if (Object.keys(overrides).length === 0) return base;
  return { version: base.version, models: { ...base.models, ...overrides } };
}
