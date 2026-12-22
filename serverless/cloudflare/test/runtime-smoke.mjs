import assert from 'node:assert/strict';
import { Script } from 'node:vm';
import { readFile, readdir } from 'node:fs/promises';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { tokenHash } from '../src/agent-store.js';

// Exercise the actual compiled Worker and local D1 API, with fake credentials.
// All outbound requests are blocked, including accidental provider requests.
const settings = JSON.parse(await readFile('config.example.json', 'utf8'));
const webhookSecret = 'a'.repeat(64), importSecret = 'b'.repeat(64), dashboardSecret = 'd'.repeat(64);
const mf = new Miniflare(convertV4MiniflareOptions({
  modules: true, scriptPath: '.wrangler/check/worker.js', compatibilityDate: '2026-11-28',
  d1Databases: { DB: 'disttrainer-local-smoke' },
  bindings: { BOT_CONFIG: JSON.stringify(settings), TELEGRAM_BOT_TOKEN: '123456:FAKE_TOKEN',
    TELEGRAM_WEBHOOK_SECRET: webhookSecret, LIGHTNING_IMPORT_SECRET: importSecret, DASHBOARD_SECRET: dashboardSecret },
  outboundService: async () => new Response('Outbound requests disabled', { status: 503 }),
}));
try {
  const db = await mf.getD1Database('DB');
  for (const name of (await readdir('migrations')).filter(name => name.endsWith('.sql')).sort()) {
    const migration = await readFile(`migrations/${name}`, 'utf8');
    for (const statement of migration.split(';').filter(part => part.trim())) await db.prepare(statement).run();
  }
  assert.equal((await mf.dispatchFetch('https://example.test/health')).status, 200);
  const page = await mf.dispatchFetch('https://example.test/dashboard');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Files &amp; config/);
  const browserScript = await (await mf.dispatchFetch('https://example.test/dashboard/app.js')).text();
  new Script(browserScript);
  assert.doesNotMatch(browserScript, /__name\(/, 'Worker bundler helpers must not leak into standalone browser code');
  assert.equal((await mf.dispatchFetch('https://example.test/api/studios')).status, 401);
  const login = await mf.dispatchFetch('https://example.test/api/login', {
    method: 'POST', headers: { Origin: 'https://example.test', 'Content-Type': 'application/json' },
    body: JSON.stringify({ secret: dashboardSecret }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('Set-Cookie').split(';')[0];
  const studios = await mf.dispatchFetch('https://example.test/api/studios', { headers: { Cookie: cookie } });
  assert.equal(studios.status, 200);
  assert.equal((await studios.json()).studios[0].name, 'studio_1');
  const note = await mf.dispatchFetch('https://example.test/api/studios/studio_1/action', {
    method: 'POST', headers: { Cookie: cookie, Origin: 'https://example.test', 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'note', note: 'Dashboard runtime check' }),
  });
  assert.equal(note.status, 202);
  const webJob = (await note.json()).id;
  assert.equal((await db.prepare('SELECT studio FROM jobs WHERE id = ?').bind(webJob).first()).studio, 'studio_1');
  const current = Date.now();
  const bundle = { id: 'default', importId: 'c'.repeat(32), accessToken: 'FAKE_ACCESS', refreshToken: 'FAKE_REFRESH',
    accessExpiresAt: current + 3600000, refreshExpiresAt: current + 86400000 };
  const doImport = () => mf.dispatchFetch('https://example.test/admin/lightning/import', {
    method: 'POST', headers: { Authorization: `Bearer ${importSecret}`, 'Content-Type': 'application/json' }, body: JSON.stringify(bundle),
  });
  const first = await doImport();
  assert.equal(first.status, 200);
  assert.equal((await first.json()).imported, true);
  assert.equal((await (await doImport()).json()).alreadyImported, true);
  const webhook = await mf.dispatchFetch('https://example.test/telegram', {
    method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': webhookSecret },
    body: JSON.stringify({ update_id: 1, message: { text: '/status_all', chat: { id: settings.chatId }, from: { id: settings.allowedUserIds[0] } } }),
  });
  assert.equal(webhook.status, 200);
  assert.equal((await db.prepare('SELECT count(*) AS n FROM jobs WHERE id NOT LIKE \'web-%\'').first()).n, 1);
  const command = `printf '%s\\n' "it's  quoted"\npwd`;
  const doExec = () => mf.dispatchFetch('https://example.test/telegram', {
    method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': webhookSecret },
    body: JSON.stringify({ update_id: 2, message: { text: `/exec studio_1 ${command}`, chat: { id: settings.chatId }, from: { id: settings.allowedUserIds[0] } } }),
  });
  assert.equal((await (await doExec()).json()).text, 'Queued exec: studio_1.');
  await doExec();
  const shellJob = await db.prepare("SELECT action, options FROM jobs WHERE id = '2:studio_1'").first();
  assert.equal(shellJob.action, 'exec');
  assert.equal(JSON.parse(shellJob.options).command, command);
  assert.equal((await db.prepare('SELECT count(*) AS n FROM jobs WHERE id NOT LIKE \'web-%\'').first()).n, 2);
  const agentToken = 'isolated-runtime-agent-token';
  await db.prepare('INSERT INTO training_agents (id, studio, token_sha256, registered_at) VALUES (?, ?, ?, ?)')
    .bind('runtime-agent', 'studio_1', await tokenHash(agentToken), Date.now()).run();
  const telegram = (text, id) => mf.dispatchFetch('https://example.test/telegram', {
    method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': webhookSecret },
    body: JSON.stringify({ update_id: id, message: { text, message_id: id + 100,
      chat: { id: settings.chatId }, from: { id: settings.allowedUserIds[0] } } }),
  });
  const agentPost = (suffix, body, token = agentToken) => mf.dispatchFetch(`https://example.test/api/agents/runtime-agent/${suffix}`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const heartbeat = { protocol_version: 1, hostname: 'fake-runtime-studio', project_dir: '/isolated/project',
    capabilities: ['status', 'start', 'stop', 'set', 'config', 'logs'] };
  assert.equal((await agentPost('poll', heartbeat, 'wrong')).status, 401);
  assert.equal((await telegram('/agent runtime-agent', 100)).status, 200);
  assert.match((await (await telegram('/training_resume', 101)).json()).text, /Queued training start/);
  const queued = (await (await agentPost('poll', heartbeat)).json()).command;
  assert.equal(queued.id, 'tg-101');
  assert.deepEqual(queued.args, { resume: true });
  assert.deepEqual((await (await agentPost('poll', heartbeat)).json()).command, queued);
  const agentResult = { status: 'indeterminate', exit_code: null, output: 'Isolated restart test', truncated: false };
  assert.deepEqual(await (await agentPost('commands/tg-101/result', agentResult)).json(), { accepted: true });
  assert.deepEqual(await (await agentPost('commands/tg-101/result', agentResult)).json(), { accepted: true });
  assert.deepEqual(await (await agentPost('poll', heartbeat)).json(), { command: null });
  assert.equal(JSON.parse((await db.prepare("SELECT result_json FROM training_commands WHERE id = 'tg-101'").first()).result_json).status, 'indeterminate');
  assert.equal((await db.prepare('SELECT count(*) AS n FROM training_commands').first()).n, 1);
  const trainingPath = 'https://example.test/api/studios/studio_1/training';
  const webRequest = { agentId: 'runtime-agent', action: 'set', args: { key: 'learning_rate', value: 0.001 }, requestId: crypto.randomUUID() };
  const queueFromWeb = () => mf.dispatchFetch(trainingPath, {
    method: 'POST', headers: { Cookie: cookie, Origin: 'https://example.test', 'Content-Type': 'application/json' }, body: JSON.stringify(webRequest),
  });
  const webTraining = await queueFromWeb();
  assert.equal(webTraining.status, 202);
  const webTrainingId = (await webTraining.json()).id;
  assert.equal((await (await queueFromWeb()).json()).id, webTrainingId);
  const agentView = await (await mf.dispatchFetch(trainingPath, { headers: { Cookie: cookie } })).json();
  assert.equal(agentView.agent.id, 'runtime-agent');
  assert.equal(agentView.commands.length, 2);
  assert.doesNotMatch(JSON.stringify(agentView), /token_sha256|isolated-runtime-agent-token/);
  const webDelivery = (await (await agentPost('poll', heartbeat)).json()).command;
  assert.equal(webDelivery.id, webTrainingId);
  assert.deepEqual(webDelivery.args, webRequest.args);
  const webResult = { status: 'succeeded', exit_code: 0, output: 'Config saved', truncated: false };
  assert.equal((await agentPost(`commands/${webTrainingId}/result`, webResult)).status, 200);
  const savedWebResult = await (await mf.dispatchFetch(`${trainingPath}/${webTrainingId}`, { headers: { Cookie: cookie } })).json();
  assert.deepEqual(savedWebResult.result, webResult);
  assert.equal((await db.prepare('SELECT notified FROM training_commands WHERE id = ?').bind(webTrainingId).first()).notified, 1);
  console.log('Local Worker/D1 smoke passed: dashboard, private Lightning login, studio queues, agent bearer auth, Telegram routing, immutable redelivery, and durable idempotent results. All outbound calls blocked.');
} finally { await mf.dispose(); }
