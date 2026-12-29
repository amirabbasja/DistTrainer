# Central Telegram training control

The existing Cloudflare Worker and D1 database now support the version 1 protocol
implemented by `Spiking_RL/studio_agent.py`. Keep **one central Telegram bot** and
run **one independent agent per Studio**. Agents make outbound HTTPS requests;
there is no inbound Studio port, Lightning command API call, always-on PC, or
additional Cloudflare Tunnel needed for this Worker deployment.

Studio power commands, the existing dashboard, notes, and recovery controls remain
available. `/start_single STUDIO` and `/stop_single STUDIO` control compute.
The new `/training_*` commands control the selected checkout through its agent.
The dashboard’s **Training** tab shows training status, experiments, trial progress,
processes, warnings, and full JSON, refreshed on demand
with **Refresh training status** through the agent queue. Exec-capable agents run
`manager.py status --json`; existing status-only project agents use their native
status action; readable-only responses remain available as a summary. Detailed
fields require JSON output through an exec-capable agent. Saved progress can lag,
missing metrics show —, and exited does not imply successful completion.
The **Experiments** section starts collapsed and lists higher experiment numbers
first. **Currently running:** shows only running trials and their saved episode,
timesteps, remaining timesteps, reward, and success rate. If the manager supplies
no running flag for individual trials, sequential runs use the first incomplete
trial in each running experiment.
Each experiment has a **Delete** button. An exec-capable agent is required;
confirming removes the entire experiment directory permanently. Running
experiments must be stopped first. The agent rechecks the manager's listing and
processes before deletion, rejects targets outside the training checkout and
symlink paths, and keeps a saved receipt so polling cannot repeat a deletion.
The server list displays the cached result below compute status,
or grey NA when the agent is inaccessible. Training controls remain in Telegram.
Select the Studio in its sidebar; website requests use that Studio’s registered
agent without changing any Telegram user’s selection. Website status requests do not send Telegram notifications; their results remain
saved in the agent queue.
All Cloudflare `/exec`, `/train_single`, startup/recovery commands, dashboard Commands, files, and logs now execute through the registered Studio agent. Lightning is used only for compute power/status, with no command-execution API fallback. Install a command-capable agent in each Studio and add its launcher to `~/.lightning_studio/on_start.sh`. The [complete bundled-agent setup](README.md#install-a-command-agent-in-every-studio) contains all files, copy/configuration commands, and boot-hook code. Existing project-specific agents must advertise `exec` (start them with `--allow-exec`) to service commands and file RPCs. If automatic startup
execution was previously enabled, `/startup_cmd_off STUDIO` disables that setting
while leaving current work running. No settings are changed by this integration.

## Deploy on the existing central service

From this repository:

```bash
cd /home/abbas/Desktop/Codes/DistTrainer/serverless/cloudflare
npm ci
npm run db:migrate
npm run deploy
```

`db:migrate` applies the additive `0002_training_agents.sql` migration to the
configured remote D1 database. Apply it **before** deploying this code. It does
not alter existing Studio state, jobs, notes, Lightning logins, or recovery settings.
Use the same Worker, database, bot token, and Telegram webhook as the existing
deployment; no new bot, webhook, or Worker secrets are needed. If local configuration
is missing, follow [the existing setup guide](README.md#1-install-and-configure)
first. Add each Studio's alias/resource IDs to `config.local.json`, preserving
existing entries, and run `npm run configure` and `npm run secrets` if that
configuration changed. `commandToRun` is optional for agent training controls.

Register a unique agent ID against each configured **Studio alias**:

Alternatively, use the website’s **+ Add Studio** and **Settings** forms. You can
create/edit Studio connections there, register an agent with a custom or generated
token, replace a token, and enable/disable the agent. Web-created Studios and agents
are available to Telegram and scheduled controls immediately. After changing a token,
update the agent environment in its Studio while keeping its ID and journal. The
website shows generated tokens once; it does not rewrite `agents.local.json`.

```bash
npm run agent:register -- spiking-acc2 studio_acc2 --remote
npm run agent:register -- spiking-second YOUR_OTHER_STUDIO_ALIAS --remote
```

Only run the second command when configuring another Studio. Replace aliases with
names from your `config.local.json` or `/list`. Agent IDs must start with an ASCII
letter or digit and contain 1–128 letters, digits, dots, underscores, or hyphens.
Each Studio has one registration. Registration generates a separate 256-bit random
token and saves it under the agent ID in Git-ignored `agents.local.json` (mode 0600).
Only the SHA-256 digest goes into D1. Tokens are never printed or passed in command
arguments. Keep this private file; repeated registration reuses its token and does
not enable a disabled agent. Registration refuses changing an existing Studio
mapping or token. If a network error occurs, rerun the same command; the saved
local token survives. Use `--local` instead of `--remote` only for local development.

Back up the D1 database and private registration file appropriately. To revoke an
agent, set its `training_agents.enabled` to `0` with your authenticated D1 admin
tools; re-enable with `1`. Revocation blocks polls/results without deleting pending
requests. Coordinate any explicit token replacement on both sides. Never delete a
registration/journal and reissue unresolved work merely because an agent is offline.

## Connect the existing Spiking_RL agent

The agent and its documentation were inspected read-only over the existing
`lightning_acc2` SSH alias at:

```text
/teamspace/studios/this_studio/Spiking_RL/studio_agent.py
/teamspace/studios/this_studio/Spiking_RL/serverRunner/STUDIO_AGENT.md
```

On that Studio, open a separate terminal or a persistent tmux session:

```bash
tmux new -s disttrainer-agent
cd /teamspace/studios/this_studio/Spiking_RL
export DISTTRAINER_SERVER_URL='https://disttrainer-cloudflare.yaratermial.workers.dev'
export DISTTRAINER_AGENT_ID='spiking-acc2'
read -rsp 'Agent token from private agents.local.json: ' DISTTRAINER_AGENT_TOKEN
export DISTTRAINER_AGENT_TOKEN
python3 studio_agent.py --allow-exec
```

Enter **only** the token at `spiking-acc2.token` from your private local file at the
hidden prompt. Do not send it through Telegram, commit it, or put it in argv/shell
history. Use the root HTTPS Worker URL, without `/api` or `/dashboard`. Starting the
agent alone does not start or stop training. Detach tmux with Ctrl+B then D.
For other Studios, use their project path, registered ID, and unique token.

The URL above was read from this bot's registered webhook during implementation.
If the deployment URL changes, use its new origin; `npm run webhook -- info`
reads the current receiver without modifying it.

Preserve `.disttrainer-agent/AGENT_ID/` and run only one agent per ID, including
across supervisor restarts. The journal prevents repeated execution. The agent
continues independently of training, but needs restarting after Studio compute
stops (configure your Studio's own boot/supervisor mechanism if desired). A
disconnected agent cannot start stopped compute; existing Studio power controls
remain responsible for that.

The `/api/agents/*` paths must reach the Worker directly. Exempt those paths from
any external Cloudflare Access/browser-login/redirect/challenge policy, while
keeping the application's bearer authentication. No dashboard cookie is required.
The agent rejects redirects, invalid TLS certificates, and HTML login responses.
Do not put the agent token in a URL. A normal unauthenticated request returns JSON
HTTP 401, never a login page. `/health` alone does not prove agent connectivity.

For a `workers.dev` URL, the Python agent must send an application User-Agent:

```python
"User-Agent": "DistTrainer-Studio-Agent/1.0"
```

Add it to `Transport.headers` in `studio_agent.py`. Cloudflare can reject Python
urllib's default User-Agent with HTTP 403 / error 1010 before the Worker runs.
This managed-hostname check cannot be disabled through your zone's settings;
Cloudflare recommends identifying your application with a descriptive User-Agent.
See [Cloudflare error 1010](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-1xxx-errors/error-1010/).
The existing agent on `lightning_acc2` has this header. Restart only its agent
process after a source update; training continues independently. A credential-free
POST to the poll endpoint should return JSON 401 rather than Cloudflare 403.

## Use Telegram

Only the configured `chatId` and `allowedUserIds` may control agents. Selection is
stored separately for each authorized user in that chat, surviving Worker restarts.
No implicit default target is used. Switching targets never reroutes queued work.

```text
/agents
/agent spiking-acc2
/training_status
/training_config
```

Those commands list/select/read state without starting or stopping training.
After verifying the selected target, use:

| Command | Behavior |
| --- | --- |
| `/training_start` | Start training using the default configuration |
| `/training_start {"config":"conf.json"}` | Start with an explicit configuration |
| `/training_resume` | Start with `resume: true` |
| `/training_resume {"config":"conf.json"}` | Resume with an explicit configuration |
| `/training_stop {"timeout":10}` | Stop this checkout's training; keep Studio compute running |
| `/training_config {"path":"conf.json"}` | Read configuration; default path is `conf.json` |
| `/training_set {"key":"learning_rate","value":0.001}` | Set a typed JSON value for future launches |
| `/training_set {"key":"new_key","value":true,"create":true,"config":"conf.json"}` | Create a key in an explicit configuration |
| `/training_logs {"path":"logs/train.log","lines":100}` | Read a project log tail; 1–1000 lines |
| `/training_result tg-123456` | Inspect a saved command/result by the ID in the queued reply |
| `/training_help` | Show syntax and examples |

Arguments are JSON objects, preserving strings, booleans, arrays, objects, nulls,
and numeric values. The agent enforces project path/symlink boundaries and invokes
the existing `manager.py`. There are no live pause or checkpoint actions.
`/training_exec {"argv":["python3","-V"],"cwd":"."}` is rejected unless the
agent advertises `exec`, which requires explicitly starting it with `--allow-exec`.
It passes an argument array without an implicit shell. Enable exec for website Commands, files, logs, and configured workload launches; these run as the Studio user. Preserve the project agent and its journal when retaining richer training controls.

## Delivery, outages, and results

- Polls authenticate a bearer token against the exact agent ID in the URL.
  Registrations, observed capabilities, host/project metadata, and last contact
  are stored in D1. Requests receive JSON with `Cache-Control: no-store`.
- Telegram requests save the selected agent, action/arguments, chat, user, message,
  update ID, and expiry before acknowledging. Duplicate webhook updates cannot
  reroute a command, refresh its expiry, or overwrite its contents.
- Commands expire **five minutes after queueing**. Undelivered expired requests
  are saved as failures and reported without execution. The agent also checks
  expiry immediately before execution. Expiry uses server/Studio Unix clocks;
  keep their clocks synchronized.
- Polls return the oldest unresolved command. Redelivery preserves its ID,
  arguments, and expiry exactly. Once delivered, it remains unresolved until its
  agent submits a result, even after expiry. A later command cannot bypass it.
  Unsupported undelivered work expires instead of silently being executed.
- Results are acknowledged with `{"accepted":true}` only after D1 stores them.
  Repeated submissions are accepted; the first saved result wins. Notification
  failures do not repeat execution. Commands/results are retained without automatic
  deletion, including after notification; plan an explicit archival policy for
  long-lived deployments.
- An `indeterminate` result means the command **might already have changed
  training**. It is reported clearly and never retried with a fresh ID. Inspect
  `/training_status` before deliberately submitting another request. A delivered
  command with no result stays unresolved, rather than being guessed failed.
- Agents poll every two seconds and back off up to 60 seconds during outages.
  Training commands normally reach an idle connected agent on its next poll.
  A last contact over 30 seconds old is displayed as disconnected **unless** a
  delivered command is awaiting a result; then the display says executing or
  disconnected. Polling pauses during execution (normally up to 120 seconds,
  configurable to 600), so heartbeat silence does not prove failure. Result
  submissions also update last contact.
- Each two-second idle agent makes roughly **43,200 requests/day**, with D1 reads
  and heartbeat writes per poll. This scales with the number of Studios; check
  your Cloudflare request/D1 allowances before running a fleet. You can add
  `--poll-interval 10` to agent startup to reduce load at the cost of latency.
  This implementation answers polls immediately; it does not hold long polls open.
- Results trigger an immediate background Telegram notification, with minute cron
  as fallback. Output is sent as plain text in Unicode-safe chunks of at most
  3,500 UTF-16 units. Result-triggered invocations send at most four chunks;
  shared Studio/cron ticks send one chunk to reserve subrequests for power controls
  and Lightning session refreshes. Each saves progress;
  longer output continues on later cron ticks. Telegram errors back off. A crash
  between sending and saving progress can duplicate a message chunk, never a
  training execution. Agent-truncated output and timeouts are labeled. Telegram
  previews cap output at 65,536 code points; complete submitted results remain in
  D1. The endpoint accepts result JSON up to 4 MiB; unusually large serialized
  configuration output may need a smaller config file. `/training_result` gives
  a shorter preview. Notifications stop if the requesting user/chat is revoked.

## Local verification

```bash
cd /home/abbas/Desktop/Codes/DistTrainer/serverless/cloudflare
npm test
npm run test:runtime
```

Tests use isolated fake agents, mocked Telegram calls, temporary SQLite files,
and a compiled Worker with local D1. All runtime-test outbound requests are blocked.
They cover authentication, per-user target routing, immutable redelivery,
duplicate webhook/results, concurrent polls, expiry, disconnected/busy Studios,
Worker/database restarts, indeterminate results, typed config/log controls,
notification progress/retries, registration, and existing power/dashboard features.
No live agent is started, no training is signaled, and no remote state is changed.
Runtime testing needs permission to bind a loopback socket. Set
`WRANGLER_LOG_PATH=/tmp/disttrainer-wrangler.log` if the default log path is read-only.
