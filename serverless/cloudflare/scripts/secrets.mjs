import { spawnSync } from 'node:child_process';
import { root, rootPath, readSetup, SetupError } from './setup.mjs';
import { fileURLToPath } from 'node:url';

export async function uploadSecrets({ setup = readSetup, spawn = spawnSync } = {}) {
  const { values } = await setup();
  // JSON arrives on stdin, never in argv. Suppress CLI output because debug
  // output or provider errors could include a submitted value.
  const result = spawn(process.execPath, [fileURLToPath(new URL('node_modules/wrangler/bin/wrangler.js', root)), 'secret', 'bulk'], {
    cwd: rootPath, input: JSON.stringify(values), encoding: 'utf8',
    env: { ...process.env, WRANGLER_LOG: 'error', WRANGLER_SEND_METRICS: 'false' },
  });
  if (result.error || result.status !== 0) {
    const output = String(result.stderr ?? '') + String(result.stdout ?? '');
    if (/10034|verify your email/i.test(output)) throw new SetupError('Cloudflare requires email verification. Verify the account email, then retry npm run secrets.');
    if (/authentication error|not logged in|10000|10001/i.test(output)) throw new SetupError('Cloudflare authentication failed. Run npm run login, then retry npm run secrets.');
    throw new SetupError('Wrangler could not upload secrets. Check Cloudflare login, network access, and the Worker deployment.');
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    await uploadSecrets();
    console.log('Uploaded bot configuration and secrets to Cloudflare.');
  } catch (error) {
    console.error(error instanceof SetupError ? error.message : 'Secret upload failed. Check local setup and Cloudflare access. No values were printed.');
    process.exitCode = 1;
  }
}
