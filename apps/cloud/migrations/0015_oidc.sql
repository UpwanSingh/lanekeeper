-- The GitHub Action signs in with its run's OIDC token (ADR 0038). An org trusts a GitHub repository by its numeric
-- ids, approved once by an owner or admin from a pending request; names are kept only to show.
CREATE TABLE oidc_trust (
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  github_repository_id TEXT NOT NULL,
  github_owner_id TEXT NOT NULL,
  repository TEXT NOT NULL,
  approved_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (org_id, github_repository_id)
);

CREATE TABLE oidc_requests (
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  github_repository_id TEXT NOT NULL,
  github_owner_id TEXT NOT NULL,
  repository TEXT NOT NULL,
  workflow TEXT,
  last_at TEXT NOT NULL,
  PRIMARY KEY (org_id, github_repository_id)
);
