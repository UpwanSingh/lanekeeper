// R11's gate (ADR 0037): two-repository cases (bench/cross-repo.yml), each a producer repository with one lane's edits
// and a consumer repository that uses the producer's package, with the verdict written by hand before the detector ran
// on them. The producer's base surface and the consumer's uses come from the real analysis (repoSurface), the lane's
// change set from the real change model, and R11 from the real detector. Each case expects one clash (severity and
// symbols) or none; precision is gated like the single-repository rules.
import { readFileSync } from "node:fs";
import { computeChangeSet, createChangeContext, repoSurface } from "@lanekeeper/analysis";
import { DEFAULT_CONFIG, type Severity, SeveritySchema } from "@lanekeeper/protocol";
import { crossRepoClashes, rulesConfigFrom } from "@lanekeeper/rules";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { makeRepo } from "../../e2e/fixtures/make-repo.ts";
import type { Counts } from "./metrics.ts";
import { applyEdit } from "./runner.ts";
import { EditSchema } from "./schema.ts";

const NOW = "2026-12-08T12:00:00.000Z";

export const CrossRepoCaseSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  lang: z.enum(["ts", "py"]),
  description: z.string().optional(),
  producer: z.strictObject({ files: z.record(z.string(), z.string()), lane: z.array(EditSchema).min(1) }),
  consumer: z.strictObject({ files: z.record(z.string(), z.string()) }),
  /** The one R11 clash the lane should get against the consumer, or null for none. */
  expect: z.strictObject({ severity: SeveritySchema, symbols: z.array(z.string()).min(1) }).nullable(),
});
export type CrossRepoCase = z.infer<typeof CrossRepoCaseSchema>;

export interface CrossRepoResult {
  id: string;
  expected: CrossRepoCase["expect"];
  reported: { severity: Severity; symbols: string[]; summary: string } | null;
  error?: string;
}

export function loadCrossRepoCases(file: string): CrossRepoCase[] {
  return z.array(CrossRepoCaseSchema).parse(parseYaml(readFileSync(file, "utf8")));
}

export async function runCrossRepoCase(c: CrossRepoCase): Promise<CrossRepoResult> {
  const producer = makeRepo(c.producer.files);
  const consumer = makeRepo(c.consumer.files);
  try {
    const ctx = await createChangeContext(producer.dir, producer.git("rev-parse", "HEAD"), DEFAULT_CONFIG);
    const produced = await repoSurface(ctx);
    const lane = producer.addWorktree("lane");
    for (const e of c.producer.lane) applyEdit(lane.dir, e, lane);
    const { changeSet } = await computeChangeSet("lane", lane.dir, ctx);
    const consumed = await repoSurface(
      await createChangeContext(consumer.dir, consumer.git("rev-parse", "HEAD"), DEFAULT_CONFIG),
    );
    const [clash] = crossRepoClashes(
      [changeSet],
      {
        produces: produced.produces,
        consumers: [
          { repoId: "consumer", displayName: "acme/consumer", baseCommittedAt: NOW, uses: consumed.consumes },
        ],
      },
      rulesConfigFrom(DEFAULT_CONFIG),
      { now: NOW },
    );
    return {
      id: c.id,
      expected: c.expect,
      reported: clash ? { severity: clash.severity, symbols: clash.symbols, summary: clash.summary } : null,
    };
  } catch (err) {
    return {
      id: c.id,
      expected: c.expect,
      reported: null,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    producer.cleanup();
    consumer.cleanup();
  }
}

/** Whether a case came out as written. */
export const crossRepoOk = (r: CrossRepoResult): boolean =>
  !r.error &&
  (r.expected === null
    ? r.reported === null
    : r.reported !== null &&
      r.reported.severity === r.expected.severity &&
      r.expected.symbols.every((s) => r.reported!.symbols.includes(s)));

/** Counts per severity: a matching clash is a hit; a wrong or extra one a false alarm; a missing one a miss. */
export function scoreCrossRepo(results: readonly CrossRepoResult[]): Record<"high" | "warn", Counts> {
  const out = { high: { tp: 0, fp: 0, fn: 0 }, warn: { tp: 0, fp: 0, fn: 0 } };
  const at = (s: Severity) => (s === "high" ? out.high : out.warn);
  for (const r of results) {
    if (r.error) continue;
    if (crossRepoOk(r) && r.expected) at(r.expected.severity).tp++;
    else {
      if (r.reported) at(r.reported.severity).fp++;
      if (r.expected) at(r.expected.severity).fn++;
    }
  }
  return out;
}
