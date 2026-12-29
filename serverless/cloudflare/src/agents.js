import { Database } from './database.js';
import { AgentStore, IDENTIFIER, tokenHash } from './agent-store.js';
import { equalSecret, readJSON } from './http.js';
import { activationStatus } from './activation.js';

const actions = ['status', 'start', 'stop', 'set', 'config', 'logs', 'exec'];
function json(body, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
}
function validPoll(input) {
  return input?.protocol_version === 1 && typeof input.hostname === 'string' && input.hostname.length <= 255 &&
    typeof input.project_dir === 'string' && input.project_dir.startsWith('/') && input.project_dir.length <= 4096 &&
    Array.isArray(input.capabilities) && input.capabilities.length <= actions.length &&
    input.capabilities.every(action => actions.includes(action));
}
function validResult(input) {
  return input && ['succeeded', 'failed', 'indeterminate'].includes(input.status) &&
    (input.exit_code === null || Number.isSafeInteger(input.exit_code)) && typeof input.output === 'string' &&
    typeof input.truncated === 'boolean' && (input.timed_out === undefined || typeof input.timed_out === 'boolean') &&
    ['started_at', 'finished_at'].every(key => input[key] === undefined || (typeof input[key] === 'number' && Number.isFinite(input[key]) && input[key] >= 0));
}

export async function agentEndpoint(request, env, config, now = Date.now(), onResult) {
  const match = new URL(request.url).pathname.match(/^\/api\/agents\/([^/]+)\/(poll|commands\/([^/]+)\/result)$/);
  if (!match || !IDENTIFIER.test(match[1]) || (match[3] && !IDENTIFIER.test(match[3]))) return json({ error: 'Not found' }, 404);
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  try {
    const token = request.headers.get('Authorization')?.match(/^Bearer ([\x21-\x7e]{1,512})$/)?.[1];
    if (!token) return json({ error: 'Unauthorized' }, 401);
    const store = new AgentStore(new Database(env.DB));
    const agent = await store.agent(match[1]);
    if (!agent?.enabled || !Object.hasOwn(config.studios, agent.studio) || !equalSecret(await tokenHash(token), agent.token_sha256)) {
      return json({ error: 'Unauthorized' }, 401);
    }
    let input;
    try { input = await readJSON(request, match[3] ? 4 * 1024 * 1024 : 16384); }
    catch (error) { return json({ error: 'Invalid JSON request' }, error instanceof RangeError ? 413 : 400); }
    if (!match[3]) {
      if (!validPoll(input)) return json({ error: 'Invalid protocol version or poll fields' }, 400);
      const activation = await activationStatus(store.db, now);
      if (!activation.active) return json({ command: null, activation });
      await store.heartbeat(agent.id, input, now);
      await store.expire(now);
      return json({ command: await store.poll(agent.id, input.capabilities, now) });
    }
    if (!validResult(input)) return json({ error: 'Invalid result fields' }, 400);
    const command = await store.command(match[3]);
    if (!command || command.agent_id !== agent.id) return json({ error: 'Command not found' }, 404);
    if (command.first_delivery === null) return json({ error: 'Command has not been delivered' }, 409);
    // First durable result wins. Retries, including after a lost response, are
    // acknowledged without overwriting it or resetting Telegram progress.
    await store.saveResult(command.id, agent.id, input, now);
    await store.touch(agent.id, now);
    if ((await activationStatus(store.db, now)).active) onResult?.(command);
    return json({ accepted: true });
  } catch {
    console.error('Studio agent request failed; check D1 migration and availability');
    return json({ error: 'Service unavailable' }, 503);
  }
}
