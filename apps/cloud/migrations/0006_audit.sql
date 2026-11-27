-- M14 (PLAN.md §24): the organization's tamper-evident audit log. Each event's hash is
-- sha256(prev_hash + canonical_json({ seq, at, type, actor, data })); the first event links to the anchor.
CREATE TABLE audit_events (
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  at TEXT NOT NULL,
  type TEXT NOT NULL,
  -- A user id, or "system" (billing webhooks, the room, scheduled jobs).
  actor TEXT NOT NULL,
  data_json TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL,
  PRIMARY KEY (org_id, seq)
);
CREATE INDEX audit_events_org_at ON audit_events (org_id, at);

-- Per org: where the chain starts after retention removed older events (the last removed event's seq and hash), the
-- retention period chosen by an owner (null: the plan's default), and the last day archived as JSONL.
CREATE TABLE audit_state (
  org_id TEXT PRIMARY KEY REFERENCES orgs(id) ON DELETE CASCADE,
  anchor_seq INTEGER NOT NULL DEFAULT 0,
  anchor_hash TEXT NOT NULL DEFAULT '0000000000000000000000000000000000000000000000000000000000000000',
  retention_days INTEGER,
  archived_through TEXT
);
