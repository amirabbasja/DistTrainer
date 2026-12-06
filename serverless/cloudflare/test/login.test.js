import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, access, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { discoverWorkerURL, prepareLoginImport, transferLogin, loginImportError } from '../scripts/lightning-import.mjs';
import { relogin } from '../scripts/lightning-relogin.mjs';
import { SetupError } from '../scripts/setup.mjs';

const botToken = '123456:PRIVATE_BOT_TOKEN';
const importSecret = 'b'.repeat(64);
const origin = 'https://disttrainer-cloudflare.account.workers.dev';
const setup = async () => ({
  settings: { studios: {
    main: { authMode: 'session', sessionId: 'acc2' },
    other: { authMode: 'session', sessionId: 'acc0' },
  } },
  secrets: { TELEGRAM_BOT_TOKEN: botToken, LIGHTNING_IMPORT_SECRET: importSecret },
});

test('Worker URL discovery reads only the existing bot webhook without following redirects', async () => {
  const found = await discoverWorkerURL(botToken, async (url, options) => {
    assert.equal(url, `https://api.telegram.org/bot${botToken}/getWebhookInfo`);
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'manual');
    assert.equal(options.body, '{}');
    assert.doesNotMatch(options.body, /PRIVATE|refresh|access_token/);
    return Response.json({ ok: true, result: { url: `${origin}/telegram` } });
  });
  assert.equal(found, origin);
});

test('discovery rejects missing, unrelated and unsafe webhook destinations', async () => {
  const urls = ['', 'http://bot.workers.dev/telegram', 'https://example.com/telegram',
    'https://bot.workers.dev.evil.example/telegram', 'https://bot.workers.dev/another-bot',
    'https://user:password@bot.workers.dev/telegram', 'https://bot.workers.dev:8080/telegram',
    'https://bot.workers.dev/telegram?secret=PRIVATE', 'https://bot.workers.dev/telegram#PRIVATE'];
  for (const url of urls) {
    await assert.rejects(discoverWorkerURL(botToken, async () => Response.json({ ok: true, result: { url } })),
      error => error instanceof SetupError && !/PRIVATE|password/.test(error.message));
  }
});

test('discovery failures explain the next step without echoing provider bodies or credentials', async () => {
  for (const fetcher of [
    async () => { throw new Error(`Network error at ${botToken}`); },
    async () => new Response('PRIVATE', { status: 302, headers: { Location: 'https://example.com' } }),
    async () => Response.json({ ok: false, description: botToken }),
    async () => new Response('PRIVATE invalid JSON'),
  ]) {
    await assert.rejects(discoverWorkerURL(botToken, fetcher), error =>
      error instanceof SetupError && /supply the Worker URL explicitly/.test(error.message) && !/PRIVATE/.test(error.message));
  }
});

test('session-only import discovers the URL and refuses ambiguous or unconfigured sessions before requests', async () => {
  let requests = 0;
  const fetcher = async () => { requests++; return Response.json({ ok: true, result: { url: `${origin}/telegram` } }); };
  assert.deepEqual(await prepareLoginImport({ args: ['acc2'], setup, fetcher }), { url: origin, sessionId: 'acc2', secret: importSecret });
  assert.equal(requests, 1);
  for (const args of [[], ['missing'], ['acc2', 'acc0']]) {
    await assert.rejects(prepareLoginImport({ args, setup, fetcher }), SetupError);
  }
  assert.equal(requests, 1);
});

test('single configured session is automatic and the explicit URL form remains supported', async () => {
  const singleSetup = async () => {
    const data = await setup();
    delete data.settings.studios.other;
    return data;
  };
  const fetcher = async () => Response.json({ ok: true, result: { url: `${origin}/telegram` } });
  assert.equal((await prepareLoginImport({ setup: singleSetup, fetcher })).sessionId, 'acc2');
  assert.deepEqual(await prepareLoginImport({ args: [origin, 'acc0'], setup, fetcher: () => assert.fail('Explicit URLs need no discovery') }),
    { url: origin, sessionId: 'acc0', secret: importSecret });
  await assert.rejects(prepareLoginImport({ args: ['https://example.com', 'acc2'], setup, fetcher }), /root HTTPS workers.dev/);
});

test('automatic discovery transfers the fresh login into the selected session and removes it only after confirmation', async () => {
  const directory = await mkdtemp(`${tmpdir()}/disttrainer-login-discovery-`);
  const loginPath = `${directory}/login.json`;
  const now = Date.now();
  const login = { version: 'a'.repeat(32), url: 'https://platform.lightning.ai', storage: 'file',
    access_token: 'PRIVATE_ACCESS', refresh_token: 'PRIVATE_REFRESH',
    access_expires_at: (now + 3600000) / 1000, refresh_expires_at: (now + 86400000) / 1000 };
  try {
    await writeFile(loginPath, JSON.stringify(login), { mode: 0o600 });
    const requests = [];
    const fetcher = async (url, options) => {
      requests.push(url);
      if (url.startsWith('https://api.telegram.org/')) return Response.json({ ok: true, result: { url: `${origin}/telegram` } });
      assert.equal(url, `${origin}/admin/lightning/import`);
      assert.equal(options.headers.Authorization, `Bearer ${importSecret}`);
      const body = JSON.parse(options.body);
      assert.equal(body.id, 'acc2');
      assert.equal(body.refreshToken, login.refresh_token);
      assert.equal((await readFile(loginPath, 'utf8')), JSON.stringify(login));
      return Response.json({ imported: true, state: 'ready' });
    };
    const target = await prepareLoginImport({ args: ['acc2'], setup, fetcher });
    await transferLogin({ ...target, loginPath, fetcher, now });
    assert.equal(requests.length, 2);
    await assert.rejects(access(loginPath), { code: 'ENOENT' });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('relogin resolves the destination, waits for manual sign-in, then imports without logging secrets', async () => {
  const steps = [], output = [];
  const target = { url: origin, sessionId: 'acc2', secret: importSecret };
  await relogin({ args: ['acc2'],
    prepare: async ({ args }) => { assert.deepEqual(args, ['acc2']); steps.push('prepare'); return target; },
    login: async () => { steps.push('manual login'); return { status: 0 }; },
    transfer: async actual => { assert.deepEqual(actual, target); steps.push('import'); },
    output: text => output.push(text),
  });
  assert.deepEqual(steps, ['prepare', 'manual login', 'import']);
  assert.match(output.join('\n'), /acc2/);
  assert.doesNotMatch(output.join('\n'), new RegExp(importSecret));
  for (const status of [1, null]) {
    await assert.rejects(relogin({ prepare: async () => target, login: () => ({ status }),
      transfer: () => assert.fail('Cancelled login must not import'), output: () => {} }), /No login was imported/);
  }
  await assert.rejects(relogin({ prepare: () => { throw new SetupError('Choose a session'); },
    login: () => assert.fail('Invalid target must not start login') }), /Choose a session/);
  assert.doesNotMatch(loginImportError(new Error('PRIVATE_TOKEN')), /PRIVATE_TOKEN/);
});
