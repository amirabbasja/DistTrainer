import { readSetup, workerURL } from './setup.mjs';

try {
  const [command = 'info', target] = process.argv.slice(2);
  const { secrets } = await readSetup();
  const methods = { set: 'setWebhook', info: 'getWebhookInfo', delete: 'deleteWebhook' };
  if (!Object.hasOwn(methods, command)) throw new Error('Invalid webhook command');
  const body = command === 'set' ? {
    url: `${workerURL(target)}/telegram`, secret_token: secrets.TELEGRAM_WEBHOOK_SECRET,
    allowed_updates: ['message'], max_connections: 1,
  } : {};
  const response = await fetch(`https://api.telegram.org/bot${secrets.TELEGRAM_BOT_TOKEN}/${methods[command]}`, {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(15000),
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error('Telegram rejected webhook operation');
  if (command === 'info') console.log(JSON.stringify({
    url: result.result.url, pendingUpdates: result.result.pending_update_count,
    lastErrorDate: result.result.last_error_date ?? null,
  }, null, 2));
  else console.log(`Webhook ${command === 'set' ? 'registered' : 'removed'}.`);
} catch {
  console.error('Webhook operation failed. Check the bot token and use: npm run webhook -- set https://WORKER.SUBDOMAIN.workers.dev');
  process.exitCode = 1;
}
