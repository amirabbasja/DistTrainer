import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, access, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import worker, { webhook, tick, importLogin } from '../src/worker.js';
import { Database } from '../src/database.js';
import { Store } from '../src/store.js';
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
  assert.match((await (await s.send('/start_single@mybot main', 10)).json()).text, /Queued/);
  await s.send('/start_single main', 10);
  assert.equal(s.env.DB.sqlite.prepare('SELECT count(*) AS n FROM jobs').get().n, 1);
  assert.deepEqual(s.calls, []);
  await s.tick();
  assert.deepEqual(s.calls, ['start']);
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
  const env = environment();
  const db = new Database(env.DB);
  const store = new Store(db);
  const current = Date.now();
  const login = { ...sdkLogin, access_expires_at: (current + 3600000) / 1000, refresh_expires_at: (current + 86400000) / 1000 };
  await importSession(db, fromSDKLogin(login), current);
  await store.enqueue({ targets: ['main'], action: 'train', options: {} }, 1, current);
  await store.save({ name: 'main', mode: 'train', options: '{}', next_check: current, last_status: 'Running', failures: 0, last_error: null });
  env.DB.calls = 0;
  let http = 0, rotations = 0;
  const rejected = new Set();
  await tick(env, current, { fetcher: async (url, options) => {
    http++;
    if (url.endsWith('/oidc/token')) return Response.json({
      access_token: `access-${++rotations}`, refresh_token: `refresh-${rotations}`, expires_in: 3600,
      refresh_expires_at: new Date(current + 86400000).toISOString(),
    });
    if (url.startsWith('https://api.telegram.org/')) return Response.json({ ok: true });
    if (!rejected.has(url)) { rejected.add(url); return Response.json({}, { status: 401 }); }
    if (url.endsWith('/codestatus')) return Response.json({ inUse: { phase: 'CLOUD_SPACE_INSTANCE_STATE_RUNNING' } });
    return Response.json({ sessionName: 'detached' });
  } });
  assert.equal(rotations, 2);
  assert.ok(env.DB.calls + http < 50, `${env.DB.calls} D1 + ${http} HTTP subrequests`);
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
