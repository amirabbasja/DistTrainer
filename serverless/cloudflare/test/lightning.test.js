import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { LightningClient, statusFromResponse, trainingCommand, executionCommand, shellQuote } from "../src/lightning.js";

const resource = { apiKey: "service-key", teamspaceId: "team", studioId: "studio", commandToRun: "python train.py" };

test("HTTP adapter uses the SDK token, status, start, stop and detached execute contracts", async () => {
  const calls = [];
  const fetcher = async (url, options) => {
    calls.push({ url, ...options });
    if (url.endsWith("/oidc/token")) return Response.json({ access_token: "access-token", expires_in: 3600 });
    assert.equal(options.headers.Authorization, "Bearer access-token");
    if (url.endsWith("/codestatus")) return Response.json({ inUse: { phase: "CLOUD_SPACE_INSTANCE_STATE_STOPPED" } });
    if (url.endsWith("/execute")) return Response.json({ sessionName: "session-1" });
    return Response.json({});
  };
  const client = new LightningClient(resource, fetcher);
  assert.equal((await client.status()).phase, "Stopped");
  await client.start();
  await client.stop();
  await client.train({ forceNewRun: true, config: { description: "it's fine" } }, "job-1");
  assert.equal(calls.filter(call => call.url.endsWith("/oidc/token")).length, 1);
  const tokenBody = new URLSearchParams(calls[0].body);
  assert.equal(tokenBody.get("client_secret"), resource.apiKey);
  assert.equal(tokenBody.get("grant_type"), "client_credentials");
  const start = calls.find(call => call.url.endsWith("/start"));
  assert.deepEqual(JSON.parse(start.body), { computeConfig: { name: "cpu-4", spot: false } });
  const execute = JSON.parse(calls.at(-1).body);
  assert.equal(execute.detached, true);
  assert.match(execute.command, /flock -n 9/);
  assert.match(execute.command, /--forcenewrun/);
  assert.match(execute.command, /--forceconfig --config/);
});

test("expired credentials are refreshed once, and API bodies are not exposed", async () => {
  let exchanges = 0;
  let requests = 0;
  const client = new LightningClient({ ...resource, apiKey: "refresh-key" }, async url => {
    if (url.endsWith("/oidc/token")) return Response.json({ access_token: `token-${++exchanges}`, expires_in: 3600 });
    return Response.json({ secret: "PRIVATE" }, { status: ++requests === 1 ? 401 : 403 });
  });
  await assert.rejects(client.status(), error => error.message === "Lightning /codestatus: HTTP 403");
  assert.equal(exchanges, 2);
});

test('shell execution uses detached requests and reports a stable per-job log path', async () => {
  const calls = [];
  const client = new LightningClient({ ...resource, authMode: 'session' }, async (url, options) => {
    calls.push({ url, ...options });
    return Response.json({ sessionName: 'shell-session' });
  }, { token: async () => 'session-token' });
  const command = `printf '%s\\n' "it's  fine" | cat`;
  const result = await client.execute(command, '1:main');
  const directory = '/teamspace/studios/this_studio/.disttrainer/studio';
  assert.deepEqual(result, { sessionName: 'shell-session', logPath: `${directory}/commands/313a6d61696e.log` });
  assert.match(calls[0].url, /\/execute$/);
  assert.deepEqual(JSON.parse(calls[0].body), { command: executionCommand(command, '313a6d61696e', directory), detached: true });
  assert.equal(resource.commandToRun, 'python train.py');
  const invalid = new LightningClient({ ...resource, authMode: 'session' }, async () => Response.json({}), { token: async () => 'token' });
  await assert.rejects(invalid.execute(command, '1:main'), /did not return a detached command session/);
});

test('shell commands preserve scripts, capture stdout/stderr and deduplicate without the training lock', async () => {
  const directory = await mkdtemp(`${tmpdir()}/disttrainer-exec-`);
  const studioId = crypto.randomUUID();
  const exec = promisify(execFile);
  const command = `cat <<'EOF'\nit's  two spaces\nEOF\nprintf 'error output\\n' >&2\npwd\nsleep 0.1`;
  const first = executionCommand(command, 'first', directory, directory);
  const second = executionCommand('echo second', 'second', directory, directory);
  const trainingLock = `/tmp/disttrainer-${studioId}.lock`;
  const expectLog = async (receipt, expected) => {
    const log = await readFile(`${directory}/commands/${receipt}.log`, 'utf8');
    // Login-shell profiles may emit host diagnostics before the script runs.
    // The script's complete output must appear exactly once, at the end.
    assert.ok(log.endsWith(expected), log);
    assert.equal(log.split(expected).length, 2);
  };
  try {
    // Holding training's lock must not silently discard a shell command.
    await exec('bash', ['-c', `exec 8>${shellQuote(trainingLock)}; flock -n 8; ${first}`]);
    await Promise.all([exec('bash', ['-c', first]), exec('bash', ['-c', first]), exec('bash', ['-c', second])]);
    await expectLog('first', `it's  two spaces\nerror output\n${directory}\n`);
    await expectLog('second', 'second\n');
    // Race duplicate first-time requests too; only one can execute the script.
    const race = executionCommand(command, 'race', directory, directory);
    await Promise.all([exec('bash', ['-c', race]), exec('bash', ['-c', race])]);
    await expectLog('race', `it's  two spaces\nerror output\n${directory}\n`);
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(trainingLock, { force: true });
  }
});

test("transitional status prefers new requested compute and waits for restoration", () => {
  assert.deepEqual(statusFromResponse({ inUse: { phase: "CLOUD_SPACE_INSTANCE_STATE_STOPPED" }, requested: { phase: "CLOUD_SPACE_INSTANCE_STATE_PENDING" } }), { phase: "Pending", ready: false });
  assert.deepEqual(statusFromResponse({ inUse: { phase: "CLOUD_SPACE_INSTANCE_STATE_RUNNING", startupStatus: { topUpRestoreFinished: false } } }), { phase: "Running", ready: false });
  assert.equal(statusFromResponse({ inUse: { phase: "UNRECOGNIZED_PHASE" } }).phase, "Unknown");
});

test("remote shell locks prevent overlap and receipts prevent duplicate launches", async () => {
  const directory = await mkdtemp(`${tmpdir()}/disttrainer-test-`);
  const id = crypto.randomUUID();
  const output = `${directory}/result`;
  const studio = { studioId: id, commandToRun: `printf '%s\\n' ${shellQuote("it's a test")} >> ${shellQuote(output)}; sleep 0.2` };
  const exec = promisify(execFile);
  try {
    const first = trainingCommand(studio, "first", directory);
    const second = trainingCommand(studio, "second", directory);
    await Promise.all([exec("bash", ["-c", first]), exec("bash", ["-c", second])]);
    assert.equal((await readFile(output, "utf8")).trim(), "it's a test");
    // Both concurrent attempts can be retried: only the one that did not run is new.
    await exec("bash", ["-c", first]);
    await exec("bash", ["-c", second]);
    assert.equal((await readFile(output, "utf8")).trim().split("\n").length, 2);
    await exec("bash", ["-c", first]);
    await exec("bash", ["-c", second]);
    assert.equal((await readFile(output, "utf8")).trim().split("\n").length, 2);
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(`/tmp/disttrainer-${id}.lock`, { force: true });
  }
});
