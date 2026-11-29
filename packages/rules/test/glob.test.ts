import { describe, expect, it } from "vitest";
import { compileGlob, GLOB_CACHE_SIZE, globCacheSize, matchesGlob } from "../src/glob.ts";
import { evaluateEdit, parsePolicy } from "../src/policy/index.ts";

/** The regex translation globs used to compile to: the reference for what each glob means. */
function referenceRegExp(glob: string): RegExp {
  let re = "";
  let depth = 0;
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === "*" && glob[i + 1] === "*") {
      const slashBefore = i === 0 || glob[i - 1] === "/";
      const slashAfter = glob[i + 2] === "/";
      if (slashBefore && slashAfter) {
        re += "(?:.*/)?";
        i += 2;
      } else if (slashBefore && i + 2 === glob.length && i > 0) {
        re = `${re.slice(0, -1)}(?:/.*)?`;
        i += 1;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (ch === "*") re += "[^/]*";
    else if (ch === "?") re += "[^/]";
    else if (ch === "{" && glob.indexOf("}", i) > i) {
      re += "(?:";
      depth++;
    } else if (ch === "}" && depth > 0) {
      re += ")";
      depth--;
    } else if (ch === "," && depth > 0) re += "|";
    else re += /[.+^$()|[\]\\{}]/.test(ch) ? `\\${ch}` : ch;
  }
  return new RegExp(`^${re}$`);
}

/** A small deterministic PRNG, so a failure names a reproducible case. */
function rng(seed: number) {
  let s = seed;
  return (n: number) => {
    // mulberry32
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

const ms = (fn: () => void) => {
  const t = performance.now();
  fn();
  return performance.now() - t;
};

describe("glob matching", () => {
  it("means exactly what the regex translation meant", () => {
    const pick = rng(7);
    const globParts = ["a", "b", "/", "*", "**", "?", "{", "}", ",", ".", "**/", "/**"];
    const pathParts = ["a", "b", "/", ".", "ab", ",", "{", "}", "\n"];
    let compared = 0;
    for (let n = 0; n < 4000; n++) {
      const glob = Array.from({ length: 1 + pick(7) }, () => globParts[pick(globParts.length)]).join("");
      let reference: RegExp;
      try {
        reference = referenceRegExp(glob);
      } catch {
        continue; // an unbalanced group the old translation couldn't compile
      }
      for (let k = 0; k < 8; k++) {
        const path = Array.from({ length: pick(8) }, () => pathParts[pick(pathParts.length)]).join("");
        expect([glob, path, matchesGlob(path, glob)]).toEqual([glob, path, reference.test(path)]);
        compared++;
      }
    }
    expect(compared).toBeGreaterThan(20_000);
  });

  it("keeps an unclosed group from throwing (it closes at the end)", () => {
    expect(matchesGlob("src/a", "src/{a,{b}")).toBe(true);
    expect(matchesGlob("src/b}", "src/{a,{b}")).toBe(false);
  });

  it("matches the auditor's 45-character glob in well under 5 ms (it took 440 ms as a regex)", () => {
    const glob = `${Array(14).fill("**").join("/")}/zzz`;
    expect(glob).toHaveLength(45);
    const path = "src/app/features/billing/components/forms/inputs/fields/a/b/c/index.ts";
    compileGlob(glob);
    expect(ms(() => expect(matchesGlob(path, glob)).toBe(false))).toBeLessThan(5);
    expect(matchesGlob("src/a/zzz", glob)).toBe(true);
  });

  it("stays linear with many stars in one segment and with long paths", () => {
    const stars = `${Array(40).fill("*").join("a")}z`;
    expect(ms(() => expect(matchesGlob(`${"a".repeat(2000)}.ts`, stars)).toBe(false))).toBeLessThan(5);
    const deep = `${"**/".repeat(63)}x`;
    expect(ms(() => expect(matchesGlob(`${"a/".repeat(1000)}b`, deep)).toBe(false))).toBeLessThan(20);
  });

  it("evaluates a policy rule with a hostile glob quickly (55 s before)", () => {
    const { policy, error } = parsePolicy({
      rules: [{ id: "r", match: { paths: [`${Array(18).fill("**").join("/")}/zzz`] }, effect: "warn" }],
    });
    expect(error).toBeNull();
    const elapsed = ms(() =>
      evaluateEdit(policy, {
        file: `${"a/".repeat(20)}b.ts`,
        agentKind: "claude-code",
        laneId: "dashboard",
        heldClaims: [],
        lanes: [],
      }),
    );
    expect(elapsed).toBeLessThan(5);
  });

  it("refuses policy globs over the length or segment cap", () => {
    const rule = (glob: string) =>
      parsePolicy({ rules: [{ id: "r", match: { paths: [glob] }, effect: "warn" }] });
    expect(rule("a".repeat(513)).error).not.toBeNull();
    expect(rule(`${"a/".repeat(64)}b`).error).not.toBeNull();
    expect(rule("src/**/*.ts").error).toBeNull();
  });

  it("keeps a bounded cache of compiled globs", () => {
    for (let i = 0; i < GLOB_CACHE_SIZE * 3; i++) matchesGlob("src/a.ts", `src/${i}/**`);
    expect(globCacheSize()).toBeLessThanOrEqual(GLOB_CACHE_SIZE);
    // The most recent globs are still compiled once and reused.
    expect(compileGlob(`src/${GLOB_CACHE_SIZE * 3 - 1}/**`)).toBe(
      compileGlob(`src/${GLOB_CACHE_SIZE * 3 - 1}/**`),
    );
  });
});
