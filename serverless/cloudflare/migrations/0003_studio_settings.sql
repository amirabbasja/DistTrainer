CREATE TABLE studio_settings (
  name TEXT PRIMARY KEY,
  config_json TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);
