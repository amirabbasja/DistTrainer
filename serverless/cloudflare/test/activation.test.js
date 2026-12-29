import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Database } from '../src/database.js';
import { activationStatus, startActivation, stopActivation, ACTIVATION_DURATION } from '../src/activation.js';
import { dashboard } from '../src/dashboard.js';
import { loginCookie } from '../src/dashboard-auth.js';
import { AgentStore, tokenHash } from '../src/agent-store.js';
import { agentEndpoint } from '../src/agents.js';
import { Store } from '../src/store.js';
import { loadSettings, tick, webhook } from '../src/worker.js';
import { environment, baseSettings, messageRequest, D1 } from './helpers.js';

const origin = 'https://example.workers.dev';

async function fixture() {
  const env = { ...environment(baseSettings, { active: false }), DASHBOARD_SECRET: 'c'.repeat(64) };
  const db = new Database(env.DB), calls = [];
  const cookie = (await loginCookie(new Request(origin), env, env.DASHBOARD_SECRET)).split(';')[0];
  const dependencies = { loadSettings, tick: async () => {},
    clientFactory: () => { calls.push('provider'); assert.fail('Paused app contacted Lightning'); },
    executionFactory: () => { calls.push('agent'); assert.fail('Paused app submitted agent work'); } };
  const send = (path, method = 'GET', body) => dashboard(new Request(origin + path, {
    method, headers: { Cookie: cookie, ...(body === undefined ? {} : { Origin: origin, 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), env, {}, dependencies);
  return { env, db, send, calls };
}

test('activation starts paused, expires exactly at 24 hours, and each renewal grants 24 hours', async () => {
  const s = await fixture(), now = Date.now();
  assert.equal((await activationStatus(s.db, now)).active, false);
  const started = await startActivation(s.db, now);
  assert.equal(started.expiresAt, now + ACTIVATION_DURATION);
  assert.equal((await activationStatus(s.db, started.expiresAt - 1)).active, true);
  assert.equal((await activationStatus(s.db, started.expiresAt)).active, false);
  const renewed = await startActivation(s.db, now + 1000);
  assert.equal(renewed.expiresAt, now + 1000 + ACTIVATION_DURATION);
  // An older concurrent start cannot shorten a newer lease.
  await startActivation(s.db, now);
  assert.equal((await activationStatus(s.db, now)).expiresAt, renewed.expiresAt);
});

test('Start requires dashboard authentication and same-origin JSON; reads never activate the app', async () => {
  const s = await fixture();
  for (const path of ['/api/studios', '/api/activation']) {
    assert.equal((await (await s.send(path)).json()).activation.active, false);
  }
  assert.equal((await dashboard(new Request(origin + '/api/activation', { method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' }, body: '{}' }), s.env, {}, { loadSettings })).status, 401);
  assert.equal((await s.send('/api/activation', 'PUT', {})).status, 405);
  assert.equal((await (await s.send('/api/activation', 'POST', {})).json()).activation.active, true);
  assert.equal((await (await s.send('/api/studios')).json()).activation.active, true);
});

test('Stop revokes activation, blocks Studio work, and Start grants a fresh 24 hours', async () => {
  const s = await fixture();
  await s.send('/api/activation', 'POST', {});
  const response = await s.send('/api/activation', 'POST', { action: 'stop' });
  assert.equal(response.status, 200);
  const { activation } = await response.json();
  assert.equal(activation.active, false);
  assert.equal((await s.send('/api/studios/main/status')).status, 423);
  assert.equal((await tick(s.env)).paused, true);
  assert.match((await (await webhook(messageRequest('/start_single main'), s.env)).json()).text, /Click Start/);
  assert.deepEqual(s.calls, []);
  assert.equal((await (await s.send('/api/activation', 'POST', { action: 'stop' })).json()).activation.active, false);
  assert.equal((await s.send('/api/activation', 'POST', { action: 'invalid' })).status, 400);
  const restarted = (await (await s.send('/api/activation', 'POST', {})).json()).activation;
  assert.equal(restarted.active, true);
  assert.equal(restarted.expiresAt - restarted.serverNow, ACTIVATION_DURATION);
});

test('Stop rejects anonymous and cross-origin requests without revoking activation', async () => {
  const s = await fixture();
  await startActivation(s.db);
  for (const headers of [
    { Origin: origin, 'Content-Type': 'application/json' },
    { Origin: 'https://other.example', 'Content-Type': 'application/json' },
  ]) {
    const response = await dashboard(new Request(origin + '/api/activation', {
      method: 'POST', headers, body: JSON.stringify({ action: 'stop' }),
    }), s.env, {}, { loadSettings });
    assert.ok([401, 403].includes(response.status));
  }
  assert.equal((await activationStatus(s.db)).active, true);
});

test('Stop during a running check prevents its next Studio operation without failing saved work', async () => {
  const s = await fixture(), now = Date.now();
  await startActivation(s.db, now);
  await new Store(s.db).enqueue({ action: 'start', targets: ['main'], options: {} }, 'web-stop-boundary', now);
  await tick(s.env, now, { clientFactory: () => ({
    status: async () => { await stopActivation(s.db); return { phase: 'Stopped', ready: false }; },
    start: () => assert.fail('Compute started after Stop'),
  }), fetcher: () => assert.fail('Unexpected outbound request') });
  const job = s.env.DB.sqlite.prepare('SELECT * FROM jobs').get();
  assert.equal(job.done_at, null);
  assert.equal(job.attempts, 0);
  assert.equal((await activationStatus(s.db)).active, false);
});

test('paused and expired apps block live dashboard calls and Telegram commands without queuing work', async () => {
  const s = await fixture(), now = Date.now();
  for (const expiry of [null, now]) {
    if (expiry) await startActivation(s.db, expiry - ACTIVATION_DURATION);
    for (const [route, method, body] of [
      ['status', 'GET'], ['action', 'POST', { action: 'start' }], ['files', 'GET'],
      ['file', 'PUT', {}], ['training-status', 'POST', {}], ['training', 'POST', {}],
      ['jobs/saved/log', 'GET'],
    ]) assert.equal((await s.send('/api/studios/main/' + route, method, body)).status, 423, route);
    for (const command of ['/status_all', '/start_single main', '/exec main pwd', '/training_start']) {
      assert.match((await (await webhook(messageRequest(command), s.env, now)).json()).text, /Click Start/);
    }
    assert.equal((await s.send('/api/studios/main/jobs')).status, 200);
  }
  assert.equal(s.env.DB.sqlite.prepare('SELECT count(*) n FROM jobs').get().n, 0);
  assert.equal(s.env.DB.sqlite.prepare('SELECT count(*) n FROM training_commands').get().n, 0);
  assert.deepEqual(s.calls, []);
});

test('scheduled jobs and recovery remain paused until Start and pause again at expiry', async () => {
  const s = await fixture(), now = Date.now(), store = new Store(s.db), calls = [];
  await store.enqueue({ action: 'start', targets: ['main'], options: {} }, 'web-test', now);
  await store.save({ name: 'main', mode: 'session', options: '{}', next_check: now, last_status: 'Stopped', failures: 0, last_error: null });
  const dependencies = { clientFactory: () => ({
    status: async () => { calls.push('status'); return { phase: 'Stopped', ready: false }; },
    start: async () => calls.push('start'),
  }), fetcher: () => assert.fail('Unexpected outbound request') };
  assert.equal((await tick(s.env, now, dependencies)).paused, true);
  assert.deepEqual(calls, []);
  await startActivation(s.db, now);
  await tick(s.env, now, dependencies);
  assert.ok(calls.includes('start'));
  calls.length = 0;
  assert.equal((await tick(s.env, now + ACTIVATION_DURATION, dependencies)).paused, true);
  assert.deepEqual(calls, []);
});

test('a tick crossing expiry cannot start compute after checking status', async t => {
  const s = await fixture(), now = Date.now();
  let clock = now;
  t.mock.method(Date, 'now', () => clock);
  await startActivation(s.db, now);
  await new Store(s.db).enqueue({ action: 'start', targets: ['main'], options: {} }, 'web-boundary', now);
  await tick(s.env, now, { clientFactory: () => ({
    status: async () => { clock += ACTIVATION_DURATION; return { phase: 'Stopped', ready: false }; },
    start: () => assert.fail('Compute started after expiry'),
  }), fetcher: () => assert.fail('Outbound request after expiry') });
});

test('paused agents receive no commands; results already in flight are saved without triggering more work', async () => {
  const s = await fixture(), now = Date.now(), token = 'test-activation-agent-token';
  s.env.DB.sqlite.prepare('INSERT INTO training_agents (id, studio, token_sha256, registered_at) VALUES (?, ?, ?, ?)')
    .run('agent', 'main', await tokenHash(token), now);
  const agents = new AgentStore(s.db), agent = await agents.agent('agent');
  await agents.enqueue(agent, 'status', {}, { chat: { id: -100123 }, from: { id: 42 } }, 1, now);
  const request = (route, body) => new Request(origin + '/api/agents/agent/' + route, {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const poll = { protocol_version: 1, hostname: 'studio', project_dir: '/project', capabilities: ['status'] };
  const send = (route, body, at) => agentEndpoint(request(route, body), s.env, loadSettings(s.env), at,
    () => assert.fail('Paused result triggered more work'));
  assert.equal((await (await send('poll', poll, now)).json()).command, null);
  assert.equal((await agents.agent('agent')).last_seen, null);
  await startActivation(s.db, now);
  assert.equal((await (await send('poll', poll, now)).json()).command.id, 'tg-1');
  await stopActivation(s.db, now + 1000);
  assert.equal((await (await send('poll', poll, now + 1000)).json()).command, null);
  assert.equal((await (await send('poll', poll, now + ACTIVATION_DURATION)).json()).command, null);
  assert.equal((await send('commands/tg-1/result', { status: 'succeeded', output: 'done', exit_code: 0, truncated: false }, now + ACTIVATION_DURATION)).status, 200);
  assert.ok((await agents.command('tg-1')).completed_at);
});

test('activation persists in D1 across process restarts and expires without a browser', async () => {
  const directory = await mkdtemp(tmpdir() + '/disttrainer-activation-');
  let binding;
  try {
    const now = Date.now();
    binding = new D1(directory + '/state.sqlite');
    await startActivation(new Database(binding), now);
    binding.sqlite.close();
    binding = new D1(directory + '/state.sqlite');
    assert.equal((await activationStatus(new Database(binding), now + 1000)).active, true);
    assert.equal((await activationStatus(new Database(binding), now + ACTIVATION_DURATION)).active, false);
    await stopActivation(new Database(binding), now + 1000);
    binding.sqlite.close();
    binding = new D1(directory + '/state.sqlite');
    assert.equal((await activationStatus(new Database(binding), now + 1000)).active, false);
  } finally { binding?.sqlite.close(); await rm(directory, { recursive: true, force: true }); }
});
