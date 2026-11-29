// Parses a synthetic 10k-file repo in memory and reports throughput (PLAN.md §29: initial index of 10k
// Tier-1 files < 15 s). Run: node packages/analysis/scripts/perf-parse.ts [count]
import { syntheticFiles } from "../../../e2e/fixtures/synthetic.ts";
import { parseFile } from "../src/parse/index.ts";

const count = Number(process.argv[2] ?? 10_000);
const files = syntheticFiles(count);
const bytes = files.reduce((n, f) => n + f.content.length, 0);
await parseFile(files[0]!.path, files[0]!.content); // load grammars outside the timed loop
const start = performance.now();
let symbols = 0;
let refs = 0;
for (const f of files) {
  const p = await parseFile(f.path, f.content);
  symbols += p.symbols.length;
  refs += p.refs.length;
}
const ms = performance.now() - start;
const rss = process.memoryUsage().rss / 1024 / 1024;
console.log(
  JSON.stringify({
    files: count,
    mb: +(bytes / 1e6).toFixed(1),
    ms: Math.round(ms),
    filesPerSec: Math.round((count / ms) * 1000),
    symbols,
    refs,
    rssMb: Math.round(rss),
  }),
);
