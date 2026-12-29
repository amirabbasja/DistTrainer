import { sql } from './database.js';

export class Store {
  constructor(db) { this.db = db; }

  async enqueue(command, updateId, now) {
    // Retrying a partially written fan-out is safe: every target has its own ID.
    // Status replies wait for this many results, even across runner ticks.
    const options = { ...command.options,
      ...(command.action === 'status' ? { statusCount: command.targets.length } : {}),
    };
    for (const name of command.targets) {
      await this.db.run(sql`INSERT OR IGNORE INTO jobs (id, studio, action, options, created_at, available_at)
        VALUES (${`${updateId}:${name}`}, ${name}, ${command.action}, ${JSON.stringify(options)}, ${now}, ${now})`);
    }
  }

  async acquire(owner, now) {
    // One atomic statement leaves room for the activation check within the
    // Worker's subrequest budget, including on the runner's first invocation.
    return this.db.get(sql`INSERT INTO locks (name, owner, expires_at) VALUES ('runner', ${owner}, ${now + 300000})
      ON CONFLICT(name) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at
      WHERE locks.expires_at <= ${now} RETURNING name`);
  }
  async release(owner) {
    return this.db.run(sql`UPDATE locks SET expires_at = 0 WHERE name = 'runner' AND owner = ${owner}`);
  }
  async nextJob(now) {
    return this.db.get(sql`SELECT * FROM jobs AS candidate WHERE done_at IS NULL AND available_at <= ${now}
      AND (action NOT IN ('start', 'train', 'keepalive', 'exec', 'restart') OR NOT EXISTS (
        SELECT 1 FROM jobs AS earlier WHERE earlier.studio = candidate.studio
        AND earlier.action = 'restart' AND earlier.done_at IS NULL
        AND (earlier.created_at < candidate.created_at
          OR (earlier.created_at = candidate.created_at AND earlier.id < candidate.id))))
      ORDER BY CASE WHEN action IN ('stop', 'pause') THEN 0 WHEN action = 'restart' THEN 1 ELSE 2 END,
        created_at, id LIMIT 1`);
  }
  async pendingJobs() {
    return (await this.db.get(sql`SELECT count(*) AS count FROM jobs WHERE done_at IS NULL`)).count;
  }
  async state(name) {
    return (await this.db.get(sql`SELECT * FROM studios WHERE name = ${name}`)) ?? {
      name, mode: 'off', options: '{}', next_check: 0, last_status: 'Unknown', failures: 0, last_error: null,
    };
  }
  async save(state) {
    return this.db.run(sql`INSERT INTO studios (name, mode, options, next_check, last_status, failures, last_error)
      VALUES (${state.name}, ${state.mode}, ${state.options}, ${state.next_check}, ${state.last_status}, ${state.failures}, ${state.last_error})
      ON CONFLICT(name) DO UPDATE SET mode=excluded.mode, options=excluded.options,
      next_check=excluded.next_check, last_status=excluded.last_status, failures=excluded.failures, last_error=excluded.last_error`);
  }
  async dueState(now) {
    return this.db.get(sql`SELECT * FROM studios WHERE mode != 'off' AND next_check <= ${now}
      AND NOT EXISTS (SELECT 1 FROM jobs WHERE jobs.studio = studios.name AND action = 'restart' AND done_at IS NULL)
      ORDER BY next_check, name LIMIT 1`);
  }
  async cancelEarlier(job, now) {
    const result = JSON.stringify({ status: 'failed', exit_code: null, output: `Cancelled by ${job.action} before delivery; the agent did not execute this command.`, truncated: false });
    await this.db.run(sql`UPDATE training_commands SET result_json = ${result}, completed_at = ${now}, notified = 1
      WHERE completed_at IS NULL AND first_delivery IS NULL AND id IN (
        SELECT json_extract(options, '$.agentCommandId') FROM jobs WHERE studio = ${job.studio}
          AND id != ${job.id} AND done_at IS NULL AND created_at <= ${job.created_at}
        UNION SELECT json_extract(options, '$.agentCommandId') FROM studios WHERE name = ${job.studio}
      )`);
    return this.db.run(sql`UPDATE jobs SET done_at = ${now}, error = ${`Cancelled by ${job.action}`}, notified = 1
      WHERE studio = ${job.studio} AND id != ${job.id} AND done_at IS NULL AND created_at <= ${job.created_at}
      AND action IN ('start', 'train', 'keepalive', 'exec', 'restart')`);
  }
  async saveJobOptions(job, options) {
    return this.db.run(sql`UPDATE jobs SET options = ${JSON.stringify(options)} WHERE id = ${job.id}`);
  }
  async finish(job, message, now, error = null) {
    // Result and completion commit in ONE statement: no unsupported transaction
    // API and no crash window between marking work done and saving its reply.
    return this.db.run(sql`UPDATE jobs SET done_at = ${now}, error = ${error}, message = ${message},
      notification_at = ${now}, notified = ${job.id.startsWith('web-') ? 1 : 0} WHERE id = ${job.id}`);
  }
  async defer(job, now, error = false) {
    return this.db.run(sql`UPDATE jobs SET available_at = ${now + (error ? Math.min(2 ** job.attempts, 15) : 1) * 60000},
      attempts = attempts + ${error ? 1 : 0} WHERE id = ${job.id}`);
  }
  async notify(id, message, now) {
    return this.db.run(sql`INSERT OR IGNORE INTO outbox (id, message, available_at) VALUES (${id}, ${message}, ${now})`);
  }
  async nextNotification(now) {
    return this.db.get(sql`WITH status_groups AS (
      SELECT substr(id, 1, instr(id, ':')) AS group_id,
        'Studios status' || char(10) || char(10) || group_concat(message, char(10) || char(10)) AS message,
        max(notification_at) AS available_at, max(notification_attempts) AS attempts
      FROM (SELECT * FROM jobs WHERE action = 'status' AND notified = 0 ORDER BY studio)
      GROUP BY group_id
      HAVING count(*) = COALESCE(max(json_extract(options, '$.statusCount')), count(*))
        AND count(done_at) = count(*) AND max(notification_at) <= ${now}
    )
      SELECT 'job' AS source, id, message, notification_at AS available_at, notification_attempts AS attempts
      FROM jobs WHERE action != 'status' AND done_at IS NOT NULL AND notified = 0 AND message IS NOT NULL AND notification_at <= ${now}
      UNION ALL SELECT 'status' AS source, group_id AS id, message, available_at, attempts FROM status_groups
      UNION ALL SELECT 'outbox' AS source, id, message, available_at, attempts FROM outbox WHERE available_at <= ${now}
      ORDER BY available_at, id LIMIT 1`);
  }
  async sent(item) {
    if (item.source === 'status') return this.db.run(sql`UPDATE jobs SET notified = 1
      WHERE action = 'status' AND substr(id, 1, instr(id, ':')) = ${item.id}`);
    return item.source === 'job'
      ? this.db.run(sql`UPDATE jobs SET notified = 1 WHERE id = ${item.id}`)
      : this.db.run(sql`DELETE FROM outbox WHERE id = ${item.id}`);
  }
  async retryNotification(item, now) {
    const next = now + Math.min(2 ** Math.min(item.attempts, 6), 60) * 60000;
    if (item.source === 'status') return this.db.run(sql`UPDATE jobs
      SET notification_attempts = notification_attempts + 1, notification_at = ${next}
      WHERE action = 'status' AND substr(id, 1, instr(id, ':')) = ${item.id}`);
    return item.source === 'job'
      ? this.db.run(sql`UPDATE jobs SET notification_attempts = notification_attempts + 1, notification_at = ${next} WHERE id = ${item.id}`)
      : this.db.run(sql`UPDATE outbox SET attempts = attempts + 1, available_at = ${next} WHERE id = ${item.id}`);
  }
  async cleanup(now) {
    // Image previews are temporary; keep command receipts long enough for RPC
    // retries, then remove the binary payload rather than filling D1 forever.
    await this.db.run(sql`DELETE FROM training_commands WHERE id >= 'web-training-image-' AND id < 'web-training-image.'
      AND completed_at < ${now - 86400000} AND notified = 1`);
    // Keep undelivered results even if Telegram has been unavailable for a week.
    return this.db.run(sql`DELETE FROM jobs WHERE done_at < ${now - 7 * 86400000} AND notified = 1`);
  }
}
