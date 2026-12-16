-- =================================================================
-- SAFE, REPEATABLE D1 MIGRATION
-- Adds notification subscriptions and ensures GM has its documented
-- full-access permissions without changing other role customizations.
-- =================================================================

-- The production movement index is already unique; do not drop/recreate it.
CREATE UNIQUE INDEX IF NOT EXISTS idx_inventory_movements_movement_id ON inventory_movements(movement_id);

-- Notifications
CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(user_id),
  title TEXT NOT NULL,
  body TEXT,
  type TEXT DEFAULT 'info',
  category TEXT DEFAULT 'general',
  related_type TEXT,
  related_id TEXT,
  is_read INTEGER DEFAULT 0,
  read_at TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  expires_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id);
CREATE INDEX IF NOT EXISTS idx_notifications_user_read ON notifications(user_id, is_read);
CREATE INDEX IF NOT EXISTS idx_notifications_created ON notifications(created_at);

CREATE TABLE IF NOT EXISTS notification_preferences (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(user_id),
  category TEXT NOT NULL,
  in_app INTEGER DEFAULT 1,
  email INTEGER DEFAULT 0,
  UNIQUE(user_id, category)
);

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

-- Chat system
CREATE TABLE IF NOT EXISTS chat_groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  description TEXT,
  photo_url TEXT,
  created_by TEXT NOT NULL REFERENCES users(user_id),
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_chat_groups_created_by ON chat_groups(created_by);

CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_type TEXT NOT NULL DEFAULT 'direct',
  name TEXT,
  group_id INTEGER REFERENCES chat_groups(id),
  is_group INTEGER DEFAULT 0,
  created_by TEXT NOT NULL REFERENCES users(user_id),
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_conversations_updated ON conversations(updated_at);
CREATE INDEX IF NOT EXISTS idx_conversations_group ON conversations(group_id);

CREATE TABLE IF NOT EXISTS chat_group_members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id INTEGER NOT NULL REFERENCES chat_groups(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(user_id),
  role TEXT DEFAULT 'member',
  joined_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(group_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_chat_group_members_group ON chat_group_members(group_id);
CREATE INDEX IF NOT EXISTS idx_chat_group_members_user ON chat_group_members(user_id);

CREATE TABLE IF NOT EXISTS conversation_participants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(user_id),
  joined_at TEXT DEFAULT CURRENT_TIMESTAMP,
  last_read_at TEXT,
  is_muted INTEGER DEFAULT 0,
  is_pinned INTEGER DEFAULT 0,
  left_at TEXT,
  UNIQUE(conversation_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_conv_participants_user ON conversation_participants(user_id);
CREATE INDEX IF NOT EXISTS idx_conv_participants_pinned ON conversation_participants(user_id, is_pinned);
CREATE INDEX IF NOT EXISTS idx_conv_participants_left ON conversation_participants(left_at);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender_id TEXT NOT NULL REFERENCES users(user_id),
  body TEXT,
  message_type TEXT DEFAULT 'text',
  file_url TEXT,
  media_type TEXT,
  file_size INTEGER,
  replied_to INTEGER REFERENCES messages(id),
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  edited_at TEXT,
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages(sender_id);
CREATE INDEX IF NOT EXISTS idx_messages_replied_to ON messages(replied_to);

CREATE TABLE IF NOT EXISTS message_read_receipts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(user_id),
  read_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(message_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_read_receipts_message ON message_read_receipts(message_id);
CREATE INDEX IF NOT EXISTS idx_read_receipts_user ON message_read_receipts(user_id);

-- Purchase orders & limits
CREATE TABLE IF NOT EXISTS purchase_orders (
  id TEXT PRIMARY KEY,
  po_no TEXT UNIQUE NOT NULL,
  supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
  site_id INTEGER REFERENCES sites(id),
  created_by TEXT NOT NULL REFERENCES users(user_id),
  status TEXT DEFAULT 'draft',
  subtotal REAL DEFAULT 0,
  iva REAL DEFAULT 0,
  total REAL DEFAULT 0,
  currency TEXT DEFAULT 'CLP',
  pdf_url TEXT,
  notes TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_po_no ON purchase_orders(po_no);
CREATE INDEX IF NOT EXISTS idx_po_supplier ON purchase_orders(supplier_id);
CREATE INDEX IF NOT EXISTS idx_po_status ON purchase_orders(status);

CREATE TABLE IF NOT EXISTS po_quotes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  po_id TEXT NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  quote_id TEXT NOT NULL REFERENCES quotes(id),
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_po_quotes_po ON po_quotes(po_id);
CREATE INDEX IF NOT EXISTS idx_po_quotes_quote ON po_quotes(quote_id);

CREATE TABLE IF NOT EXISTS po_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  po_id TEXT NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  quote_item_id INTEGER REFERENCES quote_items(id),
  product_id INTEGER REFERENCES products(id),
  geo TEXT,
  pn TEXT,
  description_es TEXT,
  quantity INTEGER DEFAULT 0,
  unit_price REAL DEFAULT 0,
  total_price REAL DEFAULT 0,
  received_qty INTEGER DEFAULT 0,
  status TEXT DEFAULT 'pending',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_po_items_po ON po_items(po_id);

CREATE TABLE IF NOT EXISTS purchase_limits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  limit_type TEXT NOT NULL,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  amount REAL NOT NULL,
  currency TEXT DEFAULT 'CLP',
  notify_role TEXT DEFAULT 'gm',
  active INTEGER DEFAULT 1,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_purchase_limits_scope ON purchase_limits(scope_type, scope_id);

CREATE TABLE IF NOT EXISTS purchase_limit_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  limit_id INTEGER NOT NULL REFERENCES purchase_limits(id) ON DELETE CASCADE,
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  spent_amount REAL DEFAULT 0,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_limit_usage_period ON purchase_limit_usage(limit_id, period_start);

-- Seed GM role and admin module permissions
INSERT OR IGNORE INTO roles (id, name, description, is_system)
VALUES ('gm', 'General Manager', 'ADMIN-equivalent full control over all modules. Notified on purchase limit breaches.', 1);

INSERT OR IGNORE INTO role_permissions (role_id, module_key, can_view, can_edit, can_approve, site_scope) VALUES
  ('admin', 'notifications', 1, 1, 1, 'all'),
  ('admin', 'chat', 1, 1, 1, 'all'),
  ('admin', 'purchase_orders', 1, 1, 1, 'all'),
  ('admin', 'purchase_limits', 1, 1, 1, 'all');

INSERT INTO role_permissions (role_id, module_key, can_view, can_edit, can_approve, site_scope) VALUES
  ('gm', 'req_create', 1, 1, 1, 'all'),
  ('gm', 'req_view', 1, 1, 1, 'all'),
  ('gm', 'req_approve', 1, 1, 1, 'all'),
  ('gm', 'quote_mgmt', 1, 1, 1, 'all'),
  ('gm', 'quote_approve', 1, 1, 1, 'all'),
  ('gm', 'quote_receive', 1, 1, 1, 'all'),
  ('gm', 'products', 1, 1, 1, 'all'),
  ('gm', 'stock', 1, 1, 1, 'all'),
  ('gm', 'stock_count', 1, 1, 1, 'all'),
  ('gm', 'movements', 1, 1, 1, 'all'),
  ('gm', 'fuel', 1, 1, 1, 'all'),
  ('gm', 'vehicle_tracking', 1, 1, 1, 'all'),
  ('gm', 'fleet_map', 1, 1, 1, 'all'),
  ('gm', 'assets', 1, 1, 1, 'all'),
  ('gm', 'system_integrations', 1, 1, 1, 'all'),
  ('gm', 'admin_val', 1, 1, 1, 'all'),
  ('gm', 'site_transfer', 1, 1, 1, 'all'),
  ('gm', 'notifications', 1, 1, 1, 'all'),
  ('gm', 'chat', 1, 1, 1, 'all'),
  ('gm', 'purchase_orders', 1, 1, 1, 'all'),
  ('gm', 'purchase_limits', 1, 1, 1, 'all')
ON CONFLICT(role_id, module_key) DO UPDATE SET
  can_view = excluded.can_view,
  can_edit = excluded.can_edit,
  can_approve = excluded.can_approve,
  site_scope = excluded.site_scope;
