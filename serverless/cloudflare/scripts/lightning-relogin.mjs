import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { prepareLoginImport, transferLogin, loginImportError } from './lightning-import.mjs';
import { root, rootPath, SetupError } from './setup.mjs';

function runLogin() {
  return spawnSync(process.execPath, [fileURLToPath(new URL('scripts/lightning-login.mjs', root))], {
    cwd: rootPath, stdio: 'inherit', shell: false,
  });
}

export async function relogin({ args = [], prepare = prepareLoginImport, login = runLogin, transfer = transferLogin, output = console.log } = {}) {
  // Resolve the session and destination before creating a fresh login. An
  // ambiguous session must never overwrite another account's saved login.
  const target = await prepare({ args });
  output(`Renewing Lightning session ${target.sessionId} for ${target.url}. Sign in with the account that owns its Studio.`);
  const result = await login();
  if (result.error || result.status !== 0) throw new SetupError('Lightning login was not completed. No login was imported.');
  await transfer(target);
  output(`Lightning session ${target.sessionId} saved in the bot. You can retry your Studio command.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    await relogin({ args: process.argv.slice(2) });
  } catch (error) {
    console.error(loginImportError(error));
    process.exitCode = 1;
  }
}
