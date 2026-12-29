import test from 'node:test';
import assert from 'node:assert/strict';
import { Script } from 'node:vm';
import { dashboard } from '../src/dashboard.js';
import worker, { loadSettings, tick } from '../src/worker.js';
import { authenticated, loginCookie } from '../src/dashboard-auth.js';
import { environment, baseSettings } from './helpers.js';
import { Database, sql } from '../src/database.js';
import { Store } from '../src/store.js';
import { STUDIO_ROOT } from '../src/files.js';
import { AgentStore } from '../src/agent-store.js';
import { trainingTick } from '../src/training.js';

const origin = 'https://example.workers.dev';
const secret = 'c'.repeat(64);

async function fixture() {
  const env = { ...environment({ ...baseSettings, studios: {
    ...baseSettings.studios, other: { ...baseSettings.studios.main, studioId: 'other-studio', commandToRun: undefined },
  } }), DASHBOARD_SECRET: secret };
  const calls = [];
  const client = {
    status: async () => ({ phase: 'Running', ready: true }),
    start: async () => calls.push('start'), stop: async () => calls.push('stop'),
    train: async () => calls.push('train'),
    execute: async (command, id) => {
      calls.push({ command, id });
      const receipt = Array.from(id, c => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
      return { sessionName: 'session', logPath: `${STUDIO_ROOT}/.disttrainer/studio/commands/${receipt}.log` };
    },
    run: async command => { calls.push(command); return JSON.stringify({ output: 'hello\n', running: false, exitCode: 7, logPath: '/log' }); },
  };
  const dependencies = { loadSettings, tick: async () => {}, clientFactory: () => client, executionFactory: () => client };
  let cookie = '';
  const request = (path, method = 'GET', body, extra = {}) => new Request(`${origin}${path}`, {
    method, headers: { Cookie: cookie, ...(body === undefined ? {} : { Origin: origin, 'Content-Type': 'application/json' }), ...extra },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const send = (path, method, body, extra) => dashboard(request(path, method, body, extra), env, { waitUntil: promise => promise }, dependencies);
  const signedIn = await send('/api/login', 'POST', { secret });
  cookie = signedIn.headers.get('Set-Cookie').split(';')[0];
  return { env, client, calls, send, request, cookie, dependencies };
}

test('dashboard assets render without credentials and use external CSP-safe scripts', async () => {
  const env = environment();
  for (const path of ['/', '/dashboard', '/dashboard/']) {
    const response = await worker.fetch(new Request(origin + path), env);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('Content-Security-Policy'), /frame-ancestors 'none'/);
    const html = await response.text();
    assert.match(html, /data-tab="files"[^>]*>Files<\/button>/);
    assert.match(html, /data-tab="config"[^>]*>Config<\/button>/);
    assert.doesNotMatch(html, /PRIVATE_TOKEN|apiKey|refresh_token/);
  }
  const script = await (await worker.fetch(new Request(`${origin}/dashboard/app.js`), env)).text();
  new Script(script);
  assert.doesNotMatch(script, /innerHTML|sessionStorage/);
  assert.match(script, /localStorage.setItem\(themeKey, theme\)/);
  assert.equal((await worker.fetch(new Request(`${origin}/api/session`), env)).status, 503);
});

test('dashboard sessions expire, reject tampering and rotate with a separate access key', async () => {
  const s = await fixture();
  const now = 1800000000000;
  const issued = await loginCookie(s.request('/api/login'), s.env, secret, now);
  assert.match(issued, /HttpOnly; SameSite=Strict; Max-Age=43200; Secure/);
  const check = (cookie, time = now) => authenticated(s.request('/api/session', 'GET', undefined, { Cookie: cookie }), s.env, time);
  assert.equal(await check(issued), true);
  assert.equal(await check(issued, now + 43200000), false);
  assert.equal(await check(issued.replace(/.$/, 'x').replace(/disttrainer_session=./, 'disttrainer_session=9')), false);
  assert.equal(await loginCookie(s.request('/api/login'), s.env, 'b'.repeat(64)), null);
  assert.equal(await authenticated(s.request('/api/session'), { ...s.env, DASHBOARD_SECRET: 'd'.repeat(64) }), false);
  const anonymous = new Request(`${origin}/api/studios`);
  assert.equal((await dashboard(anonymous, s.env, {}, s.dependencies)).status, 401);
  const invalid = await s.send('/api/login', 'POST', { secret: 'invalid' });
  assert.equal(invalid.status, 401);
  const logout = await s.send('/api/logout', 'POST', {});
  assert.match(logout.headers.get('Set-Cookie'), /Max-Age=0/);
});

test('authenticated writes reject cross-origin and non-JSON requests before touching servers', async () => {
  const s = await fixture();
  for (const headers of [{ Origin: 'https://evil.example' }, { Origin: '' }, { 'Content-Type': 'text/plain' }, { 'Sec-Fetch-Site': 'same-site' }]) {
    const response = await s.send('/api/studios/main/action', 'POST', { action: 'stop' }, headers);
    assert.equal(response.status, 403);
  }
  assert.equal(s.env.DB.sqlite.prepare('SELECT count(*) AS n FROM jobs').get().n, 0);
  assert.deepEqual(s.calls, []);
});

test('dashboard lists safe server fields and routes control jobs to only the selected server', async () => {
  const s = await fixture();
  const list = await (await s.send('/api/studios')).json();
  assert.deepEqual(list.studios.map(studio => studio.name), ['main', 'other']);
  assert.doesNotMatch(JSON.stringify(list), /sessionId|apiKey|userID|teamspaceId/);
  assert.equal((await s.send('/api/studios/other/action', 'POST', { action: 'train' })).status, 400);
  assert.equal((await s.send('/api/studios/missing/action', 'POST', { action: 'stop' })).status, 404);
  const response = await s.send('/api/studios/other/action', 'POST', { action: 'stop' });
  assert.equal(response.status, 202);
  const { id } = await response.json();
  const saved = s.env.DB.sqlite.prepare('SELECT * FROM jobs').get();
  assert.equal(saved.id, id);
  assert.equal(saved.studio, 'other');
  await tick(s.env, Date.now(), { clientFactory: () => s.client, fetcher: () => assert.fail('Web jobs must not send Telegram messages') });
  assert.deepEqual(s.calls, ['stop']);
  assert.equal(s.env.DB.sqlite.prepare('SELECT notified FROM jobs').get().notified, 1);
  assert.equal((await (await s.send('/api/studios/other/jobs')).json()).jobs[0].action, 'stop');
  assert.equal((await s.send(`/api/studios/main/jobs/${encodeURIComponent(id)}`)).status, 404);
});

test('queued shell jobs preserve scripts and expose bounded output and nonzero exits to their server', async () => {
  const s = await fixture();
  const command = `printf '%s\\n' "it's quoted"\nexit 7`;
  const response = await s.send('/api/studios/main/action', 'POST', { action: 'exec', command });
  const { id } = await response.json();
  await tick(s.env, Date.now(), { clientFactory: () => s.client, fetcher: () => assert.fail('Unexpected Telegram request') });
  assert.deepEqual(s.calls[0], { command, id });
  const job = await (await s.send(`/api/studios/main/jobs/${encodeURIComponent(id)}`)).json();
  assert.equal(job.command, command);
  assert.equal(job.execution.sessionName, 'session');
  const log = await (await s.send(`/api/studios/main/jobs/${encodeURIComponent(id)}/log`)).json();
  assert.equal(log.exitCode, 7);
  assert.equal(log.output, 'hello\n');
  assert.equal((await s.send(`/api/studios/other/jobs/${encodeURIComponent(id)}/log`)).status, 404);
});

test('file access uses agents independently of the Lightning lease and power status', async () => {
  const s = await fixture();
  const productionDependencies = { ...s.dependencies, executionFactory: undefined };
  const unavailable = await dashboard(s.request('/api/studios/main/files'), s.env, {}, productionDependencies);
  assert.equal(unavailable.status, 409);
  assert.match((await unavailable.json()).error, /Install and register/);
  const store = new Store(new Database(s.env.DB));
  await store.acquire('cron', Date.now());
  assert.equal((await s.send('/api/studios/main/status')).status, 409);
  assert.equal((await s.send('/api/studios/main/files')).status, 200);
  await store.release('cron');
  s.client.status = async () => ({ phase: 'Running', ready: true });
  assert.equal((await s.send('/api/studios/main/status')).status, 200);
});

test('file API validates paths, content revisions, request sizes, and provider error redaction', async () => {
  const s = await fixture();
  for (const input of [{ path: '../secret', content: 'x' }, { path: '/x', content: 'x', revision: 'no' }, { path: '/x\0', content: 'x', revision: 'a'.repeat(64) }]) {
    assert.equal((await s.send('/api/studios/main/file', 'PUT', input)).status, 400);
  }
  assert.equal((await s.send('/api/login', 'POST', { secret: 'x'.repeat(2000) })).status, 413);
  assert.equal((await s.send('/api/studios/main/action', 'POST', { action: 'exec', command: 'x'.repeat(9000) })).status, 400);
  s.client.status = async () => { throw new Error('PRIVATE_TOKEN in provider response'); };
  const response = await s.send('/api/studios/main/status');
  assert.equal(response.status, 502);
  assert.doesNotMatch(await response.text(), /PRIVATE_TOKEN/);
  const db = new Database(s.env.DB);
  assert.equal((await db.get(sql`SELECT expires_at FROM locks WHERE name = 'runner'`)).expires_at, 0);
});

async function agentFixture() {
  const s = await fixture();
  const now = Date.now();
  for (const [id, studio] of [['agent-main', 'main'], ['agent-other', 'other']]) {
    s.env.DB.sqlite.prepare('INSERT INTO training_agents (id, studio, token_sha256, registered_at) VALUES (?, ?, ?, ?)')
      .run(id, studio, `private-hash-${id}`, now);
  }
  return { ...s, now, agents: new AgentStore(new Database(s.env.DB)),
    queue: (studio, action, args = {}, requestId = crypto.randomUUID()) => s.send(`/api/studios/${studio}/training`, 'POST', {
      agentId: `agent-${studio}`, action, args, requestId,
    }) };
}

test('dashboard exposes safe agent metadata and keeps website requests isolated from Telegram targets and Lightning', async () => {
  const s = await agentFixture();
  const list = await (await s.send('/api/studios')).json();
  assert.equal(list.studios[0].agent.id, 'agent-main');
  assert.equal(list.studios[0].agent.connection, 'never connected');
  assert.doesNotMatch(JSON.stringify(list), /token_sha256|private-hash/);
  assert.equal((await dashboard(new Request(origin + '/api/studios/main/training'), s.env, {}, s.dependencies)).status, 401);
  assert.equal((await s.send('/api/studios/main/training', 'POST', { action: 'start' }, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await s.send('/api/studios/main/training', 'POST', { agentId: 'agent-other', action: 'start' })).status, 409);
  const response = await s.queue('other', 'resume', { config: 'project conf.json' });
  assert.equal(response.status, 202);
  const item = await response.json();
  assert.equal(item.agentId, 'agent-other');
  assert.deepEqual(item.args, { config: 'project conf.json', resume: true });
  assert.equal((await s.send(`/api/studios/main/training/${item.id}`)).status, 404);
  assert.equal((await (await s.send('/api/studios/other/training')).json()).commands[0].id, item.id);
  assert.equal(s.env.DB.sqlite.prepare('SELECT count(*) n FROM training_targets').get().n, 0);
  assert.equal(s.env.DB.sqlite.prepare('SELECT count(*) n FROM jobs').get().n, 0);
  assert.deepEqual(s.calls, []);
  assert.equal(s.env.DB.sqlite.prepare('SELECT notified FROM training_commands').get().notified, 1);
});

test('website requests preserve typed values, validate capabilities and reuse immutable request IDs', async () => {
  const s = await agentFixture();
  const requestId = crypto.randomUUID();
  const args = { key: 'schedule', value: { enabled: true, stages: [0.001, null, 'warmup'] }, create: true, config: 'conf.json' };
  const first = await (await s.queue('main', 'set', args, requestId)).json();
  const replay = await (await s.queue('main', 'set', args, requestId)).json();
  assert.deepEqual(first, replay);
  assert.deepEqual(first.args, args);
  assert.equal((await s.queue('other', 'set', args, requestId)).status, 409);
  assert.equal((await s.queue('main', 'set', { ...args, value: false }, requestId)).status, 409);
  assert.equal((await s.queue('main', 'logs', { path: 'logs/train.log', lines: 1001 })).status, 400);
  assert.equal((await s.queue('main', 'start', { resume: 'true' })).status, 400);
  const invalidNumber = new Request(`${origin}/api/studios/main/training`, { method: 'POST',
    headers: { Cookie: s.cookie, Origin: origin, 'Content-Type': 'application/json' },
    body: `{"agentId":"agent-main","action":"set","requestId":"${crypto.randomUUID()}","args":{"key":"rate","value":1e999}}` });
  assert.equal((await dashboard(invalidNumber, s.env, {}, s.dependencies)).status, 400);
  assert.equal((await s.queue('main', 'exec', { argv: ['python3', '-V'] })).status, 400);
  await s.agents.heartbeat('agent-main', { hostname: 'fake-host', project_dir: '/fake/project', capabilities: ['status', 'exec'] }, s.now);
  assert.equal((await s.queue('main', 'start')).status, 400);
  assert.equal((await s.queue('main', 'exec', { argv: ['python3', '-V'], cwd: '.' })).status, 202);
  s.env.DB.sqlite.exec("UPDATE training_agents SET enabled = 0 WHERE id = 'agent-main'");
  assert.equal((await s.queue('main', 'status')).status, 409);
  s.env.DB.sqlite.exec("DELETE FROM training_agents WHERE id = 'agent-other'");
  assert.deepEqual(await (await s.send('/api/studios/other/training')).json(), { agent: null, commands: [] });
});

test('website queue handles concurrent inserts, agent delivery, indeterminate results, and expiry without repeating work', async () => {
  const s = await agentFixture();
  const responses = await Promise.all([s.queue('main', 'status'), s.queue('other', 'status')]);
  const items = await Promise.all(responses.map(response => response.json()));
  assert.equal(s.env.DB.sqlite.prepare('SELECT count(DISTINCT update_id) n FROM training_commands').get().n, 2);
  assert.ok(s.env.DB.sqlite.prepare('SELECT max(update_id) n FROM training_commands').get().n < 0);
  const command = await s.agents.poll('agent-main', ['status'], s.now);
  assert.equal(command.id, items[0].id);
  assert.deepEqual(await s.agents.poll('agent-main', ['status'], s.now + 400000), command);
  let status = await (await s.send(`/api/studios/main/training/${command.id}`)).json();
  assert.equal(status.state, 'awaiting result');
  const result = { status: 'indeterminate', exit_code: null, output: 'Possibly changed training', truncated: true, timed_out: true };
  await s.agents.saveResult(command.id, 'agent-main', result, s.now + 400001);
  status = await (await s.send(`/api/studios/main/training/${command.id}`)).json();
  assert.deepEqual(status.result, result);
  await s.agents.expire(s.now + 400002);
  assert.equal((await s.agents.command(items[1].id)).first_delivery, null);
  const expired = await (await s.send(`/api/studios/other/training/${items[1].id}`)).json();
  assert.equal(expired.state, 'failed');
  assert.match(expired.result.output, /Expired before delivery/);
  assert.equal(await s.agents.poll('agent-other', ['status'], s.now + 400003), null);
  const messages = [];
  await trainingTick(s.env, loadSettings(s.env), s.now + 400004, { sendMessage: async value => messages.push(value) });
  assert.deepEqual(messages, []);
  assert.deepEqual(s.calls, []);
});

test('website requests queued at the same millisecond retain insertion order at the agent', async () => {
  const s = await agentFixture();
  const agent = await s.agents.agent('agent-main');
  const first = await s.agents.enqueueWeb(agent, 'status', {}, crypto.randomUUID(), s.now);
  const second = await s.agents.enqueueWeb(agent, 'config', {}, crypto.randomUUID(), s.now);
  assert.equal((await s.agents.poll(agent.id, ['status', 'config'], s.now)).id, first.id);
  await s.agents.saveResult(first.id, agent.id, { status: 'succeeded', exit_code: 0, output: '', truncated: false }, s.now);
  assert.equal((await s.agents.poll(agent.id, ['status', 'config'], s.now)).id, second.id);
});
