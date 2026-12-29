import { Database, sql } from './database.js';
import { loadConfig } from './config.js';
import { parseCommand } from './commands.js';
import { Store } from './store.js';
import { LightningClient } from './lightning.js';
import { SessionAuth, importSession } from './session.js';
import { processJob, reconcile } from './engine.js';
import { notificationMessages } from './messages.js';
import { equalSecret, readJSON } from './http.js';
import { dashboard } from './dashboard.js';
import { agentEndpoint } from './agents.js';
import { trainingCommand, trainingTick, TrainingInputError } from './training.js';
import { resolveSettings } from './studio-settings.js';
import { AgentExecution } from './agent-execution.js';
import { activationStatus, ACTIVATION_REQUIRED, checkActivation, requireActivation } from './activation.js';

export function loadSettings(env) {
  if (!env.BOT_CONFIG) throw new Error('Missing bot configuration');
  return loadConfig(JSON.parse(env.BOT_CONFIG));
}

export async function runtimeSettings(env) {
  return resolveSettings(loadSettings(env), new Database(env.DB));
}

function reply(text, chatId, parseMode) {
  return Response.json({ method: 'sendMessage', chat_id: chatId, text, ...(parseMode ? { parse_mode: parseMode } : {}) });
}

export async function webhook(request, env, now = Date.now(), ctx, dependencies = {}) {
  if (!equalSecret(request.headers.get('X-Telegram-Bot-Api-Secret-Token'), env.TELEGRAM_WEBHOOK_SECRET)) {
    return new Response('Forbidden', { status: 403 });
  }
  let config = loadSettings(env);
  let update;
  try { update = await readJSON(request, 16384); }
  catch (error) { return new Response('Invalid request', { status: error instanceof RangeError ? 413 : 400 }); }
  const message = update?.message;
  if (!message || String(message.chat?.id) !== config.chatId ||
      !config.allowedUsers.includes(String(message.from?.id)) || message.from?.is_bot ||
      typeof message.text !== 'string' || !Number.isSafeInteger(update.update_id) || update.update_id < 0) {
    return new Response('OK');
  }
  config = await runtimeSettings(env);
  let command;
  try {
    const training = await trainingCommand(message.text, message, update.update_id, config, new Database(env.DB), now);
    if (training !== null) return reply(training, config.chatId);
  } catch (error) {
    if (error instanceof TrainingInputError) return reply(error.message, config.chatId);
    throw error;
  }
  try { command = parseCommand(message.text, config.studios); }
  catch (error) { return reply(error.message, config.chatId); }
  if (command.reply) return reply(command.reply, config.chatId, command.parseMode);
  if (command.tick) return reply('Saved work is processed automatically on minute cron ticks.', config.chatId);
  if (!(await activationStatus(new Database(env.DB), now)).active) return reply(ACTIVATION_REQUIRED, config.chatId);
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
  const config = await runtimeSettings(env);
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
  const startedAt = Date.now();
  const db = new Database(env.DB);
  const activation = await activationStatus(db, now);
  if (!activation.active) return { busy: false, processed: 0, paused: true };
  // Check expiry locally on every HTTP request and re-read the lease before
  // each Studio operation so a Stop click revokes an already-running tick.
  const checkActive = () => checkActivation(activation, now + Date.now() - startedAt);
  const store = new Store(db);
  const owner = crypto.randomUUID();
  if (!(await store.acquire(owner, now))) return { busy: true };
  const fetcher = (dependencies.fetcher ?? fetch).bind(globalThis);
  // Bound every remote request. The cron tick has a five-minute DB lease.
  const boundedFetch = async (url, options = {}) => {
    checkActive();
    return fetcher(url, { ...options, signal: AbortSignal.timeout(15000) });
  };
  const auth = new SessionAuth(db, boundedFetch);
  try {
    const config = await runtimeSettings(env);
    const createClient = dependencies.clientFactory ?? (studio => new LightningClient(studio, boundedFetch, auth,
      new AgentExecution(Object.entries(config.studios).find(([, value]) => value === studio)[0], studio, db)));
    // Recheck before each provider/agent call, including a tick that crosses expiry.
    const clientFactory = studio => {
      const client = createClient(studio);
      return new Proxy(client, { get(target, key) {
        const value = target[key];
        return typeof value === 'function' ? async (...args) => {
          checkActive();
          await requireActivation(db);
          return value.apply(target, args);
        } : value;
      } });
    };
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
    // Reserve subrequests for existing Lightning work and session refreshes.
    // The independent result handler can send four chunks without that work.
    if (!dependencies.agentResult) await trainingTick(env, config, now, telegramAPI(env, boundedFetch), 1);
    return { busy: false, processed: job ? 1 : 0 };
  } finally {
    await store.release(owner);
  }
}

export default {
  async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname;
    if (path === '/health' && request.method === 'GET') return Response.json({ ok: true });
    // Agent bearer authentication is independent of dashboard cookies/Access.
    // This route must precede the dashboard's general /api/ handler.
    if (path === '/api/agents' || path.startsWith('/api/agents/')) {
      try {
        const config = await runtimeSettings(env);
        return await agentEndpoint(request, env, config, Date.now(), command => {
          ctx?.waitUntil((async () => {
            const db = new Database(env.DB), now = Date.now();
            if (!(await activationStatus(db, now)).active) return;
            const jobs = await db.run(sql`UPDATE jobs SET available_at = ${now} WHERE done_at IS NULL
              AND json_extract(options, '$.agentCommandId') = ${command.id} RETURNING id`);
            const states = await db.run(sql`UPDATE studios SET next_check = ${now} WHERE mode != 'off'
              AND json_extract(options, '$.agentCommandId') = ${command.id} RETURNING name`);
            // The result route has already spent subrequests on authentication
            // and persistence. Let cron deliver training notices in this case.
            if (jobs.results.length || states.results.length) await tick(env, now, { agentResult: true });
            else await trainingTick(env, config, now, telegramAPI(env));
          })().catch(() => {
            console.error('Training result saved; Telegram notification will retry on cron');
          }));
        });
      } catch {
        return Response.json({ error: 'Service unavailable' }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
      }
    }
    if (path === '/' || path === '/dashboard' || path.startsWith('/dashboard/') || path.startsWith('/api/')) {
      return dashboard(request, env, ctx, { loadSettings, tick });
    }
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
