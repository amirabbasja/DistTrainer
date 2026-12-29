import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, stat } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import worker, { loadSettings, webhook, tick } from '../src/worker.js';
import { AgentStore, tokenHash } from '../src/agent-store.js';
import { Database } from '../src/database.js';
import { trainingTick, textParts } from '../src/training.js';
import { registerAgent } from '../scripts/register-agent.mjs';
import { D1, baseSettings, environment, messageRequest } from './helpers.js';

const now = Date.now();
const tokenA = 'test-agent-a-token', tokenB = 'test-agent-b-token';
const capabilities = ['status', 'start', 'stop', 'set', 'config', 'logs'];
const pollBody = { protocol_version: 1, hostname: 'fake-studio', project_dir: '/isolated/fake-project', capabilities };
const success = { status: 'succeeded', exit_code: 0, output: 'Fake training started', truncated: false, timed_out: false,
  started_at: now / 1000, finished_at: now / 1000 + 1 };

async function setup(options = {}) {
  const settings = { ...baseSettings, allowedUserIds: ['42', '43'], studios: {
    main: { ...baseSettings.studios.main, commandToRun: undefined },
    other: { ...baseSettings.studios.main, studioId: 'other', commandToRun: undefined },
  } };
  const env = environment(settings);
  if (options.db) { env.DB.sqlite.close(); env.DB = options.db; }
  for (const [id, studio, token] of [['agent-a', 'main', tokenA], ['agent-b', 'other', tokenB]]) {
    env.DB.sqlite.prepare('INSERT OR IGNORE INTO training_agents (id, studio, token_sha256, registered_at) VALUES (?, ?, ?, ?)')
      .run(id, studio, await tokenHash(token), now);
  }
  const messages = [];
  const api = { sendMessage: async message => { messages.push(message); } };
  const send = async (text, id = 1, at = now, user = 42) => (await webhook(
    messageRequest(text, id, { message_id: id + 1000, from: { id: user } }), env, at)).json();
  const store = () => new AgentStore(new Database(env.DB));
  return { env, settings, messages, api, store, send,
    poll: (id = 'agent-a', token = tokenA, input = pollBody) => worker.fetch(agentRequest(id, 'poll', token, input), env),
    result: (id = 'agent-a', command = 'tg-2', input = success, token = tokenA) => worker.fetch(agentRequest(id, `commands/${command}/result`, token, input), env),
    notify: (at = Date.now()) => trainingTick(env, loadSettings(env), at, api) };
}
function agentRequest(id, suffix, token, body) {
  return new Request(`https://bot.workers.dev/api/agents/${id}/${suffix}`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
}
// HTTP-level fake agents keep independent journals and never launch processes.
class FakeAgent {
  constructor(service, id, token, journal = new Map()) { Object.assign(this, { service, id, token, journal }); this.executions = 0; }
  async poll() { return (await this.service.poll(this.id, this.token)).json(); }
  async execute(command) {
    const existing = this.journal.get(command.id);
    if (existing) { assert.deepEqual(existing.command, command); return existing.result; }
    this.executions++;
    const result = { ...success, output: `Isolated ${this.id}: ${command.action}` };
    this.journal.set(command.id, { command, result });
    return result;
  }
  submit(command, result) { return this.service.result(this.id, command.id, result, this.token); }
}

test('agent routes use JSON bearer auth independent of dashboard and bind tokens to IDs', async () => {
  const s = await setup();
  assert.deepEqual(await (await s.poll()).json(), { command: null });
  for (const [id, token] of [['agent-a', tokenB], ['agent-b', tokenA], ['missing', tokenA], ['agent-a', 'wrong']]) {
    const response = await s.poll(id, token);
    assert.equal(response.status, 401);
    assert.match(response.headers.get('content-type'), /application\/json/);
    assert.equal(response.headers.get('location'), null);
    assert.doesNotMatch(await response.text(), /<html|token/);
  }
  const noAuth = agentRequest('agent-a', 'poll', tokenA, pollBody);
  noAuth.headers.delete('Authorization');
  assert.equal((await worker.fetch(noAuth, s.env)).status, 401);
  s.env.DB.sqlite.exec("UPDATE training_agents SET enabled = 0 WHERE id = 'agent-a'");
  assert.equal((await s.poll()).status, 401);
  assert.equal((await worker.fetch(new Request('https://bot.workers.dev/api/agents/agent-a/poll'), s.env)).status, 405);
  assert.equal((await worker.fetch(new Request('https://bot.workers.dev/api/agents/bad!/poll'), s.env)).status, 404);
});

test('Telegram authorization protects agent selection and training without provider requests', async () => {
  const s = await setup();
  for (const override of [{ from: { id: 99 } }, { chat: { id: 8 } }, { from: { id: 42, is_bot: true } }]) {
    await webhook(messageRequest('/agent agent-a', 1, override), s.env, now);
    await webhook(messageRequest('/training_start', 2, override), s.env, now);
  }
  const badSecret = messageRequest('/training_start');
  badSecret.headers.set('X-Telegram-Bot-Api-Secret-Token', 'wrong');
  assert.equal((await webhook(badSecret, s.env, now)).status, 403);
  assert.equal(s.env.DB.sqlite.prepare('SELECT count(*) n FROM training_targets').get().n, 0);
  assert.equal(s.env.DB.sqlite.prepare('SELECT count(*) n FROM training_commands').get().n, 0);
  assert.match((await s.send('/training_start')).text, /Select a registered agent first/);
  assert.match((await s.send('/training_help')).text, /training_resume/);
  assert.match((await s.send('/help')).text, /training_help/);
});

test('two independent fake agents route to per-user targets; power queues remain separate', async () => {
  const s = await setup();
  await s.send('/agent agent-a', 1);
  await s.send('/agent agent-b', 2, now, 43);
  await s.send('/training_start', 3);
  await s.send('/training_resume@mybot', 4, now, 43);
  const a = new FakeAgent(s, 'agent-a', tokenA), b = new FakeAgent(s, 'agent-b', tokenB);
  const ca = (await a.poll()).command, cb = (await b.poll()).command;
  assert.equal(ca.id, 'tg-3'); assert.equal(cb.id, 'tg-4');
  assert.deepEqual(cb.args, { resume: true });
  await a.submit(ca, await a.execute(ca));
  await b.submit(cb, await b.execute(cb));
  await s.notify();
  assert.equal(s.messages.length, 2);
  assert.match(s.messages[0].text, /agent-a.*tg-3/);
  assert.equal(s.messages[0].reply_parameters.message_id, 1003);
  assert.match(s.messages[1].text, /agent-b.*tg-4/);
  assert.equal(s.env.DB.sqlite.prepare('SELECT count(*) n FROM jobs').get().n, 0);
  await s.send('/start_single main', 5);
  await s.send('/stop_single other', 6);
  assert.deepEqual(s.env.DB.sqlite.prepare('SELECT studio, action FROM jobs ORDER BY id').all().map(row => ({ ...row })),
    [{ studio: 'main', action: 'start' }, { studio: 'other', action: 'stop' }]);
});

test('redelivery keeps immutable content and IDs; journal and duplicate results prevent repeat execution', async () => {
  const s = await setup();
  await s.send('/agent agent-a', 1);
  await s.send('/training_start {"resume":true,"config":"conf.json"}', 2);
  const a = new FakeAgent(s, 'agent-a', tokenA);
  const command = (await a.poll()).command;
  const result = await a.execute(command); // Simulate losing the result request.
  const deliveredAgain = (await a.poll()).command;
  assert.deepEqual(deliveredAgain, command);
  await a.execute(deliveredAgain);
  assert.equal(a.executions, 1);
  assert.deepEqual(await (await a.submit(command, result)).json(), { accepted: true });
  await s.notify();
  assert.deepEqual(await (await a.submit(command, result)).json(), { accepted: true });
  // Even conflicting duplicate submissions cannot overwrite the first result.
  await a.submit(command, { ...result, output: 'conflicting duplicate' });
  await s.notify();
  assert.equal(s.messages.length, 1);
  assert.deepEqual(await a.poll(), { command: null });
  const saved = await s.store().command(command.id);
  assert.equal(saved.deliveries, 2);
  assert.equal(JSON.parse(saved.result_json).output, result.output);
});

test('webhook replays cannot retarget, renew expiry, or roll back a newer selection', async () => {
  const s = await setup();
  await s.send('/agent agent-a', 1);
  await s.send('/training_start', 2);
  const original = await s.store().command('tg-2');
  await s.send('/agent agent-b', 3, now + 500);
  await s.send('/agent agent-a', 1, now + 1000);
  await s.send('/training_start', 2, now + 100000);
  assert.equal((await s.store().target('-100123', '42')).id, 'agent-b');
  assert.deepEqual(await s.store().command('tg-2'), original);
  assert.equal(s.env.DB.sqlite.prepare('SELECT count(*) n FROM training_commands').get().n, 1);
});

test('training arguments preserve typed JSON and support all protocol actions without commandToRun', async () => {
  const s = await setup();
  await s.send('/agent agent-a', 1);
  const inputs = [
    ['/training_status', 'status', {}],
    ['/training_resume {"config":"folder/my config.json"}', 'start', { config: 'folder/my config.json', resume: true }],
    ['/training_stop {"timeout":0}', 'stop', { timeout: 0 }],
    ['/training_config {"path":"conf.json"}', 'config', { path: 'conf.json' }],
    ['/training_set {"key":"nested.value","value":{"a":[true,null,1,"x  y"]},"create":true}', 'set', { key: 'nested.value', value: { a: [true, null, 1, 'x  y'] }, create: true }],
    ['/training_logs {"path":"logs/train.log","lines":1000}', 'logs', { path: 'logs/train.log', lines: 1000 }],
  ];
  for (const [i, [text, action, args]] of inputs.entries()) {
    await s.send(text, i + 2);
    const row = await s.store().command(`tg-${i + 2}`);
    assert.deepEqual(JSON.parse(row.command_json).args, args);
    assert.equal(row.action, action);
    assert.equal(row.message_id, i + 1002);
    assert.equal(row.user_id, '42');
    assert.equal(row.expires_at, Math.floor(now / 1000) + 300);
  }
});

test('invalid inputs, disabled exec, and unsupported capabilities cannot enter the queue', async () => {
  const s = await setup();
  await s.send('/agent agent-a', 1);
  const bad = ['/training_status {"x":1}', '/training_start []', '/training_start {"resume":"true"}',
    '/training_stop {"timeout":121}', '/training_stop {"timeout":true}', '/training_stop {"timeout":1e999}',
    '/training_set {"key":"x"}', '/training_logs {"path":"x","lines":1001}', '/training_logs {}',
    '/training_set {"key":"x","value":{"nested":1e999}}',
    '/training_config {"path":""}', '/training_config bad-json', '/training_exec {"argv":["pwd"]}',
    '/training_exec {"argv":[7]}'];
  for (const [index, text] of bad.entries()) {
    assert.doesNotMatch((await s.send(text, index + 2)).text, /^Queued/);
  }
  await s.poll('agent-a', tokenA, { ...pollBody, capabilities: ['status'] });
  assert.match((await s.send('/training_start', 100)).text, /does not advertise start/);
  assert.equal(s.env.DB.sqlite.prepare('SELECT count(*) n FROM training_commands').get().n, 0);
  await s.poll('agent-a', tokenA, { ...pollBody, capabilities: [...capabilities, 'exec'] });
  assert.match((await s.send('/training_exec {"argv":["python3","-V"],"cwd":"."}', 101)).text, /^Queued/);
});

test('undelivered commands expire durably during disconnection and never run on reconnect', async () => {
  const s = await setup();
  await s.send('/agent agent-a', 1);
  await s.send('/training_start', 2);
  assert.match((await s.send('/agents', 3)).text, /disconnected; last contact never; 1 pending/);
  await s.notify(now + 300000);
  const row = await s.store().command('tg-2');
  assert.equal(row.first_delivery, null);
  assert.match(JSON.parse(row.result_json).output, /Expired before delivery/);
  assert.deepEqual(await (await s.poll()).json(), { command: null });
  assert.match(s.messages[0].text, /did not execute/);
});

test('delivered work survives expiry, blocks later commands and accepts late indeterminate results', async () => {
  const s = await setup();
  await s.send('/agent agent-a', 1);
  await s.send('/training_start', 2);
  const a = new FakeAgent(s, 'agent-a', tokenA);
  const command = (await a.poll()).command;
  await s.send('/training_stop', 3);
  await s.notify(now + 700000);
  const again = (await a.poll()).command;
  assert.deepEqual(again, command);
  assert.equal((await s.store().command('tg-2')).result_json, null);
  assert.match((await s.send('/agents', 4, now + 700000)).text, /awaiting result tg-2/);
  const unknown = { status: 'indeterminate', exit_code: null, output: 'Agent restarted during command', truncated: false,
    finished_at: now / 1000 + 700 };
  await a.submit(command, unknown);
  await s.notify(now + 700000);
  assert.match(s.messages.at(-1).text, /INDETERMINATE.*may have changed training/);
  assert.match(s.messages.at(-1).text, /will not be retried automatically/);
  assert.deepEqual(await a.poll(), { command: null });
  assert.equal(s.env.DB.sqlite.prepare('SELECT count(*) n FROM training_commands').get().n, 2);
});

test('file-backed central restart retains registration, selection, in-flight request and result', async () => {
  const directory = await mkdtemp(`${tmpdir()}/disttrainer-restart-`);
  let s;
  try {
    const path = `${directory}/state.sqlite`;
    s = await setup({ db: new D1(path) });
    s.env.DB.sqlite.prepare("INSERT INTO locks (name, expires_at) VALUES ('app-activation', ?)").run(now + 86400000);
    await s.send('/agent agent-a', 1);
    await s.send('/training_start', 2);
    const command = (await (await s.poll()).json()).command;
    s.env.DB.sqlite.close();
    s = await setup({ db: new D1(path) });
    assert.equal((await s.store().target('-100123', '42')).id, 'agent-a');
    assert.deepEqual((await (await s.poll()).json()).command, command);
    await s.result();
    s.env.DB.sqlite.close();
    s = await setup({ db: new D1(path) });
    assert.deepEqual(await (await s.result()).json(), { accepted: true });
    await s.notify();
    assert.equal(s.messages.length, 1);
    assert.deepEqual(await (await s.poll()).json(), { command: null });
    assert.equal(JSON.parse((await s.store().command('tg-2')).result_json).output, success.output);
  } finally { s?.env.DB.sqlite.close(); await rm(directory, { recursive: true, force: true }); }
});

test('concurrent polls and result submissions return one immutable head and first committed result', async () => {
  const s = await setup();
  await s.send('/agent agent-a', 1);
  await s.send('/training_start', 2);
  await s.send('/training_stop', 3);
  const polls = await Promise.all(Array.from({ length: 5 }, async () => (await (await s.poll()).json()).command));
  assert.ok(polls.every(command => command.id === 'tg-2'));
  assert.ok(polls.every(command => JSON.stringify(command) === JSON.stringify(polls[0])));
  const responses = await Promise.all([s.result(), s.result(), s.result()]);
  assert.ok(responses.every(response => response.status === 200));
  assert.equal((await (await s.poll()).json()).command.id, 'tg-3');
});

test('result routes reject other agents, unknown IDs, unissued commands and malformed results', async () => {
  const s = await setup();
  await s.send('/agent agent-a', 1);
  await s.send('/training_start', 2);
  assert.equal((await s.result()).status, 409);
  await s.poll();
  assert.equal((await s.result('agent-b', 'tg-2', success, tokenB)).status, 404);
  assert.equal((await s.result('agent-a', 'missing')).status, 404);
  for (const result of [{ ...success, status: 'unknown' }, { ...success, exit_code: '0' }, { ...success, truncated: 1 },
    { ...success, timed_out: 'false' }, { ...success, output: {} }, { ...success, started_at: null }]) {
    assert.equal((await s.result('agent-a', 'tg-2', result)).status, 400);
  }
  for (const input of [{ ...pollBody, protocol_version: 2 }, { ...pollBody, capabilities: ['unsupported'] },
    { ...pollBody, project_dir: 5 }, { ...pollBody, hostname: null }]) {
    assert.equal((await s.poll('agent-a', tokenA, input)).status, 400);
  }
  const invalidJSON = agentRequest('agent-a', 'poll', tokenA, {});
  assert.equal((await worker.fetch(new Request(invalidJSON, { body: '{' }), s.env)).status, 400);
  assert.equal((await s.poll('agent-a', tokenA, { ...pollBody, hostname: 'x'.repeat(17000) })).status, 413);
});

test('heartbeats and pending work display busy/disconnected honestly and removed Studios cannot authenticate', async () => {
  const s = await setup();
  await s.send('/agent agent-a', 1);
  await s.poll();
  const seen = (await s.store().agent('agent-a')).last_seen;
  assert.match((await s.send('/agents', 2, seen + 1000)).text, /agent-a.*online; last contact 1s ago/);
  assert.match((await s.send('/agents', 3, seen + 61000)).text, /agent-a.*disconnected; last contact 61s ago/);
  s.env.BOT_CONFIG = JSON.stringify({ ...s.settings, studios: { other: s.settings.studios.other } });
  assert.equal((await s.poll()).status, 401);
  assert.match((await s.send('/training_start', 4)).text, /Select a registered agent/);
});

test('long Unicode output is plain text, bounded and resumes at saved part after Telegram failure', async () => {
  const s = await setup();
  await s.send('/agent agent-a', 1);
  await s.send('/training_logs {"path":"train.log"}', 2);
  await s.poll();
  const output = '<b>not HTML</b>\n' + '😀漢字'.repeat(8000);
  await s.result('agent-a', 'tg-2', { ...success, output, truncated: true, timed_out: true });
  const notificationNow = (await s.store().command('tg-2')).completed_at;
  let attempts = 0;
  const api = { sendMessage: async message => {
    if (++attempts === 2) throw new Error('Telegram temporarily unavailable');
    s.messages.push(message);
  } };
  await trainingTick(s.env, loadSettings(s.env), notificationNow + 1000, api);
  assert.equal((await s.store().command('tg-2')).notification_part, 1);
  for (let i = 0; i < 8; i++) await s.notify(notificationNow + 61000);
  assert.equal((await s.store().command('tg-2')).notified, 1);
  assert.ok(s.messages.every(message => message.text.length <= 3500 && !message.parse_mode));
  assert.ok(s.messages.every(message => !/[\ud800-\udbff]$/.test(message.text) && !/^[\udc00-\udfff]/.test(message.text)));
  const text = s.messages.map(message => message.text).join('');
  assert.match(text, /agent output truncated.*timed out/);
  assert.ok(text.endsWith(output));
  assert.equal(JSON.parse((await s.store().command('tg-2')).result_json).output, output);
  assert.equal(textParts('😀'.repeat(4096)).map(part => part.length).reduce((a, b) => a + b), 8192);
});

test('notifications honor revocation, lease contention, and cron expiry without live HTTP', async () => {
  const s = await setup();
  await s.send('/agent agent-a', 1);
  await s.send('/training_status', 2);
  await s.poll(); await s.result();
  await s.store().acquireNotifications('other', now);
  await s.notify(); assert.equal(s.messages.length, 0);
  await s.notify(now + 120000); assert.equal(s.messages.length, 1);
  await s.send('/training_start', 3);
  let http = 0;
  await tick(s.env, now + 300000, { fetcher: async (url, request) => {
    assert.ok(url.startsWith('https://api.telegram.org/'));
    http++; assert.match(JSON.parse(request.body).text, /Expired before delivery/);
    return Response.json({ ok: true });
  }, clientFactory: () => assert.fail('Training must never contact Lightning') });
  assert.equal(http, 1);
  await s.send('/training_status', 4); await s.poll(); await s.result('agent-a', 'tg-4');
  s.env.BOT_CONFIG = JSON.stringify({ ...s.settings, allowedUserIds: ['43'] });
  await s.notify(now + 300001);
  assert.equal(s.messages.length, 1);
});

test('saved result lookup exposes command state and flags in requesting chat', async () => {
  const s = await setup();
  await s.send('/agent agent-a', 1); await s.send('/training_status', 2);
  assert.match((await s.send('/training_result tg-2', 3)).text, /queued; waiting for agent/);
  await s.poll();
  assert.match((await s.send('/training_result tg-2', 4)).text, /awaiting result/);
  await s.result('agent-a', 'tg-2', { ...success, status: 'failed', exit_code: 1, output: 'fake failure' });
  assert.match((await s.send('/training_result tg-2', 5)).text, /failed \(exit 1\).*\nfake failure/);
  assert.match((await s.send('/training_result missing', 6)).text, /not found/);
});

test('registration persists hashed tokens, preserves retry credentials, and never passes plaintext to Wrangler', async () => {
  const directory = await mkdtemp(`${tmpdir()}/disttrainer-register-`);
  const db = new D1();
  try {
    await writeFile(`${directory}/config.local.json`, JSON.stringify(baseSettings));
    const url = pathToFileURL(`${directory}/`);
    const options = [];
    const spawn = (cmd, args, opts) => {
      options.push({ cmd, args, opts });
      const sqlPath = args[args.indexOf('--file') + 1];
      // spawnSync substitute: consume only the generated local SQL.
      return { status: 0, sqlPath };
    };
    await registerAgent({ id: 'agent-a', studio: 'main', remote: false, directory: url, spawn });
    const manifest = JSON.parse(await readFile(`${directory}/agents.local.json`, 'utf8'));
    const token = manifest['agent-a'].token;
    assert.match(token, /^[a-f0-9]{64}$/);
    assert.equal((await stat(`${directory}/agents.local.json`)).mode & 0o777, 0o600);
    const { readFileSync } = await import('node:fs');
    const execute = (cmd, args, opts) => {
      assert.ok(args.includes('--local'));
      assert.doesNotMatch(JSON.stringify({ args, opts }), new RegExp(token));
      const sql = readFileSync(args[args.indexOf('--file') + 1], 'utf8');
      assert.ok(!sql.includes(token));
      db.sqlite.exec(sql);
      return { status: 0 };
    };
    await registerAgent({ id: 'agent-a', studio: 'main', remote: false, directory: url, spawn: execute });
    assert.equal(db.sqlite.prepare('SELECT token_sha256 FROM training_agents').get().token_sha256, await tokenHash(token));
    await assert.rejects(registerAgent({ id: 'agent-a', studio: 'main', remote: true, directory: url,
      spawn: () => ({ status: 1 }) }), /local token was preserved/);
    assert.equal(JSON.parse(await readFile(`${directory}/agents.local.json`, 'utf8'))['agent-a'].token, token);
    await assert.rejects(registerAgent({ id: 'x;DROP', studio: 'main', remote: true, directory: url, spawn }), /Usage/);
    await assert.rejects(registerAgent({ id: 'agent-b', studio: 'main', remote: true, directory: url, spawn }), /already has/);
  } finally { db.sqlite.close(); await rm(directory, { recursive: true, force: true }); }
});

test('failed durable writes never acknowledge training requests or agent results', async () => {
  const s = await setup();
  await s.send('/agent agent-a', 1);
  const prepare = s.env.DB.prepare.bind(s.env.DB);
  let fail = 'INSERT OR IGNORE INTO training_commands';
  s.env.DB.prepare = text => {
    if (text.includes(fail)) throw new Error('PRIVATE database failure');
    return prepare(text);
  };
  const response = await worker.fetch(messageRequest('/training_start', 2), s.env);
  assert.equal(response.status, 503);
  assert.doesNotMatch(await response.text(), /PRIVATE/);
  assert.equal(await s.store().command('tg-2'), null);
  fail = 'nothing';
  await s.send('/training_start', 2); await s.poll();
  fail = 'AND result_json IS NULL AND first_delivery IS NOT NULL';
  const rejected = await s.result();
  assert.equal(rejected.status, 503);
  assert.doesNotMatch(await rejected.text(), /PRIVATE|accepted/);
  assert.equal((await s.store().command('tg-2')).result_json, null);
  assert.equal((await (await s.poll()).json()).command.id, 'tg-2');
  fail = 'nothing';
  assert.deepEqual(await (await s.result()).json(), { accepted: true });
});

test('capability changes do not execute unsupported queued work or bypass delivered work', async () => {
  const s = await setup();
  await s.send('/agent agent-a', 1);
  await s.send('/training_start', 2);
  assert.deepEqual(await (await s.poll('agent-a', tokenA, { ...pollBody, capabilities: ['status'] })).json(), { command: null });
  assert.equal((await s.store().command('tg-2')).first_delivery, null);
  const command = (await (await s.poll()).json()).command;
  assert.equal(command.id, 'tg-2');
  assert.deepEqual((await (await s.poll('agent-a', tokenA, { ...pollBody, capabilities: ['status'] })).json()).command, command);
});
