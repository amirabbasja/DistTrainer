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
  constructor(studio, fetcher = fetch) {
    this.studio = studio;
    // Workers' native fetch requires the global receiver, even when stored on a client.
    this.fetcher = fetcher.bind(globalThis);
    this.path = `/v1/projects/${encodeURIComponent(studio.teamspaceId)}/cloudspaces/${encodeURIComponent(studio.studioId)}`;
  }

  async authorization(refresh = false) {
    const { apiKey, userID, authMode } = this.studio;
    if (authMode === "basic") return `Basic ${btoa(`${userID}:${apiKey}`)}`;
    const held = tokens.get(apiKey);
    if (!refresh && held && held.expiresAt > Date.now() + 60000) return `Bearer ${held.token}`;
    const response = await this.fetcher(`${ORIGIN}/oidc/token`, {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(15000),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "client_credentials", client_secret: apiKey }).toString()
    });
    if (!response.ok) throw new Error(`Lightning token exchange: HTTP ${response.status}`);
    const result = await response.json();
    if (!result.access_token || !(result.expires_in > 0)) throw new Error("Lightning token exchange returned an invalid token");
    tokens.set(apiKey, { token: result.access_token, expiresAt: Date.now() + result.expires_in * 1000 });
    return `Bearer ${result.access_token}`;
  }

  async request(endpoint, method = "GET", body, refresh = false) {
    const authorization = await this.authorization(refresh);
    const response = await this.fetcher(`${ORIGIN}${this.path}${endpoint}`, {
      method, redirect: "manual", signal: AbortSignal.timeout(15000),
      headers: { Authorization: authorization, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    if (response.status === 401 && !refresh && this.studio.authMode !== "basic") {
      await response.body?.cancel();
      return this.request(endpoint, method, body, true);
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
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id));
    const receipt = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
    const result = await this.request("/execute", "POST", {
      command: trainingCommand({ ...this.studio, commandToRun: command }, receipt),
      detached: true
    });
    if (!result.sessionName) throw new Error("Lightning did not return a detached command session");
    return result.sessionName;
  }
}
