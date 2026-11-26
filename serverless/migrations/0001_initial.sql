CREATE TABLE studios (
    name TEXT PRIMARY KEY,
    mode TEXT NOT NULL DEFAULT 'off' CHECK (mode IN ('off', 'session', 'train')),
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
    error TEXT
);
CREATE INDEX jobs_due ON jobs(done_at, available_at);

CREATE TABLE outbox (
    id TEXT PRIMARY KEY,
    message TEXT NOT NULL,
    available_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX outbox_due ON outbox(available_at);

-- A lease prevents overlapping cron invocations from operating on the same jobs.
CREATE TABLE locks (name TEXT PRIMARY KEY, owner TEXT, expires_at INTEGER NOT NULL);
INSERT INTO locks VALUES ('cron', NULL, 0);
