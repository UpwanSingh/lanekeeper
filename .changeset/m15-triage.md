---
"lanekeeper": minor
---

Blast-radius triage (M15): every lane and pull request gets a tier, contained, coordinated or needs a human, from what it changes that other code can feel: exported APIs with their uses on main and in other lanes, migrations, dependencies and clashes. `lk triage` and the MCP tool `lanekeeper_triage` show it; the GitHub Action adds it to its comment, sends it to the team dashboard, sets the `triage-tier` output and can fail the job with the new `fail-on-triage` input (off by default). R4 no longer reports two lanes that end with the same file, and two commands starting the daemon at once no longer fail on Windows.
