# Performance report

Generated 2026-11-25 by `pnpm perf` on darwin/arm64, Node 26.12.1, 10000 synthetic files (70% TS, 20% Python, 10% TSX).
Measured in-process (engine without the socket); the hook end-to-end budget is measured separately.

| metric | value | budget | |
|---|---:|---:|---|
| initialIndexMs | 6684 | 15000 | ok |
| laneRecomputeMs | 55 | 300 | ok |
| checkEditP95Ms | 4.3 | 40 | ok |
| rssMb | 224 | 250 | ok |
