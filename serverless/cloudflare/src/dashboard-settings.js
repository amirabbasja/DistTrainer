import { sql } from './database.js';
import { IDENTIFIER, tokenHash } from './agent-store.js';
import { importSession } from './session.js';
import { validateSession } from './session-data.js';
import { SettingsError, saveStudio, studioDetails } from './studio-settings.js';
import { readJSON } from './http.js';

export async function manageSettings(request, db, base, config) {
  const path = new URL(request.url).pathname;
  if (path === '/api/studios' && request.method === 'POST') {
    const input = await readJSON(request, 32768);
    return { body: { studio: await saveStudio(db, base, input?.name, input?.studio, true) }, status: 201 };
  }
  const match = path.match(/^\/api\/studios\/([A-Za-z0-9_-]{1,64})\/(settings|agent-token|login-tokens)$/);
  if (!match) return null;
  const [, name, route] = match;
  const studio = Object.hasOwn(config.studios, name) ? config.studios[name] : null;
  if (!studio) throw new SettingsError('Studio not found.', 404);
  if (route === 'settings' && request.method === 'GET') {
    const row = await db.get(sql`SELECT revision FROM studio_settings WHERE name = ${name}`);
    const agent = await db.get(sql`SELECT id, enabled FROM training_agents WHERE studio = ${name}`);
    const sessionId = studio.sessionId ?? 'default';
    const session = (studio.authMode === 'session') ? await db.get(sql`SELECT state, access_expires_at, refresh_expires_at FROM lightning_sessions WHERE id = ${sessionId}`) : null;
    return { body: { studio: studioDetails(name, studio, row?.revision ?? 0),
      agent: agent ? { id: agent.id, enabled: Boolean(agent.enabled), tokenConfigured: true } : null,
      session: studio.authMode === 'session' ? { id: sessionId, state: session?.state ?? 'not configured',
        accessExpiresAt: session?.access_expires_at ?? null, refreshExpiresAt: session?.refresh_expires_at ?? null,
        sharedBy: Object.entries(config.studios).filter(([, item]) => item.authMode === 'session' && (item.sessionId ?? 'default') === sessionId).map(([alias]) => alias) } : null } };
  }
  if (route === 'settings' && request.method === 'PUT') {
    const input = await readJSON(request, 32768);
    return { body: { studio: await saveStudio(db, base, name, input, false) } };
  }
  if (route === 'agent-token' && request.method === 'POST') {
    const input = await readJSON(request, 8192);
    if (typeof input?.id !== 'string' || !IDENTIFIER.test(input.id)) throw new SettingsError('Use an agent ID with 1–128 letters, numbers, dots, underscores, or hyphens, starting with a letter or number.');
    if (typeof input.enabled !== 'boolean') throw new SettingsError('Choose whether the agent is enabled.');
    if (input.generate !== undefined && typeof input.generate !== 'boolean') throw new SettingsError('Invalid token generation option.');
    if (input.token !== undefined && typeof input.token !== 'string') throw new SettingsError('Agent token must be text.');
    if (input.generate && input.token) throw new SettingsError('Generate a token or enter one, rather than both.');
    const existing = await db.get(sql`SELECT id, studio, token_sha256 FROM training_agents WHERE studio = ${name} OR id = ${input.id}`);
    if (existing && (existing.id !== input.id || existing.studio !== name)) throw new SettingsError('That agent ID or Studio already has a different registration. Keep the existing ID to update its token.', 409);
    const token = input.generate ? Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, '0')).join('') : input.token;
    if (token && !/^[\x21-\x7e]{1,512}$/.test(token)) throw new SettingsError('Enter an ASCII token without whitespace, up to 512 characters.');
    if (!existing && !token) throw new SettingsError('Enter a token or choose Generate token for a new agent.');
    const digest = token ? await tokenHash(token) : existing.token_sha256;
    let saved;
    try {
      saved = await db.get(sql`INSERT INTO training_agents (id, studio, token_sha256, registered_at, enabled)
        VALUES (${input.id}, ${name}, ${digest}, ${Date.now()}, ${input.enabled ? 1 : 0}) ON CONFLICT(id) DO UPDATE
        SET token_sha256 = excluded.token_sha256, enabled = excluded.enabled
        WHERE training_agents.studio = excluded.studio RETURNING id`);
    } catch { throw new SettingsError('Could not save this agent. Its ID, Studio, or token is already in use, or the database is unavailable.', 409); }
    if (!saved) throw new SettingsError('Agent registration changed. Reload settings before saving.', 409);
    return { body: { id: saved.id, enabled: input.enabled, ...(input.generate ? { token } : {}) } };
  }
  if (route === 'login-tokens' && request.method === 'POST') {
    if (studio.authMode !== 'session') throw new SettingsError('Choose session authentication in Studio settings before adding login tokens.');
    const input = await readJSON(request, 65536);
    const bundle = { ...input, id: studio.sessionId ?? 'default', importId: input?.importId ?? crypto.randomUUID().replaceAll('-', '') };
    try { validateSession(bundle); } catch (error) { throw new SettingsError(error.message); }
    try { return { body: await importSession(db, bundle) }; }
    catch { throw new SettingsError('Login tokens could not be saved. Another operation may be using the login; retry shortly.', 409); }
  }
  throw new SettingsError('Method not allowed', 405);
}
