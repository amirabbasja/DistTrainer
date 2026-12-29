import test from 'node:test';
import assert from 'node:assert/strict';
import { dashboard } from '../src/dashboard.js';
import worker, { loadSettings, runtimeSettings, webhook, tick } from '../src/worker.js';
import { authenticated, loginCookie } from '../src/dashboard-auth.js';
import { environment, messageRequest } from './helpers.js';
import { Database } from '../src/database.js';
import { AgentStore, tokenHash } from '../src/agent-store.js';
import { SessionAuth } from '../src/session.js';
import { Store } from '../src/store.js';
const origin = 'https://example.workers.dev';
const password = 'Fake-test-password!';
const newStudio = { authMode: 'session', teamspaceId: 'team-added', studioId: 'studio-added', sessionId: 'account-added', machine: 'cpu-4' };
async function fixture() {
  const env = { ...environment(), DASHBOARD_SECRET: 'c'.repeat(64), DASHBOARD_PASSWORD: password };
  let cookie = '';
  const request = (path, method = 'GET', body, extra = {}) => new Request(origin + path, { method,
    headers: { Cookie: cookie, ...(body === undefined ? {} : { Origin: origin, 'Content-Type': 'application/json' }), ...extra },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const send = (path, method, body, extra) => dashboard(request(path, method, body, extra), env, { waitUntil() {} }, { loadSettings, tick: async () => {} });
  const login = await send('/api/login', 'POST', { secret: password });
  assert.equal(login.status, 200);
  cookie = login.headers.get('Set-Cookie').split(';')[0];
  return { env, request, send, db: new Database(env.DB), cookie };
}
test('password login requires the configured password and invalidates sessions when it changes', async () => {
  const s = await fixture();
  assert.equal((await s.send('/api/login', 'POST', { secret: 'wrong-password' })).status, 401);
  assert.equal((await s.send('/api/login', 'POST', { secret: s.env.DASHBOARD_SECRET })).status, 401);
  assert.equal(await authenticated(s.request('/api/session'), s.env), true);
  assert.equal(await authenticated(s.request('/api/session'), { ...s.env, DASHBOARD_PASSWORD: 'changed-password' }), false);
  const keyOnly = { ...s.env }; delete keyOnly.DASHBOARD_PASSWORD;
  assert.equal(await authenticated(s.request('/api/session'), keyOnly), false);
  assert.ok(await loginCookie(s.request('/api/login'), keyOnly, keyOnly.DASHBOARD_SECRET));
  for (const path of ['/', '/dashboard/app.js', '/dashboard/styles.css']) assert.doesNotMatch(await (await s.send(path)).text(), /Fake-test-password!|cccccccccccccccccccccccc/);
});
test('Studio management authenticates writes, persists configuration, and rejects conflicting edits', async () => {
  const s = await fixture();
  assert.equal((await s.send('/api/studios', 'POST', { name: 'added', studio: newStudio }, { Cookie: '' })).status, 401);
  assert.equal((await s.send('/api/studios', 'POST', { name: 'added', studio: newStudio }, { Origin: 'https://evil.example' })).status, 403);
  const created = await s.send('/api/studios', 'POST', { name: 'added', studio: newStudio });
  assert.equal(created.status, 201);
  assert.equal((await created.json()).studio.revision, 1);
  assert.equal((await s.send('/api/studios', 'POST', { name: 'added', studio: newStudio })).status, 409);
  const loaded = await (await s.send('/api/studios/added/settings')).json();
  assert.equal(loaded.studio.sessionId, 'account-added');
  assert.deepEqual(loaded.session.sharedBy, ['added']);
  assert.equal((await s.send('/api/studios/added/settings', 'PUT', { revision: 1, machine: 'gpu-test' })).status, 200);
  assert.equal((await s.send('/api/studios/added/settings', 'PUT', { revision: 1, machine: 'stale' })).status, 409);
  assert.equal((await runtimeSettings(s.env)).studios.added.machine, 'gpu-test');
  assert.equal(loadSettings(s.env).studios.added, undefined);
  assert.equal((await (await s.send('/api/studios')).json()).studios.length, 2);
  assert.equal((await s.send('/api/studios', 'POST', { name: 'duplicate', studio: newStudio })).status, 400);
  assert.equal((await s.send('/api/studios', 'POST', { name: 'bad/alias', studio: newStudio })).status, 400);
  assert.equal((await s.send('/api/studios', 'POST', { studio: newStudio })).status, 400);
  assert.equal((await s.send('/api/studios', 'POST', { name: 123, studio: newStudio })).status, 400);
  const store = new Store(s.db); await store.acquire('fake-busy-runner', Date.now());
  assert.equal((await s.send('/api/studios/added/settings', 'PUT', { revision: 2, machine: 'gpu-other' })).status, 409);
  await store.release('fake-busy-runner');
});
test('API keys can be added, updated, and preserved without leaking through read APIs', async () => {
  const s = await fixture();
  const response = await s.send('/api/studios', 'POST', { name: 'api', studio: { ...newStudio, authMode: 'service-account', apiKey: 'PRIVATE_API_A' } });
  assert.equal(response.status, 201); assert.doesNotMatch(await response.text(), /PRIVATE_API_A/);
  assert.equal((await s.send('/api/studios/api/settings', 'PUT', { revision: 1, apiKey: '' })).status, 200);
  assert.equal((await runtimeSettings(s.env)).studios.api.apiKey, 'PRIVATE_API_A');
  assert.equal((await s.send('/api/studios/api/settings', 'PUT', { revision: 2, apiKey: 'PRIVATE_API_B' })).status, 200);
  assert.equal((await runtimeSettings(s.env)).studios.api.apiKey, 'PRIVATE_API_B');
  for (const path of ['/api/studios', '/api/studios/api/settings']) assert.doesNotMatch(await (await s.send(path)).text(), /PRIVATE_API|apiKey"/);
  assert.equal((await s.send('/api/studios/api/settings', 'PUT', { revision: 3, apiKey: 'PRIVATE BAD KEY' })).status, 400);
});
test('website agent registration and token rotation preserve pending work and use the new credentials', async () => {
  const s = await fixture(); await s.send('/api/studios', 'POST', { name: 'added', studio: newStudio });
  const created = await s.send('/api/studios/added/agent-token', 'POST', { id: 'agent-added', generate: true, enabled: true });
  assert.equal(created.status, 200); const { token } = await created.json(); assert.match(token, /^[a-f0-9]{64}$/);
  const agents = new AgentStore(s.db); assert.equal((await agents.agent('agent-added')).token_sha256, await tokenHash(token));
  const poll = token => worker.fetch(new Request(origin + '/api/agents/agent-added/poll', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ protocol_version: 1, hostname: 'fake-added', project_dir: '/fake/project', capabilities: ['status'] }) }), s.env);
  assert.equal((await poll(token)).status, 200);
  const id = crypto.randomUUID(); await agents.enqueueWeb(await agents.agent('agent-added'), 'status', {}, id, Date.now());
  const delivered = (await (await poll(token)).json()).command; assert.equal(delivered.id, 'web-training-' + id);
  assert.equal((await s.send('/api/studios/added/agent-token', 'POST', { id: 'agent-added', token: 'new-custom-token', enabled: true })).status, 200);
  assert.equal((await poll(token)).status, 401); assert.deepEqual((await (await poll('new-custom-token')).json()).command, delivered);
  assert.equal((await s.send('/api/studios/added/agent-token', 'POST', { id: 'agent-added', token: '', enabled: false })).status, 200);
  assert.equal((await poll('new-custom-token')).status, 401);
  assert.equal((await s.send('/api/studios/main/agent-token', 'POST', { id: 'agent-added', generate: true, enabled: true })).status, 409);
  assert.equal((await s.send('/api/studios/added/agent-token', 'POST', { id: 'different-agent', generate: true, enabled: true })).status, 409);
  assert.equal((await s.send('/api/studios/added/agent-token', 'POST', { id: 'agent-added', token: 'bad token', enabled: true })).status, 400);
  const metadata = await (await s.send('/api/studios/added/settings')).json();
  assert.equal(metadata.agent.enabled, false); assert.doesNotMatch(JSON.stringify(metadata), /new-custom-token|token_sha256/); assert.ok(await agents.command(delivered.id));
});
test('Lightning session token pairs can be added and replaced for a configured session', async () => {
  const s = await fixture(), now = Date.now();
  const tokens = { accessToken: 'PRIVATE_ACCESS_A', refreshToken: 'PRIVATE_REFRESH_A', accessExpiresAt: now + 3600000, refreshExpiresAt: now + 86400000 };
  assert.equal((await s.send('/api/studios/main/login-tokens', 'POST', tokens)).status, 200);
  const auth = new SessionAuth(s.db, () => assert.fail('No outbound login request expected'));
  assert.equal(await auth.token('default'), tokens.accessToken);
  assert.equal((await s.send('/api/studios/main/login-tokens', 'POST', { ...tokens, accessToken: 'PRIVATE_ACCESS_B', refreshToken: 'PRIVATE_REFRESH_B', id: 'unconfigured' })).status, 200);
  assert.equal(await auth.token('default'), 'PRIVATE_ACCESS_B');
  assert.equal(s.env.DB.sqlite.prepare("SELECT count(*) n FROM lightning_sessions WHERE id = 'unconfigured'").get().n, 0);
  const metadata = await (await s.send('/api/studios/main/settings')).json();
  assert.equal(metadata.session.state, 'ready'); assert.equal(metadata.session.accessExpiresAt, tokens.accessExpiresAt); assert.doesNotMatch(JSON.stringify(metadata), /PRIVATE_ACCESS|PRIVATE_REFRESH/);
  assert.equal((await s.send('/api/studios/main/login-tokens', 'POST', { ...tokens, accessExpiresAt: now })).status, 400);
  const store = new Store(s.db); await store.acquire('runner', now);
  assert.equal((await s.send('/api/studios/main/login-tokens', 'POST', tokens)).status, 409); await store.release('runner');
});
test('Telegram and scheduled controls use website-added Studios and updated credentials', async () => {
  const s = await fixture(); await s.send('/api/studios', 'POST', { name: 'added', studio: { ...newStudio, authMode: 'service-account', apiKey: 'PRIVATE_CURRENT_KEY' } });
  assert.match((await (await webhook(messageRequest('/list', 800), s.env)).json()).text, /added/);
  assert.match((await (await webhook(messageRequest('/start_single added', 801), s.env)).json()).text, /Queued start: added/);
  const targets = [];
  await tick(s.env, Date.now(), { clientFactory: studio => ({ status: async () => ({ phase: 'Stopped', ready: false }), start: async () => { targets.push(studio); } }), fetcher: async () => Response.json({ ok: true }) });
  assert.equal(targets[0].apiKey, 'PRIVATE_CURRENT_KEY'); assert.equal(targets[0].studioId, newStudio.studioId);
});
