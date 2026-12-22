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
  const dependencies = { loadSettings, tick: async () => {}, clientFactory: () => client };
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
    assert.match(html, /Files &amp; config/);
    assert.doesNotMatch(html, /PRIVATE_TOKEN|apiKey|refresh_token/);
  }
  const script = await (await worker.fetch(new Request(`${origin}/dashboard/app.js`), env)).text();
  new Script(script);
  assert.doesNotMatch(script, /innerHTML|localStorage|sessionStorage/);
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

test('file access requires ready compute and shares the cron lease', async () => {
  const s = await fixture();
  s.client.status = async () => ({ phase: 'Stopped', ready: false });
  const stopped = await s.send('/api/studios/main/files');
  assert.equal(stopped.status, 409);
  assert.match((await stopped.json()).error, /Start it/);
  assert.deepEqual(s.calls, []);
  const store = new Store(new Database(s.env.DB));
  await store.acquire('cron', Date.now());
  assert.equal((await s.send('/api/studios/main/status')).status, 409);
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
