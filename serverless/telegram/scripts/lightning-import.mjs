import { readFile, unlink } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { fromSDKLogin } from '../tgcloud/lib/session-data.js';

const root = new URL('../', import.meta.url);
const defaultLoginPath = new URL('.lightning-bot/login.json', root);

// This source exists only in the management /run request. It is never written
// into the project or deployed as the live bot's handler.
export const IMPORT_HANDLER = `import { db } from 'sdk';
import { importSession } from '../lib/session.js';
export default async function (input) {
  try { return await importSession(db, input); }
  catch { throw new Error('Lightning login import failed'); }
}
`;

export async function runPrivate(sources, bundle) {
  // The pinned CLI's debug mode logs request bodies, including args. Disable
  // it BEFORE loading its transport, and refuse alternate management origins.
  process.env.TGCLOUD_DEBUG = '0';
  if (process.env.TG_CLOUD_API_URL && process.env.TG_CLOUD_API_URL !== 'https://cloud.telegram.org') {
    throw new Error('Private login transfer requires the official Telegram management origin');
  }
  const { version } = JSON.parse(await readFile(new URL('node_modules/@tgcloud/cli/package.json', root), 'utf8'));
  if (version !== '0.2.0') throw new Error('Login transfer requires the pinned Telegram CLI version');
  // Use the official CLI implementation in process: no secret argv, temporary
  // source file, chat message, debug log, or raw HTTP endpoint invented here.
  const { peekToken } = await import('@tgcloud/cli/src/core/credentials.js');
  const token = peekToken();
  if (!token) throw new Error('Run npm run login to authenticate the Telegram CLI first');
  const { runFunction } = await import('@tgcloud/cli/src/api/endpoints.js');
  return runFunction(token, 'handlers/message', sources, bundle);
}

export async function transferLogin({ loginPath = defaultLoginPath, sessionId = 'default', run = runPrivate, now = Date.now() } = {}) {
  const raw = await readFile(loginPath, 'utf8');
  const login = JSON.parse(raw);
  const bundle = fromSDKLogin(login, sessionId, now);
  const sources = { 'handlers/message': IMPORT_HANDLER };
  // An isolated module space contains only the importer and its dependencies.
  // In particular, no generated settings module or live chat handler is sent.
  for (const path of ['schema', 'lib/session', 'lib/session-data', 'lib/store']) {
    sources[path] = await readFile(new URL(`tgcloud/${path}.js`, root), 'utf8');
  }
  const response = await run(sources, bundle);
  if (response?.result?.imported !== true || response.result.state !== 'ready') {
    throw new Error('Login transfer was not confirmed; the local file was retained');
  }
  // Do not delete a login that another process changed during this transfer.
  if (await readFile(loginPath, 'utf8') !== raw) throw new Error('The dedicated login changed during transfer; stop using it locally and reauthenticate');
  await unlink(loginPath); // Do NOT log out: logout would revoke the bot login.
  return { imported: true, localLoginRemoved: true };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.chdir(fileURLToPath(root));
    await transferLogin({ sessionId: process.argv[2] ?? 'default' });
    console.log('Lightning login transferred to private backend storage. Removed the dedicated local login file.');
  } catch {
    // Neither server errors, logs nor login JSON may be echoed to the terminal.
    console.error('Login transfer failed. Check Telegram CLI authentication, apply the database migration, and create a fresh dedicated file login if needed. No credentials were printed.');
    process.exitCode = 1;
  }
}
