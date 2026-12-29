# DistTrainer on Cloudflare Workers + D1

This implementation receives Telegram webhooks in a Cloudflare Worker, saves queued commands and Lightning login state in D1, and triggers immediate background processing for new commands. A minute cron handles follow-ups and recovery. Your PC can be switched off after setup. Training runs inside Lightning Studios.

The independent [Telegram Serverless implementation](../telegram/README.md) remains available. Use a separate Telegram bot and separate Lightning login if you want both deployments active simultaneously.

## Install a command agent in every Studio

**Running commands inside a Studio requires an installed, registered, running agent.** Lightning API CLI execution is unavailable in this setup and is not used by this Cloudflare deployment. The website's **Commands**, file browser/editor, command logs, `/exec`, configured training commands, and startup/recovery commands all run through the Studio agent. Lightning is used only for compute start/stop/status. A stopped Studio cannot run its agent; start compute first, and have Lightning's `on_start.sh` launch the agent on every boot.

The repository includes all agent code: [`agent/studio_agent.py`](agent/studio_agent.py) and [`agent/start-agent.sh`](agent/start-agent.sh). The command agent needs Linux, **Python 3.9+**, `bash`, and `flock`; it has no pip dependencies. It advertises `exec` by default. A project-specific agent such as Spiking_RL's `studio_agent.py` may be used instead, provided it is started with `--allow-exec`. Run only one agent for a given ID and preserve its journal when updating it.

### 1. Deploy and register the agent

On your PC, update the existing deployment:

```bash
cd /home/abbas/Desktop/Codes/DistTrainer/serverless/cloudflare
npm run configure
npm run db:migrate
npm run secrets
npm run deploy
```

In the website, add/select the Studio, open **Settings → Agent token**, enter a unique agent ID (for example `studio-acc2`), and choose **Generate & save token**. Copy the token shown once. Each Studio must have its own registration and token. Alternatively, for aliases present in your local `config.local.json`:

```bash
npm run agent:register -- studio-acc2 studio_acc2 --remote
```

That CLI saves the private token under `studio-acc2.token` in Git-ignored `agents.local.json`; it never prints the token. For website-created aliases, register from the website. The Worker URL for this installation is `https://disttrainer-cloudflare.yaratermial.workers.dev`; use your own root HTTPS URL if different, without `/dashboard` or `/api`.

### 2. Copy the agent to the Studio

Run these **on your PC**, from this updated checkout. Replace `lightning_acc2` with your Studio's configured SSH alias. Copying from this checkout works before the changes have been pushed to GitHub.

```bash
cd /home/abbas/Desktop/Codes/DistTrainer
STUDIO_SSH_ALIAS=lightning_acc2
ssh "$STUDIO_SSH_ALIAS" 'mkdir -p "$HOME/.local/share/disttrainer-agent"'
scp serverless/cloudflare/agent/studio_agent.py \
    serverless/cloudflare/agent/start-agent.sh \
    "$STUDIO_SSH_ALIAS":.local/share/disttrainer-agent/
```

You can also upload those two files through the Studio file browser to `~/.local/share/disttrainer-agent/`. Do not overwrite an existing project-specific `studio_agent.py` or delete its journal. When migrating from a project-specific agent, stop its process first; unresolved journal entries belong to that implementation and must be resolved before replacing it. To keep its richer `/training_*` controls, keep that project agent and enable its `exec` capability instead.

### 3. Configure and check the agent inside the Studio

Run the following **in the Studio's terminal**. Replace the agent ID with the one you registered. The project directory defaults to the Studio root, which works for general shell commands and files. If you choose a narrower project directory, direct agent commands' `cwd` must remain inside it.

```bash
command -v python3 bash flock
python3 --version
mkdir -p "$HOME/.config/disttrainer"
chmod 700 "$HOME/.config/disttrainer"
export DISTTRAINER_SERVER_URL='https://disttrainer-cloudflare.yaratermial.workers.dev'
export DISTTRAINER_AGENT_ID='studio-acc2'
export DISTTRAINER_PROJECT_DIR='/teamspace/studios/this_studio'
read -rsp 'Paste this agent token: ' DISTTRAINER_AGENT_TOKEN
printf '\n'
export DISTTRAINER_AGENT_TOKEN
python3 - <<'PY'
import json, os
from pathlib import Path
path = Path.home() / '.config/disttrainer/agent.json'
config = {
    'server_url': os.environ['DISTTRAINER_SERVER_URL'],
    'agent_id': os.environ['DISTTRAINER_AGENT_ID'],
    'token': os.environ['DISTTRAINER_AGENT_TOKEN'],
    'project_dir': os.environ['DISTTRAINER_PROJECT_DIR'],
    'state_dir': str(Path.home() / '.local/state/disttrainer-agent' / os.environ['DISTTRAINER_AGENT_ID']),
}
fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, 'w') as output:
    json.dump(config, output, indent=2)
    output.write('\n')
path.chmod(0o600)
PY
unset DISTTRAINER_AGENT_TOKEN
chmod 755 "$HOME/.local/share/disttrainer-agent/start-agent.sh"
python3 "$HOME/.local/share/disttrainer-agent/studio_agent.py" \
    --config "$HOME/.config/disttrainer/agent.json"
```

Leave that terminal running briefly and check `/agents` in Telegram, or the website's Studio agent connection. It should show **online** and advertise `exec`. This starts the agent only; no workload is launched. Press **Ctrl+C** to stop the foreground check before installing the boot hook.

The private JSON file contains these fields, with your values:

```json
{
  "server_url": "https://disttrainer-cloudflare.yaratermial.workers.dev",
  "agent_id": "studio-acc2",
  "token": "YOUR_AGENT_TOKEN",
  "project_dir": "/teamspace/studios/this_studio",
  "state_dir": "/home/YOUR_STUDIO_USER/.local/state/disttrainer-agent/studio-acc2"
}
```

### 4. Add the launch to Lightning's on_start.sh

Lightning runs `~/.lightning_studio/on_start.sh` whenever the Studio starts. Append the following hook **inside the Studio**, preserving all existing contents. The helper backgrounds the agent, redirects its log, and uses a lock to avoid duplicate launches.

```bash
mkdir -p "$HOME/.lightning_studio"
touch "$HOME/.lightning_studio/on_start.sh"
python3 - <<'PY'
from pathlib import Path
path = Path.home() / '.lightning_studio/on_start.sh'
marker = '# DistTrainer Studio agent'
text = path.read_text()
if marker not in text:
    with path.open('a') as output:
        output.write('\n' + marker + '\n')
        output.write('bash "$HOME/.local/share/disttrainer-agent/start-agent.sh" "$HOME/.config/disttrainer/agent.json"\n')
PY
bash "$HOME/.local/share/disttrainer-agent/start-agent.sh" \
    "$HOME/.config/disttrainer/agent.json"
tail -n 30 "$HOME/.local/state/disttrainer-agent/agent.log"
```

The resulting addition to `on_start.sh` is:

```bash
# DistTrainer Studio agent
bash "$HOME/.local/share/disttrainer-agent/start-agent.sh" "$HOME/.config/disttrainer/agent.json"
```

See [Lightning's on-start documentation](https://media.lightning.ai/docs/platform/build/ai-studio/on-start-actions/) for the boot hook's location and behavior. Do not run the entire existing `on_start.sh` merely to test this addition; it may contain other workload launches. The direct helper command above starts only this agent.

### 5. Run a command and verify reboot recovery

In Telegram:

```text
/agents
/exec studio_acc2 printf 'agent works\n'
```

Or open **Commands** on that Studio in the website and run `pwd` or `python3 -V`. The generic command agent also runs configured `commandToRun` launches from Overview and `/train_single`. The website’s **Training** tab can query `manager.py status --json` through its `exec` capability. Project-specific Telegram training actions still require a project agent that advertises those actions.

At your next deliberate Studio restart, verify that the agent comes online automatically before running another command. Compute start/stop/status continue using the Lightning login, independently of the agent token. File reads/saves and command-log reads wait for agent results and never start compute automatically. Commands started through `/exec` or the website are detached; they keep running after closing the page and write stdout/stderr and exit codes under `<fileRoot>/.disttrainer/STUDIO_ID/commands/`.

If an agent is offline, queued operations wait and undelivered requests expire after five minutes. Delivered requests stay unresolved until that same agent returns a result. Never delete the journal to force a retry: a command interrupted by an agent restart is reported **indeterminate** and is not automatically re-executed. Inspect its saved result and the Studio before deliberately issuing a fresh request.

To replace a token, update it in **Settings → Agent token**, update the private `agent.json` in the Studio, then restart only the agent process. Use `pgrep -af 'studio_agent.py.*--config'` to identify the exact process and `kill PID` for that process before relaunching the helper. Training commands already detached are independent of the agent process. Agent logs omit tokens; avoid committing the private JSON or copying it into chat. The agent makes outbound HTTPS requests, uses an identifying User-Agent, rejects redirects, and requires no inbound port or Cloudflare Tunnel.

The default poll interval is 5 seconds (roughly 17,280 idle requests/day per Studio). Set `DISTTRAINER_POLL_INTERVAL=10` before calling the start helper to reduce polling. Direct argv commands have a 120-second timeout by default (`--timeout` accepts up to 600); long shell/training launches use detached receipts so the agent remains available for files and logs. Results are capped at 4 MiB of serialized JSON; the website file editor remains limited to 256 KiB UTF-8 files.

## Web dashboard

Click **Start** in the top bar to enable Studio interactions for 24 hours. While active, **Renew 24 hours** extends the expiry to 24 hours from that click. **Stop** beside Start pauses Studio interactions immediately without stopping running compute or training; click **Start** to resume for a fresh 24 hours. Requests already in flight may finish. Activation is stored in D1 and shared across browsers, Telegram, cron, and agents. New and upgraded deployments begin paused until the first click. At expiry the app stops live compute checks, recovery, file/log requests, and command submission/delivery. Already-running compute and training continue; delivered agent results can still be saved. Settings and saved results remain accessible while paused. No additional database migration is required for the activation lease. **Running processes** in Training is collapsed by default; expand it to inspect process details.


The same Worker serves a responsive dashboard at `/` and `/dashboard`, alongside the existing Telegram webhook. It uses the configured Studios, D1 command queues, scheduler, and dedicated Lightning logins. No additional frontend build, hosting service, or always-on local process is needed. Agent controls require `0002_training_agents.sql`; website Studio settings require the additive `0003_studio_settings.sql` migration. Apply all migrations before deploying. See [the agent guide](STUDIO_AGENTS.md).

In Telegram, **Website** in `/help` includes a clickable dashboard link. Send `/website` (or `/help website`) to get the link directly.

For an existing deployment:

```bash
cd serverless/cloudflare
npm run configure
npm run secrets
npm run db:migrate
npm run deploy
```

`configure` generates a separate random `DASHBOARD_SECRET` in Git-ignored `secrets.local.json`, preserving existing secrets. To use a normal login password, set `DASHBOARD_PASSWORD` in that private file (8–256 characters), then run `configure` and `secrets`. Open `https://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev/dashboard` and enter the configured password. With no `DASHBOARD_PASSWORD` binding, the existing dashboard access key remains the login credential. Do not use the Telegram token or Lightning import secret. For local development, run `npm run db:local` and `npm run dev` after configuring; use the local URL Wrangler prints.

The login grants control of every configured Studio. Login exchanges the password or key for a signed, HttpOnly, SameSite=Strict cookie valid for 12 hours (Secure over HTTPS); the credential is not stored in browser storage or frontend source. Signing out clears the browser cookie and token form fields. Changing the password or signing secret invalidates existing sessions. `DASHBOARD_SECRET` remains required as the private signing secret. Cloudflare’s existing protections apply; the application does not implement per-user accounts or a login rate limiter.

Select a server in the sidebar, then use:

- **Training:** view overall training status, experiment states and directories, process IDs, start times, config/log paths, completed/total trials, and per-trial completion, saved episodes, timesteps/targets, average rewards, and success rates. Running process commands, manager warnings, and expandable full JSON are included. Progress bars use saved timestep counts; missing metrics show —. Saved files normally update every five episodes and at final stop conditions, so progress can lag. `exited` means a process ended without a manager stop and does not confirm success; inspect trial completion and logs. Click **Refresh training status** to query the Studio’s training manager through its agent. Status is green **Training: Active**, red **Training: Not active**, or grey **Training: NA** when unavailable or not checked yet. The server sidebar shows the same cached observation below compute status, without agent presence text. Loading the page, switching tabs, compute refreshes, and background polling never query the training manager. The last check time is shown in the tab. With an exec-capable agent, the refresh invokes Spiking-RL’s `manager.py status --json` in the agent project directory or its `Spiking_RL` / `Spiking-RL` subdirectory; set `project_dir` to the training checkout if needed. Existing status-only project agents use their native `status` action. If they return only a readable summary, the tab shows it and explains how to enable exec for all JSON fields. Missing, disabled, or disconnected agents and failed manager checks show NA. No configured `commandToRun` or Lightning command API is required.
- **Overview:** start, stop, restart, launch the configured training command, enable/disable keepalive or startup execution, and save/delete a server note. Compute status is checked against Lightning for every Studio on page load and about every 5 minutes while the page is visible. The interval is shown above the compute controls. Refresh status forces a fresh check for all Studios. Failed checks show Unknown and retry on the next poll; agent controls remain available independently. Recent activity starts collapsed and shows the most recent 20 jobs when expanded. Controls use the durable queue, with immediate processing and cron follow-up. Dashboard jobs appear in the web activity instead of sending Telegram replies.
- **Trial images:** each trial in the expanded Experiments list has a **wins_LQ.png** preview. Expand it to load the saved PNG from that trial’s directory through the Studio agent, or click **Load all images** on an experiment to open every trial preview. The bulk button loads missing previews sequentially, reuses loaded snapshots, and continues past missing files. **Refresh image** fetches a new snapshot; **Download PNG** saves the displayed snapshot locally. Reopening a loaded preview and background dashboard polls reuse the displayed image. Images are read from the directory supplied in `trial.directory` or `trial.path`, falling back to `<experiment>/<trial.name>/wins_LQ.png`. A missing image is reported inline. The Studio must be running with an exec-capable agent, and dashboard interactions must be active. Previews support PNGs up to 1 MiB inside the configured Studio file root. Preview responses are retained temporarily in the existing D1 command queue and removed by the next active scheduled cleanup once older than 24 hours; this feature needs no R2 subscription or agent update.
- **Files:** browse folders, including hidden files, and open `.config`, JSON, YAML, Python, or other UTF-8 text files up to 256 KiB. Edit and save, use Ctrl/Cmd+S, reload, or download the editor contents. Saves compare the opened SHA-256 revision with the current server file, reject conflicting edits with HTTP 409, preserve file mode, and atomically replace the file. Changed files are backed up under `<fileRoot>/.disttrainer/backups/`; backups have private permissions and are retained until you remove them. This is a text editor, without binary file transfer, uploads, rename, or deletion controls.
- **Config:** load and edit the Spiking-RL project’s `conf.json`, including nested environment, algorithm, and network options. The tab looks in the Studio file root and its `Spiking_RL` / `Spiking-RL` subdirectories, and displays the resolved path. If several configs are found, set the file root to the intended checkout. Saved run/experiment copies are excluded. **Save conf.json** or Ctrl/Cmd+S validates JSON and overwrites that same file using revision checks, atomic saves, and backups. Drafts survive tab changes; reloading, switching Studios, or signing out asks before discarding edits.
- **Commands:** submit a shell command or multiline script for only the selected server. Commands run through the registered Studio agent, from `fileRoot` (the Studio root by default), survive closing the browser, and start stopped compute through the existing power queue. The output panel polls the combined stdout/stderr log and shows the exit code when the shell finishes. Recent commands can be reopened. The panel displays the latest 64 KiB; the full log remains on the Studio. Abruptly stopped compute may leave no final exit-code marker.
- **Settings:** update the selected Studio’s Lightning resource IDs, authentication mode, session ID, API key, machine, interruptible compute, file root, and optional startup command. Blank API keys preserve the saved key. Use **+ Add Studio** in the sidebar to create a new alias; existing aliases remain fixed. Settings edits use revisions to reject stale saves. The ten-Studio limit still applies.

Settings also registers/enables/disables agents and replaces their tokens, accepting either a custom token or **Generate & save token**. A generated token appears once for copying. Existing agent tokens are stored as hashes and cannot be retrieved. Update the Studio agent’s environment after replacing its token; keep the same agent ID and local journal. Pending and delivered requests are preserved. Web changes do not rewrite private local `agents.local.json`; keep any local registration manifest consistent if you also use the CLI.

For session authentication, **Lightning session tokens** accepts an access/refresh token pair and their expiry times from the same login. Times use the browser’s local timezone. Both must be valid for at least five more minutes. The panel lists Studios sharing that session ID; saving replaces their shared login. Token imports share the runner’s lease and retain the existing refresh-generation safeguards. Read APIs return only configured status and expiry metadata, never saved API keys or tokens.

Website Studio edits are stored in D1 and override matching aliases from `BOT_CONFIG`; new aliases are merged in. Telegram, agent requests, dashboard operations, and scheduled recovery all resolve this configuration on their next operation. Re-running `configure` does not overwrite these D1 settings, and website edits do not rewrite `config.local.json`. Lightning session tokens use the existing D1 credential table; agent tokens remain hashed. Saving one settings form preserves drafts in the other forms.

Training status refreshes use the same durable agent queue as Telegram with an explicit Studio target. Website requests do not change anyone’s Telegram selection or send Telegram replies. Each refresh has an immutable request ID and waits for that saved result; polling the pending request does not enqueue another command. Delivery, expiry after five minutes before execution, and indeterminate results follow the agent protocol. The Training tab shows read-only status and progress without training mutation controls or command history. Detailed snapshots load only on manual refresh and remain visible during background list polls; those polls transfer only the small overall summary. Telegram `/training_*` commands remain available. Stopping training leaves compute running; stopping a server shuts down compute.

Choose **Dark**, **Gray**, or **White** in the Appearance dropdown on either the login screen or workspace. Only the theme preference is saved in browser local storage. The interface uses neutral colors and small, mostly 3 px corners.

File browsing, editing, and log reads require running compute with a restored filesystem and `python3` on the Studio. They never start stopped compute implicitly: use **Start server**, wait for readiness, and retry. File operations use agent exec requests, independently of Lightning login refreshes. The browser polls a saved request ID while waiting; a missing or incompatible agent returns an actionable error. Long-running commands use detached execution instead of holding a web request open.

Each Studio may specify an optional absolute `fileRoot` in `config.local.json`; it defaults to `/teamspace/studios/this_studio`. File operations resolve paths on the server and reject traversal or symlinks outside that root. Listings show at most 500 entries. This boundary applies to the file browser; an authenticated user’s arbitrary shell commands retain the Studio user’s normal filesystem access.

`npm test` exercises authenticated APIs with mocked Lightning responses and executes the real file/backup/conflict/log scripts against temporary local files. `npm run test:runtime` checks the compiled dashboard, signed cookies, and D1 queue with outbound requests blocked. These checks do not verify live Lightning permissions or latency.

## 1. Install and configure

You need Node.js 22.13+, Python with venv/pip, a Cloudflare account, a Telegram bot token from BotFather, and access to your Lightning account. Each Studio also needs the Python command agent described above. This configuration targets the Cloudflare Free plan; no custom domain, external scheduler, or inbound Studio server is required.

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

`forever` enables persistent training recovery, including relaunch after successful completion. Use session-only recovery if successful completion should end training. Your workload must implement the `--forcenewrun` and `--forceconfig --config` flags if you use them. Grid search, Telegram training-image uploads, and bulk result downloads remain in the original Node/Python implementation; they are not implemented by either serverless target.

### Run arbitrary shell commands

Send a command directly in Telegram:

```text
/exec studio_1 ls -lah
/exec studio_1 cd my_project && bash scripts/prepare.sh
/exec studio_1 python -c "print('hello from Telegram')"
```

Everything after the Studio alias is shell text; quotes, pipes, redirects, and multiline scripts are preserved. Send plain command text without Markdown backtick fences. Commands run with `bash -lc` through the registered Studio agent from `fileRoot` (the Studio root by default), using the same configured chat and user allowlist as other controls. Install the agent and its `on_start.sh` hook first. No `commandToRun` configuration or upload is required.

The bot first replies `Queued exec: studio_1.` Once the Studio is ready, it submits the command detached and replies with the output log path, under `<fileRoot>/.disttrainer/STUDIO_ID/commands/`. Both stdout and stderr go to that file; output and exit status are not streamed back to Telegram. "Submitted" confirms launch, not successful completion. Open the log in your Studio to inspect the result.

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

Training uses the Studio agent to start a detached process, a remote `flock` lock, and file receipts. The workload survives the Worker invocation and logs to `/teamspace/studios/this_studio/.disttrainer/STUDIO_ID/training.log`. This lock does not detect manually launched training, and checkpoint recovery remains your workload's responsibility. No command-execution request is sent to Lightning. Compute status/start/stop still use Lightning HTTP APIs.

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
