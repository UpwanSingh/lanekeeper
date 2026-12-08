# Bench report

Generated 2026-12-08 by `pnpm bench`. 187 scenarios (33 realistic, from open-source snapshots).

**Gates:** high precision ≥ 0.95, high recall ≥ 0.85, warn precision ≥ 0.85, triage contained precision ≥ 0.99, plan overlap precision ≥ 0.8 — **passed**.

## By severity

| severity | TP | FP | FN | precision | recall |
|---|---:|---:|---:|---:|---:|
| high | 69 | 0 | 0 | 100.0% | 100.0% |
| warn | 53 | 0 | 2 | 100.0% | 96.4% |
| high (realistic only) | 14 | 0 | 0 | 100.0% | 100.0% |
| warn (realistic only) | 9 | 0 | 2 | 100.0% | 81.8% |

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
| R6/warn | 11 | 0 | 1 | 100.0% | 91.7% |
| R7/high | 6 | 0 | 0 | 100.0% | 100.0% |
| R7/warn | 2 | 0 | 0 | 100.0% | 100.0% |
| R8/warn | 8 | 0 | 0 | 100.0% | 100.0% |
| R9/warn | 10 | 0 | 1 | 100.0% | 90.9% |

## Triage tiers (PLAN-V3 F1)

375 labelled lanes. "contained" precision 100.0%, recall 99.1%: a lane wrongly called contained is the costly error.

| expected \ engine | contained | coordinated | needs_human | none |
|---|---:|---:|---:|---:|
| contained | 105 | 1 | 0 | 0 |
| coordinated | 0 | 108 | 12 | 0 |
| needs_human | 0 | 0 | 149 | 0 |

## Lane planner (PLAN-V3 F4)

33 realistic scenarios, each lane's work as a task written before the planner ran (`bench/plan-tasks.yml`). **Plan overlap precision 94.4% (gate 80.0%)**, recall 63.0%: 17 right, 1 wrong, 10 missed. Two lanes really overlap when they share a changed file or symbol or the scenario labels a clash between them; against shared changes only, precision is 66.7% and recall 63.2%. Footprint: 52 of 72 predicted targets were really changed (72.2%). 11 task(s) couldn't be predicted and would run last. The bench repositories have one commit, so co-change adds nothing here: this measures mentions only.

## Across repositories (R11, ADR 0037)

16 two-repository cases (`bench/cross-repo.yml`): a producer repository with one lane's edits and a consumer repository that uses its package, each with the verdict written by hand. **High precision 100.0% (gate 95.0%)**, recall 83.3%; warn precision 100.0% (gate 85.0%), recall 100.0%.

- `r11-py-required-param`: expected high on py:acme_auth/session.py#login, got none

## Scenarios that differ from expectations

- `r2-py-positional-after-rename-003`
  - triage a: expected coordinated, engine needs_human
- `r6-js-class-field-001`
  - triage a: expected coordinated, engine needs_human
- `r6-js-extends-001`
  - triage a: expected coordinated, engine needs_human
- `r6-js-unrelated-export-neg-001`
  - triage a: expected contained, engine coordinated
- `r6-py-dataclass-field-001`
  - triage a: expected coordinated, engine needs_human
- `r6-py-namedtuple-hint-001`
  - triage a: expected coordinated, engine needs_human
- `r6-ts-enum-member-001`
  - triage a: expected coordinated, engine needs_human
- `r6-ts-interface-field-001`
  - triage a: expected coordinated, engine needs_human
- `r6-ts-type-alias-001`
  - triage a: expected coordinated, engine needs_human
- `r6-tsx-props-001`
  - triage a: expected coordinated, engine needs_human
- `r6-tsx-theme-alias-001`
  - triage a: expected coordinated, engine needs_human
- `real-fst-env-redis-url-001`
  - missed R9/warn env:REDIS_URL
- `real-fst-items-public-field-001`
  - triage a: expected coordinated, engine needs_human
- `real-typer-error-kwarg-rename-001`
  - missed R6/warn py:typer/utils.py#AnnotatedParamWithDefaultValueError
- `real-zod-issuebase-field-001`
  - triage a: expected coordinated, engine needs_human
