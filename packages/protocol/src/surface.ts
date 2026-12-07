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

const Name = z.string().min(1).max(300);
/** npm's limit; Python distribution names are shorter. */
const PackageName = z.string().min(1).max(214);
/** The package subpath a name is reached through: "." for the root entry, "./server" for an `exports` subpath. */
const Entry = z.string().min(1).max(300).default(".");
const Path = z.string().min(1).max(1024);

export const PublicSymbolSchema = z.strictObject({
  /** The name consumers import ("login", "default", "Client"). */
  name: Name,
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
