import { sql } from './database.js';
import { loadConfig } from './config.js';
import { Store } from './store.js';

export class SettingsError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

export async function resolveSettings(base, db) {
  const rows = (await db.run(sql`SELECT name, config_json FROM studio_settings`)).results;
  const studios = { ...base.studios };
  for (const row of rows) Object.defineProperty(studios, row.name, { value: JSON.parse(row.config_json), enumerable: true, configurable: true, writable: true });
  return loadConfig({ chatId: base.chatId, allowedUserIds: base.allowedUsers, studios });
}

export function studioDetails(name, studio, revision = 0) {
  return { name, revision, authMode: studio.authMode ?? 'service-account', teamspaceId: studio.teamspaceId,
    studioId: studio.studioId, sessionId: studio.sessionId ?? 'default', userID: studio.userID ?? '',
    machine: studio.machine ?? 'cpu-4', interruptible: studio.interruptible ?? false,
    commandToRun: studio.commandToRun ?? '', fileRoot: studio.fileRoot ?? '/teamspace/studios/this_studio',
    apiKeyConfigured: Boolean(studio.apiKey) };
}

export async function saveStudio(db, base, name, input, create, now = Date.now()) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(name)) throw new SettingsError('Use a Studio alias with 1–64 letters, numbers, underscores, or hyphens.');
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new SettingsError('Enter Studio settings.');
  const store = new Store(db), owner = `settings:${crypto.randomUUID()}`;
  if (!await store.acquire(owner, now)) throw new SettingsError('Another server operation is in progress. Try again shortly.', 409);
  try {
    const config = await resolveSettings(base, db);
    const exists = Object.hasOwn(config.studios, name);
    if (create && exists) throw new SettingsError('That Studio alias already exists.', 409);
    if (!create && !exists) throw new SettingsError('Studio not found.', 404);
    const row = await db.get(sql`SELECT revision FROM studio_settings WHERE name = ${name}`);
    if (!create && input.revision !== (row?.revision ?? 0)) throw new SettingsError('Studio settings changed. Reload them before saving.', 409);
    const previous = exists ? config.studios[name] : {};
    const studio = { ...previous };
    const allowed = ['authMode', 'teamspaceId', 'studioId', 'sessionId', 'userID', 'machine', 'interruptible', 'commandToRun', 'fileRoot', 'apiKey', 'revision'];
    if (Object.keys(input).some(key => !allowed.includes(key))) throw new SettingsError('Unknown Studio setting.');
    for (const key of allowed.filter(key => !['apiKey', 'revision'].includes(key))) {
      if (Object.hasOwn(input, key)) studio[key] = input[key];
    }
    if (input.apiKey !== undefined && typeof input.apiKey !== 'string') throw new SettingsError('API key must be text.');
    // Empty credential fields preserve the saved key. They never get populated
    // with secrets when opening the settings form.
    if (input.apiKey) {
      if (input.apiKey.length > 16384 || /\s/.test(input.apiKey)) throw new SettingsError('Enter an API key without whitespace, up to 16 KiB.');
      studio.apiKey = input.apiKey;
    }
    const studios = { ...config.studios, [name]: studio };
    let validated;
    try { validated = loadConfig({ chatId: config.chatId, allowedUserIds: config.allowedUsers, studios }).studios[name]; }
    catch (error) { throw new SettingsError(error.message); }
    const revision = (row?.revision ?? 0) + 1;
    await db.run(sql`INSERT INTO studio_settings (name, config_json, revision, updated_at)
      VALUES (${name}, ${JSON.stringify(validated)}, ${revision}, ${now}) ON CONFLICT(name) DO UPDATE
      SET config_json = excluded.config_json, revision = excluded.revision, updated_at = excluded.updated_at`);
    return studioDetails(name, validated, revision);
  } finally { await store.release(owner); }
}
