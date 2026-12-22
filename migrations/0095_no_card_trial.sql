-- 7-day no-card free trial grants and lifecycle timestamps (one trial per normalized email hash).
-- Keying by SHA-256 of normalized lowercase email prevents delete-and-recreate trial resets while
-- keeping zero plaintext email PII after account deletion (`user_id` becomes NULL).
CREATE TABLE hosting_trials (
  email_hash TEXT PRIMARY KEY,
  user_id TEXT REFERENCES "user"(id) ON DELETE SET NULL,
  started_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL,
  reminder_sent_at INTEGER,
  paused_at INTEGER
);

CREATE INDEX idx_hosting_trials_user_id ON hosting_trials(user_id);
CREATE INDEX idx_hosting_trials_expiry ON hosting_trials(ends_at, paused_at);
