import { loadConfig } from "./config.js";
import { parseCommand } from "./commands.js";
import { LightningClient } from "./lightning.js";
import { Store } from "./store.js";

function reply(text, chatId) {
  return Response.json({ method: "sendMessage", chat_id: chatId, text });
}

function safeError(error) {
  // Never forward arbitrary provider response bodies, URLs or credentials.
  if (/^(Lightning [\w /-]+: HTTP \d{3}|Lightning did not return a detached command session|Studio is (Failed|Deleted|Unknown)|Startup timed out)$/.test(error.message)) return error.message;
  return "Operation failed; check the configuration and provider availability";
}

export async function webhook(request, env, now = Date.now()) {
  const path = new URL(request.url).pathname;
  if (path === "/health" && request.method === "GET") return Response.json({ ok: true });
  if (path !== "/telegram") return new Response("Not found", { status: 404 });
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  // Fail closed before parsing the body or accessing persistent state.
  if (!env.TELEGRAM_WEBHOOK_SECRET || request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.TELEGRAM_WEBHOOK_SECRET) {
    return new Response("Forbidden", { status: 403 });
  }
  const config = loadConfig(env);
  const body = await request.text();
  if (body.length > 16384) return new Response("Payload too large", { status: 413 });
  let update;
  try { update = JSON.parse(body); } catch { return new Response("Invalid JSON", { status: 400 }); }
  const message = update?.message;
  if (!message || String(message.chat?.id) !== config.chatId ||
      !config.allowedUsers.includes(String(message.from?.id)) || message.from?.is_bot ||
      typeof message.text !== "string" || !Number.isSafeInteger(update.update_id)) return new Response("OK");
  let command;
  try { command = parseCommand(message.text, config.studios); }
  catch (error) { return reply(error.message, config.chatId); }
  if (command.reply) return reply(command.reply, config.chatId);
  await new Store(env.DB).enqueue(command, update.update_id, now);
  return reply(`Queued ${command.action}: ${command.targets.join(", ")}. Processing begins on a minute tick.`, config.chatId);
}

async function ensureRunning(client, state) {
  const status = await client.status();
  state.last_status = status.phase;
  if (status.phase === "Stopped") {
    await client.start();
    state.last_status = "Pending";
    return { ready: false, started: true };
  }
  if (["Failed", "Deleted", "Unknown"].includes(status.phase)) throw new Error(`Studio is ${status.phase}`);
  return { ready: status.ready, started: false };
}

export async function processJob(job, config, store, now, clientFactory) {
  const studio = config.studios[job.studio];
  if (!studio) return store.finish(job, `${job.studio}: removed from configuration.`, now);
  const options = JSON.parse(job.options);
  const state = await store.state(job.studio);
  try {
    if (["pause", "stop"].includes(job.action)) {
      state.mode = "off";
      state.options = "{}";
      await store.save(state);
      await store.cancelEarlier(job, now);
      if (job.action === "pause") return store.finish(job, `${job.studio}: recovery paused; older queued starts/training cancelled.`, now);
      const client = clientFactory(studio);
      const status = await client.status();
      if (["Running", "Pending"].includes(status.phase)) await client.stop();
      state.last_status = ["Running", "Pending"].includes(status.phase) ? "Stopping" : status.phase;
      await store.save(state);
      return store.finish(job, `${job.studio}: stop requested; recovery disabled.`, now);
    }
    if (job.action === "keepalive") {
      state.mode = options.train ? "train" : "session";
      state.options = JSON.stringify(options);
      state.next_check = now;
      state.failures = 0;
      state.last_error = null;
      await store.save(state);
      return store.finish(job, `${job.studio}: automatic recovery enabled (${state.mode}).`, now);
    }
    const client = clientFactory(studio);
    if (job.action === "status") {
      state.last_status = (await client.status()).phase;
      await store.save(state);
      return store.finish(job, `${job.studio}: ${state.last_status}; recovery: ${state.mode}${state.last_error ? `; last error: ${state.last_error}` : ""}`, now);
    }
    if (now - job.created_at > 30 * 60000) throw new Error("Startup timed out");
    const result = await ensureRunning(client, state);
    await store.save(state);
    if (!result.ready) return store.defer(job, now);
    if (job.action === "train") await client.train(options, job.id);
    return store.finish(job, `${job.studio}: ${job.action === "train" ? "training command submitted in the Studio" : "running"}.`, now);
  } catch (error) {
    const message = safeError(error);
    if (job.attempts >= 2 || now - job.created_at > 30 * 60000) {
      return store.finish(job, `${job.studio}: ${job.action} failed. ${message}.`, now, message);
    }
    await store.defer(job, now, true);
  }
}

export async function reconcile(state, config, store, now, clientFactory) {
  const studio = config.studios[state.name];
  if (!studio) { state.mode = "off"; return store.save(state); }
  try {
    const client = clientFactory(studio);
    const result = await ensureRunning(client, state);
    if (result.ready && state.mode === "train") {
      await client.train(JSON.parse(state.options), `recovery:${state.name}:${now}`);
    }
    state.next_check = now + (result.ready ? 5 : 1) * 60000;
    state.failures = 0;
    state.last_error = null;
    await store.save(state);
    if (result.started) await store.notify(`recovery:${state.name}:${now}`, `${state.name}: stopped session detected; restart requested.`, now);
  } catch (error) {
    state.failures += 1;
    state.last_error = safeError(error);
    state.next_check = now + Math.min(2 ** Math.min(state.failures, 6), 60) * 60000;
    await store.save(state);
    if (state.failures === 1) await store.notify(`failure:${state.name}:${now}`, `${state.name}: recovery failed. ${state.last_error}. Automatic checks will retry.`, now);
  }
}

async function deliver(item, env, config, store, now, fetcher) {
  try {
    const response = await fetcher(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(15000),
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chat_id: config.chatId, text: item.message })
    });
    if (!response.ok || !(await response.json()).ok) throw new Error("Telegram delivery failed");
    await store.sent(item.id);
  } catch {
    await store.retryNotification(item, now);
  }
}

export async function tick(env, now = Date.now(), dependencies = {}) {
  const config = loadConfig(env);
  const store = new Store(env.DB);
  const owner = crypto.randomUUID();
  if (!(await store.acquire(owner, now))) return;
  const clientFactory = dependencies.clientFactory ?? (studio => new LightningClient(studio));
  try {
    // Bounded work keeps HTTP/D1 subrequests below the Workers Free per-call limits.
    const job = await store.nextJob(now);
    if (job) await processJob(job, config, store, now, clientFactory);
    const state = await store.dueState(now);
    if (state) await reconcile(state, config, store, now, clientFactory);
    const item = await store.nextNotification(now);
    if (item) await deliver(item, env, config, store, now, dependencies.fetcher ?? fetch);
    await store.cleanup(now);
  } finally {
    await store.release(owner);
  }
}

export default {
  async fetch(request, env) {
    try { return await webhook(request, env); }
    catch { console.error("Webhook failed; verify secrets and D1 migration"); return new Response("Service unavailable", { status: 503 }); }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(tick(env).catch(() => { console.error("Scheduled check failed; verify secrets and D1 availability"); throw new Error("Scheduled check failed"); }));
  }
};
