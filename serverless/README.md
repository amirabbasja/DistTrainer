# DistTrainer on Cloudflare Workers Free

Run the Telegram bot without a VPS or an always-on computer. This version uses a Worker, one D1 SQLite database, and one cron trigger, all available on Cloudflare's free plan. No AWS account, paid Worker plan, custom domain, external scheduler, or Python runtime is required for hosting.

```text
Telegram → HTTPS webhook → D1 command queue
                                ↓
                         minute cron trigger
                                ↓
                     Lightning HTTP API → Studio
                                ↓
                         Telegram replies
```

Recovery is opt-in. Deploying the Worker does not start any Studios. The original Node/Python implementation in the repository root is independent of this version.

## Deploy

You need a free [Cloudflare account](https://dash.cloudflare.com/sign-up), a Telegram bot token from [BotFather](https://t.me/BotFather), and Lightning credentials. Install Node.js 22.13 or newer on your computer for setup; the computer can be turned off after deployment.

### 1. Install and create the database

From the repository root:

```bash
cd serverless
npm ci
npx wrangler login
npx wrangler d1 create disttrainer
```

Copy the returned `database_id` into `wrangler.jsonc`, replacing the all-zero placeholder. Keep the binding name `DB` and database name `disttrainer`. If the Worker name is already used in your account, change `name` as well.

Apply the schema:

```bash
npm run db:remote
```

### 2. Configure the Studios

```bash
cp studios.example.json studios.local.json
```

Edit `studios.local.json`:

```json
{
  "studio_1": {
    "apiKey": "YOUR_LIGHTNING_SERVICE_ACCOUNT_KEY",
    "teamspaceId": "YOUR_TEAMSPACE_ID",
    "studioId": "YOUR_STUDIO_ID",
    "machine": "cpu-4",
    "commandToRun": "python /teamspace/studios/this_studio/run.py"
  }
}
```

Aliases such as `studio_1` are the names used in Telegram. `teamspaceId` and `studioId` are resource IDs, not display names. `commandToRun` is optional for session recovery, and can be any shell command for your own workload; training commands require it. `machine` defaults to `cpu-4`; set the actual Lightning machine slug if you need another machine. Optional `interruptible` is a boolean and defaults to `false`. A running Studio's machine is left as it is; a restarted Studio uses the configured machine.

If you already have the original `../studios.json`, resolve the names to IDs once on your computer:

```bash
python3 -m venv /tmp/disttrainer-export
/tmp/disttrainer-export/bin/pip install lightning-sdk==2026.11.20
/tmp/disttrainer-export/bin/python scripts/export_studios.py ../studios.json studios.local.json
```

Use this export instead of copying the example; the exporter refuses to overwrite an existing file. It reads the existing `apiKey`, `userID`, `user`, `teamspaceName`, `studioName`, and optional `commandToRun`/`machine`/`interruptible`. It looks up Studios without creating or starting them. For organization-owned teamspaces, supply the resource IDs directly. The generated file contains credentials and is ignored by Git.

The default authentication exchanges a Lightning service-account API key for a short-lived access token, as in the current Lightning SDK. If your account still requires legacy Basic authentication, set `"authMode": "basic"` and `"userID": "YOUR_USER_ID"` for that Studio. There is no automatic fallback after a refused key.

### 3. Add secrets

Store the Studios configuration as a Worker secret:

```bash
npx wrangler secret put STUDIOS_JSON < studios.local.json
```

Add these secrets interactively (paste the value at each prompt):

```bash
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
npx wrangler secret put CHAT_ID
npx wrangler secret put TELEGRAM_ALLOWED_USER_IDS
```

- `TELEGRAM_BOT_TOKEN`: your BotFather token.
- `TELEGRAM_WEBHOOK_SECRET`: generate a random value with `openssl rand -hex 32`. Save it for webhook registration. Use 16–256 letters, numbers, underscores or hyphens.
- `CHAT_ID`: numeric ID of your private chat or group. A group ID usually starts with `-100`.
- `TELEGRAM_ALLOWED_USER_IDS`: comma-separated numeric IDs of the people allowed to control the bot. This is required even in a group, so group membership alone does not grant control. In a private conversation, your user ID and chat ID are normally the same.

To find IDs without a third-party bot, send your bot a private message and inspect Telegram's `getUpdates` response locally before setting the webhook. The response includes `message.chat.id` and `message.from.id`. Never share the bot-token URL.

Wrangler may offer to create the Worker when adding the first secret; accept that prompt. Keep all five values out of `wrangler.jsonc` and Git. `STUDIOS_JSON`, like each Worker secret, must fit Cloudflare's 5 KB value limit; this version allows at most ten Studios per Worker.

### 4. Deploy and register Telegram

Stop the original polling bot if it uses the same Telegram token. Telegram webhooks and polling cannot receive updates simultaneously.

```bash
npm run deploy
```

Wrangler prints a URL such as `https://disttrainer-bot.YOUR_SUBDOMAIN.workers.dev`. Register its `/telegram` path. The following commands read secrets without echoing them:

```bash
read -rsp 'Telegram bot token: ' TELEGRAM_BOT_TOKEN
export TELEGRAM_BOT_TOKEN
read -rsp 'Webhook secret: ' TELEGRAM_WEBHOOK_SECRET
export TELEGRAM_WEBHOOK_SECRET
npm run webhook -- set https://disttrainer-bot.YOUR_SUBDOMAIN.workers.dev/telegram
npm run webhook -- info
```

Use the same token and secret you stored in Cloudflare. `info` should show the configured URL and no delivery errors. Visit `/health` to check that the Worker responds; it does not test credentials or the database. Cron configuration can take up to 15 minutes to propagate on Cloudflare.

Open the bot in Telegram and send:

```text
/list
/status_all
/keepalive_all
```

The last command enables automatic session recovery. To keep a Studio's configured command running too, use `/keepalive studio_1 train`. Once deployed and registered, your local setup process is no longer needed.

## Commands

Both slash commands and plain text work. `/start` and `/help` show help. Group-style commands such as `/status@your_bot studio_1` also work.

| Command | Effect |
| --- | --- |
| `list` | List configured Studio aliases. |
| `status STUDIO`, `status_all` | Query Lightning and show the saved recovery mode. |
| `start_single STUDIO`, `start_all` | Start compute once. Does not enable automatic recovery. |
| `stop_single STUDIO`, `stop_all` | Disable recovery, cancel older pending starts/training, and request a stop. |
| `keepalive STUDIO`, `keepalive_all` | Automatically restart stopped sessions. |
| `keepalive STUDIO train`, `keepalive_all train` | Restart stopped sessions and keep `commandToRun` running. |
| `pause STUDIO`, `pause_all`, `stop_training` | Disable recovery and cancel older pending starts/training. Running compute and commands continue. |
| `train_single STUDIO`, `train_all` | Start compute if needed, then submit `commandToRun` once. |
| `train_multiple STUDIO ...` | Submit training for the named Studios once. |

`start single STUDIO`, `stop single STUDIO`, and `status_single STUDIO` are accepted too.

Training commands accept `forever`, `force_new_run`, and `force_config JSON`:

```text
/train_single studio_1 forever
/train_all force_new_run
/train_single studio_1 force_config {"learning_rate": 0.001, "label": "my run"}
```

`forever` enables persistent training recovery. `force_new_run` adds `--forcenewrun`; `force_config` adds `--forceconfig --config` with shell-quoted JSON. Your script must understand those flags. Options saved with `forever` are reused on subsequent launches until recovery is changed or paused. Once a command finishes, training recovery will launch it again on a later check; use session-only recovery if successful completion should end training. Commands use a file lock to avoid overlapping copies launched by this Worker. The lock does not detect a training process you started manually.

Grid search, training-image uploads and result downloads remain in the original implementation. They are not part of this serverless version; unsupported commands return help/error instead of silently pretending to run.

## How recovery works

- Telegram requests validate a webhook secret, chat ID and user allowlist. Supported commands are inserted into D1 before the webhook acknowledges them. Telegram update IDs deduplicate command retries for seven days.
- Every minute, the cron processes at most one queued command, one due recovery check, and one outgoing notification. Startup continues across ticks; there are no hours-long sleeps or polling processes. Healthy Studios are due for another check after five minutes; a larger fleet or command queue can increase the delay. All-commands fan out into separate jobs, so ten Studios can take ten ticks to begin processing.
- Pending or stopping compute is checked again later. A failed, deleted, or unrecognized Studio is reported instead of repeatedly issuing start requests. Pending one-off startups time out after 30 minutes. Provider failures retry with backoff; one-off commands fail after three errors, while enabled recovery keeps retrying.
- A D1 lease prevents overlapping cron runs from doing the same work. A crashed run's lease expires after five minutes. Stop and pause jobs have priority and cancel older queued starts/training for that Studio.
- Training is submitted through Lightning's detached-command API. It continues inside the Studio after the Worker exits. Launch receipts suppress a repeated submission of the same job, and a Linux `flock` lock prevents concurrent Worker-managed commands. Logs are appended to `/teamspace/studios/this_studio/.disttrainer/STUDIO_ID/training.log`. Training recovery checks process liveness through this lock; it does not inspect model progress, resume checkpoints itself, or guarantee uninterrupted availability.
- Results are reported through a durable outbox. If Telegram is temporarily unavailable, notifications retry without rerunning the completed operation. A delivery that succeeds just before a crash can be repeated.

The Lightning adapter in `src/lightning.js` follows the HTTP contracts in **lightning-sdk 2026.11.20**: `/oidc/token` and the project/cloudspace `codestatus`, `start`, `stop`, and `execute` endpoints. These are the SDK's underlying APIs and may change; this small adapter is the place to update them. Credentials are sent only to the fixed Lightning origin. Changing the provider would require another adapter; `commandToRun` already supports workloads beyond ML training.

## Free plan limits

As of November 26, 2026, [Workers Free](https://developers.cloudflare.com/workers/platform/limits/) includes 100,000 requests/day, 10 ms CPU time per invocation, and 50 subrequests per invocation. Network wait time does not count as CPU time. [D1 Free](https://developers.cloudflare.com/d1/platform/pricing/) includes 5 million rows read/day, 100,000 rows written/day, and 5 GB total storage across the account. This Worker bounds each tick's work to stay within the per-invocation request budget. A small personal bot should fit these allowances; monitor actual CPU and database usage in Cloudflare, especially if your account runs other Workers. No paid plan is needed in this configuration. If you reach a free quota, service pauses/fails until the quota resets.

Lightning compute still follows your Lightning plan, available credits, machine capacity and session limits. Recovery requests another session after a stop; it does not remove those limits or make paid compute free.

## Local development and checks

```bash
cp .dev.vars.example .dev.vars
# Replace the example values in .dev.vars; it is ignored by Git.
npm run db:local
npm test
npm run check
npm run dev
```

`npm test` uses Node's SQLite implementation to exercise the real SQL, mock provider responses for workflow tests, and run the generated shell wrapper locally to test locking and duplicate receipts. It does not call Telegram or Lightning. `npm run check` builds the actual Worker bundle without deploying it.

Wrangler's local cron endpoint is `http://localhost:8787/__scheduled`; it can make real provider calls using your `.dev.vars` values. For an HTTP webhook test, POST a Telegram-shaped update to `/telegram` with `X-Telegram-Bot-Api-Secret-Token` set. Use `/health` for a read-only reachability test.

To troubleshoot a deployment:

```bash
npx wrangler tail
npm run webhook -- info
```

If commands queue without progressing, check the cron trigger, remote D1 migration, secrets, and Cloudflare usage limits. `401`/`403` from Lightning indicates an authentication or permission problem; `404` usually indicates incorrect resource IDs. API error bodies and secret values are not logged by the Worker.

To return to polling, first disable recovery with `/pause_all`, then run `npm run webhook -- delete` and stop/remove the Worker cron trigger before starting the original bot. Deleting the webhook alone does not stop scheduled recovery.
