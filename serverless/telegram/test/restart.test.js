import test from 'node:test';
import assert from 'node:assert/strict';
import { runtime } from './runtime.js';

const now = 1800000000000;
const settings = { chatId: '-100123', allowedUserIds: ['42'], studios: {
  main: { authMode: 'session', sessionId: 'default', teamspaceId: 'team', studioId: 'studio' },
} };

test('Telegram restart persists shutdown/startup and preserves recovery and notes', async () => {
  let phase = 'Running';
  const calls = [];
  const s = await runtime(settings, { clientFactory: () => ({
    status: async () => ({ phase, ready: phase === 'Running' }),
    stop: async () => { calls.push('stop'); phase = 'Stopping'; },
    start: async () => { calls.push('start'); phase = 'Pending'; },
  }) });
  s.sqlite.prepare("INSERT INTO studios (name, mode, options, next_check) VALUES ('main', 'session', ?, 0)")
    .run(JSON.stringify({ startupCommand: false, note: 'Keep me' }));
  await s.send('/restart_single@mybot main', 1, {}, now);
  await s.send('/restart_single@mybot main', 1, {}, now);
  await s.tick(now + 60000);
  assert.deepEqual(calls, ['stop']);
  phase = 'Stopped';
  await s.tick(now + 120000);
  assert.deepEqual(calls, ['stop', 'start']);
  phase = 'Running';
  await s.tick(now + 180000);
  assert.deepEqual(calls, ['stop', 'start']);
  assert.match(s.messages.at(-1), /restarted and running/);
  const state = s.sqlite.prepare('SELECT * FROM studios').get();
  assert.equal(state.mode, 'session');
  assert.deepEqual(JSON.parse(state.options), { startupCommand: false, note: 'Keep me' });
});

test('Telegram restart leaves stopped Studios alone and can be cancelled by pause', async () => {
  let phase = 'Stopped';
  const calls = [];
  const s = await runtime(settings, { clientFactory: () => ({
    status: async () => ({ phase, ready: phase === 'Running' }),
    stop: async () => { calls.push('stop'); phase = 'Stopping'; },
    start: async () => calls.push('start'),
  }) });
  await s.send('/restart_all', 1, {}, now);
  assert.deepEqual(calls, []);
  assert.match(s.messages.at(-1), /already stopped/);
  phase = 'Running';
  await s.send('/restart main', 2, {}, now + 1000);
  await s.send('/pause main', 3, {}, now + 2000);
  phase = 'Stopped';
  await s.tick(now + 120000);
  assert.deepEqual(calls, ['stop']);
  assert.match(s.sqlite.prepare("SELECT error FROM jobs WHERE id = '2:main'").get().error, /Cancelled by pause/);
});
