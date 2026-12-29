import { readFile, writeFile, chmod } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';

export const root = new URL('../', import.meta.url);

export class SetupError extends Error {}

async function readJSON(name, directory) {
  try { return JSON.parse(await readFile(new URL(name, directory), 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') throw new SetupError(`${name} is missing. Complete npm run configure first.`);
    if (error instanceof SyntaxError) throw new SetupError(`${name} is not valid JSON. Check its syntax locally.`);
    throw new SetupError(`${name} could not be read. Check its file permissions.`);
  }
}

function configurationError(error) {
  // Only return controlled field names, never an alias, value, or JSON excerpt.
  const message = String(error.message);
  const field = ['chatId', 'allowedUserIds', 'commandToRun', 'teamspaceId', 'studioId', 'sessionId', 'fileRoot', 'machine', 'interruptible', 'authMode', 'userID', 'apiKey']
    .find(name => message.includes(name));
  if (field) return new SetupError(`Invalid config.local.json: check ${field}.`);
  if (message.includes('resource ID')) return new SetupError('Invalid config.local.json: check teamspaceId and studioId.');
  if (message.includes('multiple aliases')) return new SetupError('Invalid config.local.json: the same Studio has multiple aliases.');
  return new SetupError('Invalid config.local.json: check the studios mapping and aliases (maximum ten Studios).');
}

export async function ensureSecrets() {
  const path = new URL('secrets.local.json', root);
  try { await readFile(path, 'utf8'); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await writeFile(path, JSON.stringify({
      TELEGRAM_BOT_TOKEN: '',
      TELEGRAM_WEBHOOK_SECRET: randomBytes(32).toString('hex'),
      LIGHTNING_IMPORT_SECRET: randomBytes(32).toString('hex'),
      DASHBOARD_SECRET: randomBytes(32).toString('hex'),
    }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    console.log('Created secrets.local.json with random webhook, import, and dashboard secrets. Add your Telegram bot token, then run configure again.');
    return true;
  }
  const secrets = await readJSON('secrets.local.json', root);
  if (secrets.DASHBOARD_SECRET === undefined) {
    secrets.DASHBOARD_SECRET = randomBytes(32).toString('hex');
    await writeFile(path, JSON.stringify(secrets, null, 2) + '\n', { mode: 0o600 });
    console.log('Added a separate dashboard access key to private secrets.local.json.');
  }
  await chmod(path, 0o600);
  return false;
}

export async function readSetup(directory = root) {
  const input = await readJSON('config.local.json', directory);
  let normalized;
  try { normalized = loadConfig(input); } catch (error) { throw configurationError(error); }
  // Upload the normalized configuration so an empty optional command also
  // works with an already-deployed Worker that validates missing commands.
  const settings = { ...input, studios: normalized.studios };
  const secrets = await readJSON('secrets.local.json', directory);
  if (!/^\d+:[A-Za-z0-9_-]+$/.test(secrets?.TELEGRAM_BOT_TOKEN ?? '')) {
    throw new SetupError('Invalid TELEGRAM_BOT_TOKEN in secrets.local.json. Paste the ordinary BotFather bot token.');
  }
  for (const key of ['TELEGRAM_WEBHOOK_SECRET', 'LIGHTNING_IMPORT_SECRET']) {
    if (typeof secrets[key] !== 'string' || !/^[a-f0-9]{64}$/.test(secrets[key])) {
      throw new SetupError(`Invalid ${key} in secrets.local.json: use 64 lowercase hexadecimal characters.`);
    }
  }
  const values = {
    BOT_CONFIG: JSON.stringify(settings),
    TELEGRAM_BOT_TOKEN: secrets.TELEGRAM_BOT_TOKEN,
    TELEGRAM_WEBHOOK_SECRET: secrets.TELEGRAM_WEBHOOK_SECRET,
    LIGHTNING_IMPORT_SECRET: secrets.LIGHTNING_IMPORT_SECRET,
  };
  if (secrets.DASHBOARD_SECRET !== undefined) {
    if (typeof secrets.DASHBOARD_SECRET !== 'string' || !/^[a-f0-9]{64}$/.test(secrets.DASHBOARD_SECRET)) {
      throw new SetupError('Invalid DASHBOARD_SECRET in secrets.local.json: use 64 lowercase hexadecimal characters.');
    }
    values.DASHBOARD_SECRET = secrets.DASHBOARD_SECRET;
  }
  if (secrets.DASHBOARD_PASSWORD !== undefined) {
    if (typeof secrets.DASHBOARD_PASSWORD !== 'string' || secrets.DASHBOARD_PASSWORD.length < 8 || secrets.DASHBOARD_PASSWORD.length > 256) {
      throw new SetupError('Invalid DASHBOARD_PASSWORD in secrets.local.json: use 8–256 characters.');
    }
    values.DASHBOARD_PASSWORD = secrets.DASHBOARD_PASSWORD;
  }
  if (Object.values(values).some(value => Buffer.byteLength(value, 'utf8') > 5120)) throw new SetupError('A Worker secret exceeds 5 KB. Shorten BOT_CONFIG or reduce the number of Studios.');
  return { settings, secrets, values };
}

export function workerURL(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || !url.hostname.endsWith('.workers.dev') || url.username || url.password || url.port || url.search || url.hash || url.pathname !== '/') {
    throw new Error('Use the root HTTPS workers.dev URL printed by Wrangler');
  }
  return url.origin;
}

export const rootPath = fileURLToPath(root);
