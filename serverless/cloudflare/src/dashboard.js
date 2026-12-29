import { Database, sql } from './database.js';
import { Store } from './store.js';
import { SessionAuth } from './session.js';
import { LightningClient } from './lightning.js';
import { safeError } from './engine.js';
import { readJSON } from './http.js';
import { authenticated, dashboardEnabled, loginCookie, logoutCookie, sameOrigin } from './dashboard-auth.js';
import { FileError, fileOperation, MAX_FILE_BYTES, STUDIO_ROOT } from './files.js';
import { html } from './web/html.js';
import { styles } from './web/styles.js';
import { appScript } from './web/app.js';
import { AgentStore } from './agent-store.js';
import { argumentsFor, TrainingInputError } from './training.js';
import { SettingsError, resolveSettings } from './studio-settings.js';
import { manageSettings } from './dashboard-settings.js';
import { AgentExecution, AgentExecutionError, AgentPending } from './agent-execution.js';
import { cachedTrainingStatus, refreshTrainingStatus } from './training-status.js';
import { deleteExperiment } from './training-experiments.js';
import { activationStatus, startActivation, stopActivation, requireActivation, ActivationRequired } from './activation.js';

const headers = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
};

function json(body, status = 200, extra = {}) { return Response.json(body, { status, headers: { ...headers, ...extra } }); }
function problem(message, status) { return json({ error: message }, status); }

function publicJob(job) {
  const options = JSON.parse(job.options);
  return { id: job.id, studio: job.studio, action: job.action, command: options.command,
    createdAt: job.created_at, doneAt: job.done_at, error: job.error, message: job.message,
    attempts: job.attempts, execution: options.execution ?? null };
}

function publicAgent(agent, now) {
  if (!agent) return null;
  return { id: agent.id, enabled: Boolean(agent.enabled), lastSeen: agent.last_seen,
    hostname: agent.hostname, projectDir: agent.project_dir, capabilities: JSON.parse(agent.capabilities),
    pending: agent.pending, inFlight: agent.in_flight,
    connection: !agent.enabled ? 'disabled' : agent.in_flight ? 'awaiting result'
      : agent.last_seen === null ? 'never connected' : now - agent.last_seen <= 30000 ? 'online' : 'disconnected' };
}

function publicTrainingCommand(item, detail = false) {
  const result = item.result_json ? JSON.parse(item.result_json) : null;
  return { id: item.id, agentId: item.agent_id, action: item.action, createdAt: item.created_at,
    expiresAt: item.expires_at * 1000, deliveredAt: item.first_delivery, completedAt: item.completed_at,
    state: result?.status ?? (item.first_delivery === null ? 'queued' : 'awaiting result'),
    ...(detail ? { args: JSON.parse(item.command_json).args, result } : {}) };
}

async function remote(env, store, studio, dependencies, operation) {
  const owner = `dashboard:${crypto.randomUUID()}`;
  // Session refresh tokens rotate. Share the runner's lease for every remote
  // dashboard call so it cannot race the cron runner or a login import.
  if (!await store.acquire(owner, Date.now())) throw new FileError('Another server operation is in progress. Try again shortly.', 409);
  try {
    await requireActivation(store.db);
    const fetcher = (dependencies.fetcher ?? fetch).bind(globalThis);
    const boundedFetch = (url, options = {}) => fetcher(url, { ...options, signal: AbortSignal.timeout(15000) });
    const client = dependencies.clientFactory?.(studio) ?? new LightningClient(studio, boundedFetch, new SessionAuth(new Database(env.DB), boundedFetch));
    return await operation(client);
  } finally { await store.release(owner); }
}

function validateAction(input, name, studio) {
  const actions = ['start', 'stop', 'restart', 'train', 'keepalive', 'pause', 'startup_cmd_on', 'startup_cmd_off', 'note', 'note_delete', 'exec'];
  if (!actions.includes(input?.action)) throw new FileError('Unknown server action');
  const options = {};
  if (['train', 'startup_cmd_on'].includes(input.action) && !studio.commandToRun) throw new FileError('Configure commandToRun before using this action');
  if (input.action === 'exec') {
    if (typeof input.command !== 'string' || !input.command.trim() || input.command.includes('\0') || new TextEncoder().encode(input.command).length > 8192) {
      throw new FileError('Enter a command up to 8 KiB, without null bytes');
    }
    options.command = input.command;
  }
  if (input.action === 'note') {
    if (typeof input.note !== 'string' || !input.note.trim() || input.note.length > 1000) throw new FileError('Enter a note up to 1000 characters');
    options.note = input.note;
  }
  return { action: input.action, targets: [name], options };
}

export async function dashboard(request, env, ctx, dependencies) {
  const url = new URL(request.url);
  const path = url.pathname;
  let operationId = url.searchParams.get('requestId') ?? crypto.randomUUID();
  const assets = {
    '/': [html, 'text/html'], '/dashboard': [html, 'text/html'], '/dashboard/': [html, 'text/html'],
    '/dashboard/styles.css': [styles, 'text/css'],
    '/dashboard/app.js': [appScript, 'text/javascript'],
  };
  if (Object.hasOwn(assets, path)) {
    if (!['GET', 'HEAD'].includes(request.method)) return problem('Method not allowed', 405);
    const [body, type] = assets[path];
    return new Response(request.method === 'HEAD' ? null : body, { headers: { ...headers, 'Content-Type': `${type}; charset=utf-8` } });
  }
  if (!path.startsWith('/api/')) return problem('Not found', 404);
  if (!dashboardEnabled(env)) return problem('Dashboard login is not configured. Run npm run configure and npm run secrets to set DASHBOARD_SECRET.', 503);
  if (!['GET', 'POST', 'PUT'].includes(request.method)) return problem('Method not allowed', 405);
  if (request.method !== 'GET' && (!sameOrigin(request) || !request.headers.get('Content-Type')?.startsWith('application/json'))) {
    return problem('Use a same-origin JSON request', 403);
  }
  try {
    if (path === '/api/login' && request.method === 'POST') {
      const input = await readJSON(request, 1024);
      const cookie = await loginCookie(request, env, input?.secret);
      return cookie ? json({ authenticated: true }, 200, { 'Set-Cookie': cookie }) : problem('Invalid login password or access key', 401);
    }
    if (!await authenticated(request, env)) return problem('Sign in to continue', 401);
    if (path === '/api/session' && request.method === 'GET') return json({ authenticated: true });
    if (path === '/api/logout' && request.method === 'POST') return json({ authenticated: false }, 200, { 'Set-Cookie': logoutCookie(request) });
    const db = new Database(env.DB);
    if (path === '/api/activation') {
      if (request.method === 'GET') return json({ activation: await activationStatus(db) });
      if (request.method !== 'POST') return problem('Method not allowed', 405);
      const input = await readJSON(request, 1024);
      const action = input?.action ?? 'start';
      if (!['start', 'stop'].includes(action)) return problem('Unknown app action', 400);
      return json({ activation: await (action === 'stop' ? stopActivation(db) : startActivation(db)) });
    }
    const base = await dependencies.loadSettings(env);
    const config = await resolveSettings(base, db);
    const store = new Store(db);
    const management = await manageSettings(request, db, base, config);
    if (management) return json(management.body, management.status ?? 200);
    if (path === '/api/studios' && request.method === 'GET') {
      const agents = await new AgentStore(db).list();
      const studios = [];
      for (const [name, studio] of Object.entries(config.studios)) {
        const state = await store.state(name);
        const options = JSON.parse(state.options);
        const agent = agents.find(agent => agent.studio === name);
        studios.push({ name, status: state.last_status, keepalive: state.mode !== 'off',
          startupCommand: Boolean(studio.commandToRun && (options.startupCommand ?? state.mode === 'train')),
          commandConfigured: Boolean(studio.commandToRun), note: options.note ?? '',
          lastError: state.last_error, root: studio.fileRoot ?? STUDIO_ROOT, machine: studio.machine ?? 'cpu-4',
          agent: publicAgent(agent, Date.now()), training: await cachedTrainingStatus(db, agent, Date.now(), false) });
      }
      return json({ studios, activation: await activationStatus(db) });
    }
    const match = path.match(/^\/api\/studios\/([A-Za-z0-9_-]+)\/(status|action|files|file|trial-image|jobs|training|training-status|delete-experiment)(?:\/([^/]+)(\/log)?)?$/);
    if (!match) return problem('Not found', 404);
    const [, name, route, rawId, log] = match;
    const studio = Object.hasOwn(config.studios, name) ? config.studios[name] : null;
    if (!studio) return problem('Server not found', 404);
    if (rawId && !['jobs', 'training'].includes(route)) return problem('Not found', 404);
    // Saved activity/results remain readable while paused. Every live Studio
    // operation, including agent-backed files and logs, requires the lease.
    if (!(request.method === 'GET' && ['jobs', 'training'].includes(route) && !log)) await requireActivation(db);
    if (route === 'trial-image') {
      if (request.method !== 'POST') return problem('Method not allowed', 405);
      const input = await readJSON(request, 8192);
      operationId = input?.requestId;
      if (typeof input?.path !== 'string' || !input.path || input.path.length > 4096 || /[\x00-\x1f]/.test(input.path)
        || !/(?:^|\/)wins_LQ\.png$/.test(input.path) || typeof operationId !== 'string'
        || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(operationId)) {
        throw new FileError('Choose a trial image and provide a valid request ID');
      }
      const client = new AgentExecution(name, studio, db, operationId);
      return json(await fileOperation(client, 'image', studio.fileRoot ?? STUDIO_ROOT, { path: input.path }));
    }
    if (route === 'training-status') {
      if (request.method !== 'POST') return problem('Method not allowed', 405);
      const input = await readJSON(request, 1024);
      operationId = input?.requestId;
      return json({ training: await refreshTrainingStatus(db, name, input?.requestId) });
    }
    if (route === 'delete-experiment') {
      if (request.method !== 'POST') return problem('Method not allowed', 405);
      const input = await readJSON(request, 8192);
      operationId = input?.requestId;
      return json(await deleteExperiment(db, name, input));
    }
    if (route === 'training') {
      if (log) return problem('Not found', 404);
      const agents = new AgentStore(db), now = Date.now();
      await agents.expire(now);
      const agent = (await agents.list()).find(agent => agent.studio === name);
      if (request.method === 'GET') {
        if (rawId) {
          const item = await agents.command(decodeURIComponent(rawId));
          return item && item.agent_id === agent?.id ? json(publicTrainingCommand(item, true)) : problem('Training command not found', 404);
        }
        const items = agent ? (await db.run(sql`SELECT * FROM training_commands WHERE agent_id = ${agent.id} AND id NOT LIKE 'web-training-image-%'
          ORDER BY created_at DESC, update_id ASC LIMIT 20`)).results : [];
        return json({ agent: publicAgent(agent, now), commands: items.map(item => publicTrainingCommand(item)) });
      }
      if (request.method !== 'POST' || rawId) return problem('Method not allowed', 405);
      const input = await readJSON(request, 16384);
      if (!agent || input?.agentId !== agent.id) return problem('The selected server has no matching agent. Refresh and select its agent.', 409);
      if (!agent.enabled) return problem('This agent is disabled.', 409);
      if (!['status', 'start', 'resume', 'stop', 'config', 'set', 'logs', 'exec'].includes(input.action)) throw new FileError('Unknown training action');
      if (typeof input.requestId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(input.requestId)) throw new FileError('A valid request ID is required');
      const args = argumentsFor(`training_${input.action}`, JSON.stringify(input.args ?? {}, (key, value) => {
        if (typeof value === 'number' && !Number.isFinite(value)) throw new TrainingInputError('JSON numbers must be finite.');
        return value;
      }));
      const action = input.action === 'resume' ? 'start' : input.action;
      const saved = await agents.command(`web-training-${input.requestId}`);
      if (saved) {
        if (saved.agent_id !== agent.id || saved.action !== action || JSON.stringify(JSON.parse(saved.command_json).args) !== JSON.stringify(args)) {
          return problem('This request ID already belongs to a different command.', 409);
        }
        return json({ ...publicTrainingCommand(saved, true), queued: true }, 202);
      }
      if ((action === 'exec' || agent.last_seen !== null) && !JSON.parse(agent.capabilities).includes(action)) throw new FileError(`Agent does not advertise ${action}.`);
      if ((await db.get(sql`SELECT count(*) AS n FROM training_commands WHERE completed_at IS NULL`)).n >= 100) return problem('The agent queue is full. Wait for pending work to finish.', 429);
      const item = await agents.enqueueWeb(agent, action, args, input.requestId, now);
      if (item.agent_id !== agent.id || item.action !== action || JSON.stringify(JSON.parse(item.command_json).args) !== JSON.stringify(args)) {
        return problem('This request ID already belongs to a different command.', 409);
      }
      return json({ ...publicTrainingCommand(item, true), queued: true }, 202);
    }
    if (route === 'action' && request.method === 'POST') {
      const command = validateAction(await readJSON(request, 16384), name, studio);
      if (['exec', 'train', 'startup_cmd_on'].includes(command.action)) {
        const execution = dependencies.executionFactory?.(name, studio) ?? new AgentExecution(name, studio, db);
        if (execution.requireAgent) await execution.requireAgent();
      }
      if (await store.pendingJobs() >= 100) return problem('The command queue is full. Wait for pending work to finish.', 429);
      const id = `web-${crypto.randomUUID()}`;
      await store.enqueue(command, id, Date.now());
      ctx?.waitUntil(dependencies.tick(env, Date.now(), dependencies).catch(() => console.error('Dashboard job saved; scheduled processing will retry')));
      return json({ id: `${id}:${name}`, queued: true }, 202);
    }
    if (route === 'jobs' && request.method === 'GET') {
      if (rawId) {
        const id = decodeURIComponent(rawId);
        const job = await db.get(sql`SELECT * FROM jobs WHERE id = ${id} AND studio = ${name}`);
        if (!job) return problem('Job not found', 404);
        if (!log) return json(publicJob(job));
        const execution = JSON.parse(job.options).execution;
        if (job.action !== 'exec' || !execution?.logPath) return problem('Command is queued; its log is not available yet', 409);
        const directory = `${studio.fileRoot ?? STUDIO_ROOT}/.disttrainer/${studio.studioId}/commands`;
        // Only paths returned by our execution adapter, for this exact server.
        if (!execution.logPath.startsWith(`${directory}/`) || !/^[a-f0-9]+\.log$/.test(execution.logPath.slice(directory.length + 1))) {
          return problem('Command log is unavailable', 400);
        }
        const client = dependencies.executionFactory?.(name, studio) ?? new AgentExecution(name, studio, db, operationId);
        return json(await (async () => {
          try { return await fileOperation(client, 'log', directory, { path: execution.logPath }); }
          catch (error) {
            if (error instanceof FileError && error.status === 404) return { output: '', running: true, exitCode: null, truncated: false, logPath: execution.logPath };
            throw error;
          }
        })());
      }
      const result = await db.run(sql`SELECT * FROM jobs WHERE studio = ${name} ORDER BY created_at DESC, id DESC LIMIT 20`);
      return json({ jobs: result.results.map(publicJob) });
    }
    if (route === 'status' && request.method === 'GET') {
      return json(await remote(env, store, studio, dependencies, async client => {
        const status = await client.status();
        const state = await store.state(name);
        state.last_status = status.phase;
        await store.save(state);
        return status;
      }));
    }
    if ((route === 'files' && request.method === 'GET') || (route === 'file' && ['GET', 'PUT'].includes(request.method))) {
      const options = request.method === 'PUT' ? await readJSON(request, 2 * 1024 * 1024) : { path: url.searchParams.get('path') ?? studio.fileRoot ?? STUDIO_ROOT };
      if (route === 'file' && request.method === 'GET' && url.searchParams.get('project') === 'spiking-rl') options.trainingConfig = true;
      if (!options || typeof options.path !== 'string' || options.path.length > 4096 || /[\x00-\x1f]/.test(options.path)) throw new FileError('Enter a valid file path');
      if (request.method === 'PUT' && (typeof options.content !== 'string' || new TextEncoder().encode(options.content).length > MAX_FILE_BYTES || !/^[a-f0-9]{64}$/.test(options.revision ?? ''))) {
        throw new FileError('Save UTF-8 text up to 256 KiB with the revision returned when opening the file');
      }
      const requestId = operationId;
      if (!/^[a-f0-9-]{36}$/i.test(requestId)) throw new FileError('A valid request ID is required');
      const client = dependencies.executionFactory?.(name, studio) ?? new AgentExecution(name, studio, db, requestId);
      return json(await fileOperation(client, route === 'files' ? 'list' : request.method === 'PUT' ? 'write' : 'read', studio.fileRoot ?? STUDIO_ROOT, options));
    }
    return problem('Method not allowed', 405);
  } catch (error) {
    if (error instanceof ActivationRequired) return json({ error: error.message, activation: error.activation }, 423);
    if (error instanceof AgentPending) return json({ pending: true, commandId: error.id, requestId: operationId }, 202);
    if (error instanceof AgentExecutionError) return problem(error.message, error.status);
    if (error instanceof SettingsError) return problem(error.message, error.status);
    if (error instanceof TrainingInputError) return problem(error.message, 400);
    if (error instanceof FileError) return problem(error.message, error.status);
    if (error instanceof RangeError) return problem('Request too large', 413);
    if (error instanceof SyntaxError || error instanceof URIError) return problem('Invalid request', 400);
    console.error('Dashboard operation failed');
    return problem(safeError(error), 502);
  }
}
