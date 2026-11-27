-- M14 (PLAN.md §25): agent usage per machine and day, uploaded by daemons with team sync on, and monthly budgets.
-- A user can only replace their own rows: the user is part of the key, not just the machine the client names.
CREATE TABLE usage_daily (
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  machine_id TEXT NOT NULL,
  day TEXT NOT NULL,
  model TEXT NOT NULL,
  agent TEXT NOT NULL,
  input_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  cache_read INTEGER NOT NULL,
  cache_write INTEGER NOT NULL,
  cost_usd REAL NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (repo_id, user_id, machine_id, day, model, agent)
);
CREATE INDEX usage_daily_org_day ON usage_daily (org_id, day);

-- repo_id '' is the whole organization's budget.
CREATE TABLE budgets (
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  repo_id TEXT NOT NULL DEFAULT '',
  monthly_usd REAL NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (org_id, repo_id)
);
