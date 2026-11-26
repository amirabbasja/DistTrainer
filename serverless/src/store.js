export class Store {
  constructor(db) { this.db = db; }
  query(sql, ...args) { return this.db.prepare(sql).bind(...args); }

  async enqueue(command, updateId, now) {
    return this.db.batch(command.targets.map(name => this.query(
      `INSERT OR IGNORE INTO jobs (id, studio, action, options, created_at, available_at)
       VALUES (?, ?, ?, ?, ?, ?)`, `${updateId}:${name}`, name, command.action, JSON.stringify(command.options), now, now
    )));
  }

  async acquire(owner, now) {
    return this.query("UPDATE locks SET owner = ?, expires_at = ? WHERE name = 'cron' AND expires_at <= ? RETURNING name", owner, now + 300000, now).first();
  }
  async release(owner) { return this.query("UPDATE locks SET expires_at = 0 WHERE name = 'cron' AND owner = ?", owner).run(); }

  async nextJob(now) {
    return this.query(`SELECT * FROM jobs WHERE done_at IS NULL AND available_at <= ?
      ORDER BY CASE WHEN action IN ('stop', 'pause') THEN 0 ELSE 1 END, created_at, id LIMIT 1`, now).first();
  }
  async state(name) {
    return (await this.query("SELECT * FROM studios WHERE name = ?", name).first()) ?? {
      name, mode: "off", options: "{}", next_check: 0, last_status: "Unknown", failures: 0, last_error: null
    };
  }
  async save(state) {
    return this.query(`INSERT INTO studios (name, mode, options, next_check, last_status, failures, last_error)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET
      mode=excluded.mode, options=excluded.options, next_check=excluded.next_check,
      last_status=excluded.last_status, failures=excluded.failures, last_error=excluded.last_error`,
    state.name, state.mode, state.options, state.next_check, state.last_status, state.failures, state.last_error).run();
  }
  async dueState(now) {
    return this.query("SELECT * FROM studios WHERE mode != 'off' AND next_check <= ? ORDER BY next_check, name LIMIT 1", now).first();
  }
  async cancelEarlier(job, now) {
    return this.query(`UPDATE jobs SET done_at = ?, error = 'Cancelled by pause/stop'
      WHERE studio = ? AND id != ? AND done_at IS NULL AND created_at <= ?
      AND action IN ('start', 'train', 'keepalive')`, now, job.studio, job.id, job.created_at).run();
  }
  async finish(job, message, now, error = null) {
    return this.db.batch([
      this.query("UPDATE jobs SET done_at = ?, error = ? WHERE id = ?", now, error, job.id),
      this.query("INSERT OR IGNORE INTO outbox (id, message, available_at) VALUES (?, ?, ?)", `job:${job.id}`, message, now)
    ]);
  }
  async defer(job, now, error = false) {
    return this.query("UPDATE jobs SET available_at = ?, attempts = attempts + ? WHERE id = ?",
      now + (error ? Math.min(2 ** job.attempts, 15) : 1) * 60000, error ? 1 : 0, job.id).run();
  }
  async notify(id, message, now) {
    return this.query("INSERT OR IGNORE INTO outbox (id, message, available_at) VALUES (?, ?, ?)", id, message, now).run();
  }
  async nextNotification(now) {
    return this.query("SELECT * FROM outbox WHERE available_at <= ? ORDER BY available_at, id LIMIT 1", now).first();
  }
  async sent(id) { return this.query("DELETE FROM outbox WHERE id = ?", id).run(); }
  async retryNotification(item, now) {
    return this.query("UPDATE outbox SET attempts = attempts + 1, available_at = ? WHERE id = ?",
      now + Math.min(2 ** Math.min(item.attempts, 6), 60) * 60000, item.id).run();
  }
  async cleanup(now) {
    // Keep update IDs for seven days to deduplicate Telegram retries.
    return this.query("DELETE FROM jobs WHERE done_at < ?", now - 7 * 86400000).run();
  }
}
