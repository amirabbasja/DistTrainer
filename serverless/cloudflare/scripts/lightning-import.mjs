import { readFile, unlink } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { fromSDKLogin } from '../src/session-data.js';
import { readSetup, workerURL, root, SetupError } from './setup.mjs';

export async function discoverWorkerURL(botToken, fetcher = fetch) {
  if (!/^\d+:[A-Za-z0-9_-]+$/.test(botToken ?? '')) throw new SetupError('Invalid Telegram bot token; run npm run configure first.');
  let response, result;
  try {
    response = await fetcher(`https://api.telegram.org/bot${botToken}/getWebhookInfo`, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(15000),
      headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    if (!response.ok) throw new Error();
    result = await response.json();
    if (result?.ok !== true) throw new Error();
  } catch {
    throw new SetupError('Could not discover the Worker URL from Telegram. Check your connection and bot token, or supply the Worker URL explicitly.');
  }
  if (!result.result?.url) throw new SetupError('The bot has no registered webhook. Supply the Worker URL explicitly for the first import.');
  try {
    const url = new URL(result.result.url);
    if (url.pathname !== '/telegram' || url.search || url.hash) throw new Error();
    url.pathname = '/';
    return workerURL(url.href);
  } catch {
    throw new SetupError('The registered webhook is not a Cloudflare bot endpoint. Supply this deployment\'s Worker URL explicitly.');
  }
}

export async function prepareLoginImport({ args = [], setup = readSetup, fetcher = fetch } = {}) {
  const { settings, secrets } = await setup();
  const explicitURL = args[0]?.includes('://');
  if (args.length > (explicitURL ? 2 : 1)) throw new SetupError('Use: npm run lightning:import -- SESSION_ID, or npm run lightning:import -- WORKER_URL SESSION_ID');
  const sessions = [...new Set(Object.values(settings.studios)
    .filter(studio => studio.authMode === 'session').map(studio => studio.sessionId ?? 'default'))];
  const sessionId = args[explicitURL ? 1 : 0] ?? (sessions.includes('default') ? 'default' : sessions.length === 1 ? sessions[0] : null);
  if (!sessionId) throw new SetupError(`Choose a configured login session: ${sessions.join(', ') || 'none'}. Append its name to the command.`);
  if (!sessions.includes(sessionId)) throw new SetupError('That login session is not configured. Use a sessionId from config.local.json.');
  let url;
  if (explicitURL) {
    try { url = workerURL(args[0]); }
    catch { throw new SetupError('Use the root HTTPS workers.dev URL for the Worker.'); }
  } else {
    url = await discoverWorkerURL(secrets.TELEGRAM_BOT_TOKEN, fetcher);
  }
  return { url, sessionId, secret: secrets.LIGHTNING_IMPORT_SECRET };
}

export function loginImportError(error) {
  return error instanceof SetupError ? error.message
    : 'Login transfer failed. Check the Worker URL, secrets, database migration, and dedicated SDK login. The local file is retained unless storage was confirmed.';
}

export async function transferLogin({ url, secret, sessionId = 'default', loginPath = new URL('.lightning-bot/login.json', root), fetcher = fetch, now = Date.now() }) {
  const origin = workerURL(url);
  if (!/^[a-f0-9]{64}$/.test(secret ?? '')) throw new Error('Missing import secret');
  const raw = await readFile(loginPath, 'utf8');
  const bundle = fromSDKLogin(JSON.parse(raw), sessionId, now);
  const response = await fetcher(`${origin}/admin/lightning/import`, {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(30000),
    headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(bundle),
  });
  if (!response.ok) throw new Error('Login import was not confirmed');
  const result = await response.json();
  if (result?.imported !== true || result.state !== 'ready') throw new Error('Login import was not confirmed');
  if (await readFile(loginPath, 'utf8') !== raw) throw new Error('Local login changed during transfer');
  await unlink(loginPath); // No logout: the bot now owns this login.
  return { imported: true, localLoginRemoved: true };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const target = await prepareLoginImport({ args: process.argv.slice(2) });
    console.log(`Importing Lightning session ${target.sessionId} into ${target.url}.`);
    await transferLogin(target);
    console.log('Lightning login saved in private D1 storage. Removed the dedicated local login file.');
  } catch (error) {
    console.error(loginImportError(error));
    process.exitCode = 1;
  }
}
