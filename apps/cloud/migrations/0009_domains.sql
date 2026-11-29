-- M14 (PLAN.md §26): domains an org has proved it controls, by a DNS TXT record. A verified domain lets people
-- start single sign-on with their email address instead of the org's short name.
CREATE TABLE org_domains (
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  domain TEXT NOT NULL,
  token TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  verified_at TEXT,
  PRIMARY KEY (org_id, domain)
);
-- One org per verified domain.
CREATE UNIQUE INDEX org_domains_verified ON org_domains (domain) WHERE verified_at IS NOT NULL;
