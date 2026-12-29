import { sql } from './database.js';

export const ACTIVATION_DURATION = 24 * 60 * 60 * 1000;
export const ACTIVATION_REQUIRED = 'DistTrainer is paused. Click Start in the top bar to enable Studio interactions for 24 hours.';

export class ActivationRequired extends Error {
  constructor(activation) { super(ACTIVATION_REQUIRED); this.activation = activation; }
}

// This deployment-wide lease survives browser sessions and Worker restarts.
// No row means paused, including on existing installations after upgrading.
export async function activationStatus(db, now = Date.now()) {
  const lease = await db.get(sql`SELECT expires_at FROM locks WHERE name = 'app-activation'`);
  const expiresAt = lease?.expires_at ?? null;
  return { active: expiresAt !== null && expiresAt > now, expiresAt, serverNow: now };
}

export async function startActivation(db, now = Date.now()) {
  const expiresAt = now + ACTIVATION_DURATION;
  await db.run(sql`INSERT INTO locks (name, expires_at) VALUES ('app-activation', ${expiresAt})
    ON CONFLICT(name) DO UPDATE SET expires_at = MAX(locks.expires_at, excluded.expires_at)`);
  return activationStatus(db, now);
}

export async function stopActivation(db, now = Date.now()) {
  await db.run(sql`INSERT INTO locks (name, expires_at) VALUES ('app-activation', ${now})
    ON CONFLICT(name) DO UPDATE SET expires_at = excluded.expires_at`);
  return activationStatus(db, now);
}

export function checkActivation(activation, now = Date.now()) {
  if (!activation.active || activation.expiresAt <= now) {
    throw new ActivationRequired({ ...activation, active: false, serverNow: now });
  }
  return activation;
}

export async function requireActivation(db, now = Date.now()) {
  return checkActivation(await activationStatus(db, now), now);
}
