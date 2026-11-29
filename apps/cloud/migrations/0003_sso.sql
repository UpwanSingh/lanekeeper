-- M13: per-org single sign-on over OpenID Connect (PLAN.md §26; ADR 0015).

CREATE TABLE sso_connections (
  org_id TEXT PRIMARY KEY REFERENCES orgs(id) ON DELETE CASCADE,
  issuer TEXT NOT NULL,
  client_id TEXT NOT NULL,
  -- AES-GCM under SECRETS_KEY, like Slack bot tokens.
  client_secret_enc TEXT NOT NULL,
  -- Comma-separated email domains whose users may join on first sign-in (an IdP may allow open sign-up).
  allowed_domains TEXT NOT NULL,
  -- Admins and members must use this connection to reach the org from a browser (owners are exempt).
  enforced INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- Who an IdP subject is in this org. Subjects are unique per issuer only, and identities are never matched by
-- email: without domain verification an org's IdP could assert anyone's address.
CREATE TABLE sso_identities (
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (org_id, issuer, subject)
);

-- The org a browser session signed in to through SSO (null for GitHub sign-in). Tokens and device codes inherit it
-- from the session that minted or approved them, so an enforced org can't be reached through a token minted by a
-- non-SSO session.
ALTER TABLE web_sessions ADD COLUMN sso_org_id TEXT;
ALTER TABLE api_tokens ADD COLUMN sso_org_id TEXT;
ALTER TABLE device_codes ADD COLUMN sso_org_id TEXT;
