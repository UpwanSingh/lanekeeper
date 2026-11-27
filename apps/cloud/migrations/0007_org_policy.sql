-- M14 (PLAN.md §23): the organization's policy, in the same YAML as .lanekeeper/policy.yml. Machines with team sync
-- fetch it and enforce it ahead of each repository's own rules.
CREATE TABLE org_policies (
  org_id TEXT PRIMARY KEY REFERENCES orgs(id) ON DELETE CASCADE,
  yaml TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
