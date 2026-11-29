import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { configure } from './configure.mjs';
import { loadConfig } from '../tgcloud/lib/config.js';

try {
  await configure();
  const { default: settings } = await import('../tgcloud/lib/settings.js');
  const config = loadConfig(settings);
  const payload = { text: '/tick', chat: { id: config.chatId }, from: { id: config.allowedUsers[0] } };
  // The documented CLI runs local modules against the live database.
  const result = spawnSync(process.platform === 'win32' ? 'tgcloud.cmd' : 'tgcloud',
    ['run', 'handlers/message', JSON.stringify(payload), '--ctx', JSON.stringify({ quiet: true })], {
      cwd: fileURLToPath(new URL('../', import.meta.url)), stdio: 'inherit', shell: false,
    });
  process.exitCode = result.status ?? 1;
  if (result.error) console.error('Unable to run tgcloud. Install dependencies and authenticate first.');
} catch {
  console.error('Tick failed. Check local configuration and CLI authentication.');
  process.exitCode = 1;
}
