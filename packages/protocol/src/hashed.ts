// Hashed-metadata sync (`sync.hashedSymbols`; PLAN.md §2 principle 4, Enterprise; ADR 0019). Instead of file paths
// and symbol names, machines send keyed hashes: each path segment and each part of a qualified name becomes
// `~` + 16 hex characters of HMAC-SHA256 under the team's key (`.lanekeeper/sync.key`, which the team has and the
// server never sees). The same key gives the same hashes on every machine, so the rules still compare equal names
// as equal; directory structure survives (segment by segment), and each machine turns hashes back into names it
// knows with the dictionary its hasher builds. The segments `packages`, `apps`, `services` and `libs` stay plain
// wherever they are: the rules scope routes by workspace package, and the room runs them on hashed paths. Pure
// TypeScript, like the rest of this package.
import { sha256Bytes } from "./hash.ts";
import { parseSymbolId } from "./ids.ts";
import type { LaneChangeSet, SpecialChange } from "./model.ts";

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
const encoder = new TextEncoder();
const TOKEN = /^~[0-9a-f]{16}$/;
const ANY_TOKEN = /~[0-9a-f]{16}/g;
/** Path segments kept plain (the workspace roots `routeScope` in the rules looks for), in paths and globs alike. */
const WORKSPACE_ROOTS = new Set(["packages", "apps", "services", "libs"]);

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** HMAC-SHA256 (RFC 2104) with a hex key, as hex. */
export function hmacSha256Hex(keyHex: string, message: string): string {
  let key = hexToBytes(keyHex);
  if (key.length > 64) key = sha256Bytes(key);
  const block = new Uint8Array(64);
  block.set(key);
  const pad = (byte: number, tail: Uint8Array) => {
    const buf = new Uint8Array(64 + tail.length);
    for (let i = 0; i < 64; i++) buf[i] = block[i]! ^ byte;
    buf.set(tail, 64);
    return buf;
  };
  const inner = sha256Bytes(pad(0x36, encoder.encode(message)));
  return Array.from(sha256Bytes(pad(0x5c, inner)), (b) => HEX[b]).join("");
}

export interface Hasher {
  /** 16 hex characters that identify the key without revealing it; machines in one room must agree on it. */
  readonly fingerprint: string;
  /** One name or path segment (already-hashed tokens pass through). */
  token(value: string): string;
  /** A "/"-separated path, segment by segment. */
  path(value: string): string;
  /** A "."-separated qualified name, part by part. */
  name(value: string): string;
  /** `lang:path#qualifiedName` with the path and the name hashed (anything else becomes one token). */
  symbolId(value: string): string;
  /** A claim glob with its literal segments hashed; null when a segment mixes a wildcard with a name. */
  glob(value: string): string | null;
  changeSet(cs: LaneChangeSet): LaneChangeSet;
  /** Every token this hasher produced, back to its plain value. */
  readonly dictionary: ReadonlyMap<string, string>;
  /** Tokens added to the dictionary after its first `since` entries. */
  added(since: number): string[];
}

/** A "/"-separated path or glob, each segment through `segment` except workspace roots. */
function segments(value: string, segment: (s: string) => string): string {
  return value
    .split("/")
    .map((s) => (s === "" || WORKSPACE_ROOTS.has(s) ? s : segment(s)))
    .join("/");
}

/**
 * A route path with literal segments hashed and parameters kept: `:id`, `{id}`, `<int:id>`, `[id]` and wildcards
 * (`*`, `*rest`), the forms `normalizeRoutePath` in the rules treats as parameters.
 */
function routePath(h: Hasher, path: string): string {
  return path
    .split("/")
    .map((s) => (s === "" || /^(:|\*|\{.*\}$|<.*>$|\[.*\]$)/.test(s) ? s : h.token(s)))
    .join("/");
}

/** A name part; a leading `#` (a private member) stays, since the rules read it. */
function namePart(h: Hasher, s: string): string {
  return s === "" ? s : s.startsWith("#") ? `#${h.token(s.slice(1))}` : h.token(s);
}

export function createHasher(keyHex: string): Hasher {
  if (!/^[0-9a-fA-F]{64,}$/.test(keyHex) || keyHex.length % 2)
    throw new Error("the sync key must be at least 32 bytes of hex (64 characters)");
  const key = keyHex.toLowerCase();
  const dictionary = new Map<string, string>();
  const tokens = new Map<string, string>();
  const order: string[] = [];
  const h: Hasher = {
    fingerprint: hmacSha256Hex(key, "lanekeeper sync key fingerprint").slice(0, 16),
    token(value) {
      if (TOKEN.test(value)) return value;
      let t = tokens.get(value);
      if (!t) {
        t = `~${hmacSha256Hex(key, value).slice(0, 16)}`;
        tokens.set(value, t);
        dictionary.set(t, value);
        order.push(t);
      }
      return t;
    },
    path: (value) => segments(value, h.token),
    name: (value) =>
      value
        .split(".")
        .map((s) => namePart(h, s))
        .join("."),
    symbolId(value) {
      const p = parseSymbolId(value);
      return p ? `${p.lang}:${h.path(p.file)}#${h.name(p.qualifiedName)}` : h.token(value);
    },
    glob(value) {
      if (value.split("/").some((s) => s !== "*" && s !== "**" && /[*?[\]{}]/.test(s))) return null;
      return segments(value, (s) => (s === "*" || s === "**" ? s : h.token(s)));
    },
    changeSet(cs) {
      // Parameter names: R2 matches a call's keywords against them (an empty positional-only name stays empty).
      const arity = <
        A extends { keywords?: string[] | null; requiredPositional?: string[]; requiredKeywords?: string[] },
      >(
        a: A,
      ): A => ({
        ...a,
        ...(a.keywords ? { keywords: a.keywords.map(h.token) } : {}),
        ...(a.requiredPositional
          ? { requiredPositional: a.requiredPositional.map((n) => (n ? h.token(n) : n)) }
          : {}),
        ...(a.requiredKeywords ? { requiredKeywords: a.requiredKeywords.map(h.token) } : {}),
      });
      const special = (s: SpecialChange): SpecialChange => {
        const file = h.path(s.file);
        switch (s.kind) {
          case "migration":
            return { ...s, file, ...(s.dir ? { dir: h.path(s.dir) } : {}), tables: s.tables.map(h.token) };
          case "dependency":
            // Versions can name private packages (`git+ssh://…/acme-billing.git`); R8 only compares them.
            return {
              ...s,
              file,
              name: h.token(s.name),
              ...(s.before !== undefined ? { before: h.token(s.before) } : {}),
              ...(s.after !== undefined ? { after: h.token(s.after) } : {}),
            };
          case "env":
            // The value hash is unkeyed, so guesses could be checked against it; keyed, it still compares equal.
            return {
              ...s,
              file,
              name: h.token(s.name),
              ...(s.valueHash !== undefined ? { valueHash: h.token(s.valueHash) } : {}),
            };
          case "route":
            return { ...s, file, path: routePath(h, s.path) };
          case "lockfile":
            return { ...s, file };
        }
      };
      return {
        ...cs,
        files: cs.files.map((f) => ({
          ...f,
          path: h.path(f.path),
          ...(f.oldPath ? { oldPath: h.path(f.oldPath) } : {}),
          // Unkeyed, a guessed file could be checked against it; keyed, equal files still compare equal.
          ...(f.contentHash ? { contentHash: h.token(f.contentHash) } : {}),
        })),
        symbolChanges: cs.symbolChanges.map((c) => ({
          ...c,
          symbolId: h.symbolId(c.symbolId),
          ...(c.renamedTo ? { renamedTo: h.symbolId(c.renamedTo) } : {}),
          ...(c.arityBefore ? { arityBefore: arity(c.arityBefore) } : {}),
          ...(c.arityAfter ? { arityAfter: arity(c.arityAfter) } : {}),
        })),
        referencesAdded: cs.referencesAdded.map((r) => ({
          ...r,
          fromSymbolId: r.fromSymbolId === null ? null : h.symbolId(r.fromSymbolId),
          file: h.path(r.file),
          targetName: h.name(r.targetName),
          ...(r.resolved ? { resolved: h.symbolId(r.resolved) } : {}),
          ...(r.keywords ? { keywords: r.keywords.map(h.token) } : {}),
        })),
        special: cs.special.map(special),
      };
    },
    dictionary,
    added: (since) => order.slice(since),
  };
  return h;
}

/** Every hash token in a value's strings. */
export function tokensIn(value: unknown, into = new Set<string>()): Set<string> {
  if (typeof value === "string") for (const t of value.match(ANY_TOKEN) ?? []) into.add(t);
  else if (Array.isArray(value)) for (const v of value) tokensIn(v, into);
  else if (value && typeof value === "object") for (const v of Object.values(value)) tokensIn(v, into);
  return into;
}

/** Text with every hash token this dictionary knows replaced by its plain value (unknown tokens stay). */
export function unhashText(text: string, dictionary: ReadonlyMap<string, string>): string {
  return text.replace(ANY_TOKEN, (t) => dictionary.get(t) ?? t);
}

/** A value (change set, claim, lane) with every string's known tokens turned back into plain values. */
export function unhashDeep<T>(value: T, dictionary: ReadonlyMap<string, string>): T {
  if (typeof value === "string") return unhashText(value, dictionary) as T;
  if (Array.isArray(value)) return value.map((v) => unhashDeep(v, dictionary)) as T;
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, unhashDeep(v, dictionary)])) as T;
  return value;
}
