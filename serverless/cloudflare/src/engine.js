import { LOGIN_REQUIRED, LOGIN_BUSY, LOGIN_UNCERTAIN } from './session.js';

export function safeError(error) {
  if ([LOGIN_REQUIRED, LOGIN_BUSY, LOGIN_UNCERTAIN].includes(error?.message)) return error.message;
  // Never forward arbitrary provider response bodies, URLs or credentials.
  if (/^(Lightning [\w /-]+: HTTP \d{3}|Lightning did not return a detached command session|Studio is (Failed|Deleted|Unknown)|Startup timed out)$/.test(error.message)) return error.message;
  return "Operation failed; check the configuration and provider availability";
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
      if (job.action === "pause") return store.finish(job, `${job.studio}: recovery paused; older queued starts/commands cancelled.`, now);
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
      return store.finish(job, `${job.studio}: automatic recovery enabled (${state.mode}); checks run on scheduled worker ticks.`, now);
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
    if (job.action === "exec") {
      const { logPath } = await client.execute(options.command, job.id);
      return store.finish(job, `${job.studio}: shell command submitted. Log: ${logPath}`, now);
    }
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
    if (state.failures === 1) await store.notify(`failure:${state.name}:${now}`, `${state.name}: recovery failed. ${state.last_error}. Scheduled checks will retry.`, now);
  }
}

