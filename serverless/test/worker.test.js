import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { Store } from "../src/store.js";
import { parseCommand } from "../src/commands.js";
import { loadConfig } from "../src/config.js";
import { webhook, tick } from "../src/worker.js";

// Execute the production SQL against SQLite instead of mocking query results.
class D1 {
  constructor() {
    this.sqlite = new DatabaseSync(":memory:");
    this.sqlite.exec(readFileSync(new URL("../migrations/0001_initial.sql", import.meta.url), "utf8"));
  }
  prepare(sql) {
    return { bind: (...args) => ({
      first: async () => this.sqlite.prepare(sql).get(...args) ?? null,
      run: async () => this.sqlite.prepare(sql).run(...args)
    }) };
  }
  async batch(statements) {
    this.sqlite.exec("BEGIN");
    try {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      this.sqlite.exec("COMMIT");
      return results;
    } catch (error) { this.sqlite.exec("ROLLBACK"); throw error; }
  }
}

const now = 1800000000000;
const studio = { apiKey: "test-key", teamspaceId: "team-1", studioId: "studio-1", commandToRun: "python train.py" };
function setup() {
  const env = {
    DB: new D1(), TELEGRAM_BOT_TOKEN: "bot-token", TELEGRAM_WEBHOOK_SECRET: "secret_1234567890",
    CHAT_ID: "-100123", TELEGRAM_ALLOWED_USER_IDS: "42", STUDIOS_JSON: JSON.stringify({ main: studio })
  };
  let phase = "Stopped";
  const calls = [];
  const client = {
    status: async () => ({ phase, ready: phase === "Running" }),
    start: async () => { calls.push("start"); phase = "Pending"; },
    stop: async () => { calls.push("stop"); phase = "Stopped"; },
    train: async (options, id) => calls.push({ options, id })
  };
  const messages = [];
  const dependencies = {
    clientFactory: () => client,
    fetcher: async (url, options) => { messages.push(JSON.parse(options.body).text); return Response.json({ ok: true }); }
  };
  const request = (text, id = 1, overrides = {}) => new Request("https://bot.test/telegram", {
    method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": env.TELEGRAM_WEBHOOK_SECRET },
    body: JSON.stringify({ update_id: id, message: { text, chat: { id: -100123 }, from: { id: 42 }, ...overrides } })
  });
  return { env, client, calls, messages, dependencies, request, setPhase: value => { phase = value; } };
}

test("authorization rejects wrong secrets, users, groups, and non-text updates", async () => {
  const s = setup();
  const request = s.request("stop_all");
  request.headers.set("X-Telegram-Bot-Api-Secret-Token", "wrong");
  assert.equal((await webhook(request, s.env, now)).status, 403);
  for (const overrides of [{ from: { id: 7 } }, { chat: { id: 9 } }, { text: undefined }, { from: { id: 42, is_bot: true } }]) {
    assert.equal((await webhook(s.request("stop_all", 1, overrides), s.env, now)).status, 200);
  }
  assert.equal(s.env.DB.sqlite.prepare("SELECT count(*) AS n FROM jobs").get().n, 0);
});

test("malformed and unsupported updates do not schedule work", async () => {
  const s = setup();
  for (const body of ["null", "{}", "[]"]) {
    const request = s.request("start main");
    const replacement = new Request(request, { body });
    assert.equal((await webhook(replacement, s.env, now)).status, 200);
  }
  const invalid = await webhook(new Request(s.request("start main"), { body: "{" }), s.env, now);
  assert.equal(invalid.status, 400);
});

test("Telegram retries are durably deduplicated", async () => {
  const s = setup();
  await webhook(s.request("/start_single@mybot main", 5), s.env, now);
  await webhook(s.request("/start_single@mybot main", 5), s.env, now + 1000000);
  assert.equal(s.env.DB.sqlite.prepare("SELECT count(*) AS n FROM jobs").get().n, 1);
});

test("commands validate all targets and preserve JSON configuration", () => {
  const studios = { main: studio, other: studio };
  assert.deepEqual(parseCommand("stop single main", studios).targets, ["main"]);
  assert.equal(parseCommand("/keepalive_all train", studios).options.train, true);
  assert.equal(parseCommand("train_single main forever", studios).action, "keepalive");
  assert.deepEqual(parseCommand('train_single main force_config {"name": "a b", "nested": {"rate": 2}}', studios).options.config, { name: "a b", nested: { rate: 2 } });
  assert.throws(() => parseCommand("train_multiple main missing", studios), /Unknown/);
  assert.throws(() => parseCommand("train_single main force_config nope", studios), /valid JSON/);
  assert.throws(() => parseCommand("train_single main unexpected", studios), /Unsupported/);
  assert.throws(() => parseCommand("keepalive main train", { main: { ...studio, commandToRun: undefined } }), /commandToRun/);
});

test("cold ticks resume startup and launch training only after Running", async () => {
  const s = setup();
  await webhook(s.request("train_single main force_new_run"), s.env, now);
  await tick(s.env, now, s.dependencies);
  assert.deepEqual(s.calls, ["start"]);
  await tick(s.env, now + 60000, s.dependencies);
  assert.equal(s.calls.length, 1);
  s.setPhase("Running");
  await tick(s.env, now + 120000, s.dependencies);
  assert.deepEqual(s.calls[1], { id: "1:main", options: { forceNewRun: true } });
  await tick(s.env, now + 180000, s.dependencies);
  assert.equal(s.calls.length, 2);
  assert.match(s.messages.at(-1), /training command submitted/);
});

test("keepalive survives new Store instances and restarts stopped sessions", async () => {
  const s = setup();
  await webhook(s.request("keepalive main train"), s.env, now);
  await tick(s.env, now, s.dependencies);
  assert.deepEqual(s.calls, ["start"]);
  assert.equal((await new Store(s.env.DB).state("main")).mode, "train");
  s.setPhase("Running");
  await tick(s.env, now + 60000, s.dependencies);
  assert.equal(typeof s.calls.at(-1), "object");
  s.setPhase("Stopped");
  await tick(s.env, now + 6 * 60000, s.dependencies);
  assert.equal(s.calls.at(-1), "start");
});

test("stop preempts and cancels older waiting training, then disables recovery", async () => {
  const s = setup();
  await webhook(s.request("keepalive main train", 1), s.env, now);
  await tick(s.env, now, s.dependencies);
  await webhook(s.request("train_single main", 2), s.env, now + 1000);
  await tick(s.env, now + 60000, s.dependencies);
  await webhook(s.request("stop_all", 3), s.env, now + 61000);
  await tick(s.env, now + 120000, s.dependencies);
  assert.equal(s.calls.at(-1), "stop");
  assert.equal((await new Store(s.env.DB).state("main")).mode, "off");
  const oldJob = s.env.DB.sqlite.prepare("SELECT * FROM jobs WHERE id = '2:main'").get();
  assert.match(oldJob.error, /Cancelled/);
  const length = s.calls.length;
  await tick(s.env, now + 1000000, s.dependencies);
  assert.equal(s.calls.length, length);
});

test("pause cancels pending starts without stopping running compute", async () => {
  const s = setup();
  s.setPhase("Running");
  await webhook(s.request("start_all", 1), s.env, now);
  await webhook(s.request("stop_training", 2), s.env, now + 1);
  await tick(s.env, now + 60000, s.dependencies);
  assert.deepEqual(s.calls, []);
  assert.equal((await new Store(s.env.DB).state("main")).mode, "off");
  assert.equal((await new Store(s.env.DB).nextJob(now + 60000)), null);
});

test("provider failures back off, report after three attempts, and hide secrets", async () => {
  const s = setup();
  s.client.status = async () => { throw new Error("token=PRIVATE_SECRET"); };
  await webhook(s.request("status main"), s.env, now);
  for (const offset of [0, 60000, 180000]) await tick(s.env, now + offset, s.dependencies);
  assert.equal(s.messages.length, 1);
  assert.match(s.messages[0], /failed/);
  assert.doesNotMatch(s.messages[0], /PRIVATE_SECRET/);
});

test("Telegram delivery retries do not re-execute completed commands", async () => {
  const s = setup();
  s.setPhase("Running");
  await webhook(s.request("train_single main"), s.env, now);
  await tick(s.env, now, { ...s.dependencies, fetcher: async () => Response.json({ ok: false }, { status: 429 }) });
  assert.equal(s.calls.length, 1);
  await tick(s.env, now + 60000, s.dependencies);
  assert.equal(s.calls.length, 1);
  assert.equal(s.messages.length, 1);
});

test("overlapping cron invocations respect the persistent lease", async () => {
  const s = setup();
  const store = new Store(s.env.DB);
  assert.ok(await store.acquire("existing", now));
  await webhook(s.request("start_all"), s.env, now);
  await tick(s.env, now, s.dependencies);
  assert.deepEqual(s.calls, []);
  await store.release("wrong-owner");
  assert.equal(await store.acquire("other", now), null);
  await tick(s.env, now + 300000, s.dependencies);
  assert.deepEqual(s.calls, ["start"]);
});

test("missing secrets and ambiguous studio identities fail closed", () => {
  const s = setup();
  assert.throws(() => loadConfig({ ...s.env, TELEGRAM_ALLOWED_USER_IDS: "" }), /Missing/);
  assert.throws(() => loadConfig({ ...s.env, STUDIOS_JSON: JSON.stringify({ main: studio, duplicate: studio }) }), /multiple aliases/);
});
