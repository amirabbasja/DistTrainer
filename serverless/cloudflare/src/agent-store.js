import { sql } from './database.js';

export const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

export async function tokenHash(token) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export class AgentStore {
  constructor(db) { this.db = db; }
  agent(id) { return this.db.get(sql`SELECT * FROM training_agents WHERE id = ${id}`); }
  async list() {
    return (await this.db.run(sql`SELECT a.*,
      (SELECT count(*) FROM training_commands c WHERE c.agent_id = a.id AND c.completed_at IS NULL) AS pending,
      (SELECT id FROM training_commands c WHERE c.agent_id = a.id AND c.completed_at IS NULL AND c.first_delivery IS NOT NULL LIMIT 1) AS in_flight
      FROM training_agents a ORDER BY a.id`)).results;
  }
  async select(chat, user, id, updateId) {
    await this.db.run(sql`INSERT INTO training_targets (chat_id, user_id, agent_id, update_id)
      VALUES (${chat}, ${user}, ${id}, ${updateId}) ON CONFLICT(chat_id, user_id) DO UPDATE
      SET agent_id = excluded.agent_id, update_id = excluded.update_id WHERE excluded.update_id > training_targets.update_id`);
  }
  target(chat, user) {
    return this.db.get(sql`SELECT a.* FROM training_agents a JOIN training_targets t ON t.agent_id = a.id
      WHERE t.chat_id = ${chat} AND t.user_id = ${user}`);
  }
  command(id) { return this.db.get(sql`SELECT * FROM training_commands WHERE id = ${id}`); }
  async enqueue(agent, action, args, message, updateId, now) {
    const id = `tg-${updateId}`;
    const expiry = Math.floor(now / 1000) + 300;
    const command = { id, action, args, expires_at: expiry };
    // The update ID is global to this bot. Replays cannot route a saved command
    // to a newly selected target or refresh its expiry.
    await this.db.run(sql`INSERT OR IGNORE INTO training_commands
      (id, agent_id, command_json, action, chat_id, user_id, message_id, update_id, created_at, expires_at)
      VALUES (${id}, ${agent.id}, ${JSON.stringify(command)}, ${action}, ${String(message.chat.id)},
        ${String(message.from.id)}, ${message.message_id ?? null}, ${updateId}, ${now}, ${expiry})`);
    return this.command(id);
  }
  async expire(now) {
    const result = JSON.stringify({ status: 'failed', exit_code: null,
      output: 'Expired before delivery; the agent did not execute this command.', truncated: false });
    // Once delivered, execution is uncertain. Only the agent may resolve it,
    // even after expiry; never free the queue by assuming it did not run.
    await this.db.run(sql`UPDATE training_commands SET result_json = ${result}, completed_at = ${now}, notification_at = ${now}
      WHERE completed_at IS NULL AND first_delivery IS NULL AND expires_at <= ${Math.floor(now / 1000)}`);
  }
  async enqueueWeb(agent, action, args, requestId, now) {
    const id = `web-training-${requestId}`;
    const expires = Math.floor(now / 1000) + 300;
    // Negative update IDs are reserved for dashboard requests. Allocate inside
    // the insert so concurrent requests cannot collide with each other or Telegram.
    const saved = await this.db.get(sql`INSERT OR IGNORE INTO training_commands
      (id, agent_id, command_json, action, chat_id, user_id, update_id, created_at, expires_at, notified)
      SELECT ${id}, ${agent.id}, ${JSON.stringify({ id, action, args, expires_at: expires })}, ${action},
        'dashboard', 'dashboard', COALESCE(MIN(update_id), 0) - 1, ${now}, ${expires}, 1
      FROM training_commands WHERE update_id < 0 RETURNING *`);
    return saved ?? this.command(id);
  }
  async heartbeat(id, input, now) {
    await this.db.run(sql`UPDATE training_agents SET last_seen = MAX(COALESCE(last_seen, 0), ${now}), hostname = ${input.hostname},
      project_dir = ${input.project_dir}, capabilities = ${JSON.stringify(input.capabilities)} WHERE id = ${id}`);
  }
  touch(id, now) {
    return this.db.run(sql`UPDATE training_agents SET last_seen = MAX(COALESCE(last_seen, 0), ${now}) WHERE id = ${id}`);
  }
  async poll(id, capabilities, now) {
    // Atomic selection/update: concurrent polls receive the same head command.
    // Advertised capability filtering never bypasses unresolved delivered work.
    const row = await this.db.get(sql`UPDATE training_commands SET first_delivery = COALESCE(first_delivery, ${now}),
      last_delivery = ${now}, deliveries = deliveries + 1 WHERE id = (
        SELECT id FROM training_commands WHERE agent_id = ${id} AND completed_at IS NULL
        ORDER BY created_at, CASE WHEN update_id < 0 THEN -update_id ELSE update_id END LIMIT 1
      ) AND (first_delivery IS NOT NULL OR (expires_at > ${Math.floor(now / 1000)}
        AND action IN (SELECT value FROM json_each(${JSON.stringify(capabilities)})))) RETURNING command_json`);
    return row ? JSON.parse(row.command_json) : null;
  }
  async saveResult(id, agent, result, now) {
    return this.db.get(sql`UPDATE training_commands SET result_json = ${JSON.stringify(result)},
      completed_at = ${now}, notification_at = ${now}
      WHERE id = ${id} AND agent_id = ${agent} AND result_json IS NULL AND first_delivery IS NOT NULL RETURNING id`);
  }
  async acquireNotifications(owner, now) {
    await this.db.run(sql`INSERT OR IGNORE INTO locks (name, expires_at) VALUES ('training-notifications', 0)`);
    return this.db.get(sql`UPDATE locks SET owner = ${owner}, expires_at = ${now + 120000}
      WHERE name = 'training-notifications' AND expires_at <= ${now} RETURNING name`);
  }
  releaseNotifications(owner) {
    return this.db.run(sql`UPDATE locks SET expires_at = 0 WHERE name = 'training-notifications' AND owner = ${owner}`);
  }
  nextNotification(now) {
    return this.db.get(sql`SELECT * FROM training_commands WHERE completed_at IS NOT NULL AND notified = 0
      AND notification_at <= ${now} ORDER BY notification_at, created_at, update_id LIMIT 1`);
  }
  advanceNotification(id, part, done) {
    return this.db.run(sql`UPDATE training_commands SET notification_part = ${part}, notified = ${done ? 1 : 0},
      notification_attempts = 0 WHERE id = ${id}`);
  }
  retryNotification(item, now) {
    return this.db.run(sql`UPDATE training_commands SET notification_attempts = notification_attempts + 1,
      notification_at = ${now + Math.min(2 ** Math.min(item.notification_attempts, 6), 60) * 60000} WHERE id = ${item.id}`);
  }
}
