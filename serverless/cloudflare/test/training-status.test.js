import test from 'node:test';
import assert from 'node:assert/strict';
import { dashboard } from '../src/dashboard.js';
import { Database } from '../src/database.js';
import { AgentStore } from '../src/agent-store.js';
import { cachedTrainingStatus, refreshTrainingStatus, trainingObservation } from '../src/training-status.js';
import { AgentPending } from '../src/agent-execution.js';
import { environment, baseSettings } from './helpers.js';
import { loadSettings } from '../src/worker.js';
import { managerStatus } from './training-fixture.js';

const origin = 'https://example.test';
const success = { status: 'succeeded', exit_code: 0, truncated: false, output: '{"running":true}' };

async function fixture(capabilities = ['exec']) {
  const env = environment({ ...baseSettings, studios: {
    main: baseSettings.studios.main, other: { ...baseSettings.studios.main, studioId: 'other-studio' },
  } });
  env.DASHBOARD_SECRET = 'f'.repeat(64);
  const db = new Database(env.DB), agents = new AgentStore(db), now = Date.now();
  env.DB.sqlite.prepare('INSERT INTO training_agents (id, studio, token_sha256, registered_at) VALUES (?, ?, ?, ?)')
    .run('agent-main', 'main', 'private-test-hash', now);
  await agents.heartbeat('agent-main', { hostname: 'test', project_dir: '/project', capabilities }, now);
  let cookie = '';
  const send = (path, method = 'GET', body, extra = {}) => dashboard(new Request(origin + path, { method,
    headers: { Cookie: cookie, ...(body ? { Origin: origin, 'Content-Type': 'application/json' } : {}), ...extra },
    ...(body ? { body: JSON.stringify(body) } : {}) }), env, {}, {
    loadSettings, clientFactory: () => assert.fail('Training status must not call Lightning'),
  });
  cookie = (await send('/api/login', 'POST', { secret: env.DASHBOARD_SECRET })).headers.get('Set-Cookie').split(';')[0];
  const refresh = (requestId = crypto.randomUUID(), name = 'main', extra) => send(`/api/studios/${name}/training-status`, 'POST', { requestId }, extra);
  return { env, db, agents, now, send, refresh, agent: () => agents.agent('agent-main') };
}

test('dashboard training refresh authenticates, queues once, and caches manager results without automatic requests', async () => {
  const s = await fixture();
  const list = () => s.send('/api/studios').then(response => response.json());
  assert.equal((await list()).studios[0].training.state, 'na');
  assert.equal(s.env.DB.sqlite.prepare('SELECT count(*) n FROM training_commands').get().n, 0);
  assert.equal((await s.refresh(crypto.randomUUID(), 'main', { Cookie: '' })).status, 401);
  assert.equal((await s.refresh(crypto.randomUUID(), 'main', { Origin: 'https://evil.test' })).status, 403);
  assert.equal((await s.refresh('invalid')).status, 400);
  assert.equal((await s.send('/api/studios/main/training-status')).status, 405);
  const requestId = crypto.randomUUID();
  const response = await s.refresh(requestId);
  assert.equal(response.status, 202);
  const pending = await response.json();
  assert.equal(pending.pending, true);
  assert.deepEqual(await (await s.refresh(requestId)).json(), pending);
  assert.equal(s.env.DB.sqlite.prepare('SELECT count(*) n FROM training_commands').get().n, 1);
  const command = await s.agents.poll('agent-main', ['exec'], s.now);
  assert.equal(command.action, 'exec');
  assert.match(command.args.argv[2], /'status', '--json'/);
  await s.agents.saveResult(command.id, 'agent-main', { ...success, output: JSON.stringify(managerStatus) }, s.now + 1);
  const observed = (await (await s.refresh(requestId)).json()).training;
  assert.equal(observed.state, 'active');
  assert.deepEqual(observed.details, managerStatus);
  assert.deepEqual((await cachedTrainingStatus(s.db, await s.agent())).details, managerStatus);
  const summary = (await list()).studios[0].training;
  assert.equal(summary.state, 'active');
  assert.equal(summary.details, undefined, 'background list polls do not transfer every trial again');
  assert.equal((await list()).studios[1].training.state, 'na');
  assert.equal(s.env.DB.sqlite.prepare('SELECT count(*) n FROM training_commands').get().n, 1);
  assert.equal(s.env.DB.sqlite.prepare('SELECT notified FROM training_commands').get().notified, 1);
  // A disconnected agent invalidates the display of a saved Active result.
  s.env.DB.sqlite.exec('UPDATE training_agents SET last_seen=0');
  assert.equal((await list()).studios[0].training.state, 'na');
  assert.equal((await (await s.refresh()).json()).training.state, 'na');
  assert.equal(s.env.DB.sqlite.prepare('SELECT count(*) n FROM training_commands').get().n, 1);
});

test('trial image endpoint requires login, activation and exec, and retries the same preview without listing its payload', async () => {
  const s = await fixture();
  const path = '/api/studios/main/trial-image';
  const input = { path: '/project/experiments/7/1/wins_LQ.png', requestId: crypto.randomUUID() };
  assert.equal((await s.send(path, 'POST', input, { Cookie: '' })).status, 401);
  assert.equal((await s.send(path, 'POST', input, { Origin: 'https://evil.test' })).status, 403);
  assert.equal((await s.send(path)).status, 405);
  for (const change of [{ path: '/private.txt' }, { path: 'wins_LQ.png\u0000' }, { requestId: 'invalid' }]) {
    assert.equal((await s.send(path, 'POST', { ...input, ...change })).status, 400);
  }
  s.env.DB.sqlite.exec("UPDATE locks SET expires_at=0 WHERE name='app-activation'");
  assert.equal((await s.send(path, 'POST', input)).status, 423);
  s.env.DB.sqlite.exec("UPDATE locks SET expires_at=8e15 WHERE name='app-activation'");
  s.env.DB.sqlite.exec("UPDATE training_agents SET capabilities='[\"status\"]'");
  assert.equal((await s.send(path, 'POST', input)).status, 409);
  s.env.DB.sqlite.exec("UPDATE training_agents SET capabilities='[\"exec\"]'");
  const pending = await s.send(path, 'POST', input);
  assert.equal(pending.status, 202);
  assert.deepEqual(await (await s.send(path, 'POST', input)).json(), await pending.json());
  assert.equal(s.env.DB.sqlite.prepare('SELECT count(*) n FROM training_commands').get().n, 1);
  const command = await s.agents.poll('agent-main', ['exec'], s.now);
  assert.match(command.id, /^web-training-image-/);
  const result = { path: input.path, size: 8, modified: 1767000000, dataUrl: 'data:image/png;base64,iVBORw0KGgo=' };
  await s.agents.saveResult(command.id, 'agent-main', { ...success, output: JSON.stringify(result) }, s.now + 1);
  assert.deepEqual(await (await s.send(path, 'POST', input)).json(), result);
  assert.equal((await (await s.send('/api/studios/main/training')).json()).commands.length, 0);
  assert.equal((await s.send(path, 'POST', { ...input, path: '/different/wins_LQ.png' })).status, 409);
});

test('native project agents use their status action and explicit manager output', async () => {
  const s = await fixture(['status']);
  for (const [index, output, expected] of [
    [0, 'Experiment 1: running | 0/1 trials completed\nPID 123: python train.py\n', 'active'],
    [1, 'No running experiments found.\nExperiment 1: exited | 0/1 trials completed\n', 'inactive'],
  ]) {
    const id = crypto.randomUUID();
    await assert.rejects(refreshTrainingStatus(s.db, 'main', id, s.now + index * 10), AgentPending);
    const command = await s.agents.poll('agent-main', ['status'], s.now + index * 10);
    assert.equal(command.action, 'status');
    assert.deepEqual(command.args, {});
    await s.agents.saveResult(command.id, 'agent-main', { ...success, output }, s.now + index * 10 + 1);
    assert.equal((await refreshTrainingStatus(s.db, 'main', id, s.now + index * 10 + 2)).state, expected);
    assert.equal((await refreshTrainingStatus(s.db, 'main', id, s.now + index * 10 + 2)).summary, output);
    assert.equal((await cachedTrainingStatus(s.db, await s.agent(), s.now + index * 10 + 2)).state, expected);
  }
});

test('missing, disabled, unsupported and disconnected agents return NA without queueing work', async () => {
  const s = await fixture();
  assert.equal((await refreshTrainingStatus(s.db, 'other', crypto.randomUUID(), s.now)).state, 'na');
  for (const change of ["enabled=0", "enabled=1, capabilities='[]'", "capabilities='[\"exec\"]', last_seen=NULL", 'last_seen=0']) {
    s.env.DB.sqlite.exec('UPDATE training_agents SET ' + change);
    assert.equal((await refreshTrainingStatus(s.db, 'main', crypto.randomUUID(), s.now)).state, 'na');
  }
  assert.equal(s.env.DB.sqlite.prepare('SELECT count(*) n FROM training_commands').get().n, 0);
});

test('only valid successful manager observations produce active/inactive states', () => {
  const observation = (result, action = 'status') => trainingObservation({ action, result_json: JSON.stringify(result), completed_at: 123 });
  for (const running of [true, false]) {
    assert.equal(observation({ ...success, output: JSON.stringify({ running, processes: [] }) }).state, running ? 'active' : 'inactive');
  }
  for (const result of [
    { ...success, status: 'failed' }, { ...success, status: 'indeterminate' }, { ...success, truncated: true },
    { ...success, timed_out: true }, { ...success, exit_code: 1 }, { ...success, output: '{"running":"false"}' },
    { ...success, output: 'null' }, { ...success, output: 'garbled status' },
    { ...success, output: 'No running experiments found.\nPID 123: python train.py' },
  ]) assert.equal(observation(result).state, 'na');
  assert.equal(observation({ ...success, output: 'No running experiments found.' }, 'exec').state, 'na');
});

test('experiment deletion requires authentication, same-origin JSON, activation and exec, and queues one matching operation', async () => {
  const s = await fixture();
  const path = '/api/studios/main/delete-experiment';
  const input = { number: '6', path: '/project/experiments/6', requestId: crypto.randomUUID() };
  assert.equal((await s.send(path, 'POST', input, { Cookie: '' })).status, 401);
  assert.equal((await s.send(path, 'POST', input, { Origin: 'https://evil.test' })).status, 403);
  assert.equal((await s.send(path)).status, 405);
  assert.equal((await s.send(path, 'POST', { ...input, number: '../6' })).status, 400);
  assert.equal((await s.send(path, 'POST', { ...input, requestId: 'invalid' })).status, 400);
  s.env.DB.sqlite.exec("UPDATE locks SET expires_at=0 WHERE name='app-activation'");
  assert.equal((await s.send(path, 'POST', input)).status, 423);
  s.env.DB.sqlite.exec("UPDATE locks SET expires_at=8e15 WHERE name='app-activation'");
  s.env.DB.sqlite.exec("UPDATE training_agents SET capabilities='[\"status\"]'");
  assert.equal((await s.send(path, 'POST', input)).status, 409);
  s.env.DB.sqlite.exec("UPDATE training_agents SET capabilities='[\"exec\"]'");
  const first = await s.send(path, 'POST', input);
  assert.equal(first.status, 202);
  assert.deepEqual(await (await s.send(path, 'POST', input)).json(), await first.json());
  assert.equal(s.env.DB.sqlite.prepare('SELECT count(*) n FROM training_commands').get().n, 1);
  const command = await s.agents.poll('agent-main', ['exec'], s.now);
  assert.equal(command.action, 'exec');
  assert.deepEqual(JSON.parse(command.args.argv[3]), { number: '6', path: input.path });
  const receipt = { deleted: true, number: '6', path: input.path };
  await s.agents.saveResult(command.id, 'agent-main', { ...success, output: JSON.stringify(receipt) }, s.now + 1);
  assert.deepEqual(await (await s.send(path, 'POST', input)).json(), receipt);
  assert.equal((await s.send(path, 'POST', { ...input, path: '/other' })).status, 409);
  assert.equal((await s.send('/api/studios/other/delete-experiment', 'POST', input)).status, 409);
  assert.equal(s.env.DB.sqlite.prepare('SELECT count(*) n FROM training_commands').get().n, 1);
});
