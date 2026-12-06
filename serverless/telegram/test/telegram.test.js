import test from 'node:test';
import assert from 'node:assert/strict';
import { runtime } from './runtime.js';
import { parseCommand } from '../tgcloud/lib/commands.js';
import { loadConfig } from '../tgcloud/lib/config.js';

const now = 1800000000000;
const studio = { apiKey: 'test-key', teamspaceId: 'team-1', studioId: 'studio-1', commandToRun: 'python train.py' };
const settings = { chatId: '-100123', allowedUserIds: ['42'], studios: { main: studio } };
async function setup(options = {}) {
  let phase = 'Stopped';
  const calls = [];
  const client = {
    status: async () => ({ phase, ready: phase === 'Running' }),
    start: async () => { calls.push('start'); phase = 'Pending'; },
    stop: async () => { calls.push('stop'); phase = 'Stopped'; },
    train: async (options, id) => calls.push({ options: JSON.parse(JSON.stringify(options)), id }),
  };
  const s = await runtime(settings, { clientFactory: () => client, ...options });
  return { ...s, calls, client, setPhase: value => { phase = value; } };
}

test('unauthorized users, chats, bots and non-text messages cannot control compute', async () => {
  const s = await setup();
  for (const overrides of [{ from: { id: 7 } }, { chat: { id: 9 } }, { text: undefined }, { from: { id: 42, is_bot: true } }]) {
    await s.send('stop_all', 1, overrides, now);
  }
  await s.handler(null, {});
  assert.equal(s.sqlite.prepare('SELECT count(*) AS n FROM jobs').get().n, 0);
  assert.deepEqual(s.calls, []);
  assert.deepEqual(s.messages, []);
});

test('actual Telegram handler uses SDK fetch, api and database without Node or web globals', async () => {
  const http = [];
  const s = await runtime(settings, { fetch: async (url, options) => {
    http.push({ url, options });
    const result = url.endsWith('/oidc/token') ? { access_token: 'token', expires_in: 3600 }
      : { inUse: { phase: 'CLOUD_SPACE_INSTANCE_STATE_RUNNING' } };
    return { ok: true, status: 200, json: async () => result, text: async () => JSON.stringify(result) };
  } });
  await s.handler({ text: '/status_all', chat: { id: -100123 }, from: { id: 42 } }, { update: { update_id: 123 } });
  assert.equal(http.length, 2);
  assert.match(s.messages[0], /Running/);
  assert.equal(s.sqlite.prepare('SELECT notified FROM jobs').get().notified, 1);
});

test('training and legacy authentication execute in the restricted sandbox', async () => {
  const calls = [];
  const s = await runtime(settings);
  const { LightningClient } = await s.load('lib/lightning.js');
  const client = new LightningClient({ ...studio, authMode: 'basic', userID: 'user' }, async (url, options) => {
    calls.push({ url, options });
    return { ok: true, status: 200, text: async () => JSON.stringify({ sessionName: 'detached' }) };
  });
  await client.train({ forceNewRun: true }, '1:main');
  assert.equal(calls[0].options.headers.Authorization, `Basic ${Buffer.from('user:test-key').toString('base64')}`);
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.detached, true);
  assert.match(body.command, /--forcenewrun/);
  const firstCommand = body.command;
  await client.train({ forceNewRun: true }, '1:main');
  assert.equal(JSON.parse(calls[1].options.body).command, firstCommand);
});

test('compute commands require a durable update ID; retries do not launch twice', async () => {
  const s = await setup();
  s.setPhase('Running');
  await assert.rejects(s.handler({ text: '/train_single main', chat: { id: -100123 }, from: { id: 42 } }, {}), /update_id/);
  const count = s.calls.length;
  await s.send('/train_single@mybot main', 5, {}, now);
  await s.send('/train_single@mybot main', 5, {}, now + 1000000);
  assert.equal(s.calls.length, count + 1);
});

test('parser validates targets, options, aliases and preserves nested JSON', () => {
  assert.deepEqual(parseCommand('stop single main', { main: studio }).targets, ['main']);
  assert.equal(parseCommand('train_single main forever', { main: studio }).action, 'keepalive');
  assert.deepEqual(parseCommand('/tick', {}).tick, true);
  assert.deepEqual(parseCommand('train_single main force_config {"name": "a b", "nested": {"rate": 2}}', { main: studio }).options.config,
    { name: 'a b', nested: { rate: 2 } });
  for (const command of ['train_multiple main missing', 'train_single main unexpected', 'train_single main force_config nope']) {
    assert.throws(() => parseCommand(command, { main: studio }));
  }
  assert.throws(() => parseCommand('keepalive main train', { main: { ...studio, commandToRun: undefined } }), /commandToRun/);
});

test('cold invocations resume waiting startup and launch training only when ready', async () => {
  const s = await setup();
  await s.send('train_single main force_new_run', 1, {}, now);
  assert.deepEqual(s.calls, ['start']);
  await s.send('/tick', 2, {}, now + 60000);
  assert.equal(s.calls.length, 1);
  s.setPhase('Running');
  await s.send('/tick', 3, {}, now + 120000);
  await s.send('/tick', 4, {}, now + 180000);
  assert.deepEqual(s.calls[1], { id: '1:main', options: { forceNewRun: true } });
  assert.equal(s.calls.length, 2);
  assert.ok(s.messages.some(text => /training command submitted/.test(text)));
});

test('recovery state persists, but checks occur only when invoked', async () => {
  const s = await setup();
  await s.send('keepalive main train', 1, {}, now);
  assert.deepEqual(s.calls, ['start']);
  assert.equal(s.sqlite.prepare('SELECT mode FROM studios').get().mode, 'train');
  s.setPhase('Running');
  await s.tick(now + 60000);
  assert.equal(typeof s.calls.at(-1), 'object');
  s.setPhase('Stopped');
  await s.tick(now + 6 * 60000);
  assert.equal(s.calls.at(-1), 'start');
  assert.ok(s.messages.some(text => /externally scheduled ticks/.test(text)));
});

test('stop cancels deferred training and disables recovery', async () => {
  const s = await setup();
  await s.send('keepalive main train', 1, {}, now);
  await s.send('train_single main', 2, {}, now + 1000);
  await s.send('stop_all', 3, {}, now + 2000);
  assert.equal(s.calls.at(-1), 'stop');
  assert.equal(s.sqlite.prepare('SELECT mode FROM studios').get().mode, 'off');
  assert.match(s.sqlite.prepare("SELECT error FROM jobs WHERE id = '2:main'").get().error, /Cancelled/);
  const count = s.calls.length;
  await s.tick(now + 1000000);
  assert.equal(s.calls.length, count);
});

test('pause cancels pending starts without stopping running compute', async () => {
  const s = await setup();
  await s.send('train_single main', 1, {}, now);
  s.setPhase('Running');
  await s.send('stop_training', 2, {}, now + 1);
  assert.deepEqual(s.calls, ['start']);
  assert.match(s.sqlite.prepare("SELECT error FROM jobs WHERE id = '1:main'").get().error, /Cancelled/);
});

test('provider failures back off and report sanitized errors after three attempts', async () => {
  const s = await setup();
  s.client.status = async () => { throw new Error('token=PRIVATE_SECRET'); };
  await s.send('status main', 1, {}, now);
  await s.tick(now + 60000);
  await s.tick(now + 180000);
  assert.ok(s.messages.some(text => /failed/.test(text)));
  assert.doesNotMatch(s.messages.join('\n'), /PRIVATE_SECRET/);
});

test('SDK delivery exceptions retry saved replies without re-executing completed training', async () => {
  let down = true;
  const delivered = [];
  const s = await setup({ api: { async sendMessage(message) {
    if (down) throw new Error('429');
    delivered.push(message.text);
  } } });
  s.setPhase('Running');
  await s.send('train_single main', 1, {}, now);
  assert.equal(s.sqlite.prepare('SELECT done_at FROM jobs').get().done_at, now);
  down = false;
  await s.tick(now + 60000);
  assert.equal(s.calls.length, 1);
  assert.match(delivered[0], /training command submitted/);
});

test('overlapping invocations respect a lease and its owner; expired leases recover', async () => {
  const s = await setup();
  const { Store } = await s.load('lib/store.js');
  const store = new Store(s.db);
  assert.ok(await store.acquire('existing', now));
  await s.send('start_all', 1, {}, now);
  assert.deepEqual(s.calls, []);
  await store.release('wrong-owner');
  assert.equal(await store.acquire('other', now), null);
  await s.tick(now + 300000);
  assert.deepEqual(s.calls, ['start']);
});

test('fan-out retries recover partial inserts without duplicating earlier targets', async () => {
  const s = await setup();
  const { Store } = await s.load('lib/store.js');
  const store = new Store(s.db);
  const originalRun = s.db.run;
  let inserts = 0;
  s.db.run = async query => {
    if (query.text.includes('INSERT OR IGNORE INTO jobs') && ++inserts === 2) throw new Error('database unavailable');
    return originalRun(query);
  };
  const command = { targets: ['main', 'other'], action: 'status', options: {} };
  await assert.rejects(store.enqueue(command, 50, now));
  s.db.run = originalRun;
  await store.enqueue(command, 50, now);
  assert.equal(s.sqlite.prepare('SELECT count(*) AS n FROM jobs').get().n, 2);
});

test('cleanup retains undelivered results beyond the deduplication window', async () => {
  const s = await setup();
  const { Store } = await s.load('lib/store.js');
  const store = new Store(s.db);
  await store.enqueue({ targets: ['main'], action: 'status', options: {} }, 1, now);
  await store.finish({ id: '1:main' }, 'saved reply', now);
  await store.cleanup(now + 8 * 86400000);
  assert.equal(s.sqlite.prepare('SELECT count(*) AS n FROM jobs').get().n, 1);
});

test('missing authorization and ambiguous studio identities fail closed', () => {
  assert.throws(() => loadConfig({ ...settings, allowedUserIds: [] }), /allowedUserIds/);
  assert.throws(() => loadConfig({ ...settings, studios: { main: studio, duplicate: studio } }), /multiple aliases/);
});

test('quiet CLI ticks do not send routine acknowledgments to the chat', async () => {
  const s = await setup();
  await s.handler({ text: '/tick', chat: { id: -100123 }, from: { id: 42 } }, { quiet: true });
  assert.deepEqual(s.messages, []);
});

test('start and session recovery work without a training command', async () => {
  for (const commandToRun of [undefined, '', ' \n\t']) {
    const commandless = { ...settings, studios: { main: { ...studio, commandToRun } } };
    let phase = 'Stopped';
    const calls = [];
    const client = {
      status: async () => ({ phase, ready: phase === 'Running' }),
      start: async () => { calls.push('start'); phase = 'Pending'; },
      train: async () => assert.fail('Session-only recovery must never run training'),
    };
    const s = await runtime(commandless, { clientFactory: () => client });
    await s.send('start_single main', 1, {}, now);
    phase = 'Running';
    await s.tick(now + 60000);
    await s.send('keepalive main', 2, {}, now + 120000);
    assert.equal(s.sqlite.prepare('SELECT mode FROM studios').get().mode, 'session');
    phase = 'Stopped';
    await s.tick(now + 8 * 60000);
    assert.deepEqual(calls, ['start', 'start']);
    await s.send('train_single main', 3, {}, now + 9 * 60000);
    assert.match(s.messages.at(-1), /Training requires commandToRun/);
  }
});


test('startup commands run once per start and can be disabled independently of keepalive', async () => {
  const s = await setup();
  await s.send('/startup_cmd_on main', 101, {}, now);
  assert.deepEqual(s.calls, []);
  assert.equal(s.sqlite.prepare('SELECT mode FROM studios').get().mode, 'off');
  await s.send('/start_single main', 102, {}, now + 1000);
  assert.deepEqual(s.calls, ['start']);
  s.setPhase('Running');
  await s.tick(now + 61000);
  assert.equal(typeof s.calls[1], 'object');
  assert.match(s.calls[1].id, /^startup:main:/);
  await s.tick(now + 121000);
  assert.equal(s.calls.length, 2);
  await s.send('/keepalive main', 103, {}, now + 122000);
  s.setPhase('Stopped');
  await s.tick(now + 8 * 60000);
  assert.equal(s.calls.at(-1), 'start');
  s.setPhase('Running');
  await s.tick(now + 9 * 60000);
  assert.equal(s.calls.filter(call => typeof call === 'object').length, 2);
  await s.send('/startup_cmd_off main', 104, {}, now + 10 * 60000);
  assert.equal(s.sqlite.prepare('SELECT mode FROM studios').get().mode, 'session');
  s.setPhase('Stopped');
  await s.tick(now + 20 * 60000);
  s.setPhase('Running');
  await s.tick(now + 21 * 60000);
  assert.equal(s.calls.filter(call => typeof call === 'object').length, 2);
});

test('denied startup commands report running compute and can be retried after access is restored', async () => {
  const s = await setup();
  await s.send('/startup_cmd_on main', 101, {}, now);
  await s.send('/start_single main', 102, {}, now + 1000);
  s.setPhase('Running');
  const receipts = [];
  s.client.train = async (options, id) => {
    receipts.push(id);
    throw new Error('Lightning /execute: HTTP 403');
  };
  for (const delay of [61000, 121000, 241000]) await s.tick(now + delay);
  const job = s.sqlite.prepare("SELECT * FROM jobs WHERE id = '102:main'").get();
  assert.match(job.error, /command execution denied/);
  assert.match(job.message, /Studio is running, but startup command submission failed/);
  assert.match(job.message, /Check the configured Lightning login and its Studio permissions/);
  assert.doesNotMatch(job.message, /start failed/);
  assert.equal(receipts.length, 3);
  assert.equal(new Set(receipts).size, 1);
  let state = s.sqlite.prepare("SELECT * FROM studios WHERE name = 'main'").get();
  assert.equal(state.last_status, 'Running');
  assert.match(state.last_error, /startup command submission failed/);
  assert.equal(JSON.parse(state.options).startupRunId, receipts[0]);
  s.client.train = async (options, id) => receipts.push(id);
  await s.send('/start_single main', 103, {}, now + 300000);
  assert.match(s.messages.at(-1), /main: running/);
  assert.equal(receipts.length, 4);
  assert.equal(new Set(receipts).size, 1);
  assert.deepEqual(s.calls, ['start']);
  state = s.sqlite.prepare("SELECT * FROM studios WHERE name = 'main'").get();
  assert.equal(state.last_error, null);
  assert.equal(JSON.parse(state.options).startupRunId, undefined);
});

test('training submission failures identify running compute', async () => {
  const s = await setup();
  s.setPhase('Running');
  s.client.train = async () => { throw new Error('Lightning /execute: HTTP 403'); };
  await s.send('/train_single main', 1, {}, now);
  for (const delay of [60000, 180000]) await s.tick(now + delay);
  assert.match(s.messages.at(-1), /Studio is running, but training command submission failed/);
  assert.match(s.messages.at(-1), /Check the configured Lightning login and its Studio permissions/);
  assert.deepEqual(s.calls, []);
});

test('startup command toggles validate configuration and preserve the setting through pause', async () => {
  const s = await setup();
  await s.send('/startup_cmd_on_all', 201, {}, now);
  await s.send('/pause_all', 202, {}, now + 1000);
  const state = s.sqlite.prepare('SELECT * FROM studios').get();
  assert.equal(state.mode, 'off');
  assert.equal(JSON.parse(state.options).startupCommand, true);
  await s.send('/startup_cmd_off_all', 203, {}, now + 2000);
  assert.equal(JSON.parse(s.sqlite.prepare('SELECT options FROM studios').get().options).startupCommand, false);
});


test('status_all combines every Studio and isolates separate status requests', async () => {
  const studios = { main: studio, other: { ...studio, studioId: "other-studio", commandToRun: undefined } };
  const s = await runtime({ ...settings, studios }, {
    clientFactory: () => ({ status: async () => ({ phase: 'Running', ready: true }) }),
  });
  await s.send('/startup_cmd_on main', 301, {}, now);
  s.messages.length = 0;
  await s.send('/status_all', 302, {}, now + 1000);
  assert.equal(s.messages.length, 1);
  assert.match(s.messages[0], /main — Running\n  Keepalive: OFF\n  commandToRun: configured\n  Run on startup: ON/);
  assert.match(s.messages[0], /other — Running\n  Keepalive: OFF\n  commandToRun: not configured\n  Run on startup: OFF/);
  await s.send('/status main', 303, {}, now + 2000);
  assert.equal(s.messages.length, 2);
  assert.doesNotMatch(s.messages[1], /other/);
  const { parseCommand } = await s.load('lib/commands.js');
  assert.throws(() => parseCommand('/startup_cmd_on other', studios), /commandToRun/);
  assert.equal(parseCommand('/startup_cmd_off_all', studios).targets.length, 2);
});
