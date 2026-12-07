// A repository's surface across repositories (ADR 0037): what it builds and what it imports from other packages,
// metadata only, capped so no upload can grow without bound.
import { describe, expect, it } from "vitest";
import {
  RepoConsumersSchema,
  type RepoSurface,
  RepoSurfaceSchema,
  SURFACE_MAX_EXPORTS,
  SURFACE_MAX_PATHS,
  SURFACE_MAX_USES,
} from "../src/surface.ts";

const surface: RepoSurface = {
  baseCommit: "a".repeat(40),
  baseCommittedAt: "2026-12-03T10:00:00.000Z",
  hashed: false,
  produces: [
    {
      name: "@acme/auth",
      language: "ts",
      version: "2.1.0",
      symbols: [
        { name: "login", kind: "function", entry: ".", arity: { min: 1, max: 1 } },
        { name: "Client", kind: "class", entry: "./server", shape: { fixed: "f1", members: ["m1", "m2?"] } },
      ],
    },
  ],
  consumes: [
    {
      package: "@acme/billing",
      entry: ".",
      symbol: "charge",
      usage: "call",
      argCounts: { min: 2, max: 2 },
      count: 7,
      paths: ["src/checkout.ts", "src/refund.ts"],
      range: "^3.0.0",
    },
  ],
};

describe("RepoSurfaceSchema", () => {
  it("takes what a repository builds and what it uses, and defaults the entry to the package root", () => {
    expect(RepoSurfaceSchema.parse(surface)).toEqual(surface);
    const { entry: _, ...noEntry } = surface.consumes[0]!;
    expect(RepoSurfaceSchema.parse({ ...surface, consumes: [noEntry] }).consumes[0]!.entry).toBe(".");
  });

  it("refuses anything that isn't metadata: unknown fields, code, a short commit", () => {
    expect(RepoSurfaceSchema.safeParse({ ...surface, source: "export function login() {}" }).success).toBe(
      false,
    );
    expect(
      RepoSurfaceSchema.safeParse({
        ...surface,
        consumes: [{ ...surface.consumes[0]!, snippet: "charge(a, b)" }],
      }).success,
    ).toBe(false);
    expect(RepoSurfaceSchema.safeParse({ ...surface, baseCommit: "abc1234" }).success).toBe(false);
    expect(RepoSurfaceSchema.safeParse({ ...surface, baseCommittedAt: "yesterday" }).success).toBe(false);
  });

  it("caps paths per use, uses per upload and public symbols per upload", () => {
    const use = surface.consumes[0]!;
    const paths = Array.from({ length: SURFACE_MAX_PATHS + 1 }, (_, i) => `src/f${i}.ts`);
    expect(RepoSurfaceSchema.safeParse({ ...surface, consumes: [{ ...use, paths }] }).success).toBe(false);
    const uses = Array.from({ length: SURFACE_MAX_USES + 1 }, (_, i) => ({ ...use, symbol: `s${i}` }));
    expect(RepoSurfaceSchema.safeParse({ ...surface, consumes: uses }).success).toBe(false);
    // The export cap counts symbols across all the packages a repository builds.
    const half = Math.ceil((SURFACE_MAX_EXPORTS + 1) / 2);
    const symbols = Array.from({ length: half }, (_, i) => ({
      name: `e${i}`,
      kind: "function" as const,
      entry: ".",
    }));
    const pkg = surface.produces[0]!;
    const two = [
      { ...pkg, symbols },
      { ...pkg, name: "@acme/auth-extra", symbols },
    ];
    expect(RepoSurfaceSchema.safeParse({ ...surface, produces: two }).success).toBe(false);
    expect(RepoSurfaceSchema.safeParse({ ...surface, produces: [two[0]!] }).success).toBe(true);
  });

  it("counts a use at least once", () => {
    expect(
      RepoSurfaceSchema.safeParse({ ...surface, consumes: [{ ...surface.consumes[0]!, count: 0 }] }).success,
    ).toBe(false);
  });
});

describe("RepoConsumersSchema", () => {
  it("names each consuming repository, when its data was taken, and its uses", () => {
    const answer = {
      consumers: [
        {
          repoId: "r-web",
          displayName: "acme/web",
          baseCommittedAt: "2026-12-03T10:00:00.000Z",
          uses: [
            {
              ...surface.consumes[0]!,
              package: "@acme/auth",
              symbol: "login",
              argCounts: { min: 1, max: 1 },
            },
          ],
        },
      ],
    };
    expect(RepoConsumersSchema.parse(answer)).toEqual(answer);
  });
});
