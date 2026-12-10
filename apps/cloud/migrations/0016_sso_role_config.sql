-- Roles from the identity provider's groups (ADR 0039): one mapping per org, replaced as a whole.

CREATE TABLE sso_role_config (
  org_id TEXT PRIMARY KEY REFERENCES orgs(id) ON DELETE CASCADE,
  -- {claim, authoritative, mappings: [{group, role: admin | member}]}, validated on read.
  config_json TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
