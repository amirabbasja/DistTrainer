import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { runtime } from './runtime.js';
import { fromSDKLogin } from '../tgcloud/lib/session-data.js';
import { loadConfig } from '../tgcloud/lib/config.js';
import { transferLogin, runPrivate, IMPORT_HANDLER } from '../scripts/lightning-import.mjs';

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
  const originalGet = s.db.get;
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

test('local handoff sends credentials only as private management args and removes the file after confirmation', async () => {
  const dir = await mkdtemp(`${tmpdir()}/disttrainer-login-`);
  const path = `${dir}/login.json`;
  try {
    await writeFile(path, JSON.stringify(login), { mode: 0o600 });
    await transferLogin({ loginPath: path, now, run: async (sources, bundle) => {
      assert.equal(sources['handlers/message'], IMPORT_HANDLER);
      assert.doesNotMatch(JSON.stringify(sources), /PRIVATE_ACCESS|PRIVATE_REFRESH/);
      assert.equal(bundle.refreshToken, 'PRIVATE_REFRESH');
      assert.equal(JSON.parse(await readFile(path, 'utf8')).version, login.version);
      return { result: { imported: true, state: 'ready' } };
    } });
    await assert.rejects(access(path), { code: 'ENOENT' });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('failed or ambiguous transfer keeps the local login so an idempotent retry is possible', async () => {
  const dir = await mkdtemp(`${tmpdir()}/disttrainer-login-`);
  const path = `${dir}/login.json`;
  try {
    await writeFile(path, JSON.stringify(login), { mode: 0o600 });
    await assert.rejects(transferLogin({ loginPath: path, now, run: async () => { throw new Error('Network lost'); } }));
    assert.equal(JSON.parse(await readFile(path, 'utf8')).refresh_token, login.refresh_token);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('private handoff refuses an alternate Telegram management origin before sending credentials', async () => {
  const previous = process.env.TG_CLOUD_API_URL;
  try {
    process.env.TG_CLOUD_API_URL = 'https://other.test';
    await assert.rejects(runPrivate({}, {}), /official Telegram/);
  } finally {
    if (previous === undefined) delete process.env.TG_CLOUD_API_URL;
    else process.env.TG_CLOUD_API_URL = previous;
  }
});

test('fresh import can recover an abandoned refresh without allowing an old generation to overwrite it', async () => {
  const s = await runtime(settings);
  const { importSession, SessionAuth } = await s.load('lib/session.js');
  await importSession(s.db, fromSDKLogin(login, 'default', now), now);
  s.sqlite.exec("UPDATE lightning_sessions SET state = 'refreshing'");
  await importSession(s.db, fromSDKLogin({ ...login, version: 'b'.repeat(32), access_token: 'FRESH_LOGIN' }, 'default', now), now);
  const auth = new SessionAuth(s.db, () => { throw new Error('Unexpected HTTP'); }, () => now);
  assert.equal(await auth.token('default'), 'FRESH_LOGIN');
  assert.equal(s.sqlite.prepare('SELECT generation FROM lightning_sessions').get().generation, 1);
});

test('ephemeral transfer handler imports into SQLite without changing the deployed chat handler', async () => {
  const current = Date.now();
  const validLogin = { ...login, access_expires_at: (current + 3600000) / 1000, refresh_expires_at: (current + 86400000) / 1000 };
  const s = await runtime(settings, { sources: { 'handlers/message': IMPORT_HANDLER } });
  const result = await s.handler(fromSDKLogin(validLogin));
  assert.equal(result.imported, true);
  assert.equal(s.sqlite.prepare('SELECT count(*) AS n FROM lightning_sessions').get().n, 1);
  assert.deepEqual(s.messages, []);
});

test('pinned CLI transport puts the handoff in an authenticated HTTPS body and suppresses debug logging', async () => {
  const prior = { token: process.env.TGCLOUD_TOKEN, debug: process.env.TGCLOUD_DEBUG, fetch: globalThis.fetch, error: console.error };
  let request;
  const logs = [];
  try {
    process.env.TGCLOUD_TOKEN = 'app123:fake-management-key';
    process.env.TGCLOUD_DEBUG = '1';
    console.error = (...args) => logs.push(args);
    globalThis.fetch = async (url, options) => {
      assert.equal(url, 'https://cloud.telegram.org/app123/manage/run');
      request = options;
      return Response.json({ ok: true, result: { result: { imported: true, state: 'ready' }, log: [], time: 0 } });
    };
    const result = await runPrivate({ 'handlers/message': IMPORT_HANDLER }, fromSDKLogin(login, 'default', now));
    assert.equal(result.result.imported, true);
    assert.equal(request.headers.Authorization, 'Bearer app123:fake-management-key');
    assert.equal(JSON.parse(request.body).args.refreshToken, 'PRIVATE_REFRESH');
    assert.equal(logs.length, 0);
  } finally {
    globalThis.fetch = prior.fetch;
    console.error = prior.error;
    for (const [key, value] of [['TGCLOUD_TOKEN', prior.token], ['TGCLOUD_DEBUG', prior.debug]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
