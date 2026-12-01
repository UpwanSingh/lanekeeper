-- The clash-aware landing queue (M16, ADR 0032): one row per repository and base branch, holding the validated
-- LandingQueue (pull request numbers, commit ids, tiers and states; no code). `version` is the optimistic lock: a write
-- names the version it read and updates only that one, so two workflow runs can't both win.
CREATE TABLE landing_queues (
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  base_ref TEXT NOT NULL,
  version INTEGER NOT NULL,
  json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (repo_id, base_ref)
);

-- Pull requests that left a queue (landed or removed), for the dashboard's Landing view and the weekly report.
-- Kept as long as the org's other history.
CREATE TABLE landing_events (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  base_ref TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  head_sha TEXT NOT NULL,
  state TEXT NOT NULL,
  removed_because TEXT,
  attempts INTEGER NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX idx_landing_events_repo_at ON landing_events(repo_id, at);
