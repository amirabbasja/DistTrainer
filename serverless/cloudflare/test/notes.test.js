import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCommand } from '../src/commands.js';
import { escapeHTML, notificationMessages } from '../src/messages.js';
import { webhook, tick } from '../src/worker.js';
import { environment, messageRequest, baseSettings } from './helpers.js';

const now = 1800000000000;
const studios = { main: baseSettings.studios.main, other: { ...baseSettings.studios.main, studioId: 'other' } };

function setup(configuredStudios = studios) {
  const env = environment({ ...baseSettings, studios: configuredStudios });
  const messages = [], calls = [];
  const dependencies = {
    clientFactory: () => ({
      status: async () => { calls.push('status'); return { phase: 'Running', ready: true }; },
      stop: async () => calls.push('stop'),
      train: async () => calls.push('train'),
    }),
    fetcher: async (url, request) => { messages.push(JSON.parse(request.body)); return Response.json({ ok: true }); },
  };
  return {
    env, messages, calls, dependencies,
    saved: name => JSON.parse(env.DB.sqlite.prepare('SELECT options FROM studios WHERE name = ?').get(name).options),
    tick: time => tick(env, time ?? now, dependencies),
    send: async (text, id, overrides = {}) => {
      const response = await webhook(messageRequest(text, id, overrides), env, now);
      await tick(env, now, dependencies);
      return response.json();
    },
  };
}

test('note commands preserve multiline text and validate usage, targets and length', () => {
  const note = 'Model_v2 <baseline> & results\n\n  owner: Amir';
  for (const prefix of ['/note', '/note@mybot', 'note']) {
    assert.deepEqual(parseCommand(`${prefix} main ${note}`, studios), {
      action: 'note', targets: ['main'], options: { note },
    });
  }
  assert.deepEqual(parseCommand('/note_delete@mybot main', studios), { action: 'note_delete', targets: ['main'], options: {} });
  for (const text of ['/note', '/note main', '/note main \n\t', '/note_delete', '/note_delete main extra']) {
    assert.throws(() => parseCommand(text, studios), /Usage:/);
  }
  for (const text of ['/note missing text', '/note __proto__ text', '/note_delete missing']) {
    assert.throws(() => parseCommand(text, studios), /Unknown or missing studio/);
  }
  assert.equal(parseCommand(`/note main ${'x'.repeat(1000)}`, studios).options.note.length, 1000);
  assert.throws(() => parseCommand(`/note main ${'x'.repeat(1001)}`, studios), /1000 characters/);
});

test('notes persist per Studio, render safely in italic status, replace and delete independently', async () => {
  const s = setup();
  const note = 'Model_v2 <b>baseline</b> & results\n\n  owner: Amir 🧪';
  await s.send(`/note main ${note}`, 1);
  await s.send('/note other Other run', 2);
  assert.deepEqual(s.calls, []);
  assert.equal(s.saved('main').note, note);
  // Recreate the runner and Store on each tick to exercise persisted state.
  await s.send('/status main', 3);
  const single = s.messages.at(-1);
  assert.equal(single.parse_mode, 'HTML');
  assert.match(single.text, /main — Running/);
  assert.ok(single.text.includes(`<i>Note: ${escapeHTML(note)}</i>`));
  assert.doesNotMatch(single.text, /other —|<b>/);
  await s.send('/status_all', 4);
  await s.tick();
  assert.match(s.messages.at(-1).text, /<i>Note: Other run<\/i>/);
  assert.ok(s.messages.at(-1).text.includes(`<i>Note: ${escapeHTML(note)}</i>`));
  await s.send('/note main Replacement', 5);
  await s.send('/note main Old duplicate', 1);
  assert.equal(s.saved('main').note, 'Replacement');
  await s.send('/note_delete main', 6);
  await s.send('/note_delete main', 7);
  assert.equal(Object.hasOwn(s.saved('main'), 'note'), false);
  assert.equal(s.saved('other').note, 'Other run');
  await s.send('/status main', 8);
  assert.doesNotMatch(s.messages.at(-1).text, /Note:|<i>/);
});

test('note commands obey the configured chat and user allowlist', async () => {
  const s = setup();
  await s.send('/note main Saved', 1);
  for (const overrides of [{ from: { id: 7 } }, { chat: { id: 9 } }, { from: { id: 42, is_bot: true } }]) {
    const response = await webhook(messageRequest('/note_delete main', 2, overrides), s.env, now);
    assert.equal(response.status, 200);
    await webhook(messageRequest('/note main Changed', 3, overrides), s.env, now);
  }
  await s.tick();
  assert.equal(s.saved('main').note, 'Saved');
  assert.equal(s.env.DB.sqlite.prepare('SELECT count(*) AS n FROM jobs').get().n, 1);
});

test('notes survive recovery, startup toggles, pause and stop without keeping training options', async () => {
  const s = setup();
  await s.send('/note main Persistent', 1);
  await s.send('/keepalive main train', 2);
  await s.send('/startup_cmd_off main', 3);
  await s.send('/pause main', 4);
  assert.equal(s.saved('main').note, 'Persistent');
  assert.equal(Object.hasOwn(s.saved('main'), 'train'), false);
  await s.send('/stop_single main', 5);
  assert.equal(s.saved('main').note, 'Persistent');
  await s.send('/start_single main', 6);
  assert.equal(s.saved('main').note, 'Persistent');
});

test('failed status checks still include the saved italic note', async () => {
  const s = setup();
  await s.send('/note main Check credentials', 1);
  s.dependencies.clientFactory = () => ({ status: async () => { throw new Error('Lightning status: HTTP 403'); } });
  await s.send('/status main', 2);
  await s.tick(now + 60000);
  await s.tick(now + 180000);
  assert.match(s.messages.at(-1).text, /main — Unavailable/);
  assert.match(s.messages.at(-1).text, /<i>Note: Check credentials<\/i>/);
  assert.equal(s.messages.at(-1).parse_mode, 'HTML');
});

test('long all-Studio status is delivered in bounded messages with intact italics and Unicode', async () => {
  const many = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`studio${i}`, { ...studios.main, studioId: `id${i}` }]));
  const s = setup(many);
  const note = '<&🧪>_'.repeat(150);
  let id = 1;
  for (const name of Object.keys(many)) await s.send(`/note ${name} ${note}`, id++);
  s.messages.length = 0;
  await s.send('/status_all', id);
  for (let i = 1; i < 10; i++) await s.tick();
  assert.ok(s.messages.length > 1);
  for (const message of s.messages) {
    assert.equal(message.parse_mode, 'HTML');
    assert.ok(plain(message.text).length <= 4096);
    assert.equal((message.text.match(/<i>/g) ?? []).length, (message.text.match(/<\/i>/g) ?? []).length);
    assert.equal(plain(message.text).isWellFormed(), true);
  }
  const combined = s.messages.map(m => plain(m.text)).join('');
  for (const name of Object.keys(many)) assert.ok(combined.includes(`${name} — Running`));
  assert.equal(combined.split(note).length - 1, 10);
  assert.equal(s.env.DB.sqlite.prepare('SELECT count(*) AS n FROM jobs WHERE notified = 0').get().n, 0);
});

function plain(html) {
  return html.replaceAll('<i>', '').replaceAll('</i>', '').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
}

test('formatting leaves plain notifications literal and splits at decoded character boundaries', () => {
  const message = 'x'.repeat(4095) + `<i>${escapeHTML('🧪<&>')}</i>`;
  const result = notificationMessages({ source: 'status', message }, '-1');
  assert.equal(result.length, 2);
  assert.equal(result.map(m => plain(m.text)).join(''), 'x'.repeat(4095) + '🧪<&>');
  assert.ok(result.every(m => plain(m.text).length <= 4096));
  assert.deepEqual(notificationMessages({ source: 'job', message: '<i>literal</i>' }, '-1'), [
    { chat_id: '-1', text: '<i>literal</i>' },
  ]);
});
