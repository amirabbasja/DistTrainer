CREATE TABLE studios (
  name TEXT PRIMARY KEY,
  mode TEXT NOT NULL DEFAULT 'off',
  options TEXT NOT NULL DEFAULT '{}',
  next_check INTEGER NOT NULL DEFAULT 0,
  last_status TEXT NOT NULL DEFAULT 'Unknown',
  failures INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);
CREATE INDEX studios_due ON studios(mode, next_check);

CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  studio TEXT NOT NULL,
  action TEXT NOT NULL,
  options TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  available_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  done_at INTEGER,
  error TEXT,
  message TEXT,
  notified INTEGER NOT NULL DEFAULT 0,
  notification_at INTEGER NOT NULL DEFAULT 0,
  notification_attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX jobs_due ON jobs(done_at, available_at);
CREATE INDEX jobs_notify ON jobs(notified, notification_at);

CREATE TABLE outbox (
  id TEXT PRIMARY KEY,
  message TEXT NOT NULL,
  available_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX outbox_due ON outbox(available_at);

CREATE TABLE locks (name TEXT PRIMARY KEY, owner TEXT, expires_at INTEGER NOT NULL DEFAULT 0);

CREATE TABLE lightning_sessions (
  id TEXT PRIMARY KEY,
  import_id TEXT NOT NULL,
  access_token TEXT NOT NULL,
  refresh_token TEXT NOT NULL,
  access_expires_at INTEGER NOT NULL,
  refresh_expires_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'ready',
  generation INTEGER NOT NULL DEFAULT 0
);
