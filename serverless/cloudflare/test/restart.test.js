import test from 'node:test';
import assert from 'node:assert/strict';
import { environment, messageRequest, baseSettings } from './helpers.js';
import { webhook, tick } from '../src/worker.js';
import { parseCommand } from '../src/commands.js';

const now = 1800000000000;
function setup() {
  const env = environment();
  let phase = 'Running';
  const calls = [], messages = [];
  const client = {
    status: async () => ({ phase, ready: phase === 'Running' }),
    stop: async () => { calls.push('stop'); phase = 'Stopping'; },
    start: async () => { calls.push('start'); phase = 'Pending'; },
    train: async (options, id) => calls.push({ train: id }),
    execute: async () => { calls.push('exec'); return { logPath: '/log' }; },
  };
  return { env, client, calls, messages, setPhase: value => { phase = value; },
    send: (text, id = 1, time = now) => webhook(messageRequest(text, id), env, time),
    tick: (time = now) => tick(env, time, { clientFactory: () => client,
      fetcher: async (url, request) => { messages.push(JSON.parse(request.body).text); return Response.json({ ok: true }); } }),
    job: (id = '1:main') => env.DB.sqlite.prepare('SELECT * FROM jobs WHERE id = ?').get(id),
  };
}

test('restart aliases validate Studio targets and reject extra options', () => {
  for (const command of ['/restart main', '/restart_single@mybot main', 'restart single main', '/restart_all']) {
    assert.deepEqual(parseCommand(command, baseSettings.studios), { action: 'restart', targets: ['main'], options: {} });
  }
  for (const command of ['/restart', '/restart missing', '/restart __proto__', '/restart main train']) {
    assert.throws(() => parseCommand(command, baseSettings.studios));
  }
});

test('restart waits for shutdown and readiness, preserves settings, and runs startup command once', async () => {
  const s = setup();
  const saved = { startupCommand: true, note: 'Keep this note', forceNewRun: true };
  s.env.DB.sqlite.prepare("INSERT INTO studios (name, mode, options, next_check) VALUES ('main', 'train', ?, 0)").run(JSON.stringify(saved));
  assert.equal((await (await s.send('/restart main')).json()).text, 'Queued restart: main.');
  await s.send('/restart main');
  await s.tick();
  assert.deepEqual(s.calls, ['stop']);
  await s.tick(now + 60000);
  assert.deepEqual(s.calls, ['stop']);
  s.setPhase('Stopped');
  await s.tick(now + 120000);
  assert.deepEqual(s.calls, ['stop', 'start']);
  assert.equal(JSON.parse(s.job().options).restartStage, 'starting');
  s.setPhase('Running');
  await s.tick(now + 180000);
  await s.tick(now + 240000);
  assert.deepEqual(s.calls, ['stop', 'start', { train: 'restart:1:main' }]);
  const state = s.env.DB.sqlite.prepare('SELECT * FROM studios').get();
  assert.equal(state.mode, 'train');
  assert.deepEqual(JSON.parse(state.options), saved);
  assert.match(s.messages.at(-1), /restarted and running/);
  assert.ok(s.job().done_at);
});

test('restart on stopped compute is a no-op and needs no configured workload', async () => {
  const s = setup();
  const config = JSON.parse(s.env.BOT_CONFIG);
  delete config.studios.main.commandToRun;
  s.env.BOT_CONFIG = JSON.stringify(config);
  s.setPhase('Stopped');
  await s.send('/restart_single main');
  await s.tick();
  assert.deepEqual(s.calls, []);
  assert.match(s.messages[0], /already stopped/);
});

test('restart cancels old launches and blocks newer launches until restart completes', async () => {
  const s = setup();
  await s.send('/exec main old', 1, now - 1000);
  await s.send('/restart main', 2);
  await s.send('/exec main newer', 3, now + 1000);
  await s.tick(now + 1000);
  await s.tick(now + 2000);
  assert.deepEqual(s.calls, ['stop']);
  assert.match(s.job('1:main').error, /Cancelled by restart/);
  assert.equal(s.job('3:main').done_at, null);
  s.setPhase('Stopped');
  await s.tick(now + 61000);
  s.setPhase('Running');
  await s.tick(now + 121000);
  await s.tick(now + 122000);
  assert.deepEqual(s.calls, ['stop', 'start', 'exec']);
});

test('stop and pause cancel an in-progress restart without starting compute again', async () => {
  for (const action of ['stop', 'pause']) {
    const s = setup();
    await s.send('/restart main');
    await s.tick();
    await s.send(`/${action} main`, 2, now + 1000);
    await s.tick(now + 1000);
    s.setPhase('Stopped');
    await s.tick(now + 60000);
    assert.deepEqual(s.calls, ['stop']);
    assert.match(s.job().error, /Cancelled/);
  }
});

test('a lost start response does not cause a second stop and still runs the startup command', async () => {
  const s = setup();
  s.env.DB.sqlite.prepare("INSERT INTO studios (name, mode, options, next_check) VALUES ('main', 'off', ?, 0)").run(JSON.stringify({ startupCommand: true }));
  await s.send('/restart main');
  await s.tick();
  s.setPhase('Stopped');
  s.client.start = async () => { s.calls.push('start'); s.setPhase('Pending'); throw new Error('Response lost'); };
  await s.tick(now + 60000);
  s.setPhase('Running');
  await s.tick(now + 120000);
  assert.deepEqual(s.calls, ['stop', 'start', { train: 'restart:1:main' }]);
  assert.match(s.messages.at(-1), /restarted and running/);
});

test('restart reports failed provider state and expires without starting stopped compute', async () => {
  const s = setup();
  s.setPhase('Failed');
  await s.send('/restart main');
  for (const offset of [0, 60000, 180000]) await s.tick(now + offset);
  assert.deepEqual(s.calls, []);
  assert.match(s.messages.at(-1), /restart failed. Studio is Failed/);
  const pending = setup();
  await pending.send('/restart main');
  await pending.tick();
  pending.setPhase('Stopped');
  await pending.tick(now + 31 * 60000);
  assert.deepEqual(pending.calls, ['stop']);
  assert.match(pending.messages.at(-1), /Startup timed out/);
});
