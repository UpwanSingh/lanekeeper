# Bench report

Generated 2026-11-26 by `pnpm bench`. 187 scenarios (33 realistic, from open-source snapshots).

**Gates:** high precision ≥ 0.95, high recall ≥ 0.85, warn precision ≥ 0.85 — **passed**.

## By severity

| severity | TP | FP | FN | precision | recall |
|---|---:|---:|---:|---:|---:|
| high | 69 | 0 | 0 | 100.0% | 100.0% |
| warn | 53 | 1 | 2 | 98.1% | 96.4% |
| high (realistic only) | 14 | 0 | 0 | 100.0% | 100.0% |
| warn (realistic only) | 9 | 1 | 2 | 90.0% | 81.8% |

## By rule

| rule / severity | TP | FP | FN | precision | recall |
|---|---:|---:|---:|---:|---:|
| R1/high | 4 | 0 | 0 | 100.0% | 100.0% |
| R1/warn | 10 | 0 | 0 | 100.0% | 100.0% |
| R2/high | 17 | 0 | 0 | 100.0% | 100.0% |
| R2/warn | 5 | 0 | 0 | 100.0% | 100.0% |
| R3/high | 18 | 0 | 0 | 100.0% | 100.0% |
| R4/high | 20 | 0 | 0 | 100.0% | 100.0% |
| R5/high | 4 | 0 | 0 | 100.0% | 100.0% |
| R5/warn | 7 | 0 | 0 | 100.0% | 100.0% |
| R6/warn | 11 | 1 | 1 | 91.7% | 91.7% |
| R7/high | 6 | 0 | 0 | 100.0% | 100.0% |
| R7/warn | 2 | 0 | 0 | 100.0% | 100.0% |
| R8/warn | 8 | 0 | 0 | 100.0% | 100.0% |
| R9/warn | 10 | 0 | 1 | 100.0% | 90.9% |

## Scenarios that differ from expectations

- `real-fst-env-redis-url-001`
  - missed R9/warn env:REDIS_URL
- `real-hono-httpexception-headers-neg-001`
  - unexpected R6/warn: The shape of class HTTPException is changing in lane a; lane b starts using it at src/middleware/ip-allow/index.ts:8.
- `real-typer-error-kwarg-rename-001`
  - missed R6/warn py:typer/utils.py#AnnotatedParamWithDefaultValueError
