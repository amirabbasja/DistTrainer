import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, access, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import worker, { webhook, tick, importLogin } from '../src/worker.js';
import { Database } from '../src/database.js';
import { Store } from '../src/store.js';
import { AgentStore } from '../src/agent-store.js';
import { importSession } from '../src/session.js';
import { fromSDKLogin } from '../src/session-data.js';
import { transferLogin } from '../scripts/lightning-import.mjs';
import { environment, messageRequest, baseSettings, importSecret } from './helpers.js';

const now = 1800000000000;
const sdkLogin = {
  version: 'a'.repeat(32), url: 'https://platform.lightning.ai', storage: 'file',
  access_token: 'PRIVATE_ACCESS', refresh_token: 'PRIVATE_REFRESH',
  access_expires_at: (now + 3600000) / 1000, refresh_expires_at: (now + 86400000) / 1000,
};

function setup(settings = baseSettings) {
  const env = environment(settings);
  let phase = 'Stopped';
  const calls = [], messages = [];
  const client = {
    status: async () => ({ phase, ready: phase === 'Running' }),
    start: async () => { calls.push('start'); phase = 'Pending'; },
    stop: async () => { calls.push('stop'); phase = 'Stopped'; },
    train: async (options, id) => calls.push({ options, id }),
    execute: async (command, id) => {
      calls.push({ command, id });
      return { sessionName: 'shell-session', logPath: '/studio/commands/job.log' };
    },
  };
  const dependencies = { clientFactory: () => client, fetcher: async (url, request) => {
    messages.push(JSON.parse(request.body).text);
    return Response.json({ ok: true });
  } };
  return { env, client, calls, messages, dependencies, setPhase: value => { phase = value; },
    send: (text, id = 1, time = now) => webhook(messageRequest(text, id), env, time),
    tick: time => tick(env, time ?? now, dependencies),
  };
}

test('webhooks validate secrets, chat IDs, user allowlists and non-text messages before saving commands', async () => {
  const s = setup();
  const request = messageRequest('stop_all');
  request.headers.set('X-Telegram-Bot-Api-Secret-Token', 'wrong');
  assert.equal((await webhook(request, s.env, now)).status, 403);
  for (const overrides of [{ chat: { id: 7 } }, { from: { id: 7 } }, { from: { id: 42, is_bot: true } }, { text: null }]) {
    assert.equal((await webhook(messageRequest('stop_all', 1, overrides), s.env, now)).status, 200);
  }
  assert.equal(s.env.DB.calls, 0);
});

test('queued commands are deduplicated and webhook acknowledgment does not call Lightning', async () => {
  const s = setup();
  assert.equal((await (await s.send('/start_single@mybot main', 10)).json()).text, 'Queued start: main.');
  await s.send('/start_single main', 10);
  assert.equal(s.env.DB.sqlite.prepare('SELECT count(*) AS n FROM jobs').get().n, 1);
  assert.deepEqual(s.calls, []);
  await s.tick();
  assert.deepEqual(s.calls, ['start']);
});

test('immediate webhook processing acknowledges before Lightning finishes and deduplicates', async () => {
  const s = setup();
  const tasks = [];
  let release;
  s.client.start = () => new Promise(resolve => { release = resolve; s.calls.push('start'); });
  const ctx = { waitUntil: task => {
    assert.equal(s.env.DB.sqlite.prepare('SELECT count(*) AS n FROM jobs').get().n, 1);
    tasks.push(task);
  } };
  const response = await webhook(messageRequest('/start_single main', 10), s.env, now, ctx, s.dependencies);
  assert.equal((await response.json()).text, 'Queued start: main.');
  assert.equal(tasks.length, 1);
  while (!release) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(s.calls, ['start']);
  release();
  await Promise.all(tasks);
  await webhook(messageRequest('/start_single main', 10), s.env, now, ctx, s.dependencies);
  await Promise.all(tasks);
  assert.deepEqual(s.calls, ['start']);
});

test('immediate exec submits to a running Studio and delivers its result without cron', async () => {
  const s = setup();
  s.setPhase('Running');
  const tasks = [];
  await webhook(messageRequest('/exec main pwd', 10), s.env, now,
    { waitUntil: task => tasks.push(task) }, s.dependencies);
  await Promise.all(tasks);
  assert.deepEqual(s.calls, [{ command: 'pwd', id: '10:main' }]);
  assert.match(s.messages[0], /shell command submitted/);
});

test('immediate work respects the runner lease and cron picks up saved commands', async () => {
  const s = setup();
  const store = new Store(new Database(s.env.DB));
  await store.acquire('other-runner', now);
  const tasks = [];
  await webhook(messageRequest('/start_single main'), s.env, now,
    { waitUntil: task => tasks.push(task) }, s.dependencies);
  await Promise.all(tasks);
  assert.deepEqual(s.calls, []);
  assert.equal(await store.pendingJobs(), 1);
  await store.release('other-runner');
  await s.tick(now + 60000);
  assert.deepEqual(s.calls, ['start']);
});

test('read-only replies and rejected webhooks do not schedule background work', async () => {
  const s = setup();
  const tasks = [];
  const ctx = { waitUntil: task => tasks.push(task) };
  for (const text of ['/help', '/list', '/tick', '/invalid']) {
    await webhook(messageRequest(text), s.env, now, ctx, s.dependencies);
  }
  await webhook(messageRequest('/start_single main', 1, { from: { id: 7 } }), s.env, now, ctx, s.dependencies);
  assert.equal(tasks.length, 0);
});

test('production fetch passes its execution context to immediate processing', async () => {
  const s = setup();
  const tasks = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ ok: true });
  try {
    assert.equal((await worker.fetch(messageRequest('/pause_all'), s.env,
      { waitUntil: task => tasks.push(task) })).status, 200);
    assert.equal(tasks.length, 1);
    await Promise.all(tasks);
    assert.equal(s.env.DB.sqlite.prepare('SELECT count(*) AS n FROM jobs WHERE done_at IS NOT NULL').get().n, 1);
  } finally { globalThis.fetch = originalFetch; }
});

test('exec queues raw shell text, starts compute and runs once without a configured workload', async () => {
  const s = setup({ ...baseSettings, studios: { main: { ...baseSettings.studios.main, commandToRun: undefined } } });
  const command = `printf '%s\\n' "it's  quoted"\npwd`;
  const text = `/exec@mybot main ${command}`;
  assert.equal((await (await s.send(text, 10)).json()).text, 'Queued exec: main.');
  await s.send(text, 10);
  assert.equal(s.env.DB.sqlite.prepare('SELECT count(*) AS n FROM jobs').get().n, 1);
  assert.deepEqual(s.calls, []);
  assert.equal(JSON.parse(s.env.DB.sqlite.prepare('SELECT options FROM jobs').get().options).command, command);
  await s.tick();
  assert.deepEqual(s.calls, ['start']);
  s.setPhase('Running');
  await s.tick(now + 60000);
  await s.tick(now + 120000);
  assert.deepEqual(s.calls, ['start', { command, id: '10:main' }]);
  assert.equal(s.messages.at(-1), 'main: shell command submitted. Log: /studio/commands/job.log');
  assert.equal(s.env.DB.sqlite.prepare('SELECT mode FROM studios').get().mode, 'off');
});

test('exec uses the same chat/user authorization and does not echo shell text in replies', async () => {
  const s = setup();
  const text = '/exec main echo PRIVATE_COMMAND';
  for (const overrides of [{ chat: { id: 7 } }, { from: { id: 7 } }, { from: { id: 42, is_bot: true } }]) {
    await webhook(messageRequest(text, 1, overrides), s.env, now);
  }
  const request = messageRequest(text);
  request.headers.set('X-Telegram-Bot-Api-Secret-Token', 'wrong');
  assert.equal((await webhook(request, s.env, now)).status, 403);
  assert.equal(s.env.DB.calls, 0);
  s.setPhase('Running');
  assert.doesNotMatch((await (await s.send(text)).json()).text, /PRIVATE_COMMAND/);
  await tick(s.env, now, { ...s.dependencies, fetcher: async () => Response.json({ ok: false }, { status: 429 }) });
  await s.tick(now + 60000);
  assert.equal(s.calls.length, 1);
  assert.doesNotMatch(s.messages.at(-1), /PRIVATE_COMMAND/);
});

test('stop and pause cancel older queued shell commands before they can launch', async () => {
  for (const action of ['stop', 'pause']) {
    const s = setup();
    s.setPhase('Running');
    await s.send('/exec main echo should-not-run', 1);
    await s.send(`/${action} main`, 2, now + 1000);
    await s.tick(now + 60000);
    await s.tick(now + 120000);
    assert.deepEqual(s.calls, action === 'stop' ? ['stop'] : []);
    assert.match(s.env.DB.sqlite.prepare("SELECT error FROM jobs WHERE id = '1:main'").get().error, /Cancelled/);
  }
});

test('cron resumes waiting startup and submits detached training once ready', async () => {
  const s = setup();
  await s.send('train_single main force_new_run');
  await s.tick(now);
  await s.tick(now + 60000);
  assert.deepEqual(s.calls, ['start']);
  s.setPhase('Running');
  await s.tick(now + 120000);
  await s.tick(now + 180000);
  assert.equal(s.calls.length, 2);
  assert.equal(s.calls[1].options.forceNewRun, true);
  assert.match(s.messages.at(-1), /training command submitted/);
});

test('automatic recovery restarts a stopped Studio without another Telegram message', async () => {
  const s = setup();
  await s.send('keepalive main train');
  await s.tick(now);
  assert.deepEqual(s.calls, ['start']);
  s.setPhase('Running');
  await s.tick(now + 60000);
  s.setPhase('Stopped');
  await s.tick(now + 6 * 60000);
  assert.equal(s.calls.at(-1), 'start');
});

test('stop preempts waiting training and disables recovery', async () => {
  const s = setup();
  await s.send('keepalive main train', 1);
  await s.tick(now);
  await s.send('train_single main', 2, now + 1000);
  await s.send('stop_all', 3, now + 2000);
  await s.tick(now + 60000);
  assert.equal(s.calls.at(-1), 'stop');
  assert.equal(s.env.DB.sqlite.prepare('SELECT mode FROM studios').get().mode, 'off');
  assert.match(s.env.DB.sqlite.prepare("SELECT error FROM jobs WHERE id = '2:main'").get().error, /Cancelled/);
});

test('runner lease prevents overlapping cron runs and recovers after a crash', async () => {
  const s = setup();
  const store = new Store(new Database(s.env.DB));
  await store.acquire('existing', now);
  await s.send('start_all');
  assert.equal((await s.tick(now)).busy, true);
  assert.deepEqual(s.calls, []);
  await s.tick(now + 300000);
  assert.deepEqual(s.calls, ['start']);
});

test('notification retry does not repeat completed training', async () => {
  const s = setup();
  s.setPhase('Running');
  await s.send('train_single main');
  await tick(s.env, now, { ...s.dependencies, fetcher: async () => Response.json({ ok: false }, { status: 429 }) });
  await s.tick(now + 60000);
  assert.equal(s.calls.length, 1);
  assert.match(s.messages[0], /training command submitted/);
});

test('webhook body size is enforced while streaming and health does not require credentials', async () => {
  const env = environment();
  const request = messageRequest('x'.repeat(17000));
  assert.equal((await webhook(request, env)).status, 413);
  assert.equal(env.DB.calls, 0);
  assert.equal((await worker.fetch(new Request('https://bot.workers.dev/health'), {})).status, 200);
  assert.equal((await worker.fetch(new Request('https://bot.workers.dev/telegram'), {})).status, 405);
});

test('admin login import requires its own secret, returns no tokens, and is idempotent', async () => {
  const env = environment();
  const bundle = fromSDKLogin(sdkLogin, 'default', now);
  const request = secret => new Request('https://bot.workers.dev/admin/lightning/import', {
    method: 'POST', headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' }, body: JSON.stringify(bundle),
  });
  assert.equal((await importLogin(request('wrong'), env, now)).status, 403);
  assert.equal(env.DB.calls, 0);
  const result = await importLogin(request(importSecret), env, now);
  const text = await result.text();
  assert.equal(result.status, 200);
  assert.doesNotMatch(text, /PRIVATE/);
  assert.equal((await (await importLogin(request(importSecret), env, now)).json()).alreadyImported, true);
});

test('local import keeps secrets out of argv/URLs and removes the file only on confirmed storage', async () => {
  const directory = await mkdtemp(`${tmpdir()}/disttrainer-cf-login-`);
  const path = `${directory}/login.json`;
  try {
    await writeFile(path, JSON.stringify(sdkLogin), { mode: 0o600 });
    await assert.rejects(transferLogin({ url: 'https://bot.example', secret: importSecret, loginPath: path, now }));
    await transferLogin({ url: 'https://bot.workers.dev', secret: importSecret, loginPath: path, now, fetcher: async (url, options) => {
      assert.equal(url, 'https://bot.workers.dev/admin/lightning/import');
      assert.equal(options.redirect, 'manual');
      assert.equal(options.headers.Authorization, `Bearer ${importSecret}`);
      assert.equal(JSON.parse(options.body).refreshToken, 'PRIVATE_REFRESH');
      return Response.json({ imported: true, state: 'ready' });
    } });
    await assert.rejects(access(path), { code: 'ENOENT' });
    await writeFile(path, JSON.stringify(sdkLogin), { mode: 0o600 });
    await assert.rejects(transferLogin({ url: 'https://bot.workers.dev', secret: importSecret, loginPath: path, now,
      fetcher: async () => { throw new Error('Network lost'); } }));
    assert.equal(JSON.parse(await readFile(path, 'utf8')).version, sdkLogin.version);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('one tick remains below 50 subrequests with job, recovery, notification and 401 refreshes', async () => {
  for (const agentResult of [false, true]) {
    const env = environment();
    const db = new Database(env.DB);
    const store = new Store(db);
    const current = Date.now();
    const login = { ...sdkLogin, access_expires_at: (current + 3600000) / 1000, refresh_expires_at: (current + 86400000) / 1000 };
    await importSession(db, fromSDKLogin(login), current);
    await store.enqueue({ targets: ['main'], action: 'train', options: {} }, 1, current);
    await store.save({ name: 'main', mode: 'train', options: '{}', next_check: current, last_status: 'Running', failures: 0, last_error: null });
    const agents = new AgentStore(db);
    env.DB.sqlite.prepare('INSERT INTO training_agents (id, studio, token_sha256, registered_at, capabilities) VALUES (?, ?, ?, ?, ?)')
      .run('fake-budget-agent', 'main', 'a'.repeat(64), current, '["exec"]');
    await agents.enqueue({ id: 'fake-budget-agent' }, 'logs', { path: 'fake.log' },
      { chat: { id: -100123 }, from: { id: 42 } }, 999, current);
    await env.DB.prepare('UPDATE training_commands SET first_delivery = ? WHERE id = ?').bind(current, 'tg-999').run();
    await agents.saveResult('tg-999', 'fake-budget-agent', {
      status: 'succeeded', exit_code: 0, output: 'x'.repeat(20000), truncated: false,
    }, current);
    env.DB.calls = 0;
    let http = 0, rotations = 0;
    const rejected = new Set();
    await tick(env, current, { agentResult, fetcher: async (url, options) => {
      http++;
      assert.equal(url.endsWith('/execute'), false, 'No Lightning execution API fallback');
      if (url.endsWith('/oidc/token')) return Response.json({
        access_token: `access-${++rotations}`, refresh_token: `refresh-${rotations}`, expires_in: 3600,
        refresh_expires_at: new Date(current + 86400000).toISOString(),
      });
      if (url.startsWith('https://api.telegram.org/')) return Response.json({ ok: true });
      if (!rejected.has(url)) { rejected.add(url); return Response.json({}, { status: 401 }); }
      if (url.endsWith('/codestatus')) return Response.json({ inUse: { phase: 'CLOUD_SPACE_INSTANCE_STATE_RUNNING' } });
      return Response.json({ sessionName: 'detached' });
    } });
    assert.equal(rotations, 1);
    assert.equal((await agents.command('tg-999')).notification_part, agentResult ? 0 : 1);
    const reserved = agentResult ? 10 : 0;
    assert.ok(env.DB.calls + http + reserved < 50, `${env.DB.calls} D1 + ${http} HTTP subrequests, plus ${reserved} reserved for the agent result handler`);
  }
});

test('start and session keepalive work with omitted, empty, or whitespace-only commands', async () => {
  for (const commandToRun of [undefined, '', '  \n\t']) {
    const settings = { ...baseSettings, studios: { main: { ...baseSettings.studios.main, commandToRun } } };
    const s = setup(settings);
    await s.send('start_single main');
    await s.tick(now);
    s.setPhase('Running');
    await s.tick(now + 60000);
    await s.send('keepalive main', 2, now + 120000);
    await s.tick(now + 120000);
    assert.equal(s.env.DB.sqlite.prepare('SELECT mode FROM studios').get().mode, 'session');
    s.setPhase('Stopped');
    await s.tick(now + 8 * 60000);
    assert.deepEqual(s.calls, ['start', 'start']);
    const train = await (await s.send('train_single main', 3, now + 9 * 60000)).json();
    assert.match(train.text, /Training requires commandToRun/);
    const recovery = await (await s.send('keepalive main train', 4, now + 9 * 60000)).json();
    assert.match(recovery.text, /Training requires commandToRun/);
  }
});


test('startup commands run once per start and can be disabled independently of keepalive', async () => {
  const s = setup();
  await s.send('/startup_cmd_on main', 101, now);
  await s.tick(now);
  assert.deepEqual(s.calls, []);
  assert.equal(s.env.DB.sqlite.prepare('SELECT mode FROM studios').get().mode, 'off');
  await s.send('/start_single main', 102, now + 1000);
  await s.tick(now + 1000);
  assert.deepEqual(s.calls, ['start']);
  s.setPhase('Running');
  await s.tick(now + 61000);
  assert.equal(typeof s.calls[1], 'object');
  assert.match(s.calls[1].id, /^startup:main:/);
  await s.tick(now + 121000);
  assert.equal(s.calls.length, 2);
  await s.send('/keepalive main', 103, now + 122000);
  await s.tick(now + 122000);
  s.setPhase('Stopped');
  await s.tick(now + 8 * 60000);
  assert.equal(s.calls.at(-1), 'start');
  s.setPhase('Running');
  await s.tick(now + 9 * 60000);
  assert.equal(s.calls.filter(call => typeof call === 'object').length, 2);
  await s.send('/startup_cmd_off main', 104, now + 10 * 60000);
  await s.tick(now + 10 * 60000);
  assert.equal(s.env.DB.sqlite.prepare('SELECT mode FROM studios').get().mode, 'session');
  s.setPhase('Stopped');
  await s.tick(now + 20 * 60000);
  s.setPhase('Running');
  await s.tick(now + 21 * 60000);
  assert.equal(s.calls.filter(call => typeof call === 'object').length, 2);
});

test('denied startup commands report running compute and can be retried after access is restored', async () => {
  const s = setup();
  await s.send('/startup_cmd_on main', 101);
  await s.tick();
  await s.send('/start_single main', 102, now + 1000);
  await s.tick(now + 1000);
  s.setPhase('Running');
  const receipts = [];
  s.client.train = async (options, id) => {
    receipts.push(id);
    throw new Error('Lightning /execute: HTTP 403');
  };
  for (const delay of [61000, 121000, 241000]) await s.tick(now + delay);
  const job = s.env.DB.sqlite.prepare("SELECT * FROM jobs WHERE id = '102:main'").get();
  assert.match(job.error, /command execution denied/);
  assert.match(job.message, /Studio is running, but startup command submission failed/);
  assert.match(job.message, /Check the configured Lightning login and its Studio permissions/);
  assert.doesNotMatch(job.message, /start failed/);
  assert.equal(receipts.length, 3);
  assert.equal(new Set(receipts).size, 1);
  let state = s.env.DB.sqlite.prepare("SELECT * FROM studios WHERE name = 'main'").get();
  assert.equal(state.last_status, 'Running');
  assert.match(state.last_error, /startup command submission failed/);
  assert.equal(JSON.parse(state.options).startupRunId, receipts[0]);
  s.client.train = async (options, id) => receipts.push(id);
  await s.send('/start_single main', 103, now + 300000);
  await s.tick(now + 300000);
  assert.match(s.messages.at(-1), /main: running/);
  assert.equal(receipts.length, 4);
  assert.equal(new Set(receipts).size, 1);
  assert.deepEqual(s.calls, ['start']);
  state = s.env.DB.sqlite.prepare("SELECT * FROM studios WHERE name = 'main'").get();
  assert.equal(state.last_error, null);
  assert.equal(JSON.parse(state.options).startupRunId, undefined);
});

test('training and shell submission failures identify the command stage', async () => {
  for (const [command, label] of [['/train_single main', 'training'], ['/exec main echo hello', 'shell']]) {
    const s = setup();
    s.setPhase('Running');
    s.client.train = s.client.execute = async () => { throw new Error('Lightning /execute: HTTP 403'); };
    await s.send(command);
    for (const delay of [0, 60000, 180000]) await s.tick(now + delay);
    assert.match(s.messages.at(-1), new RegExp(`Studio is running, but ${label} command submission failed`));
    assert.match(s.messages.at(-1), /Check the configured Lightning login and its Studio permissions/);
    assert.deepEqual(s.calls, []);
  }
});

test('startup command toggles validate configuration and preserve the setting through pause', async () => {
  const s = setup();
  await s.send('/startup_cmd_on_all', 201, now);
  await s.tick(now);
  await s.send('/pause_all', 202, now + 1000);
  await s.tick(now + 1000);
  const state = s.env.DB.sqlite.prepare('SELECT * FROM studios').get();
  assert.equal(state.mode, 'off');
  assert.equal(JSON.parse(state.options).startupCommand, true);
  await s.send('/startup_cmd_off_all', 203, now + 2000);
  await s.tick(now + 2000);
  assert.equal(JSON.parse(s.env.DB.sqlite.prepare('SELECT options FROM studios').get().options).startupCommand, false);
});


test('status_all sends one combined result after every Studio finishes, with delivery retries', async () => {
  const studios = { main: baseSettings.studios.main, other: { ...baseSettings.studios.main, studioId: "other-studio", commandToRun: undefined } };
  const s = setup({ ...baseSettings, studios });
  const store = new Store(new Database(s.env.DB));
  const state = await store.state('main');
  state.mode = 'train';
  state.next_check = now + 999999;
  await store.save(state);
  await s.send('/status_all', 301);
  await s.tick();
  assert.equal(s.messages.length, 0);
  s.dependencies.fetcher = async () => Response.json({ ok: false });
  await s.tick();
  assert.equal(s.messages.length, 0);
  const result = await store.nextNotification(now + 60000);
  assert.match(result.message, /main — Stopped\n  Keepalive: ON\n  commandToRun: configured\n  Run on startup: ON/);
  assert.match(result.message, /other — Stopped\n  Keepalive: OFF\n  commandToRun: not configured\n  Run on startup: OFF/);
  s.dependencies.fetcher = async (url, request) => {
    s.messages.push(JSON.parse(request.body).text);
    return Response.json({ ok: true });
  };
  await s.tick(now + 60000);
  await s.tick(now + 120000);
  assert.equal(s.messages.length, 1);
  assert.equal(s.env.DB.sqlite.prepare('SELECT count(*) AS n FROM jobs WHERE notified = 0').get().n, 0);
});
