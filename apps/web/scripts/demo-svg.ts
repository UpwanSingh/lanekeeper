// The README's demo image: the real CLI (`lk status`, then `lk explain`) run on the home page's login() example
// (example.ts), rendered as a terminal in DESIGN.md's dark colors to public/demo.svg. It starts a daemon, so it runs
// by hand (`pnpm --filter web run demo-svg`), not in every build; the output is whatever the CLI prints that day.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeRepo } from "../../../e2e/fixtures/make-repo.ts";
import { BASE_AUTH, BERLIN_REPORT, MOSCOW_AUTH } from "./example.ts";

const BIN = fileURLToPath(new URL("../../../packages/cli/src/bin.ts", import.meta.url));
const OUT = fileURLToPath(new URL("../public/demo.svg", import.meta.url));

const COLS = 92;
const FONT = 14;
const CHAR = FONT * 0.64;
const LINE = 21;
const PAD = 28;
const BAR = 36;

const C = {
  bg: "#141517",
  bar: "#1E1F22",
  border: "#3A3C40",
  text: "#ECEAE4",
  dim: "#A3A39E",
  marking: "#F2B705",
  red: "#E5483A",
};

type Seg = { text: string; color?: string; bold?: boolean };

function capture(): { status: string; explain: string; id: string } {
  const home = mkdtempSync(join(tmpdir(), "lk-demo-home-"));
  const repo = makeRepo({ "src/auth.ts": BASE_AUTH });
  const lk = (...args: string[]) => {
    const r = spawnSync(process.execPath, [BIN, ...args], {
      cwd: repo.dir,
      encoding: "utf8",
      env: { ...process.env, NO_COLOR: "1", LANEKEEPER_HOME: home },
    });
    if (r.status !== 0) throw new Error(`lk ${args.join(" ")} exited ${r.status}: ${r.stderr}`);
    return r.stdout.replace(/\s+$/, "");
  };
  try {
    repo.addWorktree("moscow").write({ "src/auth.ts": MOSCOW_AUTH });
    repo.addWorktree("berlin").write({ "src/report.ts": BERLIN_REPORT });
    const status = lk("status");
    const id = /\[([0-9a-f]{7})\]/.exec(status)?.[1];
    if (!id) throw new Error(`lk status reported no clash:\n${status}`);
    return { status, explain: lk("explain", id), id };
  } finally {
    spawnSync(process.execPath, [BIN, "daemon", "stop"], {
      cwd: repo.dir,
      env: { ...process.env, LANEKEEPER_HOME: home },
    });
    repo.cleanup();
    rmSync(home, { recursive: true, force: true });
  }
}

/** Hard-wraps at COLS on spaces; continuation lines keep the line's indent plus two. */
function wrap(line: string): string[] {
  if (line.length <= COLS) return [line];
  const indent = " ".repeat((/^ */.exec(line)?.[0].length ?? 0) + 2);
  const out: string[] = [];
  let rest = line;
  while (rest.length > COLS) {
    const cut = rest.lastIndexOf(" ", COLS);
    const at = cut > indent.length ? cut : COLS;
    out.push(rest.slice(0, at));
    rest = indent + rest.slice(at).trimStart();
  }
  return [...out, rest];
}

/** Colors by what the CLI prints: severities in signal red, section and column headers dimmed. */
function paint(line: string): Seg[] {
  if (/^(LANES|CLASHES)/.test(line) || /^ {2}lane +branch +agents/.test(line)) {
    return line
      .split(/(\d+ high)/)
      .map((t) =>
        /^\d+ high$/.test(t) ? { text: t, color: C.red, bold: true } : { text: t, color: C.dim, bold: true },
      );
  }
  const parts = line.split(/(\bHIGH\b|\bR\d+ [A-Z_]+\b|^Lanekeeper\b|^Suggestion:)/);
  return parts.map((t) => {
    if (t === "HIGH") return { text: t, color: C.red, bold: true };
    if (/^R\d+ [A-Z_]+$/.test(t) || t === "Lanekeeper" || t === "Suggestion:") return { text: t, bold: true };
    return { text: t };
  });
}

const esc = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

function font(weight: 400 | 600): string {
  const file = fileURLToPath(
    import.meta.resolve(`@fontsource/overpass-mono/files/overpass-mono-latin-${weight}-normal.woff2`),
  );
  const data = readFileSync(file).toString("base64");
  return `@font-face{font-family:"Overpass Mono";font-weight:${weight};src:url(data:font/woff2;base64,${data}) format("woff2")}`;
}

function render({ status, explain, id }: { status: string; explain: string; id: string }): string {
  const rows: Seg[][] = [];
  const prompt = (cmd: string) =>
    rows.push([
      { text: "$ ", color: C.marking, bold: true },
      { text: cmd, bold: true },
    ]);
  prompt("lk status");
  for (const l of status.split("\n").flatMap(wrap)) rows.push(paint(l));
  rows.push([{ text: "" }]);
  prompt(`lk explain ${id}`);
  for (const l of explain.split("\n").flatMap(wrap)) rows.push(paint(l));

  const width = Math.ceil(PAD * 2 + COLS * CHAR);
  const height = BAR + PAD + rows.length * LINE + PAD - (LINE - FONT);
  const text = rows
    .map((segs, i) => {
      const y = BAR + PAD + FONT + i * LINE;
      const spans = segs
        .filter((s) => s.text)
        .map(
          (s) =>
            `<tspan${s.color ? ` fill="${s.color}"` : ""}${s.bold ? ' font-weight="600"' : ""}>${esc(s.text)}</tspan>`,
        )
        .join("");
      return spans ? `<text x="${PAD}" y="${y}">${spans}</text>` : "";
    })
    .filter(Boolean)
    .join("\n");
  const plain = `$ lk status\n${status}\n\n$ lk explain ${id}\n${explain}`;
  const dash = Array.from(
    { length: Math.ceil(width / 40) },
    (_, i) => `<rect x="${i * 40}" y="${BAR - 3}" width="24" height="3" fill="${C.marking}"/>`,
  ).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="t d">
<title id="t">Lanekeeper catching a signature clash between two lanes</title>
<desc id="d">${esc(plain)}</desc>
<style>${font(400)}${font(600)}text{font-family:"Overpass Mono",ui-monospace,Menlo,Consolas,monospace;font-size:${FONT}px;fill:${C.text};white-space:pre;font-variant-ligatures:none;font-feature-settings:"liga" 0,"calt" 0}</style>
<rect width="${width}" height="${height}" rx="6" fill="${C.bg}" stroke="${C.border}"/>
<path d="M0 6a6 6 0 0 1 6-6h${width - 12}a6 6 0 0 1 6 6v${BAR - 6}H0z" fill="${C.bar}"/>
${dash}
<text x="${PAD}" y="${BAR / 2 + 5}" fill="${C.dim}" font-size="12">two agents, two worktrees: moscow changes login(), berlin calls the old form</text>
<g xml:space="preserve">
${text}
</g>
</svg>
`;
}

writeFileSync(OUT, render(capture()));
console.log(`demo-svg: wrote ${OUT}`);
