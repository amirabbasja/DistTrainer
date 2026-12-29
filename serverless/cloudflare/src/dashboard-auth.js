import { equalSecret } from './http.js';
import { tokenHash } from './agent-store.js';

const COOKIE = 'disttrainer_session';
const LIFETIME = 12 * 60 * 60;

export function dashboardEnabled(env) { return /^[a-f0-9]{64}$/.test(env.DASHBOARD_SECRET ?? ''); }

async function signingKey(env) {
  const secret = env.DASHBOARD_PASSWORD === undefined ? env.DASHBOARD_SECRET : `${env.DASHBOARD_SECRET}:${env.DASHBOARD_PASSWORD}`;
  return crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

function cookie(request, value, maxAge) {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
}

export async function loginCookie(request, env, secret, now = Date.now()) {
  if (!dashboardEnabled(env) || typeof secret !== 'string') return null;
  if (env.DASHBOARD_PASSWORD !== undefined) {
    if (typeof env.DASHBOARD_PASSWORD !== 'string' || !env.DASHBOARD_PASSWORD || !equalSecret(await tokenHash(secret), await tokenHash(env.DASHBOARD_PASSWORD))) return null;
  } else if (!equalSecret(secret, env.DASHBOARD_SECRET)) return null;
  const payload = `${Math.floor(now / 1000) + LIFETIME}.${crypto.randomUUID()}`;
  const signature = await crypto.subtle.sign('HMAC', await signingKey(env), new TextEncoder().encode(payload));
  const hex = Array.from(new Uint8Array(signature), byte => byte.toString(16).padStart(2, '0')).join('');
  return cookie(request, `${payload}.${hex}`, LIFETIME);
}

export function logoutCookie(request) { return cookie(request, '', 0); }

export async function authenticated(request, env, now = Date.now()) {
  const value = request.headers.get('Cookie')?.split(';').map(part => part.trim()).find(part => part.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  if (!dashboardEnabled(env) || !value || !/^\d{10}\.[a-f0-9-]{36}\.[a-f0-9]{64}$/.test(value)) return false;
  const [expires, nonce, signature] = value.split('.');
  const remaining = Number(expires) - Math.floor(now / 1000);
  if (remaining <= 0 || remaining > LIFETIME) return false;
  const bytes = Uint8Array.from(signature.match(/../g), pair => parseInt(pair, 16));
  return crypto.subtle.verify('HMAC', await signingKey(env), bytes, new TextEncoder().encode(`${expires}.${nonce}`));
}

export function sameOrigin(request) {
  return request.headers.get('Origin') === new URL(request.url).origin && !['cross-site', 'same-site'].includes(request.headers.get('Sec-Fetch-Site'));
}
