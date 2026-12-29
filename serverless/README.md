# Serverless deployment targets

DistTrainer has two independent serverless implementations. Both receive commands through Telegram and control Lightning Studios; the hosting platform runs the control code, while training stays inside the Studio.

| Target | Directory | Scheduled recovery | Setup guide |
| --- | --- | --- | --- |
| Cloudflare Workers + D1 | `cloudflare/` | Built-in minute cron | [Cloudflare instructions](cloudflare/README.md) |
| Telegram Serverless | `telegram/` | Manual `/tick` or external CLI scheduler | [Telegram instructions](telegram/README.md) |

Use Cloudflare while Telegram Serverless is unavailable. The Telegram implementation is retained for deployment when the feature is available to your bot. Neither provider is deployed automatically by changing this repository.

## Common requirements

Use Node.js 22.13+ for setup and tests, Python for the initial Lightning SDK browser login, and a Telegram bot from BotFather. Configure the Telegram chat ID and an explicit user allowlist, plus Lightning teamspace/Studio **resource IDs**, a machine slug, and an optional training command. Session authentication needs no Lightning API key. `commandToRun` may be omitted or blank for starting/stopping, status checks, and session-only keepalive. A command is required only for training and training recovery.

Each target has its own `config.example.json`, package/lockfile, login helpers, backend, and tests. Start inside the chosen directory and follow its README in order. The full repository README also includes setup summaries for both targets.

Cloudflare runs commands, files, and configured workload launches through installed Studio agents. Add the agent launcher to Lightning’s `~/.lightning_studio/on_start.sh` in every Studio. Follow the [complete agent installation and boot-hook instructions](cloudflare/README.md#install-a-command-agent-in-every-studio). The older Telegram Serverless target is retained as a legacy implementation and has not been migrated to this command-agent route.

## Cloudflare sequence

```bash
cd serverless/cloudflare
npm ci
cp config.example.json config.local.json
# Edit config.local.json.
npm run configure
# Add TELEGRAM_BOT_TOKEN to the newly created secrets.local.json.
npm run configure
npm run login
npm run db:create
# Set the returned database_id in wrangler.jsonc.
npm run db:migrate
npm run deploy
npm run secrets
```

Then create `.venv-lightning`, install `lightning-sdk==2026.11.20`, run `npm run lightning:login`, complete browser approval, and run `npm run lightning:import -- https://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev`. Register that same Worker with `npm run webhook -- set https://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev`. Verify with `/list` and `/status_all`. See the provider guide for complete commands and debugging.

### Cloudflare command delays

Help and Studio listings respond immediately. Studio-control commands are saved and acknowledged, then trigger immediate background processing. Each invocation attempts one queued job; an active runner, backlog, or multi-Studio request can still add delay. Minute cron handles remaining work, startup follow-ups, retries, and recovery with your PC switched off. Lightning startup time still applies. The queued acknowledgment does not mean the operation has finished. See [Cloudflare response times](cloudflare/README.md#response-time-and-scheduled-processing).

## Telegram sequence

Enable Serverless in BotFather and obtain its separate CLI access token first.

```bash
cd serverless/telegram
npm ci
cp config.example.json config.local.json
# Edit config.local.json.
npm run configure
npm run login
npm run deploy
npm run db:migrate
npm run webhook
```

Then create `.venv-lightning`, install `lightning-sdk==2026.11.20`, run `npm run lightning:login`, complete browser approval, and run `npm run lightning:import`. Verify with `/list` and `/status_all`. Waiting work needs later invocations; use `/tick` or schedule `npm run tick` externally. The provider guide includes the exact commands.

## Bot help

Send `/help` for formatted sections covering status, start/stop, and session recovery. Send `/help training` for training commands and options. Studio names and error messages remain plain text.

## Independent credentials and switching

Create a separate dedicated Lightning login **in each target's directory**. Do not copy a live refresh-token pair between providers. The wrappers use separate `.lightning-bot/` directories, and confirmed transfers remove the local login file. Credentials never go through a Telegram chat.

A Telegram bot can deliver updates to one webhook receiver at a time. To switch, send `/pause_all` to the old deployment, wait for confirmation, and disable its scheduler/cron. Then register the new receiver. Databases, pending jobs, and logins are not shared or migrated. To operate both backends simultaneously, use separate Telegram bots and dedicated Lightning login sessions.

## Checks

Run `npm test` and `npm run check` in each target. Telegram needs generated local settings for its module check; Cloudflare's check uses Wrangler's dry-run build; `npm run test:runtime` additionally exercises the compiled Worker and local D1 with outbound requests blocked. Tests use real SQLite and mocked provider responses, including login rotation and recovery behavior. They do not prove live authentication, service availability, free-plan CPU usage, or deployment success.
