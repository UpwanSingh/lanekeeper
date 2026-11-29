-- M11: billing, Slack and the dashboard's history.

-- Trial and grace: Team features work until the later of these (PLAN.md §22).
ALTER TABLE orgs ADD COLUMN trial_ends_at TEXT;
ALTER TABLE orgs ADD COLUMN grace_until TEXT;

CREATE TABLE subscriptions (
  org_id TEXT PRIMARY KEY REFERENCES orgs(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  provider_customer_id TEXT,
  provider_sub_id TEXT UNIQUE,
  -- The subscription's price (monthly or yearly), for seat updates.
  price_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('trialing', 'active', 'past_due', 'paused', 'canceled')),
  plan TEXT NOT NULL CHECK (plan IN ('free', 'team', 'enterprise')),
  seats INTEGER NOT NULL DEFAULT 0,
  current_period_end TEXT,
  updated_at TEXT NOT NULL,
  -- Provider events arrive out of order: only newer ones change the row.
  last_event_at TEXT NOT NULL
);

-- Webhook deliveries already applied (idempotency).
CREATE TABLE webhook_events (
  provider TEXT NOT NULL,
  event_id TEXT NOT NULL,
  received_at TEXT NOT NULL,
  PRIMARY KEY (provider, event_id)
);

CREATE TABLE slack_installs (
  org_id TEXT PRIMARY KEY REFERENCES orgs(id) ON DELETE CASCADE,
  team_id TEXT NOT NULL,
  team_name TEXT NOT NULL,
  -- AES-GCM with the SECRETS_KEY Worker secret: iv.ciphertext, base64.
  bot_token_enc TEXT NOT NULL,
  channel_id TEXT,
  channel_name TEXT,
  settings_json TEXT NOT NULL DEFAULT '{}',
  installed_by TEXT NOT NULL,
  installed_at TEXT NOT NULL
);

-- What was sent where, for grouping and rate limiting.
CREATE TABLE notifications (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  sent_at TEXT NOT NULL,
  UNIQUE (org_id, dedupe_key)
);

CREATE INDEX idx_notifications_org ON notifications(org_id, sent_at);
