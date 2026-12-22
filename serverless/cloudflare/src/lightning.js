// HTTP contracts follow lightning-sdk 2026.11.20 (Lightning-AI/sdk).
// Keep provider-specific API details here so the scheduler stays independent.
const ORIGIN = "https://platform.lightning.ai";
const tokens = new Map();

export function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

export function trainingCommand(studio, receipt, directory = `/teamspace/studios/this_studio/.disttrainer/${studio.studioId}`) {
  const script = `set -eu
mkdir -p ${shellQuote(directory + "/receipts")}
exec 9>${shellQuote(`/tmp/disttrainer-${studio.studioId}.lock`)}
if ! flock -n 9; then exit 0; fi
if [ -f ${shellQuote(directory + "/receipts/" + receipt)} ]; then exit 0; fi
touch ${shellQuote(directory + "/receipts/" + receipt)}
exec bash -lc ${shellQuote(studio.commandToRun)} >>${shellQuote(directory + "/training.log")} 2>&1`;
  return `bash -lc ${shellQuote(script)}`;
}

export function executionCommand(command, receipt, directory, workingDirectory = '/teamspace/studios/this_studio') {
  // Use a per-job lock: shell commands can run alongside training and each
  // other, but an ambiguous HTTP response must not launch the same job twice.
  const script = `set -eu
mkdir -p ${shellQuote(directory + '/receipts')} ${shellQuote(directory + '/commands')}
exec 9>${shellQuote(directory + '/commands/' + receipt + '.lock')}
if ! flock -n 9; then exit 0; fi
if [ -f ${shellQuote(directory + '/receipts/exec-' + receipt)} ]; then exit 0; fi
cd ${shellQuote(workingDirectory)}
touch ${shellQuote(directory + '/receipts/exec-' + receipt)}
set +e
bash -lc ${shellQuote(command)} >>${shellQuote(directory + '/commands/' + receipt + '.log')} 2>&1
code=$?
printf '%s\\n' "$code" >${shellQuote(directory + '/commands/' + receipt + '.exit.tmp')}
mv ${shellQuote(directory + '/commands/' + receipt + '.exit.tmp')} ${shellQuote(directory + '/commands/' + receipt + '.exit')}
exit "$code"`;
  return `bash -lc ${shellQuote(script)}`;
}

// Job IDs are internally generated ASCII. Hex encoding is deterministic across
// cold invocations and keeps receipts/logs a single safe file name.
function jobReceipt(id) {
  return Array.from(id, char => char.charCodeAt(0).toString(16).padStart(2, '0')).join('');
}

export function statusFromResponse(body) {
  const inUse = body.inUse;
  const requested = body.requested;
  const terminal = instance => !instance || /_(STOPPED|FAILED|DELETED)$/.test(instance.phase ?? "");
  const instance = terminal(inUse) && requested && !terminal(requested) ? requested : inUse;
  const phase = instance?.phase?.replace("CLOUD_SPACE_INSTANCE_STATE_", "") ?? "STOPPED";
  const names = { RUNNING: "Running", STOPPED: "Stopped", STOPPING: "Stopping", FAILED: "Failed", DELETED: "Deleted", PENDING: "Pending", IMAGE_BUILDING: "Pending" };
  return {
    phase: names[phase] ?? "Unknown",
    // A running instance can still be restoring its persistent filesystem.
    ready: phase === "RUNNING" && instance?.startupStatus?.topUpRestoreFinished !== false
  };
}

export class LightningClient {
  constructor(studio, fetcher, sessionAuth) {
    this.studio = studio;
    this.fetcher = (...args) => fetcher(...args);
    this.sessionAuth = sessionAuth;
    this.path = `/v1/projects/${encodeURIComponent(studio.teamspaceId)}/cloudspaces/${encodeURIComponent(studio.studioId)}`;
  }

  async authorization(refresh = false, rejected = null) {
    const { apiKey, userID, authMode } = this.studio;
    if (authMode === 'session') {
      if (!this.sessionAuth) throw new Error('Lightning session authentication is not configured');
      return `Bearer ${await this.sessionAuth.token(this.studio.sessionId ?? 'default', refresh ? rejected : null)}`;
    }
    if (authMode === "basic") return `Basic ${base64(`${userID}:${apiKey}`)}`;
    const held = tokens.get(apiKey);
    if (!refresh && held && held.expiresAt > Date.now() + 60000) return `Bearer ${held.token}`;
    const response = await this.fetcher(`${ORIGIN}/oidc/token`, {
      method: "POST", redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `grant_type=client_credentials&client_secret=${encodeURIComponent(apiKey)}`
    });
    if (!response.ok) throw new Error(`Lightning token exchange: HTTP ${response.status}`);
    const result = await response.json();
    if (!result.access_token || !(result.expires_in > 0)) throw new Error("Lightning token exchange returned an invalid token");
    tokens.set(apiKey, { token: result.access_token, expiresAt: Date.now() + result.expires_in * 1000 });
    return `Bearer ${result.access_token}`;
  }

  async request(endpoint, method = "GET", body, refresh = false, rejected = null) {
    const authorization = await this.authorization(refresh, rejected);
    const response = await this.fetcher(`${ORIGIN}${this.path}${endpoint}`, {
      method, redirect: "manual",
      headers: { Authorization: authorization, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    if (response.status === 401 && !refresh && this.studio.authMode !== "basic") {
      return this.request(endpoint, method, body, true, authorization.slice(7));
    }
    // Do not include response bodies: they can contain credentials or command output.
    if (!response.ok) throw new Error(`Lightning ${endpoint}: HTTP ${response.status}`);
    const text = await response.text();
    return text ? JSON.parse(text) : {};
  }

  async status() { return statusFromResponse(await this.request("/codestatus")); }

  async start() {
    return this.request("/start", "POST", { computeConfig: {
      name: this.studio.machine ?? "cpu-4", spot: this.studio.interruptible ?? false
    } });
  }

  async stop() { return this.request("/stop", "POST"); }

  async train(options, id) {
    let command = this.studio.commandToRun;
    if (options.forceNewRun) command += " --forcenewrun";
    if (Object.hasOwn(options, "config")) command += ` --forceconfig --config ${shellQuote(JSON.stringify(options.config))}`;
    return this.submit(trainingCommand({ ...this.studio, commandToRun: command }, jobReceipt(id)));
  }

  async execute(command, id) {
    const receipt = jobReceipt(id);
    const directory = `/teamspace/studios/this_studio/.disttrainer/${this.studio.studioId}`;
    const sessionName = await this.submit(executionCommand(command, receipt, directory));
    return { sessionName, logPath: `${directory}/commands/${receipt}.log` };
  }

  async submit(command) {
    const result = await this.request("/execute", "POST", {
      command,
      detached: true
    });
    if (!result.sessionName) throw new Error("Lightning did not return a detached command session");
    return result.sessionName;
  }

  // Short, bounded file RPCs use the SDK's synchronous execute response.
  // User commands continue through the detached, durable job path above.
  async run(command) {
    const result = await this.request('/execute', 'POST', { command, detached: false });
    if (result.exitCode !== 0 || typeof result.output !== 'string') {
      throw new Error('Lightning file command failed');
    }
    return result.output;
  }
}

function base64(value) {
  if (/[^\x00-\x7f]/.test(value)) throw new Error("Basic credentials must be ASCII");
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let result = "";
  for (let i = 0; i < value.length; i += 3) {
    const a = value.charCodeAt(i), b = value.charCodeAt(i + 1) || 0, c = value.charCodeAt(i + 2) || 0;
    result += alphabet[a >> 2] + alphabet[((a & 3) << 4) | (b >> 4)] +
      (i + 1 < value.length ? alphabet[((b & 15) << 2) | (c >> 6)] : "=") +
      (i + 2 < value.length ? alphabet[c & 63] : "=");
  }
  return result;
}
