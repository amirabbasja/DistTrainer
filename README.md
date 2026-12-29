# DistTrainer

*A simple repository for distributed training of machine learning models accross mutiple HPCs.*


## Overview

Dist trainer is a repository written in javascript (Empowered by Node.js) and Python for running multiple scripts in multiple HPCs (High performance computers) derived them a single machine. It is simple, and easy to use. In the latest version of this project, **gride search** for hyperparameter tuning of a machine learning model is added. For now, we have adapted this project for using lightning studios. other than CLI, this code can also be controlled from a telegram bot. 

## Serverless Telegram bot: Cloudflare or Telegram hosting

The repository supports two independent deployment targets:

| Target | Code and setup | Execution | Database |
| --- | --- | --- | --- |
| **Cloudflare Workers + D1** | [`serverless/cloudflare/`](serverless/cloudflare/README.md) | Telegram webhooks save commands and trigger immediate processing; minute cron handles follow-ups and recovery. | Cloudflare D1 SQLite |
| **Telegram Serverless** | [`serverless/telegram/`](serverless/telegram/README.md) | Telegram invokes JavaScript handlers; `/tick` advances waiting work. Unattended recovery needs an external scheduler. | Telegram's built-in SQLite |

Choose Cloudflare while Telegram Serverless is unavailable. Both versions control Lightning Studios through HTTP and support a browser-approved Lightning login without an API key. Training runs in Lightning Studios. The local Python SDK is used only for initial login; its saved tokens are transferred into the chosen backend and refreshed there on demand.

### Cloudflare setup

1. Use Node.js 22.13+ and Python on your PC. Create a Cloudflare account and a Telegram bot through BotFather. Use the Cloudflare Free plan for this small control service; Lightning compute follows your Lightning plan.
2. Run `cd serverless/cloudflare`, `npm ci`, and copy `config.example.json` to `config.local.json`. Fill in your Telegram chat/user IDs and Lightning resource IDs, machine, and training command. Keep session authentication enabled.
3. Run `npm run configure` to generate `secrets.local.json` with random webhook/import secrets. Add your Telegram bot token to that private file, then rerun `npm run configure`.
4. Run `npm run login` and `npm run db:create`. Put the returned database ID in `wrangler.jsonc`, then run `npm run db:migrate`, `npm run deploy`, and `npm run secrets`. Save the printed HTTPS `workers.dev` URL.
5. Create the local login environment with `python3 -m venv .venv-lightning` and `.venv-lightning/bin/pip install lightning-sdk==2026.11.20`. Run `npm run lightning:login`, open the printed URL, and paste the returned code into the CLI terminal. Run `npm run lightning:import -- https://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev` to transfer the dedicated login to D1.
6. Run `npm run webhook -- set https://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev`, then `npm run webhook -- info`. Send `/list` and `/status_all` in Telegram. Commands trigger immediate processing; follow-ups and recovery checks run on the configured minute cron; no external scheduler or always-on PC is required.

The [Cloudflare guide](serverless/cloudflare/README.md) includes complete commands, secrets, testing, free-plan limits, and troubleshooting.

### Studio agents are required for commands

**Every Lightning Studio needs an installed and registered agent to run commands.** The Cloudflare website and bot use agents by default for shell commands, files, logs, and configured training/startup/recovery commands. Lightning API CLI execution is unavailable in this setup, so an agent is mandatory; Lightning remains responsible for compute start/stop/status.

Install the included [Python agent](serverless/cloudflare/agent/studio_agent.py) and [start helper](serverless/cloudflare/agent/start-agent.sh) in each Studio, register a unique agent ID/token in the website's Settings, and add the helper to **`~/.lightning_studio/on_start.sh`** so it starts whenever Lightning boots that Studio. Python 3.9+, bash, and flock are required; no pip packages or inbound ports are needed.

Follow the **[complete agent setup instructions](serverless/cloudflare/README.md#install-a-command-agent-in-every-studio)** for all PC/Studio copy commands, private token configuration, foreground verification, exact `on_start.sh` code, and reboot checks. The generic bundled agent supports commands and files; an existing project-specific training agent can also be used with `--allow-exec`, preserving its richer `/training_*` controls and journal.

### Web dashboard

The Cloudflare deployment also serves a dashboard at `/dashboard` (or the Worker’s root URL). Click **Start** in the top bar to enable Studio interactions for 24 hours, then click **Renew 24 hours** or **Start** again to continue. Use **Stop** beside Start to pause Studio interactions early. The app starts paused and automatically pauses at expiry, including background recovery and Telegram/agent commands; existing running training continues. Select a server to see its agent connection, start/resume/stop training, read or update typed configuration values, inspect logs, and reopen saved agent results in **Training**. Use **+ Add Studio** and **Settings** to add/edit Studio details, replace Lightning API keys or session tokens, and register or rotate agent tokens. Changes persist in D1 and take effect in both website and Telegram controls. Compute power and recovery controls remain available separately. **Files**, **Config**, and **Commands** execute through the registered Studio agent. **Config** edits the Spiking-RL project’s `conf.json` and saves over the same file with revision checks and backups. Choose **Dark**, **Gray**, or **White** in the appearance bar; the browser remembers your choice.

To enable it on an existing deployment, run `npm run configure`, `npm run secrets`, and `npm run deploy` inside `serverless/cloudflare`. Sign in using `DASHBOARD_PASSWORD` from private `secrets.local.json`, or the separate `DASHBOARD_SECRET` if no password is configured. Apply the existing D1 migrations with `npm run db:migrate` before deploying; no frontend build or additional hosting service is needed. Telegram controls remain available.

Files and logs require running compute and a registered agent advertising `exec` on the Studio. The editor supports files up to 256 KiB, checks for conflicting edits, and saves a backup before replacing a changed file. The optional per-Studio `fileRoot` sets the browsable directory; the default is `/teamspace/studios/this_studio`. See the [dashboard guide](serverless/cloudflare/README.md#web-dashboard) for access, limits, and deployment details.

For later Cloudflare logins, run `npm run lightning:relogin -- SESSION_ID` in `serverless/cloudflare` (for example, `acc2`). It finds the Worker URL from your bot's registered webhook, lets you sign in manually, and imports the login automatically. If you have already signed in with `npm run lightning:login`, use `npm run lightning:import -- SESSION_ID` to import without typing a URL.

### Cloudflare response time

`/help`, `/help training`, and `/list` reply immediately. Studio-control commands are saved to D1 and acknowledged promptly, then immediately trigger background processing without waiting for the next cron tick. Your PC can stay switched off.

"Queued" means saved, not completed. Each invocation attempts one queued job; an active runner, backlog, or all-Studio command can still delay individual jobs. Minute cron handles remaining queued work, startup follow-ups, retries, and recovery. Lightning boot time still applies. See the [detailed timing guide](serverless/cloudflare/README.md#response-time-and-scheduled-processing).

### Telegram Serverless setup

1. In BotFather, enable your bot's Serverless feature if available, then get its **Serverless → CLI Access → Access token**. This differs from the ordinary bot API token.
2. Run `cd serverless/telegram`, `npm ci`, and copy `config.example.json` to `config.local.json`. Fill in chat/user IDs and Lightning resource IDs, machine, and training command.
3. Run `npm run configure`, `npm run login`, `npm run deploy`, `npm run db:migrate`, and `npm run webhook`. The login prompt takes the Telegram Serverless CLI token; Telegram manages its webhook.
4. Create `.venv-lightning` and install `lightning-sdk==2026.11.20` as above. Run `npm run lightning:login`, finish the browser flow, then run `npm run lightning:import` from the Telegram folder.
5. Send `/list` and `/status_all` to verify access. Send `/tick` after a minute to continue waiting startups/retries. An external scheduler can invoke `npm run tick` for unattended recovery; current Telegram documentation does not describe a native cron trigger.

The [Telegram guide](serverless/telegram/README.md) includes complete commands and platform-specific limits.

### Login ownership, commands, and switching targets

Use **separate dedicated Lightning logins for each active backend**. Refresh tokens rotate; copying one active login to both providers can revoke it. Each folder's login wrapper uses its own Git-ignored `.lightning-bot/` directory, and a confirmed import removes the local login file. Tokens are not sent through Telegram chat. If renewal becomes unsafe or the session expires, repeat the dedicated login/import flow.

The bot's `/help` page groups Studio controls into readable sections; `/help training` shows training commands and advanced options. Both support `/list`, `/status STUDIO`, `/status_all`, `/start_single STUDIO`, `/start_all`, `/restart STUDIO` (also `/restart_single STUDIO`), `/restart_all`, `/stop_single STUDIO`, `/stop_all`, `/train_single STUDIO`, `/train_all`, `/train_multiple STUDIO ...`, `/keepalive STUDIO [train]`, `/keepalive_all [train]`, `/pause STUDIO`, `/pause_all`, `/stop_training`, and `/help`. Training accepts `forever`, `force_new_run`, and `force_config JSON`. For session-only operation, omit `commandToRun` or leave it blank (whitespace-only also counts as unset). `/start_single`, `/start_all`, and session-only `/keepalive` work without a workload command; training commands and `keepalive ... train` require one. `/status_all` groups all Studios into one result showing status, keepalive, whether `commandToRun` is configured, and whether startup execution is enabled. Use `/startup_cmd_on STUDIO` or `/startup_cmd_off STUDIO` (or `/startup_cmd_on_all` / `/startup_cmd_off_all`) to toggle automatic command execution after bot-managed startups independently of keepalive. Disabling startup execution also disables command relaunch recovery, while keeping session recovery enabled. Recovery is opt-in. `/pause_all` leaves running compute alone; `/stop_all` also stops it. Grid search, Telegram training-image uploads, and bulk result downloads remain in the original Node/Python implementation below.

The Cloudflare bot additionally supports `/exec STUDIO COMMAND` for arbitrary one-off shell commands, for example `/exec studio_1 ls -lah`. It starts compute if needed, waits for the boot hook to start the registered agent, runs the command detached through that agent, and replies with a log path for stdout/stderr. Quotes and multiline scripts are preserved; no configured training command is required. See the [shell command guide](serverless/cloudflare/README.md#run-arbitrary-shell-commands).

Both serverless bots support `/note STUDIO TEXT` to add or replace a saved note and `/note_delete STUDIO` to remove it. For example, send `/note studio_acc0 Training the baseline model`. Notes appear in italics in `/status STUDIO` and `/status_all`, support multiple lines (up to 1000 characters), and survive restarts, `/pause`, and `/stop`. Long status results are split into messages to fit Telegram's limit. Notes use the existing database schema; no migration is needed for this feature.

A Telegram bot has one active webhook receiver. To switch hosting, send `/pause_all` to the old deployment and wait for confirmation. Stop its external scheduler or Cloudflare cron before registering the other receiver. Do not keep the old polling bot running. Provider databases/queues/logins are independent and are not migrated automatically. Use separate Telegram bots and Lightning login sessions if both deployments must run simultaneously.

Run `npm test` and `npm run check` inside each provider folder; Telegram's module check requires local configuration first. Local tests mock external services and exercise real SQLite SQL. Cloudflare's check builds the actual Worker; its optional `npm run test:runtime` verifies the compiled Worker against local D1 with outbound requests blocked. Live credentials, platform availability, and live CPU consumption still need verification during your deployment.

The original Node/Python polling bot and CLI remain available below.

## How to install

1. Have a HPC(s) to train on.

2. Install Python and Node.js on the machine that is for driving the training process on other servers.

3. install necessary python dependencies with following command:

    ```
        pip install lightning-sdk
    ```

4. Make a telegram bot and pass its token, and your chatID in the .env file. **(optional)**

## How to use

The code can be used in two ways, 1. To run multiple scripts on multiple servers, 2. To tune hyperParameters of a machine learning model with random grid search.

* Running using telegram:

    ```
        node serverManager.js --telegram
    ```

* Running using CLI:

    `node serverManager.js --cli <command>`

    Some examples:

    ```
        node serverManager.js --cli list
        node serverManager.js --cli status studio_name
        node serverManager.js --cli train_single my_studio
        node serverManager.js --cli train_all force_new_run
        node serverManager.js --cli stop_all
    ```

* If you want to use lightning ai, configuration for your studio(s) should reside in `studios.json` with following format:
    ```
    {
        "studio_1": {
            "user": "<userName>",
            "apiKey": "<apiKey>",
            "userID": "<userID>",
            "teamspaceName": "<lightning ai teamspace name>",
            "studioName": "<the studio you want to run>",
            "commandToRun": "<example: python /teamspace/studios/this_studio/run.py>"
        },
    }
    ```

### Running multiple scripts on multiple servers

Send the following commands to the bot (either via CLI or the telegram bot):

1. `list` : *Lists all available studios*
2. `stop single studio_name`: *Stops the specified studio*
3. `start single studio_name`: *Starts the specified studio*
4. `stop_all`: *Stops all running studios*
5. `start_all`: *Starts all studios*
6. `status studio_name`: *Gets the status of the specified studio*
7. `status_all`: *Gets the status of all studios*
8. `train_all`: *Starts training for all studios (with 5 minutes delay between each start)*
9. `train_single studio_name`: *Starts training for the specified studio (with 5 minutes delay between each start)*
10. `train_all force_new_run`: *Starts training for all studios with a forced new run in each server*
11. `train_single studio_name force_new_run`: *Starts training for the specified studio with a forced new run in each server*
12. `stop_training`: *Stops further initiations of training*

### Hyperparameter tuning with grid search

Pass following commands to the bot (either via CLI or the telegram bot) `tune_grid_search`
