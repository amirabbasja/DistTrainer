import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { Database } from '../src/database.js';
import { webhook, tick } from '../src/worker.js';

export class D1 {
  constructor(path = ':memory:') {
    this.sqlite = new DatabaseSync(path);
    // File-backed tests may reopen the same database to simulate a restart.
    if (!this.sqlite.prepare("SELECT name FROM sqlite_master WHERE name = 'studios'").get()) {
      for (const name of readdirSync(new URL('../migrations/', import.meta.url)).filter(name => name.endsWith('.sql')).sort()) {
        this.sqlite.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
      }
    }
    this.calls = 0;
  }
  prepare(text) {
    return { bind: (...values) => ({
      first: async () => { this.calls++; return this.sqlite.prepare(text).get(...values) ?? null; },
      run: async () => {
        this.calls++;
        const statement = this.sqlite.prepare(text);
        return statement.columns().length ? { results: statement.all(...values) } : statement.run(...values);
      },
    }) };
  }
}

export const webhookSecret = 'a'.repeat(64);
export const importSecret = 'b'.repeat(64);
export const baseSettings = {
  chatId: '-100123', allowedUserIds: ['42'],
  studios: { main: { authMode: 'session', sessionId: 'default', teamspaceId: 'team', studioId: 'studio', commandToRun: 'python train.py' } },
};

export function environment(settings = baseSettings, { active = true } = {}) {
  const DB = new D1();
  // Keep feature fixtures active across their fixed and real test clocks.
  if (active) DB.sqlite.prepare("INSERT INTO locks (name, expires_at) VALUES ('app-activation', ?)").run(8e15);
  return { DB, BOT_CONFIG: JSON.stringify(settings), TELEGRAM_BOT_TOKEN: `123456:${'T'.repeat(32)}`,
    TELEGRAM_WEBHOOK_SECRET: webhookSecret, LIGHTNING_IMPORT_SECRET: importSecret };
}

export function messageRequest(text, id = 1, overrides = {}) {
  return new Request('https://example.workers.dev/telegram', {
    method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': webhookSecret },
    body: JSON.stringify({ update_id: id, message: { text, chat: { id: -100123 }, from: { id: 42 }, ...overrides } }),
  });
}

export async function runtime(settings = baseSettings, options = {}) {
  const env = environment(settings);
  const messages = [];
  const provider = options.fetch ?? (() => { throw new Error('Unexpected Lightning request'); });
  const fetcher = async (url, request) => {
    if (url.startsWith('https://api.telegram.org/')) {
      messages.push(JSON.parse(request.body).text);
      return Response.json({ ok: true });
    }
    return provider(url, request);
  };
  return {
    env, db: new Database(env.DB), sqlite: env.DB.sqlite, messages,
    load: path => import(new URL(`../src/${path.replace(/^lib\//, '')}`, import.meta.url)),
    handler: async (message, ctx) => {
      await webhook(messageRequest(message.text, ctx.update.update_id, message), env);
      return tick(env, Date.now(), { fetcher });
    },
  };
}
