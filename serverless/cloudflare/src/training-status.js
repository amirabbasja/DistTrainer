import { sql } from './database.js';
import { AgentStore } from './agent-store.js';
import { AgentExecutionError, AgentPending } from './agent-execution.js';

// Also works with the bundled exec-only agent. Query the manager itself rather
// than guessing training state from compute, process names, or agent presence.
export const TRAINING_MANAGER_SCRIPT = `import json, pathlib, subprocess, sys
root = pathlib.Path.cwd().resolve()
candidates = [root / 'manager.py', root / 'Spiking_RL/manager.py', root / 'Spiking-RL/manager.py']
managers = list(dict.fromkeys(path.resolve() for path in candidates if path.is_file() and root in path.resolve().parents))
if len(managers) != 1:
    raise RuntimeError('Expected one training manager. Set the agent project_dir to the training checkout.')
manager = managers[0]
`;

export const TRAINING_STATUS_SCRIPT = TRAINING_MANAGER_SCRIPT + `
result = subprocess.run([sys.executable, str(manager), 'status', '--json'], cwd=manager.parent, capture_output=True, text=True, check=True)
status = json.loads(result.stdout)
if not isinstance(status.get('running'), bool):
    raise ValueError('Training manager did not return a running boolean')
print(json.dumps(status, allow_nan=False))
`;

function unavailable(error, checkedAt = null) { return { state: 'na', checkedAt, error }; }

export function trainingUnavailable(agent, now = Date.now()) {
  if (!agent?.enabled || agent.last_seen === null || now - agent.last_seen > 30000) return 'The Studio agent is not accessible.';
  const capabilities = JSON.parse(agent.capabilities);
  if (!capabilities.includes('status') && !capabilities.includes('exec')) return 'The Studio agent does not support training status.';
  return null;
}

export function trainingObservation(item) {
  if (!item?.result_json) return unavailable('Refresh training status to check the training manager.');
  const result = JSON.parse(item.result_json), checkedAt = item.completed_at;
  if (result.status !== 'succeeded' || result.exit_code !== 0 || result.truncated || result.timed_out) {
    return unavailable('The agent could not read training status from the training manager. Try refreshing again.', checkedAt);
  }
  try {
    const status = JSON.parse(result.output);
    if (typeof status?.running === 'boolean') return { state: status.running ? 'active' : 'inactive', checkedAt, error: null,
      details: Array.isArray(status.experiments) && Array.isArray(status.processes) && Array.isArray(status.warnings) ? status : null };
  } catch {}
  // Existing Spiking-RL agents invoke `manager.py status` without --json.
  // Accept only the manager's explicit process/no-process lines in that case.
  if (item.action === 'status') {
    const active = /^PID \d+: .+/m.test(result.output);
    const inactive = /^No running experiments found\.$/m.test(result.output);
    if (active !== inactive) return { state: active ? 'active' : 'inactive', checkedAt, error: null, details: null, summary: result.output };
  }
  return unavailable('The training manager returned an invalid status. Expected JSON with a running boolean.', checkedAt);
}

export async function cachedTrainingStatus(db, agent, now = Date.now(), includeDetails = true) {
  const error = trainingUnavailable(agent, now);
  if (error) return unavailable(error);
  const item = await db.get(sql`SELECT * FROM training_commands WHERE agent_id = ${agent.id}
    AND (action = 'status' OR id LIKE 'web-training-status-%') AND completed_at IS NOT NULL
    ORDER BY created_at DESC, update_id ASC LIMIT 1`);
  const observation = trainingObservation(item);
  if (!includeDetails) {
    delete observation.details;
    delete observation.summary;
  }
  return observation;
}

export async function refreshTrainingStatus(db, name, requestId, now = Date.now()) {
  if (typeof requestId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(requestId)) {
    throw new AgentExecutionError('A valid request ID is required', 400);
  }
  const store = new AgentStore(db);
  await store.expire(now);
  const agent = await db.get(sql`SELECT * FROM training_agents WHERE studio = ${name}`);
  const error = trainingUnavailable(agent, now);
  if (error) return unavailable(error);
  const key = `status-${requestId}`, id = `web-training-${key}`;
  let item = await store.command(id);
  if (item && item.agent_id !== agent.id) throw new AgentExecutionError('This request ID belongs to a different Studio.');
  if (!item) {
    if ((await db.get(sql`SELECT count(*) AS n FROM training_commands WHERE completed_at IS NULL`)).n >= 100) {
      throw new AgentExecutionError('The agent queue is full. Wait for pending work to finish.', 429);
    }
    const native = !JSON.parse(agent.capabilities).includes('exec');
    item = await store.enqueueWeb(agent, native ? 'status' : 'exec', native ? {} : {
      argv: ['python3', '-c', TRAINING_STATUS_SCRIPT], cwd: '.',
    }, key, now);
    if (item.agent_id !== agent.id) throw new AgentExecutionError('This request ID belongs to a different Studio.');
  }
  if (!item.result_json) throw new AgentPending(id);
  return trainingObservation(item);
}
