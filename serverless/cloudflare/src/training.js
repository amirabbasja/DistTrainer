import { Database } from './database.js';
import { AgentStore, IDENTIFIER } from './agent-store.js';
import { activationStatus, ACTIVATION_REQUIRED } from './activation.js';

export class TrainingInputError extends Error {}

export const AGENT_HELP = `Training through studio agents (no Lightning command API)
/agents — List agents, studios, last contact and queued work
/agent ID — Select a target for you in this chat
/training_status — Training status
/training_start [JSON] — Start training
/training_resume [JSON] — Start with resume=true
/training_stop [JSON] — Stop this checkout's training
/training_config [JSON] — Read configuration
/training_set JSON — Update configuration for future launches
/training_logs JSON — Read a log tail
/training_exec JSON — Execute argv only when advertised by this agent
/training_result ID — Inspect a saved command
/training_help — Show this help

Examples after /agent studio-a:
/training_start {"config":"conf.json"}
/training_resume
/training_stop {"timeout":10}
/training_config {"path":"conf.json"}
/training_set {"key":"learning_rate","value":0.001}
/training_set {"key":"new_key","value":true,"create":true,"config":"conf.json"}
/training_logs {"path":"logs/train.log","lines":100}

Each request uses your selected agent. Paths are inside its project directory. Logs allow 1–1000 lines. Commands expire after 5 minutes before execution; queued does not mean executed. Check /training_status after an indeterminate result before deliberately issuing a new command. /start_single and /stop_single still control Studio power. There are no live training pause/checkpoint commands.`;

const commandActions = { training_status: 'status', training_start: 'start', training_resume: 'start',
  training_stop: 'stop', training_config: 'config', training_set: 'set', training_logs: 'logs', training_exec: 'exec' };

export function argumentsFor(name, tail) {
  const action = commandActions[name];
  let args = {};
  try {
    if (tail) args = JSON.parse(tail, (key, value) => {
      if (typeof value === 'number' && !Number.isFinite(value)) throw new TrainingInputError('JSON numbers must be finite.');
      return value;
    });
  }
  catch { throw new TrainingInputError('Arguments must be a JSON object. Send /training_help.'); }
  if (!args || Array.isArray(args) || typeof args !== 'object') throw new TrainingInputError('Arguments must be a JSON object.');
  const allowed = { status: [], start: ['config', 'resume'], stop: ['timeout'], config: ['path'],
    set: ['key', 'value', 'config', 'create'], logs: ['path', 'lines'], exec: ['argv', 'cwd'] }[action];
  if (Object.keys(args).some(key => !allowed.includes(key))) throw new TrainingInputError('Unsupported arguments. Send /training_help.');
  for (const field of ['path', 'config', 'cwd']) {
    if (args[field] !== undefined && (typeof args[field] !== 'string' || !args[field] || args[field].length > 4096 || /[\x00-\x1f]/.test(args[field]))) {
      throw new TrainingInputError(`${field} must be a nonempty project path.`);
    }
  }
  for (const field of ['resume', 'create']) if (args[field] !== undefined && typeof args[field] !== 'boolean') throw new TrainingInputError(`${field} must be a boolean.`);
  if (name === 'training_resume') args.resume = true;
  if (action === 'stop' && args.timeout !== undefined && (typeof args.timeout !== 'number' || !Number.isFinite(args.timeout) || args.timeout < 0 || args.timeout > 120)) {
    throw new TrainingInputError('timeout must be a number from 0 to 120 seconds.');
  }
  if (action === 'set' && (typeof args.key !== 'string' || !args.key || args.key.length > 1024 || /[\x00-\x1f]/.test(args.key) || !Object.hasOwn(args, 'value'))) {
    throw new TrainingInputError('Use /training_set {"key":"name","value":JSON_VALUE}.');
  }
  if (action === 'logs') {
    if (!args.path) throw new TrainingInputError('Use /training_logs {"path":"logs/train.log","lines":100}.');
    if (args.lines !== undefined && (!Number.isInteger(args.lines) || args.lines < 1 || args.lines > 1000)) throw new TrainingInputError('lines must be an integer from 1 to 1000.');
  }
  if (action === 'exec' && (!Array.isArray(args.argv) || !args.argv.length || !args.argv[0] ||
      args.argv.some(value => typeof value !== 'string' || value.includes('\0')))) throw new TrainingInputError('exec argv must be a nonempty string array.');
  return args;
}

export function availability(agent, now) {
  const age = agent.last_seen === null ? 'never' : `${Math.max(0, Math.floor((now - agent.last_seen) / 1000))}s ago`;
  if (!agent.enabled) return `disabled; last contact ${age}`;
  if (agent.in_flight) return `awaiting result ${agent.in_flight}; last contact ${age} (executing or disconnected)`;
  return `${agent.last_seen !== null && now - agent.last_seen <= 30000 ? 'online' : 'disconnected'}; last contact ${age}`;
}

export function resultText(item, maxOutput = 65536) {
  const result = JSON.parse(item.result_json);
  const flags = [result.exit_code === null ? 'exit unknown' : `exit ${result.exit_code}`,
    ...(result.truncated ? ['agent output truncated'] : []), ...(result.timed_out ? ['timed out'] : [])];
  const warning = result.status === 'indeterminate'
    ? '\nINDETERMINATE: this command may have changed training. It will not be retried automatically. Check /training_status before deliberately issuing a new request.' : '';
  const output = result.output.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
  return `${item.agent_id} · ${item.action} · ${item.id}: ${result.status} (${flags.join(', ')})${warning}\n${Array.from(output).slice(0, maxOutput).join('')}${Array.from(output).length > maxOutput ? '\n[Telegram preview limited; the complete result is retained in D1.]' : ''}`;
}

// Split on Unicode code points while respecting Telegram's UTF-16 text limit.
export function textParts(text, limit = 3500) {
  const parts = [];
  let part = '';
  for (const point of text) {
    if (part.length + point.length > limit) { parts.push(part); part = ''; }
    part += point;
  }
  if (part) parts.push(part);
  return parts;
}

export async function trainingCommand(text, message, updateId, config, db, now) {
  const match = text.trim().match(/^\/?([^\s@]+)(?:@[^\s]+)?(?:\s+([\s\S]*))?$/);
  if (!match) return null;
  const name = match[1].toLowerCase(), tail = match[2]?.trim() ?? '';
  if (!['agents', 'agent', 'training_help', 'training_result', ...Object.keys(commandActions)].includes(name)) return null;
  if (name === 'training_help') return AGENT_HELP;
  const store = new AgentStore(db), chat = String(message.chat.id), user = String(message.from.id);
  const configured = agent => agent && agent.enabled && Object.hasOwn(config.studios, agent.studio);
  if (name === 'agents') {
    const agents = (await store.list()).filter(agent => Object.hasOwn(config.studios, agent.studio));
    const target = await store.target(chat, user);
    return agents.length ? ['Studio agents (select with /agent ID):', ...agents.map(agent =>
      `${agent.id}${target?.id === agent.id ? ' [selected]' : ''} → ${agent.studio}: ${availability(agent, now)}; ${agent.pending} pending`)].join('\n')
      : 'No agents registered. Register one in D1 with npm run agent:register first.';
  }
  if (name === 'agent') {
    if (!IDENTIFIER.test(tail)) throw new TrainingInputError('Use /agent ID from /agents.');
    const agent = await store.agent(tail);
    if (!configured(agent)) throw new TrainingInputError('Unknown or disabled agent. Send /agents.');
    await store.select(chat, user, agent.id, updateId);
    const selected = await store.target(chat, user);
    return `Selected agent ${selected.id} (${selected.studio}) for you in this chat.`;
  }
  if (name === 'training_result') {
    if (!IDENTIFIER.test(tail)) throw new TrainingInputError('Use /training_result COMMAND_ID.');
    const item = await store.command(tail);
    if (!item || item.chat_id !== chat) throw new TrainingInputError('Command not found in this chat.');
    return item.result_json ? resultText(item, 1400) : `${item.agent_id} · ${item.action} · ${item.id}: ${item.first_delivery === null ? 'queued; waiting for agent' : 'awaiting result; executing or disconnected'}. Expires before execution at ${new Date(item.expires_at * 1000).toISOString()}.`;
  }
  if (!(await activationStatus(db, now)).active) return ACTIVATION_REQUIRED;
  const args = argumentsFor(name, tail), action = commandActions[name];
  const saved = await store.command(`tg-${updateId}`);
  if (saved) return `Queued training ${saved.action} for ${saved.agent_id} (${saved.id}); saved request unchanged.`;
  const agent = await store.target(chat, user);
  if (!configured(agent)) throw new TrainingInputError('Select a registered agent first: /agents, then /agent ID.');
  // Before the first heartbeat, default actions may be queued for a disconnected
  // studio. After discovery, reject unsupported requests instead of hiding them.
  if ((action === 'exec' || agent.last_seen !== null) && !JSON.parse(agent.capabilities).includes(action)) throw new TrainingInputError(`Agent does not advertise ${action}. Check its capabilities.`);
  const item = await store.enqueue(agent, action, args, message, updateId, now);
  return `Queued training ${item.action} for ${item.agent_id} (${item.id}). Expires in 5 minutes before execution. ${availability(agent, now)}.`;
}

export async function trainingTick(env, config, now, api, maxParts = 4) {
  const store = new AgentStore(new Database(env.DB));
  await store.expire(now);
  const owner = crypto.randomUUID();
  if (!await store.acquireNotifications(owner, now)) return;
  try {
    // Durable progress bounds each invocation and avoids replaying all chunks
    // after a partial Telegram failure. A crash after send may duplicate a chunk.
    for (let sent = 0; sent < maxParts; sent++) {
      const item = await store.nextNotification(now);
      if (!item) break;
      if (item.chat_id !== config.chatId || !config.allowedUsers.includes(item.user_id)) {
        await store.advanceNotification(item.id, item.notification_part, true);
        continue;
      }
      const parts = textParts(resultText(item));
      const index = item.notification_part;
      try {
        await api.sendMessage({ chat_id: item.chat_id, text: parts[index],
          ...(item.message_id ? { reply_parameters: { message_id: item.message_id, allow_sending_without_reply: true } } : {}),
          link_preview_options: { is_disabled: true } });
        await store.advanceNotification(item.id, index + 1, index + 1 >= parts.length);
      } catch { await store.retryNotification(item, now); break; }
    }
  } finally { await store.releaseNotifications(owner); }
}
