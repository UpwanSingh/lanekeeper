// WCAG 2.2 AA contrast of every text/background pair the design uses (DESIGN.md §3), computed from the values
// in the shared token file (packages/ui/src/tokens.css) so the check can't drift from the tokens. Exits 1 on any failure.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const css = readFileSync(
  fileURLToPath(new URL("../../../packages/ui/src/tokens.css", import.meta.url)),
  "utf8",
);

/** Value of a custom property in the light (`:root {`) or dark (`[data-theme="dark"] {`) block. */
function token(name: string, theme: "light" | "dark" = "light"): string {
  const block =
    theme === "light" ? /:root \{([\s\S]*?)\n\}/g : /:root\[data-theme="dark"\] \{([\s\S]*?)\n\}/g;
  const body = [...css.matchAll(block)].map((m) => m[1]).join("\n");
  const raw = new RegExp(`--${name}:\\s*([^;]+);`).exec(body)?.[1]?.trim();
  if (!raw) return theme === "dark" ? token(name, "light") : fail(`token --${name} not found`);
  const ref = /^var\(--([\w-]+)\)$/.exec(raw);
  return ref ? token(ref[1]!, theme) : raw;
}

function fail(message: string): never {
  throw new Error(message);
}

function luminance(hex: string): number {
  const v = hex.replace("#", "");
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = Number.parseInt(v.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

type Pair = { what: string; fg: string; bg: string; min: number };
const TEXT = 4.5;
const UI = 3;
const pairs: Pair[] = [];
for (const theme of ["light", "dark"] as const) {
  const t = (n: string) => token(n, theme);
  pairs.push(
    { what: `${theme}: body text on page`, fg: t("text"), bg: t("bg"), min: TEXT },
    { what: `${theme}: body text on surface`, fg: t("text"), bg: t("surface"), min: TEXT },
    { what: `${theme}: secondary text on page`, fg: t("text-2"), bg: t("bg"), min: TEXT },
    { what: `${theme}: secondary text on surface`, fg: t("text-2"), bg: t("surface"), min: TEXT },
    { what: `${theme}: high severity bar on surface`, fg: t("red"), bg: t("surface"), min: UI },
    { what: `${theme}: warn severity bar on surface`, fg: t("amber"), bg: t("surface"), min: UI },
    { what: `${theme}: info severity bar on surface`, fg: t("blue"), bg: t("surface"), min: UI },
    { what: `${theme}: focus ring on page`, fg: t("focus"), bg: t("bg"), min: UI },
    { what: `${theme}: borders on page (UI)`, fg: t("text"), bg: t("bg"), min: UI },
  );
}
const asphalt = token("asphalt");
pairs.push(
  { what: "primary button text on marking", fg: asphalt, bg: token("marking"), min: TEXT },
  { what: "code text on asphalt", fg: token("astro-code-foreground"), bg: asphalt, min: TEXT },
  { what: "code strings (marking) on asphalt", fg: token("marking"), bg: asphalt, min: TEXT },
  { what: "code comments on asphalt", fg: token("astro-code-token-comment"), bg: asphalt, min: TEXT },
  { what: "clash tag text on signal red", fg: "#ECEAE4", bg: token("signal-red"), min: TEXT },
  { what: "resolved tag text on signal green", fg: "#ECEAE4", bg: token("signal-green"), min: TEXT },
  { what: "hero plate text on asphalt-2", fg: "#ECEAE4", bg: token("asphalt-2"), min: TEXT },
);

let failed = 0;
for (const p of pairs) {
  const ratio = contrast(p.fg, p.bg);
  const ok = ratio >= p.min;
  if (!ok) failed++;
  console.log(
    `${ok ? "ok  " : "FAIL"} ${ratio.toFixed(2).padStart(5)}:1 (min ${p.min})  ${p.what}  ${p.fg} on ${p.bg}`,
  );
}
if (failed) {
  console.error(`\n${failed} pair(s) below WCAG AA`);
  process.exit(1);
}
