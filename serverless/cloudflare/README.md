# DistTrainer on Cloudflare Workers + D1

This implementation receives Telegram webhooks in a Cloudflare Worker, saves queued commands and Lightning login state in D1, and triggers immediate background processing for new commands. A minute cron handles follow-ups and recovery. Your PC can be switched off after setup. Training runs inside Lightning Studios.

The independent [Telegram Serverless implementation](../telegram/README.md) remains available. Use a separate Telegram bot and separate Lightning login if you want both deployments active simultaneously.

## Training through studio agents

Use the [studio-agent integration guide](STUDIO_AGENTS.md) to control training when
Lightning's command API is unavailable. The same Worker exposes bearer-authenticated
HTTPS polling/result endpoints and persists agent registrations, per-user target
selection, immutable command queues, and results in D1. Keep one central bot and
run one outbound-polling agent per Studio. New `/agents`, `/agent ID`, and
`/training_*` commands use this route; existing Studio power controls remain available.
This feature requires applying the additive `0002_training_agents.sql` migration
before deployment. The guide includes registration, exact agent startup, multi-Studio
configuration, outage behavior, and isolated tests.

## Web dashboard

The same Worker serves a responsive dashboard at `/` and `/dashboard`, alongside the existing Telegram webhook. It uses the configured Studios, D1 command queue, scheduler, and dedicated Lightning logins. No additional frontend build, hosting service, database migration, or always-on local process is needed.

For an existing deployment:

```bash
cd serverless/cloudflare
npm run configure
npm run secrets
npm run deploy
```

`configure` generates a separate random `DASHBOARD_SECRET` in Git-ignored `secrets.local.json`, preserving existing secrets. Open `https://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev/dashboard` and enter that value as the dashboard access key. Do not use the Telegram token or Lightning import secret. For local development, run `npm run db:local` and `npm run dev` after configuring; use the local URL Wrangler prints.

The key grants control of every configured Studio. Login exchanges it for a signed, HttpOnly, SameSite=Strict cookie valid for 12 hours (Secure over HTTPS); the key is not stored in browser storage. Signing out clears the browser cookie. To invalidate all existing sessions, replace `DASHBOARD_SECRET` with a fresh 64-character lowercase hex value and rerun `configure` and `secrets`. When that binding is absent, dashboard APIs stay disabled. Cloudflare’s existing protections apply; the application does not implement per-user accounts or a login rate limiter.

Select a server in the sidebar, then use:

- **Overview:** start, stop, restart, launch the configured training command, enable/disable keepalive or startup execution, and save/delete a server note. Selecting a server or clicking Refresh status contacts Lightning; the server list otherwise shows the last observed status. Activity shows the most recent 20 jobs for that server. Controls use the durable queue, with immediate processing and cron follow-up. Dashboard jobs appear in the web activity instead of sending Telegram replies.
- **Files & config:** browse folders, including hidden files, and open `.config`, JSON, YAML, Python, or other UTF-8 text files up to 256 KiB. Edit and save, use Ctrl/Cmd+S, reload, or download the editor contents. Saves compare the opened SHA-256 revision with the current server file, reject conflicting edits with HTTP 409, preserve file mode, and atomically replace the file. Changed files are backed up under `<fileRoot>/.disttrainer/backups/`; backups have private permissions and are retained until you remove them. This is a text editor, without binary file transfer, uploads, rename, or deletion controls.
- **Commands:** submit a shell command or multiline script for only the selected server. Commands run in `/teamspace/studios/this_studio`, survive closing the browser, and start stopped compute through the existing queue. The output panel polls the combined stdout/stderr log and shows the exit code when the shell finishes. Recent commands can be reopened. The panel displays the latest 64 KiB; the full log remains on the Studio. Abruptly stopped compute may leave no final exit-code marker.

File browsing, editing, and log reads require running compute with a restored filesystem and `python3` on the Studio. They never start stopped compute implicitly: use **Start server**, wait for readiness, and retry. File operations share the scheduler’s lease so rotating Lightning logins cannot refresh concurrently; a busy worker returns a retryable HTTP 409. Long-running commands use detached execution instead of holding a web request open.

Each Studio may specify an optional absolute `fileRoot` in `config.local.json`; it defaults to `/teamspace/studios/this_studio`. File operations resolve paths on the server and reject traversal or symlinks outside that root. Listings show at most 500 entries. This boundary applies to the file browser; an authenticated user’s arbitrary shell commands retain the Studio user’s normal filesystem access.

`npm test` exercises authenticated APIs with mocked Lightning responses and executes the real file/backup/conflict/log scripts against temporary local files. `npm run test:runtime` checks the compiled dashboard, signed cookies, and D1 queue with outbound requests blocked. These checks do not verify live Lightning permissions or latency.

## 1. Install and configure

You need Node.js 22.13+, Python with venv/pip, a Cloudflare account, a Telegram bot token from BotFather, and access to your Lightning account. This configuration targets the Cloudflare Free plan; no custom domain, external scheduler, or Python server is required.

From the repository root:

```bash
cd serverless/cloudflare
npm ci
cp config.example.json config.local.json
```

Edit `config.local.json`:

- `chatId`: numeric Telegram chat ID as a string. Group IDs typically begin with `-100`.
- `allowedUserIds`: numeric user IDs allowed to control compute, even inside a group.
- Studio aliases: names used by bot commands, such as `studio_1`.
- `teamspaceId`, `studioId`: Lightning resource IDs, not display names.
- `machine`: your Lightning machine slug; defaults to `cpu-4`. Optional `interruptible` defaults to false.
- `commandToRun`: optional shell command. Omit it or leave it blank/whitespace-only to manage the Studio session without launching a workload. Training commands and `keepalive ... train` require a nonempty command.
- Keep `authMode: "session"` and `sessionId: "default"` for browser-approved login without an API key. Several Studios in one account may share that session. Separate accounts need separate session IDs and logins.

For accounts with keys, the adapter also supports `authMode: "service-account"` plus `apiKey`, or legacy `authMode: "basic"` plus `apiKey` and `userID`. There is no silent fallback between authentication methods.

Generate private setup secrets:

```bash
npm run configure
```

The first run creates `secrets.local.json` with random `TELEGRAM_WEBHOOK_SECRET` and `LIGHTNING_IMPORT_SECRET` values. Add your ordinary BotFather token as `TELEGRAM_BOT_TOKEN` in that file. Preserve the generated random secrets, then run:

```bash
npm run configure
```

The second run validates both files and writes a private `.dev.vars` for local development. Both local JSON files, `.dev.vars`, SDK logins, and local virtual environments are ignored by Git. Every uploaded Worker secret must fit 5 KB; use shorter commands/fewer Studios if `BOT_CONFIG` exceeds that limit. This version caps the fleet at ten Studios.

For a Studio with no workload command, use `/start_single studio_1` to start it once or `/keepalive studio_1` to start it and enable automatic session recovery. Both work with a missing or blank `commandToRun`; neither submits a training command. The setup helper removes blank commands from the uploaded configuration while preserving your local file.

## 2. Create the database and deploy

```bash
npm run login
npm run db:create
```

Wrangler opens Cloudflare's authorization flow. Copy the returned `database_id` into `wrangler.jsonc`, replacing the all-zero placeholder. Keep the D1 binding `DB` and database name `disttrainer-cloudflare`. You may choose a different Worker name in that file if necessary.

Create tables, deploy code, and upload secrets:

```bash
npm run db:migrate
npm run deploy
npm run secrets
```

Save the printed URL, such as `https://disttrainer-cloudflare.YOUR-SUBDOMAIN.workers.dev`. `npm run secrets` sends `BOT_CONFIG`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, and `LIGHTNING_IMPORT_SECRET` to Wrangler on stdin; values are not command-line arguments or printed output. Re-run it after changing local configuration/secrets. Local edits alone do not change the deployed Worker.

Deploying may briefly produce configuration errors until the secrets upload finishes; it does not start compute. The new database has recovery disabled. `/health` checks only HTTP reachability, not provider credentials or database health.

## 3. Log into Lightning and transfer the dedicated login

Create the local SDK environment once (Linux/macOS commands):

```bash
python3 -m venv .venv-lightning
.venv-lightning/bin/pip install lightning-sdk==2026.11.20
npm run lightning:login
```

Open the printed URL, sign in to Lightning, and paste the returned code **into that CLI terminal**. The wrapper uses `.lightning-bot/login.json` and `.lightning-bot/credentials.json`, isolated from your normal SDK login. It clears inherited API/token overrides in the child process and requests file storage with `--no-browser --no-keychain`.

Transfer the login using your actual Worker URL:

```bash
npm run lightning:import -- https://disttrainer-cloudflare.YOUR-SUBDOMAIN.workers.dev
```

For another configured session, append its name:

```bash
npm run lightning:import -- https://disttrainer-cloudflare.YOUR-SUBDOMAIN.workers.dev research
```

The local script reads `LIGHTNING_IMPORT_SECRET` from `secrets.local.json` and sends the login over HTTPS to `/admin/lightning/import` using a Bearer authorization header. This admin route uses a separate random secret from the Telegram webhook. It accepts only configured session IDs, caps request size, stores tokens in D1, and returns confirmation without credentials. The helper accepts only the root HTTPS `workers.dev` URL and refuses redirects; use the URL of your own deployed Worker.

After confirmed storage, the local login file is removed without logging out, which would revoke the bot's login. If the response is lost, the file remains for an idempotent retry. Never send tokens through Telegram chat or run another SDK process against the dedicated file during handoff. D1 and Worker administrator access can read backend credentials; keep the account and local secrets private.

The backend refreshes tokens on demand, atomically claiming refresh ownership and saving each replacement pair. An interrupted or ambiguous refresh stops using that session instead of retrying a potentially consumed refresh token. If renewal fails, repeat the dedicated login/import flow. An interrupted cron's five-minute lease must expire before replacement import can proceed. No automatic browser login is attempted in the Worker.

### Log in again with one command

Once the bot's webhook is registered, you do not need to remember the Worker URL:

```bash
npm run lightning:relogin -- research
```

Replace `research` with the configured `sessionId` (for example, `acc2`). The command finds the Worker URL through Telegram's existing webhook, starts the usual manual browser login, and imports the new login into that session after you paste the code into the terminal. Use the Lightning account that owns the session's Studio. The browser sign-in remains manual; there is no new Worker deployment.

If you already completed `npm run lightning:login`, just import it:

```bash
npm run lightning:import -- research
```

With a single configured session, you can omit the session name. With several sessions, specify one; a configured `default` session is used when the name is omitted. Discovery requires the existing webhook to be an HTTPS `workers.dev` URL ending in `/telegram`. For a first import before webhook registration, or when moving between deployments, use the explicit Worker URL form above. To print the registered URL yourself, run `npm run webhook -- info`.

## 4. Connect Telegram and verify

Stop any original polling bot using this token. If moving from another deployment, first send `/pause_all` to it, wait for confirmation, and disable its cron/external scheduler. Changing the webhook does not stop the old backend's recovery activity.

```bash
npm run webhook -- set https://disttrainer-cloudflare.YOUR-SUBDOMAIN.workers.dev
npm run webhook -- info
```

Open the bot and send:

```text
/list
/status_all
```

A queued command triggers immediate background processing; cron configuration changes can take up to 15 minutes to propagate. Once the read-only check works, start/train only the Studios you intend to use:

```text
/start_single studio_1
/train_single studio_1
/keepalive studio_1
```

`keepalive` opts into automatic session recovery. Use `/keepalive studio_1 train` only when the configured command should be relaunched after it exits. Lightning compute and credits follow your Lightning plan.

## Commands

Both slash commands and plain text work, including `/command@your_bot` in groups.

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
| `/start_single STUDIO`, `/start_all` | Request a one-off compute start. |
| `/restart STUDIO`, `/restart_single STUDIO`, `/restart_all` | Restart running Studios, preserving recovery and startup command settings; stopped Studios stay stopped. |
| `/stop_single STUDIO`, `/stop_all` | Disable recovery, cancel older launches, and stop compute. |
| `/keepalive STUDIO [train]`, `/keepalive_all [train]` | Enable automatic session recovery; optionally keep the command running too. |
| `/pause STUDIO`, `/pause_all`, `/stop_training` | Disable recovery/cancel older launches; leave existing compute running. |
| `/train_single STUDIO`, `/train_all`, `/train_multiple STUDIO ...` | Start compute if needed and submit the configured training command once. |
| `/exec STUDIO COMMAND` | Start compute if needed and run an arbitrary shell command once. Reply includes its log path. |
| `/tick` | Explain that this deployment already advances work on minute cron ticks. |

Restart stops active compute, waits for shutdown, then starts it again. It cancels older queued launches, keeps saved notes and recovery/startup settings, and runs an enabled startup command after the new session is ready. A stopped Studio is left alone by the restart command. `/stop` or `/pause` cancels a pending restart. Restart follow-ups use the same scheduled ticks as startup.

Startup command activation is saved independently of Studio keepalive and survives `/pause` and `/stop`. It is off by default; `keepalive ... train` also enables it. `/startup_cmd_on` requires a configured command and takes effect on the next bot-managed start; it does not launch a command immediately. `/startup_cmd_off` also turns training recovery into session-only recovery. Explicit `/train_*` commands still run on request. Unlike training recovery, startup-only activation does not relaunch a command after it finishes.

Send `/note studio_acc0 Training the baseline model`, then `/status studio_acc0` or `/status_all` to see the note in italics. Send another `/note studio_acc0 TEXT` to replace it, or `/note_delete studio_acc0` to remove it. Notes are plain text, so characters such as `<`, `&`, and `_` display literally. Notes persist in D1 across worker restarts, `/pause`, and `/stop`, and use the existing schema without a migration. The configured chat and user allowlist also apply to note commands; saving or deleting a note does not contact Lightning.

Training accepts `forever`, `force_new_run`, and `force_config JSON`, for example:

```text
/train_single studio_1 forever
/train_all force_new_run
/train_single studio_1 force_config {"learning_rate": 0.001, "label": "my run"}
```

`forever` enables persistent training recovery, including relaunch after successful completion. Use session-only recovery if successful completion should end training. Your workload must implement the `--forcenewrun` and `--forceconfig --config` flags if you use them. Grid search, training-image uploads, and result downloads remain in the original Node/Python implementation; they are not implemented by either serverless target.

### Run arbitrary shell commands

Send a command directly in Telegram:

```text
/exec studio_1 ls -lah
/exec studio_1 cd my_project && bash scripts/prepare.sh
/exec studio_1 python -c "print('hello from Telegram')"
```

Everything after the Studio alias is shell text; quotes, pipes, redirects, and multiline scripts are preserved. Send plain command text without Markdown backtick fences. Commands run with `bash -lc` from `/teamspace/studios/this_studio`, using the same configured chat and user allowlist as other controls. No `commandToRun` configuration or upload is required.

The bot first replies `Queued exec: studio_1.` Once the Studio is ready, it submits the command detached and replies with the output log path, under `/teamspace/studios/this_studio/.disttrainer/STUDIO_ID/commands/`. Both stdout and stderr go to that file; output and exit status are not streamed back to Telegram. "Submitted" confirms launch, not successful completion. Open the log in your Studio to inspect the result.

Each Telegram command is a separate one-off job. A receipt and per-job lock prevent a retry from launching it twice; independent commands can run alongside each other and training. `/exec` does not change the configured training command or enable recovery. A later `/pause` or `/stop` cancels older queued shell commands; `/pause` leaves commands already running alone, while `/stop` stops the Studio's compute.

## Response time and scheduled processing

Cloudflare's scheduler is an automatic timer running on Cloudflare's servers. The `* * * * *` schedule in `wrangler.jsonc` triggers the bot every minute, even when your PC is switched off. Each scheduled run is a **cron tick**.

| Request | What to expect |
| --- | --- |
| `/help`, `/help training`, `/list` | Immediate reply, subject to normal network delays; no scheduled job is needed. |
| Start, stop, status, training, shell, keepalive, and pause commands | Prompt queued acknowledgment and an immediate background processing attempt, without waiting for cron. |
| Multiple queued actions or an all-Studio command | One queued job is attempted per invocation. An active runner or backlog can defer work to later invocations or minute cron ticks. |
| Starting a stopped Studio | Lightning's boot time comes after the start request. A later tick checks whether the Studio is ready, so completion takes longer than the initial queue wait. |

**"Queued" confirms that the bot saved your request, not that Lightning completed it.** For example, `/start_single studio_1` is saved first, the background runner requests startup, Lightning boots the Studio, and a later tick checks readiness and reports the result. `Pending` means startup is still in progress. There is no exact completion-time guarantee; provider delays, retries, active leases, and notification delivery can add time.

The webhook uses Cloudflare's execution context to start processing after persistence without waiting for Lightning before acknowledging Telegram. Saved work survives background failure; cron is the fallback. `/tick` explains the automatic minute schedule for remaining work.

## Reliability and free-plan limits

Each immediate run or cron tick processes at most one queued job, one due recovery check, and one saved notification. All-Studio commands fan out into per-Studio jobs; only the first eligible job is attempted immediately, and remaining targets wait for later invocations or cron ticks. Pending startups retry after one minute; healthy recovery checks are eligible after five minutes, with actual delay depending on fleet size and backlog. A D1 lease prevents overlapping ticks; it expires after five minutes if a run crashes.

Telegram update IDs deduplicate commands for seven days. Stop/pause jobs have priority and cancel older queued starts, training, and shell commands. One-off startup work times out after 30 minutes; provider failures back off and one-off jobs fail after three errors. Recovery continues retrying while enabled. Completed work and its saved reply commit in one SQL statement; delivery retries do not rerun the operation. A crash after a successful send can still duplicate a reply.

Training uses Lightning's detached execute API, a remote `flock` lock, and file receipts. The workload survives the Worker invocation and logs to `/teamspace/studios/this_studio/.disttrainer/STUDIO_ID/training.log`. This lock does not detect manually launched training, and checkpoint recovery remains your workload's responsibility. The HTTP contracts follow lightning-sdk 2026.11.20 and may need updates if Lightning changes them.

As checked on November 28, 2026, [Workers Free](https://developers.cloudflare.com/workers/platform/limits/) permits 100,000 requests/day, 10 ms CPU per invocation, and 50 subrequests per invocation. [D1 Free](https://developers.cloudflare.com/d1/platform/pricing/) includes 5 million rows read/day, 100,000 rows written/day, and 5 GB total storage. This tick's work is bounded and tested against the subrequest budget. Actual live CPU and database usage still need monitoring; a dry-run bundle is not a CPU benchmark. Stay on Free; exceeding quotas can stop operations until reset rather than requiring an automatic paid upgrade. Other Cloudflare products have their own pricing.

## Local checks and troubleshooting

```bash
npm test
npm run check
npm run db:local
npm run configure
npm run dev
```

`npm test` executes production SQL against a local SQLite database, mocks external services, tests session import/refresh failures, and tests the subrequest budget. It does not use your account credentials. `npm run check` builds the real Worker bundle without deploying it. Optional `npm run test:runtime` builds the Worker and runs a local Miniflare/D1 smoke test of health, credential import, idempotency, and webhook persistence using fake credentials with outbound requests blocked. Local `wrangler dev` uses private `.dev.vars` and local D1. Its cron test endpoint (`http://localhost:8787/__scheduled`) can make real Lightning calls, so use it deliberately. Tests and builds do not prove a successful live login or deployment.

For deployed diagnostics:

```bash
npx wrangler tail
npm run webhook -- info
```

If `npm run secrets` fails before contacting Cloudflare, it now identifies the invalid local file/field without printing its values. A blank `commandToRun` is valid for session-only operation. If commands stay queued, check cron propagation/configuration, the remote D1 migration, uploaded secrets, and Free-plan usage limits. A generic import failure can mean a missing migration, mismatched import secret, expired login, or active runner lease. The helper retains the local login file until confirmation. Re-login/import if the bot reports unsafe renewal; do not share raw tokens or request bodies to troubleshoot.

If the bot reports **Studio is running, but startup command submission failed** with `Lightning /execute: HTTP 403`, compute has started, but Lightning denied the command request. Check that the configured session belongs to the intended account and that this account can execute commands in that Studio. A successful status/start request does not establish command execution access. Refreshing a token does not grant missing permissions. If the wrong account was imported, run `npm run lightning:relogin -- SESSION_ID` with the correct account, using the Studio's configured `sessionId`.

After command access is restored, send `/start_single STUDIO` again. The bot retains the pending startup command's receipt and retries it on the already-running Studio. `/status STUDIO` includes the command error until a start or command submission succeeds. For `/exec` or `/train_single` failures, resend the corresponding command after fixing access.

To disconnect, send `/pause_all`, wait for confirmation, disable the cron trigger, and run `npm run webhook -- delete`. Deleting only the webhook leaves cron recovery running. Provider queues/databases are independent; this setup creates a new database and does not migrate the old root-level Cloudflare implementation or the Telegram database automatically.
