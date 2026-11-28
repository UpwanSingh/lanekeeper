-- Pre-launch security fixes (ADR 0024).

-- The SSO issuer a directory-provisioned (SCIM) person may first sign in through: the org's connection when they
-- were provisioned, or the org's first connection when there was none yet. Repointing SSO at another issuer never
-- lets that issuer sign in as people the directory provisioned under the old one.
ALTER TABLE scim_users ADD COLUMN sso_issuer TEXT;

-- Who created the org: one Team trial per person, and a cap on the orgs a person owns.
ALTER TABLE orgs ADD COLUMN created_by TEXT;
CREATE INDEX idx_orgs_created_by ON orgs(created_by);

-- Paddle checkouts this server opened. A subscription is bound to the org whose checkout created it, so a
-- subscription paid elsewhere can't name an org (and later downgrade it by being cancelled).
CREATE TABLE billing_checkouts (
  transaction_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL
);

-- The last day the daily job finished an org's archive and retention; it works through orgs in bounded batches.
ALTER TABLE audit_state ADD COLUMN daily_done_on TEXT;
