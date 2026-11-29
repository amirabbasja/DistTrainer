import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdir } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const directory = new URL('.lightning-bot/', root);
await mkdir(directory, { recursive: true, mode: 0o700 });
const environment = { ...process.env };
// Do not let an existing account key/token shadow or interfere with this login.
for (const key of ['LIGHTNING_API_KEY', 'LIGHTNING_AUTH_TOKEN', 'LIGHTNING_AUTH_TOKEN_FILE']) delete environment[key];
environment.LIGHTNING_CLOUD_URL = 'https://platform.lightning.ai';
environment.LIGHTNING_LOGIN_PATH = fileURLToPath(new URL('login.json', directory));
environment.LIGHTNING_CREDENTIAL_PATH = fileURLToPath(new URL('credentials.json', directory));
const executable = new URL(process.platform === 'win32' ? '.venv-lightning/Scripts/lightning.exe' : '.venv-lightning/bin/lightning', root);
const result = spawnSync(fileURLToPath(executable), ['login', '--no-browser', '--no-keychain'], {
  cwd: fileURLToPath(root), env: environment, stdio: 'inherit', shell: false,
});
if (result.error) console.error('Create .venv-lightning and install lightning-sdk==2026.11.20 first; see the setup guide.');
process.exitCode = result.status ?? 1;
