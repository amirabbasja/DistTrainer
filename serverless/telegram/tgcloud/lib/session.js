import { sql } from 'sdk/db';
import { Store } from './store.js';
import { LIGHTNING_ORIGIN, validateSession } from './session-data.js';

export const LOGIN_REQUIRED = 'Lightning login required; run npm run lightning:import with a fresh dedicated login';
export const LOGIN_BUSY = 'Lightning login is busy; try again on a later tick';
export const LOGIN_UNCERTAIN = 'Lightning login refresh could not be saved safely; import a fresh dedicated login';

// Called only by an ephemeral module through the authenticated management API.
// The deployed message handler has no credential-import command or branch.
export async function importSession(db, input, now = Date.now()) {
  const session = validateSession(input, now);
  const store = new Store(db);
  const owner = `import:${now}:${Math.random()}`;
  if (!(await store.acquire(owner, now))) throw new Error(LOGIN_BUSY);
  try {
    const existing = await db.get(sql`SELECT import_id, state FROM lightning_sessions WHERE id = ${session.id}`);
    // A fresh dedicated login can replace an abandoned refresh after the runner
    // lease expires. Its new generation fences any late response from the old
    // request; the same import ID still cannot reinstall its old token pair.
    // Retrying after a lost transfer response must not overwrite rotated tokens.
    if (existing?.import_id === session.importId) {
      return { imported: true, state: existing.state, alreadyImported: true };
    }
    await db.run(sql`INSERT INTO lightning_sessions
      (id, import_id, access_token, refresh_token, access_expires_at, refresh_expires_at, state, generation)
      VALUES (${session.id}, ${session.importId}, ${session.accessToken}, ${session.refreshToken},
        ${session.accessExpiresAt}, ${session.refreshExpiresAt}, 'ready', 0)
      ON CONFLICT(id) DO UPDATE SET import_id=excluded.import_id, access_token=excluded.access_token,
        refresh_token=excluded.refresh_token, access_expires_at=excluded.access_expires_at,
        refresh_expires_at=excluded.refresh_expires_at, state='ready', generation=lightning_sessions.generation + 1`);
    return { imported: true, state: 'ready', alreadyImported: false };
  } finally {
    await store.release(owner);
  }
}

export class SessionAuth {
  constructor(db, fetcher, clock = () => Date.now()) {
    this.db = db;
    this.fetcher = (...args) => fetcher(...args);
    this.clock = clock;
  }

  async token(id, rejected = null) {
    const held = await this.db.get(sql`SELECT * FROM lightning_sessions WHERE id = ${id}`);
    if (!held || held.state === 'needs_login' || held.refresh_expires_at <= this.clock()) throw new Error(LOGIN_REQUIRED);
    if (held.state !== 'ready') throw new Error(LOGIN_UNCERTAIN);
    if (held.access_expires_at > this.clock() + 300000 && held.access_token !== rejected) return held.access_token;

    // Claim before contacting Lightning. A crash or ambiguous network failure
    // leaves the session unusable; we NEVER retry a possibly consumed refresh
    // token. The user must reauthenticate in that case.
    const claimed = await this.db.get(sql`UPDATE lightning_sessions SET state = 'refreshing'
      WHERE id = ${id} AND state = 'ready' AND generation = ${held.generation} RETURNING id`);
    if (!claimed) throw new Error(LOGIN_BUSY);
    try {
      const response = await this.fetcher(`${LIGHTNING_ORIGIN}/oidc/token`, {
        method: 'POST', redirect: 'manual',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `client_id=lightning-cli&grant_type=refresh_token&refresh_token=${encodeURIComponent(held.refresh_token)}`,
      });
      if (!response.ok) throw new Error(LOGIN_REQUIRED);
      const body = await response.json();
      const fresh = validateSession({
        id, importId: held.import_id,
        accessToken: body.access_token, refreshToken: body.refresh_token,
        accessExpiresAt: Math.floor(this.clock() + Number(body.expires_in) * 1000),
        refreshExpiresAt: Date.parse(body.refresh_expires_at),
      }, this.clock());
      const saved = await this.db.get(sql`UPDATE lightning_sessions SET access_token = ${fresh.accessToken},
        refresh_token = ${fresh.refreshToken}, access_expires_at = ${fresh.accessExpiresAt},
        refresh_expires_at = ${fresh.refreshExpiresAt}, state = 'ready', generation = generation + 1
        WHERE id = ${id} AND state = 'refreshing' AND generation = ${held.generation} RETURNING id`);
      if (!saved) throw new Error(LOGIN_UNCERTAIN);
      return fresh.accessToken;
    } catch {
      try {
        await this.db.run(sql`UPDATE lightning_sessions SET state = 'needs_login'
          WHERE id = ${id} AND generation = ${held.generation}`);
      } catch { /* The pre-request 'refreshing' state still blocks token reuse. */ }
      throw new Error(LOGIN_UNCERTAIN);
    }
  }
}
