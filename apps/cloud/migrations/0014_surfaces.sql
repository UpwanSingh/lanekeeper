-- Surfaces across repositories (ADR 0037): each repository's base-branch surface (metadata only, as uploaded), and
-- the org's index of which repository builds and which imports each package. One index row per package per
-- repository, not per use; the uses stay in the upload's JSON.
CREATE TABLE repo_surfaces (
  repo_id TEXT PRIMARY KEY REFERENCES repos(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  base_commit TEXT NOT NULL,
  base_committed_at TEXT NOT NULL,
  hashed INTEGER NOT NULL,
  json TEXT NOT NULL,
  uploaded_at TEXT NOT NULL
);

CREATE TABLE org_producers (
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  package TEXT NOT NULL,
  hashed INTEGER NOT NULL,
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  PRIMARY KEY (org_id, package, hashed, repo_id)
);

CREATE TABLE org_consumers (
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  package TEXT NOT NULL,
  hashed INTEGER NOT NULL,
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  PRIMARY KEY (org_id, package, hashed, repo_id)
);
CREATE INDEX idx_org_consumers_repo ON org_consumers(repo_id);
CREATE INDEX idx_org_producers_repo ON org_producers(repo_id);
