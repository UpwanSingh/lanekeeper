-- M14: an SSO sign-in's state works once. The callback records the state id; a second callback with the same
-- (stolen or replayed) state cookie is refused. Rows outlive the cookie's 10 minutes and are swept on each use.
CREATE TABLE sso_used_states (
  state_id TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL
);
