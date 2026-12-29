import { LOGIN_REQUIRED, LOGIN_BUSY, LOGIN_UNCERTAIN } from './session.js';
import { escapeHTML } from './messages.js';
import { AgentPending, AgentExecutionError } from './agent-execution.js';
import { ActivationRequired } from './activation.js';

export function safeError(error) {
  if (error instanceof AgentExecutionError) return error.message;
  if ([LOGIN_REQUIRED, LOGIN_BUSY, LOGIN_UNCERTAIN].includes(error?.message)) return error.message;
  if (error?.message === 'Lightning /execute: HTTP 403') {
    return 'Lightning /execute: HTTP 403; command execution denied. Check the configured Lightning login and its Studio permissions';
  }
  // Never forward arbitrary provider response bodies, URLs or credentials.
  if (/^(Lightning [\w /-]+: HTTP \d{3}|Lightning did not return a detached command session|Studio is (Failed|Deleted|Unknown)|Startup timed out)$/.test(error.message)) return error.message;
  return "Operation failed; check the configuration and provider availability";
}

function startupEnabled(state) {
  return JSON.parse(state.options).startupCommand ?? (state.mode === "train");
}

function statusMessage(name, studio, state) {
  const note = JSON.parse(state.options).note;
  const text = `${name} — ${state.last_status}
  Keepalive: ${state.mode !== "off" ? "ON" : "OFF"}
  commandToRun: ${studio.commandToRun ? "configured" : "not configured"}
  Run on startup: ${studio.commandToRun && startupEnabled(state) ? "ON" : "OFF"}${state.last_error ? `
  Last error: ${state.last_error}` : ""}`;
  return escapeHTML(text) + (note ? `\n  <i>Note: ${escapeHTML(note)}</i>` : '');
}

async function ensureRunning(client, state, now, startupRunId) {
  const status = await client.status();
  state.last_status = status.phase;
  if (status.phase === "Stopped") {
    await client.start();
    state.last_status = "Pending";
    if (startupEnabled(state)) {
      state.options = JSON.stringify({ ...JSON.parse(state.options), startupRunId: startupRunId ?? `startup:${state.name}:${now}` });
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
  let submission = null;
  try {
    if (job.action === 'note' || job.action === 'note_delete') {
      const saved = JSON.parse(state.options);
      if (job.action === 'note') saved.note = options.note;
      else delete saved.note;
      state.options = JSON.stringify(saved);
      await store.save(state);
      return store.finish(job, `${job.studio}: note ${job.action === 'note' ? 'saved' : 'deleted'}.`, now);
    }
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
      const { note } = JSON.parse(state.options);
      await store.cancelEarlier(job, now);
      state.options = JSON.stringify({ startupCommand: enabled, ...(note ? { note } : {}) });
      await store.save(state);
      if (job.action === "pause") return store.finish(job, `${job.studio}: recovery paused; older queued starts/commands cancelled.`, now);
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
      return store.finish(job, `${job.studio}: automatic recovery enabled (${state.mode}); checks run on scheduled worker ticks.`, now);
    }
    const client = clientFactory(studio);
    if (job.action === "status") {
      state.last_status = (await client.status()).phase;
      await store.save(state);
      return store.finish(job, statusMessage(job.studio, studio, state), now);
    }
    if (now - job.created_at > 30 * 60000) throw new Error("Startup timed out");
    if (job.action === "restart" && options.restartStage !== "starting") {
      const status = await client.status();
      state.last_status = status.phase;
      if (["Failed", "Deleted", "Unknown"].includes(status.phase)) throw new Error(`Studio is ${status.phase}`);
      if (!options.restartStage && status.phase === "Stopped") {
        await store.save(state);
        return store.finish(job, `${job.studio}: already stopped; no restart needed.`, now);
      }
      await store.cancelEarlier(job, now);
      if (status.phase === "Stopped") {
        // Persist the transition before starting: retries must never stop the
        // newly started Studio, even if the start response or a save is lost.
        if (startupEnabled(state)) {
          state.options = JSON.stringify({ ...JSON.parse(state.options), startupRunId: `restart:${job.id}` });
          await store.save(state);
        }
        options.restartStage = "starting";
        await store.saveJobOptions(job, options);
      } else {
        options.restartStage = "stopping";
        await store.saveJobOptions(job, options);
        if (["Running", "Pending"].includes(status.phase)) {
          await client.stop();
          state.last_status = "Stopping";
        }
        await store.save(state);
        return store.defer(job, now);
      }
    }
    const result = await ensureRunning(client, state, now, job.action === "restart" ? `restart:${job.id}` : undefined);
    await store.save(state);
    if (!result.ready) return store.defer(job, now);
    if (job.action === "restart") state.next_check = now + 5 * 60000;
    const saved = JSON.parse(state.options);
    if (job.action === "train") {
      submission = "training command";
      await client.train(options, job.id);
      submission = null;
    } else if (startupEnabled(state) && saved.startupRunId) {
      submission = "startup command";
      await client.train(saved, saved.startupRunId);
      submission = null;
    }
    if (saved.startupRunId) {
      delete saved.startupRunId;
      state.options = JSON.stringify(saved);
      await store.save(state);
    }
    if (job.action === "exec") {
      submission = "shell command";
      const execution = await client.execute(options.command, job.id);
      const { logPath } = execution;
      await store.saveJobOptions(job, { ...options, execution });
      submission = null;
      state.last_error = null;
      await store.save(state);
      return store.finish(job, `${job.studio}: shell command submitted. Log: ${logPath}`, now);
    }
    state.last_error = null;
    await store.save(state);
    return store.finish(job, `${job.studio}: ${job.action === "train" ? "training command submitted in the Studio" : job.action === "restart" ? "restarted and running" : "running"}.`, now);
  } catch (error) {
    if (error instanceof ActivationRequired) return;
    if (error instanceof AgentPending) {
      await store.saveJobOptions(job, { ...options, agentCommandId: error.id });
      return store.defer(job, now);
    }
    const message = safeError(error);
    if (job.attempts >= 2 || now - job.created_at > 30 * 60000) {
      if (job.action === "status") return store.finish(job,
        statusMessage(job.studio, studio, { ...state, last_status: "Unavailable", last_error: message }), now, message);
      if (submission) {
        state.last_error = `${submission} submission failed. ${message}`;
        await store.save(state);
        return store.finish(job, `${job.studio}: Studio is running, but ${state.last_error}.`, now, message);
      }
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
      const runId = saved.startupRunId ?? saved.agentRunId ?? `recovery:${state.name}:${now}`;
      saved.agentRunId = runId;
      state.options = JSON.stringify(saved);
      await store.save(state);
      await client.train(saved, runId);
      delete saved.agentRunId;
      delete saved.agentCommandId;
      delete saved.startupRunId;
      state.options = JSON.stringify(saved);
    }
    state.next_check = now + (result.ready ? 5 : 1) * 60000;
    state.failures = 0;
    state.last_error = null;
    await store.save(state);
    if (result.started) await store.notify(`recovery:${state.name}:${now}`, `${state.name}: stopped session detected; restart requested.`, now);
  } catch (error) {
    if (error instanceof ActivationRequired) return;
    if (error instanceof AgentPending) {
      state.options = JSON.stringify({ ...JSON.parse(state.options), agentCommandId: error.id });
      state.next_check = now + 60000;
      return store.save(state);
    }
    state.failures += 1;
    state.last_error = safeError(error);
    state.next_check = now + Math.min(2 ** Math.min(state.failures, 6), 60) * 60000;
    await store.save(state);
    if (state.failures === 1) await store.notify(`failure:${state.name}:${now}`, `${state.name}: recovery failed. ${state.last_error}. Scheduled checks will retry.`, now);
  }
}

