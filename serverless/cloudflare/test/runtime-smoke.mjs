import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

// Exercise the actual compiled Worker and local D1 API, with fake credentials.
// All outbound requests are blocked, including accidental provider requests.
const settings = JSON.parse(await readFile('config.example.json', 'utf8'));
const webhookSecret = 'a'.repeat(64), importSecret = 'b'.repeat(64);
const mf = new Miniflare(convertV4MiniflareOptions({
  modules: true, scriptPath: '.wrangler/check/worker.js', compatibilityDate: '2026-11-28',
  d1Databases: { DB: 'disttrainer-local-smoke' },
  bindings: { BOT_CONFIG: JSON.stringify(settings), TELEGRAM_BOT_TOKEN: '123456:FAKE_TOKEN',
    TELEGRAM_WEBHOOK_SECRET: webhookSecret, LIGHTNING_IMPORT_SECRET: importSecret },
  outboundService: async () => new Response('Outbound requests disabled', { status: 503 }),
}));
try {
  const db = await mf.getD1Database('DB');
  const migration = await readFile('migrations/0001_initial.sql', 'utf8');
  for (const statement of migration.split(';').filter(part => part.trim())) await db.prepare(statement).run();
  assert.equal((await mf.dispatchFetch('https://example.test/health')).status, 200);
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
  assert.equal((await db.prepare('SELECT count(*) AS n FROM jobs').first()).n, 1);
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
  assert.equal((await db.prepare('SELECT count(*) AS n FROM jobs').first()).n, 2);
  console.log('Local Worker/D1 smoke passed: health, private login handoff, idempotency, and durable status/shell queues.');
} finally { await mf.dispose(); }
