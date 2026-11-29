-- M14 (PLAN.md §26): SCIM 2.0 directory sync. An org's identity provider provisions and deprovisions its people
-- with a per-org bearer token (stored hashed).
CREATE TABLE scim_tokens (
  org_id TEXT PRIMARY KEY REFERENCES orgs(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT
);

-- A provisioned person: the SCIM id we assigned, the Lanekeeper user behind it, and what the IdP sent.
CREATE TABLE scim_users (
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- Lowercased: SCIM userName is compared case-insensitively.
  user_name TEXT NOT NULL,
  external_id TEXT,
  active INTEGER NOT NULL,
  resource_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, user_name)
);
