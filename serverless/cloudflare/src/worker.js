import { Database } from './database.js';
import { loadConfig } from './config.js';
import { parseCommand } from './commands.js';
import { Store } from './store.js';
import { LightningClient } from './lightning.js';
import { SessionAuth, importSession } from './session.js';
import { processJob, reconcile } from './engine.js';
import { notificationMessages } from './messages.js';

export function loadSettings(env) {
  if (!env.BOT_CONFIG) throw new Error('Missing bot configuration');
  return loadConfig(JSON.parse(env.BOT_CONFIG));
}

function equalSecret(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected) || actual.length !== expected.length) return false;
  let different = 0;
  for (let i = 0; i < expected.length; i++) different |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  return different === 0;
}

async function readJSON(request, maxBytes) {
  const reader = request.body?.getReader();
  if (!reader) throw new Error('Invalid request');
  let bytes = 0;
  let text = '';
  const decoder = new TextDecoder();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new RangeError('Request too large');
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return JSON.parse(text);
  } finally {
    await reader.cancel();
  }
}

function reply(text, chatId, parseMode) {
  return Response.json({ method: 'sendMessage', chat_id: chatId, text, ...(parseMode ? { parse_mode: parseMode } : {}) });
}

export async function webhook(request, env, now = Date.now(), ctx, dependencies = {}) {
  if (!equalSecret(request.headers.get('X-Telegram-Bot-Api-Secret-Token'), env.TELEGRAM_WEBHOOK_SECRET)) {
    return new Response('Forbidden', { status: 403 });
  }
  const config = loadSettings(env);
  let update;
  try { update = await readJSON(request, 16384); }
  catch (error) { return new Response('Invalid request', { status: error instanceof RangeError ? 413 : 400 }); }
  const message = update?.message;
  if (!message || String(message.chat?.id) !== config.chatId ||
      !config.allowedUsers.includes(String(message.from?.id)) || message.from?.is_bot ||
      typeof message.text !== 'string' || !Number.isSafeInteger(update.update_id) || update.update_id < 0) {
    return new Response('OK');
  }
  let command;
  try { command = parseCommand(message.text, config.studios); }
  catch (error) { return reply(error.message, config.chatId); }
  if (command.reply) return reply(command.reply, config.chatId, command.parseMode);
  if (command.tick) return reply('Saved work is processed automatically on minute cron ticks.', config.chatId);
  // Persist before acknowledging. Background work starts immediately without
  // making Telegram wait for Lightning; cron remains the durable fallback.
  await new Store(new Database(env.DB)).enqueue(command, update.update_id, now);
  if (ctx) ctx.waitUntil(tick(env, now, dependencies).catch(() => {
    // The saved job survives invocation failure and will be retried by cron.
    console.error('Immediate command processing failed; saved work will retry on scheduled ticks');
  }));
  return reply(`Queued ${command.action}: ${command.targets.join(', ')}.`, config.chatId);
}

export async function importLogin(request, env, now = Date.now()) {
  const authorization = request.headers.get('Authorization');
  if (!authorization?.startsWith('Bearer ') || !equalSecret(authorization.slice(7), env.LIGHTNING_IMPORT_SECRET)) {
    return new Response('Forbidden', { status: 403 });
  }
  let input;
  try { input = await readJSON(request, 65536); }
  catch (error) { return new Response('Invalid request', { status: error instanceof RangeError ? 413 : 400 }); }
  const config = loadSettings(env);
  const configured = Object.values(config.studios).some(studio => studio.authMode === 'session' && (studio.sessionId ?? 'default') === input?.id);
  if (!configured) return new Response('Session is not configured', { status: 400 });
  try {
    const result = await importSession(new Database(env.DB), input, now);
    return Response.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    // Never return raw SQL errors, bound parameters, or the submitted body.
    return new Response('Login import failed; check migration and retry after any active tick finishes', { status: 503 });
  }
}

export function telegramAPI(env, fetcher = fetch) {
  if (!/^\d+:[A-Za-z0-9_-]+$/.test(env.TELEGRAM_BOT_TOKEN ?? '')) throw new Error('Missing Telegram bot token');
  const http = fetcher.bind(globalThis);
  return { async sendMessage(message) {
    const response = await http(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(15000),
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(message),
    });
    if (!response.ok || !(await response.json()).ok) throw new Error('Telegram delivery failed');
  } };
}

export async function tick(env, now = Date.now(), dependencies = {}) {
  const config = loadSettings(env);
  const db = new Database(env.DB);
  const store = new Store(db);
  const owner = crypto.randomUUID();
  if (!(await store.acquire(owner, now))) return { busy: true };
  const fetcher = (dependencies.fetcher ?? fetch).bind(globalThis);
  // Bound every remote request. The cron tick has a five-minute DB lease.
  const boundedFetch = (url, options = {}) => fetcher(url, { ...options, signal: AbortSignal.timeout(15000) });
  const auth = new SessionAuth(db, boundedFetch);
  const clientFactory = dependencies.clientFactory ?? (studio => new LightningClient(studio, boundedFetch, auth));
  try {
    // One job, one recovery check, one notification: even credential refreshes
    // and HTTP retries must fit the Workers Free 50-subrequest limit.
    const job = await store.nextJob(now);
    if (job) await processJob(job, config, store, now, clientFactory);
    const state = await store.dueState(now);
    if (state) await reconcile(state, config, store, now, clientFactory);
    const item = await store.nextNotification(now);
    if (item) {
      try {
        for (const message of notificationMessages(item, config.chatId)) {
          await telegramAPI(env, boundedFetch).sendMessage(message);
        }
        await store.sent(item);
      } catch { await store.retryNotification(item, now); }
    }
    await store.cleanup(now);
    return { busy: false, processed: job ? 1 : 0 };
  } finally {
    await store.release(owner);
  }
}

export default {
  async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname;
    if (path === '/health' && request.method === 'GET') return Response.json({ ok: true });
    if (!['/telegram', '/admin/lightning/import'].includes(path)) return new Response('Not found', { status: 404 });
    if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
    try {
      return await (path === '/telegram' ? webhook(request, env, Date.now(), ctx) : importLogin(request, env));
    } catch {
      console.error('Request failed; check configuration and D1 migration');
      return new Response('Service unavailable', { status: 503 });
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(tick(env).catch(() => {
      console.error('Scheduled check failed; check configuration and D1 availability');
      throw new Error('Scheduled check failed');
    }));
  },
};
