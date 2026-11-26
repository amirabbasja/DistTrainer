// Supply secrets through environment variables or `node --env-file=.dev.vars ...`.
const [command = "set", url] = process.argv.slice(2);
const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token) throw new Error("Set TELEGRAM_BOT_TOKEN in the environment");
let method;
let body;
if (command === "set") {
  if (!url?.startsWith("https://") || !process.env.TELEGRAM_WEBHOOK_SECRET) {
    throw new Error("Usage: node scripts/webhook.mjs set https://YOUR_WORKER.workers.dev/telegram (set TELEGRAM_WEBHOOK_SECRET too)");
  }
  method = "setWebhook";
  body = { url, secret_token: process.env.TELEGRAM_WEBHOOK_SECRET, allowed_updates: ["message"], max_connections: 1 };
} else if (command === "info") {
  method = "getWebhookInfo";
  body = {};
} else if (command === "delete") {
  method = "deleteWebhook";
  body = {};
} else throw new Error("Expected set, info or delete");
try {
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(20000)
  });
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error("Telegram rejected the request; check the token, secret and HTTPS URL");
  console.log(command === "info" ? JSON.stringify(result.result, null, 2) : `Webhook ${command === "set" ? "registered" : "deleted"}.`);
} catch {
  console.error("Webhook request failed. Check Telegram connectivity, token, secret and HTTPS URL.");
  process.exitCode = 1;
}
