import { loadConfig } from "./config.js";
import { parseCommand } from "./commands.js";
import { LightningClient } from "./lightning.js";
import { Store } from "./store.js";
import { SessionAuth, LOGIN_REQUIRED, LOGIN_BUSY, LOGIN_UNCERTAIN } from './session.js';

function safeError(error) {
  if ([LOGIN_REQUIRED, LOGIN_BUSY, LOGIN_UNCERTAIN].includes(error?.message)) return error.message;
  // Never forward arbitrary provider response bodies, URLs or credentials.
  if (/^(Lightning [\w /-]+: HTTP \d{3}|Lightning did not return a detached command session|Studio is (Failed|Deleted|Unknown)|Startup timed out)$/.test(error.message)) return error.message;
  return "Operation failed; check the configuration and provider availability";
}

export async function handleMessage(message, ctx, settings, platform, now = Date.now()) {
  const config = loadConfig(settings);
  // Telegram owns transport authentication. Keep application authorization:
  // group membership alone must not grant control of compute.
  if (!message || String(message.chat?.id) !== config.chatId ||
      !config.allowedUsers.includes(String(message.from?.id)) || message.from?.is_bot ||
      typeof message.text !== "string" || message.text.length > 16384) return;
  let command;
  try { command = parseCommand(message.text, config.studios); }
  catch (error) { return platform.api.sendMessage({ chat_id: config.chatId, text: error.message }); }
  if (command.reply) await platform.api.sendMessage({
    chat_id: config.chatId, text: command.reply,
    ...(command.parseMode ? { parse_mode: command.parseMode } : {}),
  });
  if (command.targets) {
    const updateId = ctx?.update?.update_id;
    if (!Number.isSafeInteger(updateId) || updateId < 0) throw new Error("Missing Telegram update_id");
    await new Store(platform.db).enqueue(command, updateId, now);
  }
  const result = await tick(config, platform, now);
  // CLI ticks can suppress routine acknowledgments, but never result/error
  // notifications. This flag grants no extra authorization.
  if (!ctx?.quiet && (command.tick || (command.targets && (result.busy || result.pending)))) {
    await platform.api.sendMessage({ chat_id: config.chatId, text: result.busy
      ? "Another invocation is processing work. Send /tick later to continue."
      : result.pending
        ? "Pending work is saved. Send /tick after a minute to continue; unattended retries require an external scheduler."
        : "Checked pending work." });
  }
  return result;
}

function startupEnabled(state) {
  return JSON.parse(state.options).startupCommand ?? (state.mode === "train");
}

function statusMessage(name, studio, state) {
  return `${name} — ${state.last_status}
  Keepalive: ${state.mode !== "off" ? "ON" : "OFF"}
  commandToRun: ${studio.commandToRun ? "configured" : "not configured"}
  Run on startup: ${studio.commandToRun && startupEnabled(state) ? "ON" : "OFF"}${state.last_error ? `
  Last error: ${state.last_error}` : ""}`;
}

async function ensureRunning(client, state, now) {
  const status = await client.status();
  state.last_status = status.phase;
  if (status.phase === "Stopped") {
    await client.start();
    state.last_status = "Pending";
    if (startupEnabled(state)) {
      state.options = JSON.stringify({ ...JSON.parse(state.options), startupRunId: `startup:${state.name}:${now}` });
    }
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
    if (["startup_cmd_on", "startup_cmd_off"].includes(job.action)) {
      const enabled = job.action === "startup_cmd_on";
      const saved = JSON.parse(state.options);
      saved.startupCommand = enabled;
      if (!enabled) {
        delete saved.startupRunId;
        if (state.mode === "train") state.mode = "session";
      }
      state.options = JSON.stringify(saved);
      await store.save(state);
      return store.finish(job, `${job.studio}: commandToRun on startup ${enabled ? "enabled" : "disabled"}; current work continues.`, now);
    }
    if (["pause", "stop"].includes(job.action)) {
      const enabled = startupEnabled(state);
      state.mode = "off";
      state.options = JSON.stringify({ startupCommand: enabled });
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
      const enabled = options.train || startupEnabled(state);
      state.mode = options.train ? "train" : "session";
      state.options = JSON.stringify({ ...JSON.parse(state.options), ...options, startupCommand: enabled });
      state.next_check = now;
      state.failures = 0;
      state.last_error = null;
      await store.save(state);
      return store.finish(job, `${job.studio}: recovery enabled (${state.mode}); checks run on incoming commands or externally scheduled ticks.`, now);
    }
    const client = clientFactory(studio);
    if (job.action === "status") {
      state.last_status = (await client.status()).phase;
      await store.save(state);
      return store.finish(job, statusMessage(job.studio, studio, state), now);
    }
    if (now - job.created_at > 30 * 60000) throw new Error("Startup timed out");
    const result = await ensureRunning(client, state, now);
    await store.save(state);
    if (!result.ready) return store.defer(job, now);
    const saved = JSON.parse(state.options);
    if (job.action === "train") await client.train(options, job.id);
    else if (startupEnabled(state) && saved.startupRunId) await client.train(saved, saved.startupRunId);
    if (saved.startupRunId) {
      delete saved.startupRunId;
      state.options = JSON.stringify(saved);
      await store.save(state);
    }
    return store.finish(job, `${job.studio}: ${job.action === "train" ? "training command submitted in the Studio" : "running"}.`, now);
  } catch (error) {
    const message = safeError(error);
    if (job.attempts >= 2 || now - job.created_at > 30 * 60000) {
      if (job.action === "status") return store.finish(job,
        statusMessage(job.studio, studio, { ...state, last_status: "Unavailable", last_error: message }), now, message);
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
    const result = await ensureRunning(client, state, now);
    const saved = JSON.parse(state.options);
    if (result.ready && (state.mode === "train" || (startupEnabled(state) && saved.startupRunId))) {
      await client.train(saved, saved.startupRunId ?? `recovery:${state.name}:${now}`);
      delete saved.startupRunId;
      state.options = JSON.stringify(saved);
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
    if (state.failures === 1) await store.notify(`failure:${state.name}:${now}`, `${state.name}: recovery failed. ${state.last_error}. Checks will retry on a later invocation.`, now);
  }
}

async function deliver(item, config, store, now, api) {
  try {
    await api.sendMessage({ chat_id: config.chatId, text: item.message });
    await store.sent(item);
  } catch {
    await store.retryNotification(item, now);
  }
}

export async function tick(config, platform, now = Date.now()) {
  const store = new Store(platform.db);
  // Ownership nonce, not an authentication secret; no Web Crypto dependency.
  const owner = `${now}:${Math.random()}`;
  if (!(await store.acquire(owner, now))) return { busy: true };
  const sessionAuth = new SessionAuth(platform.db, platform.fetch);
  const clientFactory = platform.clientFactory ?? (studio => new LightningClient(studio, platform.fetch, sessionAuth));
  let processed = 0;
  try {
    // No timers, sleeps, or background work after the handler returns.
    for (let i = 0; i < 10; i++) {
      const job = await store.nextJob(now);
      if (!job) break;
      await processJob(job, config, store, now, clientFactory);
      processed++;
    }
    const state = await store.dueState(now);
    if (state) await reconcile(state, config, store, now, clientFactory);
    for (let i = 0; i < 10; i++) {
      const item = await store.nextNotification(now);
      if (!item) break;
      await deliver(item, config, store, now, platform.api);
    }
    await store.cleanup(now);
    return { busy: false, processed, pending: await store.pendingJobs() };
  } finally {
    await store.release(owner);
  }
}
