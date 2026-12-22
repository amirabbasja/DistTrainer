import { readFile, writeFile, chmod, mkdtemp, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { IDENTIFIER, tokenHash } from '../src/agent-store.js';
import { root, rootPath } from './setup.mjs';
import { loadConfig } from '../src/config.js';

export async function registerAgent({ id, studio, remote, directory = root, spawn = spawnSync }) {
  if (!IDENTIFIER.test(id ?? '') || !/^[A-Za-z0-9_-]{1,64}$/.test(studio ?? '') || typeof remote !== 'boolean') {
    throw new Error('Usage: npm run agent:register -- AGENT_ID STUDIO_ALIAS --remote (or --local for isolated development)');
  }
  const settings = loadConfig(JSON.parse(await readFile(new URL('config.local.json', directory), 'utf8')));
  if (!Object.hasOwn(settings.studios, studio)) throw new Error('Studio alias must exist in config.local.json.');
  const path = new URL('agents.local.json', directory);
  let manifest = {};
  try { manifest = JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw new Error('Cannot read agents.local.json; check its JSON and permissions.'); }
  if (!manifest || Array.isArray(manifest) || typeof manifest !== 'object') throw new Error('Invalid agents.local.json.');
  const entry = Object.hasOwn(manifest, id) ? manifest[id] : null;
  if (entry && (entry.studio !== studio || !/^[a-f0-9]{64}$/.test(entry.token ?? ''))) throw new Error('Existing local agent registration differs; preserve its ID, studio and token.');
  for (const [otherId, other] of Object.entries(manifest)) {
    if (otherId !== id && other.studio === studio) throw new Error('This Studio already has a local agent registration; use its existing ID.');
  }
  const agent = entry ?? { studio, token: randomBytes(32).toString('hex') };
  Object.defineProperty(manifest, id, { value: agent, enumerable: true, writable: true, configurable: true });
  // Save BEFORE contacting D1: network failures must never lose a token or
  // generate a replacement on retry. Only its SHA-256 digest is uploaded.
  await writeFile(path, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
  await chmod(path, 0o600);
  const digest = await tokenHash(agent.token);
  const directoryPath = await mkdtemp(`${tmpdir()}/disttrainer-agent-register-`);
  try {
    const sqlPath = `${directoryPath}/register.sql`;
    // Identifiers and studio aliases were validated above, digest is hex.
    // Rebinding an existing ID to another Studio fails a NOT NULL constraint.
    const sql = `INSERT INTO training_agents (id, studio, token_sha256, registered_at)
VALUES ('${id}', '${studio}', '${digest}', ${Date.now()})
ON CONFLICT(id) DO UPDATE SET token_sha256 = CASE WHEN training_agents.token_sha256 = excluded.token_sha256 THEN training_agents.token_sha256 ELSE NULL END,
studio = CASE WHEN training_agents.studio = excluded.studio THEN training_agents.studio ELSE NULL END;`;
    await writeFile(sqlPath, sql, { mode: 0o600 });
    const result = spawn(process.execPath, [fileURLToPath(new URL('node_modules/wrangler/bin/wrangler.js', root)),
      'd1', 'execute', 'disttrainer-cloudflare', remote ? '--remote' : '--local', '--file', sqlPath], {
      cwd: directory === root ? rootPath : fileURLToPath(directory), encoding: 'utf8',
      env: { ...process.env, WRANGLER_LOG: 'error', WRANGLER_SEND_METRICS: 'false' },
    });
    if (result.error || result.status !== 0) throw new Error('D1 registration failed. Apply migrations, check Cloudflare access and existing ID/Studio mappings, then rerun the same command. The local token was preserved.');
    return { id, studio, path: fileURLToPath(path) };
  } finally { await rm(directoryPath, { recursive: true, force: true }); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const [id, studio, scope, ...extra] = process.argv.slice(2);
    const remote = scope === '--remote' ? true : scope === '--local' ? false : undefined;
    if (extra.length) throw new Error('Unexpected arguments. Use AGENT_ID STUDIO_ALIAS --remote or --local.');
    const result = await registerAgent({ id, studio, remote });
    console.log(`Registered ${result.id} for ${result.studio}. Read its private token from ${result.path}; do not send it through Telegram.`);
  } catch (error) {
    console.error(error.message?.startsWith('D1 registration failed') || error.message?.startsWith('Usage:') ||
      error.message?.startsWith('Existing local') || error.message?.startsWith('This Studio') || error.message?.startsWith('Studio alias')
      ? error.message : 'Agent registration failed; check local configuration, arguments and file permissions. No credentials were printed.');
    process.exitCode = 1;
  }
}
