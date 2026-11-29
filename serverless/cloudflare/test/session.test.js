import test from 'node:test';
import assert from 'node:assert/strict';
import { runtime } from './helpers.js';
import { fromSDKLogin } from '../src/session-data.js';
import { loadConfig } from '../src/config.js';

const now = 1800000000000;
const settings = {
  chatId: '-100123', allowedUserIds: ['42'],
  studios: { main: { authMode: 'session', sessionId: 'default', teamspaceId: 'team', studioId: 'studio', commandToRun: 'python train.py' } },
};
const login = {
  version: 'a'.repeat(32), url: 'https://platform.lightning.ai', storage: 'file',
  access_token: 'PRIVATE_ACCESS', refresh_token: 'PRIVATE_REFRESH',
  access_expires_at: (now + 3600000) / 1000, refresh_expires_at: (now + 86400000) / 1000,
};
const freshResponse = () => ({ ok: true, status: 200, json: async () => ({
  access_token: 'NEW_ACCESS', refresh_token: 'NEW_REFRESH', expires_in: 3600,
  refresh_expires_at: new Date(now + 2 * 86400000).toISOString(),
}) });

test('session configurations need resource IDs but no API key', () => {
  assert.equal(loadConfig(settings).studios.main.authMode, 'session');
  assert.throws(() => loadConfig({ ...settings, studios: { main: { ...settings.studios.main, sessionId: '../bad' } } }), /sessionId/);
});

test('SDK handoff rejects keychain logins, wrong origins and expired credentials without echoing secrets', () => {
  for (const bad of [
    { ...login, storage: 'keychain' }, { ...login, url: 'https://other.test' },
    { ...login, access_expires_at: 1 }, { ...login, refresh_token: '' },
  ]) {
    assert.throws(() => fromSDKLogin(bad, 'default', now), error => !/PRIVATE/.test(error.message));
  }
});

test('import saves credentials in the backend and does not expose tokens in the result', async () => {
  const s = await runtime(settings);
  const { importSession, SessionAuth } = await s.load('lib/session.js');
  const result = await importSession(s.db, fromSDKLogin(login, 'default', now), now);
  assert.equal(result.imported, true);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
  const auth = new SessionAuth(s.db, () => { throw new Error('Should not refresh'); }, () => now);
  assert.equal(await auth.token('default'), 'PRIVATE_ACCESS');
});

test('refresh rotates both tokens, persists them, and cold instances use the new pair', async () => {
  const s = await runtime(settings);
  const { importSession, SessionAuth } = await s.load('lib/session.js');
  await importSession(s.db, fromSDKLogin(login, 'default', now), now);
  const requests = [];
  const auth = new SessionAuth(s.db, async (url, options) => {
    requests.push({ url, body: new URLSearchParams(options.body) });
    return freshResponse();
  }, () => now);
  assert.equal(await auth.token('default', 'PRIVATE_ACCESS'), 'NEW_ACCESS');
  assert.equal(requests[0].url, 'https://platform.lightning.ai/oidc/token');
  assert.equal(requests[0].body.get('client_id'), 'lightning-cli');
  assert.equal(requests[0].body.get('refresh_token'), 'PRIVATE_REFRESH');
  assert.equal(s.sqlite.prepare('SELECT refresh_token FROM lightning_sessions').get().refresh_token, 'NEW_REFRESH');
  const cold = new SessionAuth(s.db, () => { throw new Error('Unexpected refresh'); }, () => now);
  assert.equal(await cold.token('default'), 'NEW_ACCESS');
  // A lost import acknowledgment must not reinstall the retired token pair.
  const duplicate = await importSession(s.db, fromSDKLogin(login, 'default', now), now);
  assert.equal(duplicate.alreadyImported, true);
  assert.equal(await cold.token('default'), 'NEW_ACCESS');
});

test('simultaneous refresh attempts consume a rotating token only once', async () => {
  const s = await runtime(settings);
  const { importSession, SessionAuth } = await s.load('lib/session.js');
  await importSession(s.db, fromSDKLogin(login, 'default', now), now);
  let requests = 0;
  const fetcher = async () => { requests++; return freshResponse(); };
  const a = new SessionAuth(s.db, fetcher, () => now);
  const b = new SessionAuth(s.db, fetcher, () => now);
  const results = await Promise.allSettled([a.token('default', 'PRIVATE_ACCESS'), b.token('default', 'PRIVATE_ACCESS')]);
  assert.equal(requests, 1);
  assert.ok(results.some(result => result.status === 'fulfilled'));
});

test('ambiguous refresh failure requires re-login and never resends the old refresh token', async () => {
  const s = await runtime(settings);
  const { importSession, SessionAuth } = await s.load('lib/session.js');
  await importSession(s.db, fromSDKLogin(login, 'default', now), now);
  let requests = 0;
  const auth = new SessionAuth(s.db, async () => { requests++; throw new Error('PRIVATE_REFRESH connection lost'); }, () => now);
  await assert.rejects(auth.token('default', 'PRIVATE_ACCESS'), error => !/PRIVATE/.test(error.message));
  await assert.rejects(auth.token('default'), /login required/);
  assert.equal(requests, 1);
  assert.equal(s.sqlite.prepare('SELECT state FROM lightning_sessions').get().state, 'needs_login');
});

test('database failure after remote rotation blocks reuse of the consumed token', async () => {
  const s = await runtime(settings);
  const { importSession, SessionAuth } = await s.load('lib/session.js');
  await importSession(s.db, fromSDKLogin(login, 'default', now), now);
  const originalGet = s.db.get.bind(s.db);
  s.db.get = async query => {
    if (query.text.includes('SET access_token')) throw new Error('Database unavailable');
    return originalGet(query);
  };
  let calls = 0;
  const auth = new SessionAuth(s.db, async () => { calls++; return freshResponse(); }, () => now);
  await assert.rejects(auth.token('default', 'PRIVATE_ACCESS'), /refresh/);
  await assert.rejects(auth.token('default'), /login required/);
  assert.equal(calls, 1);
});

test('HTTP 401 refreshes the browser login once and retries using the new access token', async () => {
  const current = Date.now();
  const validLogin = { ...login, access_expires_at: (current + 3600000) / 1000, refresh_expires_at: (current + 86400000) / 1000 };
  const calls = [];
  const s = await runtime(settings, { fetch: async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/oidc/token')) return { ok: true, status: 200, json: async () => ({
      access_token: 'NEW_ACCESS', refresh_token: 'NEW_REFRESH', expires_in: 3600,
      refresh_expires_at: new Date(current + 86400000).toISOString(),
    }) };
    if (options.headers.Authorization === 'Bearer PRIVATE_ACCESS') return { ok: false, status: 401 };
    return { ok: true, status: 200, text: async () => JSON.stringify({ inUse: { phase: 'CLOUD_SPACE_INSTANCE_STATE_RUNNING' } }) };
  } });
  const { importSession } = await s.load('lib/session.js');
  await importSession(s.db, fromSDKLogin(validLogin), current);
  await s.handler({ text: '/status_all', chat: { id: -100123 }, from: { id: 42 } }, { update: { update_id: 12 } });
  assert.equal(calls.length, 3);
  assert.equal(calls[2].options.headers.Authorization, 'Bearer NEW_ACCESS');
  assert.match(s.messages[0], /Running/);
  assert.doesNotMatch(s.messages.join(' '), /PRIVATE|NEW_ACCESS|NEW_REFRESH/);
});

