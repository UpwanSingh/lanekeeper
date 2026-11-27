-- M14 (PLAN.md §26): SAML (and any other IdP protocol) through WorkOS, beside direct OpenID Connect. For a WorkOS
-- connection, client_id is the WorkOS client id, client_secret_enc the WorkOS API key, and provider_org the WorkOS
-- organization whose connections may sign people in to this org.
ALTER TABLE sso_connections ADD COLUMN kind TEXT NOT NULL DEFAULT 'oidc';
ALTER TABLE sso_connections ADD COLUMN provider_org TEXT;
