# DistTrainer on Telegram Serverless

**Availability:** use this implementation when Telegram Serverless is available for your bot. The independent [Cloudflare Workers implementation](../cloudflare/README.md) is an alternative with built-in scheduled recovery.

This bot runs directly on [Telegram Serverless](https://core.telegram.org/bots/serverless), using JavaScript update handlers, the platform's persistent SQLite database, `api` for Telegram replies, and SDK `fetch` for Lightning requests. No Cloudflare account, D1 database, public webhook server, bot API token in the runtime, or Python process is needed.

Training runs inside Lightning Studios. Telegram hosts the control code, not GPU training.

## Execution and recovery

**Telegram's current documentation does not provide a cron or scheduled trigger.** This port does not invent one. Each authorized command immediately advances saved work. `/tick` advances it again. If a Studio is still starting, send `/tick` after a minute to continue. Without another invocation, queued work and recovery settings remain saved but do not execute.

For unattended startup continuation, retries, and recovery, an external scheduler must invoke `npm run tick`. That command uses the documented, authenticated `tgcloud run handlers/message` interface. It executes local source against the live database, so use a trusted machine with reviewed source and the CLI access token. No scheduler is configured automatically. The scheduler machine must remain available; interactive bot commands work on Telegram even while your computer is off.

## Setup

Use Node.js 22.13 or newer for the local checks/tests (Telegram's CLI itself supports Node 18+). Enable **BotFather → your bot → Serverless**. Get the separate **Serverless → CLI Access → Access token**; this is not the ordinary bot API token.

From the repository root:

```bash
cd serverless/telegram
npm ci
cp config.example.json config.local.json
```

Edit `config.local.json` with your numeric `chatId`, explicit `allowedUserIds`, and Lightning resource IDs and credentials. A group ID normally starts with `-100`; group membership alone does not grant control. Keep IDs as strings. Studio aliases are the names used in commands.

The `studios` section uses the format in `studios.example.json`. `machine` defaults to `cpu-4`; `interruptible` defaults to false. `commandToRun` may be omitted or blank/whitespace-only for session-only operation. Start, stop, status, and session-only keepalive work without it; training commands and `keepalive ... train` require a nonempty command. The example uses `"authMode": "session"` and `"sessionId": "default"`: a dedicated browser-approved login is imported after deploying and migrating, as described below. No Lightning API key is needed for this mode. Several Studios in the same account can share that session ID.

If a service-account key is available, use `"authMode": "service-account"` and `"apiKey": "..."` instead. Legacy Basic authentication requires `"authMode": "basic"`, `"userID": "..."`, and `"apiKey": "..."`. There is no silent authentication fallback.

For an existing root `studios.json`, the optional local exporter resolves display names into resource IDs without starting Studios:

```bash
python3 -m venv /tmp/disttrainer-export
/tmp/disttrainer-export/bin/pip install lightning-sdk==2026.11.20
/tmp/disttrainer-export/bin/python scripts/export_studios.py ../../studios.json studios.local.json
```

Copy the resulting mapping into the `studios` field in `config.local.json`. For organization-owned resources, configure resource IDs directly.

Generate and validate the backend configuration:

```bash
npm run configure
npm run check
npm test
```

`configure` generates `tgcloud/lib/settings.js` with private file permissions. Both the local JSON file and generated module are ignored by Git. The module is uploaded as backend code because Telegram does not document a runtime environment-variable or secret-binding API. In session mode it contains resource IDs and authorization settings, not the browser-login tokens; those are imported into the backend database separately. It is not frontend content, but anyone with project/CLI access can inspect it. Do not share module diffs, snapshots, or CLI debug output containing credentials. Updating configuration requires regenerating and deploying the module.

## Deploy

Stop the original polling bot if it uses this bot account. If migrating from the previous Cloudflare deployment, send `/pause_all` to that deployment first and disable/remove its cron trigger. Switching the webhook alone does not stop an old Worker's recovery activity. Existing Cloudflare queue and database contents are not migrated; Telegram starts with a new database and recovery disabled.

```bash
npm run login
npm run deploy
npm run db:migrate
npm run webhook
```

`deploy` regenerates settings and checks imports before uploading modules. Code deployment and schema migration are separate steps. Before migration finishes, avoid sending commands; an initial deployment has no database tables yet. Telegram manages the webhook. If it is out of sync:

```bash
npx tgcloud webhook sync
```

For session mode, complete the Lightning login transfer below before querying Lightning. Test with `/list`, then `/status_all`. To start a Studio once, send `/start_single studio_1`. To submit its training command, send `/train_single studio_1`, followed by `/tick` after a minute if it is still starting. Deployment does not enable recovery on its own.

For CI, set `TGCLOUD_TOKEN` through the CI secret store instead of interactive login. Do not commit or print it.

## Transfer a browser-approved Lightning login

This uses the browser-login implementation inspected in `lightning-sdk==2026.11.20`. Run these commands on your own PC, from `serverless/telegram/`. Finish Telegram setup (`npm run login`, `npm run deploy`, `npm run db:migrate`) first. The migration adds the private `lightning_sessions` table.

Create a local Python environment once:

```bash
python3 -m venv .venv-lightning
.venv-lightning/bin/pip install lightning-sdk==2026.11.20
```

Create a **dedicated bot login**, isolated from your normal SDK login:

```bash
npm run lightning:login
```

This wrapper sets `LIGHTNING_LOGIN_PATH` and `LIGHTNING_CREDENTIAL_PATH` to the Git-ignored `.lightning-bot/` directory, clears inherited API/token overrides for the child process, and runs `lightning login --no-browser --no-keychain` from the local virtual environment. It does not change your shell environment or normal SDK login.

Open the printed URL in your browser and complete Lightning's login. Paste the resulting code **into that CLI terminal**, not a chat. When login succeeds, transfer it:

```bash
npm run lightning:import
```

For a different `sessionId` in your Studio configuration, pass that name, for example `npm run lightning:import -- research`.

The command reads only `.lightning-bot/login.json`. Through the pinned Telegram CLI's authenticated management transport, it runs an ephemeral importer against the live database. Tokens are request-body arguments, never shell arguments, generated source files, or chat messages. The importer is not deployed as a live handler or public endpoint. Debug body logging is disabled and alternate management origins are refused. This uses internal helpers from the pinned `@tgcloud/cli` 0.2.0 package, so recheck this adapter before changing that dependency.

After Telegram confirms storage, the dedicated local login file is deleted without calling Lightning logout. If the transfer response is lost, the file is retained; retry the same command. A repeated transfer of the same login does not overwrite a token pair already rotated in the backend. Do not use or refresh the dedicated file in another SDK process while transferring it. Your usual local SDK login is separate and can keep working.

The bot uses the saved access token and refreshes it on demand, persisting the replacement token pair. Refresh claims are atomic so concurrent invocations do not consume the same rotating refresh token. If refresh is interrupted or its outcome cannot be safely saved, the bot stops using that session and asks for a fresh login. After an interrupted invocation, allow its five-minute runner lease to expire before importing a replacement. Repeat the dedicated login command and `npm run lightning:import` when needed. Do not copy backend tokens back to your local SDK.

Now send `/status_all` to the bot. Your PC can be switched off after transfer; the earlier scheduling limitation still applies to unattended recovery. The transfer/refresh implementation has local tests, including the real CLI transport with a mocked server. It has not been tested against a live user login or Telegram deployment.

## Commands

Slash-prefixed commands, plain text, and `/command@your_bot` work.

| Command | Effect |
| --- | --- |
| `/help`, `/start` | Show formatted Studio controls. |
| `/help training` | Show training commands and advanced options. |
| `/list` | List Studio aliases. |
| `/status STUDIO`, `/status_all` | Show requested Studios, including keepalive, command configuration, startup command activation, and saved notes in italics. Long results are split to fit Telegram's message limit. |
| `/note STUDIO TEXT` | Add or replace the Studio's saved status note (up to 1000 characters; multiple lines supported). |
| `/note_delete STUDIO` | Delete the Studio's saved note. |
| `/startup_cmd_on STUDIO`, `/startup_cmd_on_all` | Enable the configured `commandToRun` once after each bot-managed startup. |
| `/startup_cmd_off STUDIO`, `/startup_cmd_off_all` | Disable automatic command launches while keeping session keepalive unchanged; current work continues. |
| `/start_single STUDIO`, `/start_all` | Request compute startup once. |
| `/restart STUDIO`, `/restart_single STUDIO`, `/restart_all` | Restart running Studios, preserving recovery and startup command settings; stopped Studios stay stopped. |
| `/stop_single STUDIO`, `/stop_all` | Disable recovery, cancel older starts/training, and stop compute. |
| `/keepalive STUDIO`, `/keepalive_all` | Save session recovery; check when invoked. |
| `/keepalive STUDIO train`, `/keepalive_all train` | Also relaunch `commandToRun` when it exits, on subsequent checks. |
| `/pause STUDIO`, `/pause_all`, `/stop_training` | Disable recovery and cancel older queued launches; leave current compute running. |
| `/train_single STUDIO`, `/train_all`, `/train_multiple STUDIO ...` | Start compute if needed, then submit training once. |
| `/tick` | Advance pending commands, due recovery checks, and saved replies. |

Restart stops active compute, waits for shutdown, then starts it again. It cancels older queued launches, keeps saved notes and recovery/startup settings, and runs an enabled startup command after the new session is ready. A stopped Studio is left alone by the restart command. `/stop` or `/pause` cancels a pending restart. Restart follow-ups use the same scheduled ticks as startup.

Startup command activation is saved independently of Studio keepalive and survives `/pause` and `/stop`. It is off by default; `keepalive ... train` also enables it. `/startup_cmd_on` requires a configured command and takes effect on the next bot-managed start; it does not launch a command immediately. `/startup_cmd_off` also turns training recovery into session-only recovery. Explicit `/train_*` commands still run on request. Unlike training recovery, startup-only activation does not relaunch a command after it finishes.

Send `/note studio_acc0 Training the baseline model`, then `/status studio_acc0` or `/status_all` to see the note in italics. Send another `/note studio_acc0 TEXT` to replace it, or `/note_delete studio_acc0` to remove it. Notes are plain text, so characters such as `<`, `&`, and `_` display literally. Notes persist in the database across invocations, `/pause`, and `/stop`, and use the existing schema without a migration. The configured chat and user allowlist also apply to note commands; saving or deleting a note does not contact Lightning.

Training accepts `forever`, `force_new_run`, and `force_config JSON`:

```text
/train_single studio_1 forever
/train_all force_new_run
/train_single studio_1 force_config {"learning_rate": 0.001, "label": "my run"}
```

`forever` saves training recovery; it still needs subsequent invocations. Successful command completion also permits a later relaunch. Use session-only recovery if training should end after success. Your script must understand `--forcenewrun` and `--forceconfig --config` when those options are used.

Grid search, training-image uploads, and result downloads remain available only in the original root Node/Python implementation. They were not implemented by the earlier Cloudflare version and are not added by this port.

## Optional unattended ticks

On a trusted scheduler with this project, dependencies, `config.local.json`, and CLI authentication available:

```bash
cd /absolute/path/to/DistTrainer/serverless/telegram
npm run tick
```

Schedule this command once per minute using that machine's scheduler if unattended operation is required. It runs once and exits; it does not install a timer or stay alive. The payload is `/tick`, so it cannot enqueue a new training job by accident. `tgcloud run` executes local files, not necessarily the last deployed revision: keep the scheduler checkout in sync with your reviewed deployment.

## Reliability and limits

Up to ten Studios are accepted to bound work. Each invocation processes at most ten queued jobs, one due recovery check, and ten notifications, without sleeps or polling loops. Pending startups are deferred for one minute; healthy recovery checks are due after five minutes. These are eligibility times, not automatic wakeups. One-off operations time out after 30 minutes and provider errors retry with backoff; a later invocation is required for each retry.

Update IDs deduplicate queued commands for seven days. A persistent five-minute lease serializes runners; a crashed runner's lease eventually expires. Stop/pause jobs take priority over older waiting launches. Completion and its saved reply are written atomically in one SQL statement. Delivery failures retry without re-executing the operation; a crash immediately after a successful send can still duplicate a reply.

Training uses Lightning's detached execute API, remote file receipts, and `flock` to avoid overlapping Worker/bot-managed commands. The shell wrapper and Python workload execute on the Studio, never in Telegram's JavaScript runtime. Logs append to `/teamspace/studios/this_studio/.disttrainer/STUDIO_ID/training.log`. Manually started training is not detected by this lock, and checkpoint recovery is your script's responsibility.

If the bot reports **Studio is running, but startup command submission failed** with `Lightning /execute: HTTP 403`, compute has started, but Lightning denied the command request. Check the configured session's account and its command execution access to that Studio. A successful start/status request does not establish command execution access; token renewal does not grant missing permissions. If the wrong account was imported, repeat the dedicated login/import flow with the correct account and configured session ID. After access is restored, resend `/start_single STUDIO` and use `/tick` to advance waiting work. The bot retains the pending startup command's receipt so it can retry without restarting compute; `/status STUDIO` includes the command error until a start or command submission succeeds.

The Lightning HTTP adapter preserves the contracts used by lightning-sdk 2026.11.20. Changes to those underlying APIs may require adapter updates. Lightning compute follows your Lightning plan. Telegram Serverless quotas/pricing and live credentials have not been validated by the local test suite.

## Development

Deployed modules live only in `tgcloud/`: `schema.js`, `handlers/message.js`, and `lib/*.js`. Runtime imports are limited to Telegram's SDK and relative project `.js` modules. Local setup scripts and tests may use Node; deployed code does not.

`npm test` builds a restricted V8 context, links the actual handler to a small SDK test adapter, derives real SQLite tables from the production schema declarations, and exercises production SQL and workflow behavior. Provider responses are mocked; the remote shell lock/receipt test runs locally in temporary files. Session tests cover credential handoff, token rotation, concurrent refresh, HTTP 401 retry, lost responses, and database failures after rotation. This verifies local compatibility, not execution on Telegram's actual platform.

`npm run check` checks syntax, module layout, and import boundaries after configuration. `npm run status` uses the real pinned CLI to inspect local deployment state. Once configured and authenticated, `npm run tick` is a real platform smoke test: it can call Lightning and send Telegram messages.
