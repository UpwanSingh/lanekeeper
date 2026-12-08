// A repository's surface in hashed mode (ADR 0037): package, symbol and keyword names and paths become the team key's
// tokens, as change sets' are (ADR 0019), so only surfaces hashed with the same key match on the server. Versions,
// version ranges, arity counts and shape hashes stay: they carry no names.
import type { Hasher, RepoSurface } from "@lanekeeper/protocol";

const entry = (h: Hasher, e: string) => (e === "." ? e : `./${h.path(e.replace(/^\.\//, ""))}`);

export function hashSurface(h: Hasher, s: RepoSurface): RepoSurface {
  return {
    ...s,
    hashed: true,
    produces: s.produces.map((p) => ({
      ...p,
      name: h.path(p.name),
      symbols: p.symbols.map((sym) => ({
        ...sym,
        name: h.name(sym.name),
        // The base symbol id, hashed as change sets hash theirs, so a hashed room matches hashed lanes (ADR 0037).
        ...(sym.id ? { id: h.symbolId(sym.id) } : {}),
        entry: entry(h, sym.entry),
        // Parameter names (accepted keywords, required parameters) are names too; a positional-only "" stays "".
        ...(sym.arity
          ? {
              arity: {
                ...sym.arity,
                ...(sym.arity.keywords ? { keywords: sym.arity.keywords.map(h.token) } : {}),
                ...(sym.arity.requiredPositional
                  ? { requiredPositional: sym.arity.requiredPositional.map((n) => (n ? h.token(n) : n)) }
                  : {}),
                ...(sym.arity.requiredKeywords
                  ? { requiredKeywords: sym.arity.requiredKeywords.map(h.token) }
                  : {}),
              },
            }
          : {}),
      })),
    })),
    consumes: s.consumes.map((u) => ({
      ...u,
      package: h.path(u.package),
      entry: entry(h, u.entry),
      symbol: h.name(u.symbol),
      paths: u.paths.map(h.path),
      ...(u.keywords ? { keywords: u.keywords.map(h.token) } : {}),
    })),
  };
}
