import { readFile, unlink } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { fromSDKLogin } from '../src/session-data.js';
import { readSetup, workerURL, root } from './setup.mjs';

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
    const { secrets } = await readSetup();
    await transferLogin({ url: process.argv[2], sessionId: process.argv[3] ?? 'default', secret: secrets.LIGHTNING_IMPORT_SECRET });
    console.log('Lightning login saved in private D1 storage. Removed the dedicated local login file.');
  } catch {
    console.error('Login transfer failed. Check the Worker URL, secrets, database migration, and dedicated SDK login. The local file is retained unless storage was confirmed.');
    process.exitCode = 1;
  }
}
