import { table, text, integer } from 'sdk/db';

// Telegram discovers these declarations; apply them with tgcloud migrate.
export const studios = table('studios', {
  name: text('name').primaryKey(),
  mode: text('mode').notNull().default('off'),
  options: text('options').notNull().default('{}'),
  nextCheck: integer('next_check').notNull().default(0),
  lastStatus: text('last_status').notNull().default('Unknown'),
  failures: integer('failures').notNull().default(0),
  lastError: text('last_error'),
});

export const jobs = table('jobs', {
  id: text('id').primaryKey(),
  studio: text('studio').notNull(),
  action: text('action').notNull(),
  options: text('options').notNull(),
  createdAt: integer('created_at').notNull(),
  availableAt: integer('available_at').notNull(),
  attempts: integer('attempts').notNull().default(0),
  doneAt: integer('done_at'),
  error: text('error'),
  message: text('message'),
  notified: integer('notified').notNull().default(0),
  notificationAt: integer('notification_at').notNull().default(0),
  notificationAttempts: integer('notification_attempts').notNull().default(0),
});

export const outbox = table('outbox', {
  id: text('id').primaryKey(),
  message: text('message').notNull(),
  availableAt: integer('available_at').notNull(),
  attempts: integer('attempts').notNull().default(0),
});

export const locks = table('locks', {
  name: text('name').primaryKey(),
  owner: text('owner'),
  expiresAt: integer('expires_at').notNull().default(0),
});

// Private backend login state; never returned by a bot command.
export const lightningSessions = table('lightning_sessions', {
  id: text('id').primaryKey(),
  importId: text('import_id').notNull(),
  accessToken: text('access_token').notNull(),
  refreshToken: text('refresh_token').notNull(),
  accessExpiresAt: integer('access_expires_at').notNull(),
  refreshExpiresAt: integer('refresh_expires_at').notNull(),
  state: text('state').notNull().default('ready'),
  generation: integer('generation').notNull().default(0),
});
