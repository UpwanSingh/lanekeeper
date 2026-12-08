// A repository's surface across repositories (ADR 0037): the packages it builds with their public symbols, and the
// packages from other repositories it imports with how it uses them. The team service compares these for R11.
// Metadata only (names, arity, shape hashes, counts, up to 3 paths per use); in hashed mode names and paths are keyed
// hashes, and only surfaces hashed with the same key match.
import { z } from "zod";
import { AritySchema, SymbolKindSchema } from "./model.ts";

/** Public symbols per upload, across every package the repository builds. */
export const SURFACE_MAX_EXPORTS = 5_000;
/** Consumer uses per upload. */
export const SURFACE_MAX_USES = 20_000;
/** Example paths kept per use. */
export const SURFACE_MAX_PATHS = 3;
/** The surface route's body limit (the rest of the API takes 1 MiB): uploaders fit their surface under it. */
export const SURFACE_MAX_BYTES = 8 * 1024 * 1024;

const Name = z.string().min(1).max(300);
/** npm's limit; Python distribution names are shorter. */
const PackageName = z.string().min(1).max(214);
/** The package subpath a name is reached through: "." for the root entry, "./server" for an `exports` subpath. */
const Entry = z.string().min(1).max(300).default(".");
const Path = z.string().min(1).max(1024);

export const PublicSymbolSchema = z.strictObject({
  /** The name consumers import ("login", "default", "Client"). */
  name: Name,
  /**
   * The symbol's id at the base ("ts:src/login.ts#login"), through re-exports to where it's defined: lanes'
   * symbol changes name it, so R11 can tell which public name a change affects. Hashed in hashed mode.
   */
  id: z.string().min(1).max(1024).optional(),
  kind: SymbolKindSchema,
  entry: Entry,
  arity: AritySchema.optional(),
  /** Classes and object types: the shape's fixed part and one hash per member (`?` when optional), as R6 uses. */
  shape: z
    .strictObject({ fixed: z.string().max(128), members: z.array(z.string().max(160)).max(500) })
    .optional(),
});
export type PublicSymbol = z.infer<typeof PublicSymbolSchema>;

export const ProducedPackageSchema = z.strictObject({
  name: PackageName,
  language: z.enum(["ts", "py"]),
  version: z.string().max(64).optional(),
  symbols: z.array(PublicSymbolSchema),
});
export type ProducedPackage = z.infer<typeof ProducedPackageSchema>;

export const ConsumerUseSchema = z.strictObject({
  package: PackageName,
  entry: Entry,
  symbol: Name,
  /** How the repository uses the name: the change model's reference kinds, plus heritage and member access. */
  usage: z.enum(["call", "new", "type", "jsx", "decorator", "identifier", "extends", "implements", "member"]),
  /** Fewest and most arguments passed at call sites, for the arity test. */
  argCounts: z.strictObject({ min: z.number().int().min(0), max: z.number().int().min(0) }).optional(),
  /**
   * Fewest and most of them passed by position rather than by name (Python), for the required-parameter test: a call
   * passing fewer than a new required parameter's position must name it.
   */
  positional: z.strictObject({ min: z.number().int().min(0), max: z.number().int().min(0) }).optional(),
  /** Keyword argument names passed (Python). */
  keywords: z.array(z.string().max(100)).max(50).optional(),
  count: z.number().int().min(1),
  paths: z.array(Path).max(SURFACE_MAX_PATHS),
  /** The version range the repository's manifest asks for ("^2.1.0"), when it names one. */
  range: z.string().max(100).optional(),
});
export type ConsumerUse = z.infer<typeof ConsumerUseSchema>;

/** `PUT /v1/repos/:id/surface`: the repository's surface on its base branch at `baseCommit`. */
export const RepoSurfaceSchema = z
  .strictObject({
    baseCommit: z.string().regex(/^[0-9a-f]{40}$/),
    /** The base commit's time: the server keeps the upload with the newest one. */
    baseCommittedAt: z.iso.datetime(),
    /** Names and paths are keyed hashes (hashed sync, ADR 0019). */
    hashed: z.boolean(),
    produces: z.array(ProducedPackageSchema).max(200),
    consumes: z.array(ConsumerUseSchema).max(SURFACE_MAX_USES),
  })
  .superRefine((s, ctx) => {
    const exports = s.produces.reduce((n, p) => n + p.symbols.length, 0);
    if (exports > SURFACE_MAX_EXPORTS)
      ctx.addIssue({
        code: "custom",
        path: ["produces"],
        message: `at most ${SURFACE_MAX_EXPORTS} public symbols per upload (got ${exports})`,
      });
  });
export type RepoSurface = z.infer<typeof RepoSurfaceSchema>;

/** `GET /v1/repos/:id/consumers`: the org's other repositories that use packages this one builds, and how. */
export const RepoConsumersSchema = z.strictObject({
  consumers: z.array(
    z.strictObject({
      repoId: z.string().min(1),
      displayName: z.string().min(1).max(300),
      /** When the consumer's data was taken (its base commit's time), for the clash text. */
      baseCommittedAt: z.iso.datetime(),
      uses: z.array(ConsumerUseSchema),
    }),
  ),
});
export type RepoConsumers = z.infer<typeof RepoConsumersSchema>;

const byteLength = (s: RepoSurface) => new TextEncoder().encode(JSON.stringify(s)).length;

/**
 * The surface trimmed to `maxBytes` of JSON for upload: first one path per use, then the least-used uses dropped
 * (ties: the last in order), so what reaches the server is the part most likely to matter. Public symbols are never
 * dropped here; their count is already capped by the schema.
 */
export function fitSurface(
  surface: RepoSurface,
  maxBytes = SURFACE_MAX_BYTES,
): { surface: RepoSurface; trimmed: boolean } {
  if (byteLength(surface) <= maxBytes) return { surface, trimmed: false };
  const onePath = {
    ...surface,
    consumes: surface.consumes.map((u) => ({ ...u, paths: u.paths.slice(0, 1) })),
  };
  if (byteLength(onePath) <= maxBytes) return { surface: onePath, trimmed: true };
  // Keep the most-used uses: binary search the longest prefix (by count, highest first) that fits.
  const ranked = onePath.consumes
    .map((u, i) => ({ u, i }))
    .sort((a, b) => b.u.count - a.u.count || a.i - b.i);
  let lo = 0;
  let hi = ranked.length;
  const fits = (n: number) =>
    byteLength({ ...onePath, consumes: ranked.slice(0, n).map((r) => r.u) }) <= maxBytes;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(mid)) lo = mid;
    else hi = mid - 1;
  }
  const kept = ranked
    .slice(0, lo)
    .sort((a, b) => a.i - b.i)
    .map((r) => r.u);
  return { surface: { ...onePath, consumes: kept }, trimmed: true };
}
