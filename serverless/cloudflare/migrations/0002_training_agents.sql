CREATE TABLE training_agents (
  id TEXT PRIMARY KEY,
  studio TEXT NOT NULL UNIQUE,
  token_sha256 TEXT NOT NULL UNIQUE,
  enabled INTEGER NOT NULL DEFAULT 1,
  registered_at INTEGER NOT NULL,
  last_seen INTEGER,
  hostname TEXT,
  project_dir TEXT,
  capabilities TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE training_targets (
  chat_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  update_id INTEGER NOT NULL,
  PRIMARY KEY (chat_id, user_id)
);

CREATE TABLE training_commands (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  command_json TEXT NOT NULL,
  action TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  message_id INTEGER,
  update_id INTEGER NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  first_delivery INTEGER,
  last_delivery INTEGER,
  deliveries INTEGER NOT NULL DEFAULT 0,
  result_json TEXT,
  completed_at INTEGER,
  notification_part INTEGER NOT NULL DEFAULT 0,
  notified INTEGER NOT NULL DEFAULT 0,
  notification_at INTEGER NOT NULL DEFAULT 0,
  notification_attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX training_queue ON training_commands(agent_id, completed_at, created_at);
CREATE INDEX training_notifications ON training_commands(notified, notification_at);
CREATE INDEX training_expiry ON training_commands(completed_at, first_delivery, expires_at);
