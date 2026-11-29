import { writeFile, chmod } from 'node:fs/promises';
import { root, ensureSecrets, readSetup, SetupError } from './setup.mjs';

try {
  const created = await ensureSecrets();
  if (!created) {
    const { values } = await readSetup();
    // JSON escapes apostrophes so a command containing ' cannot break dotenv's
    // single-quoted value. JSON.parse restores the original command at runtime.
    const contents = Object.entries(values).map(([key, value]) => `${key}='${value.replaceAll("'", '\\u0027')}'`).join('\n') + '\n';
    const path = new URL('.dev.vars', root);
    await writeFile(path, contents, { mode: 0o600 });
    await chmod(path, 0o600);
    console.log('Validated setup and wrote private .dev.vars for local development.');
  }
} catch (error) {
  console.error(error instanceof SetupError ? error.message : 'Setup incomplete. Check config.local.json and secrets.local.json locally.');
  process.exitCode = 1;
}
