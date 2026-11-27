# Performance report

Generated 2026-11-27 by `pnpm perf` on darwin/arm64, Node 26.13.1, 10000 synthetic files (70% TS, 20% Python, 10% TSX).
Measured in-process (engine without the socket); the hook end-to-end budget is measured separately.

| metric | value | budget | |
|---|---:|---:|---|
| initialIndexMs | 6325 | 15000 | ok |
| laneRecomputeMs | 62 | 300 | ok |
| checkEditP95Ms | 4.5 | 40 | ok |
| rssMb | 194 | 250 | ok |
