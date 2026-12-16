CREATE TABLE IF NOT EXISTS notification_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(user_id),
  related_type TEXT NOT NULL,
  related_id TEXT NOT NULL,
  subscribed INTEGER DEFAULT 1,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(user_id, related_type, related_id)
);

CREATE INDEX IF NOT EXISTS idx_notif_subscriptions_user
  ON notification_subscriptions(user_id);

CREATE INDEX IF NOT EXISTS idx_notif_subscriptions_record
  ON notification_subscriptions(related_type, related_id);
