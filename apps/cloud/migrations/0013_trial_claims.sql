-- Who has had the Team trial, by a keyed hash of the GitHub account id (HMAC with SECRETS_KEY) and nothing else.
-- Written when an org or an account is deleted, so deleting can't renew the trial; orgs.created_by covers the rest.
CREATE TABLE trial_claims (
  github_hash TEXT PRIMARY KEY,
  claimed_at TEXT NOT NULL
);
