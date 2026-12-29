import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { readSetup, SetupError } from '../scripts/setup.mjs';
import { uploadSecrets } from '../scripts/secrets.mjs';
import { baseSettings } from './helpers.js';

const fakeSecrets = { TELEGRAM_BOT_TOKEN: '123456:PRIVATE_TOKEN', TELEGRAM_WEBHOOK_SECRET: 'a'.repeat(64), LIGHTNING_IMPORT_SECRET: 'b'.repeat(64) };

test('setup uploads blank commands as omitted fields without changing the user file', async () => {
  const directory = await mkdtemp(`${tmpdir()}/disttrainer-setup-`);
  try {
    await writeFile(`${directory}/secrets.local.json`, JSON.stringify(fakeSecrets));
    for (const commandToRun of [undefined, '', ' \n\t']) {
      const input = { ...baseSettings, studios: { main: { ...baseSettings.studios.main, commandToRun } } };
      const contents = JSON.stringify(input);
      await writeFile(`${directory}/config.local.json`, contents);
      const { values } = await readSetup(pathToFileURL(`${directory}/`));
      assert.equal(Object.hasOwn(JSON.parse(values.BOT_CONFIG).studios.main, 'commandToRun'), false);
      assert.equal(await readFile(`${directory}/config.local.json`, 'utf8'), contents);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('invalid local files produce actionable errors without including secret values', async () => {
  const directory = await mkdtemp(`${tmpdir()}/disttrainer-setup-`);
  try {
    const root = pathToFileURL(`${directory}/`);
    await writeFile(`${directory}/config.local.json`, '{"private":"PRIVATE_VALUE"');
    await assert.rejects(readSetup(root), error => error instanceof SetupError && /valid JSON/.test(error.message) && !/PRIVATE/.test(error.message));
    await writeFile(`${directory}/config.local.json`, JSON.stringify(baseSettings));
    await writeFile(`${directory}/secrets.local.json`, JSON.stringify({ ...fakeSecrets, TELEGRAM_BOT_TOKEN: 'PRIVATE_BAD_TOKEN' }));
    await assert.rejects(readSetup(root), error => /TELEGRAM_BOT_TOKEN/.test(error.message) && !/PRIVATE_BAD_TOKEN/.test(error.message));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('setup uploads a separate dashboard key and validates it without echoing values', async () => {
  const directory = await mkdtemp(`${tmpdir()}/disttrainer-dashboard-setup-`);
  try {
    const root = pathToFileURL(`${directory}/`);
    await writeFile(`${directory}/config.local.json`, JSON.stringify(baseSettings));
    await writeFile(`${directory}/secrets.local.json`, JSON.stringify({ ...fakeSecrets, DASHBOARD_SECRET: 'c'.repeat(64) }));
    assert.equal((await readSetup(root)).values.DASHBOARD_SECRET, 'c'.repeat(64));
    await writeFile(`${directory}/secrets.local.json`, JSON.stringify({ ...fakeSecrets, DASHBOARD_SECRET: 'c'.repeat(64), DASHBOARD_PASSWORD: 'fake-local-password' }));
    assert.equal((await readSetup(root)).values.DASHBOARD_PASSWORD, 'fake-local-password');
    await writeFile(`${directory}/secrets.local.json`, JSON.stringify({ ...fakeSecrets, DASHBOARD_PASSWORD: 'short' }));
    await assert.rejects(readSetup(root), error => /DASHBOARD_PASSWORD/.test(error.message) && !/short/.test(error.message));
    await writeFile(`${directory}/secrets.local.json`, JSON.stringify({ ...fakeSecrets, DASHBOARD_SECRET: 'PRIVATE_BAD_KEY' }));
    await assert.rejects(readSetup(root), error => /DASHBOARD_SECRET/.test(error.message) && !/PRIVATE_BAD_KEY/.test(error.message));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('secret helper uses stdin, preserves useful error categories, and never echoes provider output', async () => {
  const values = { ...fakeSecrets, BOT_CONFIG: JSON.stringify(baseSettings) };
  let calls = 0;
  await uploadSecrets({ setup: async () => ({ values }), spawn: (command, args, options) => {
    calls++;
    assert.doesNotMatch(args.join(' '), /PRIVATE_TOKEN/);
    assert.deepEqual(JSON.parse(options.input), values);
    return { status: 0 };
  } });
  assert.equal(calls, 1);
  await assert.rejects(uploadSecrets({ setup: async () => ({ values }), spawn: () => ({ status: 1, stderr: 'verify your email [10034] PRIVATE_TOKEN' }) }),
    error => /email verification/.test(error.message) && !/PRIVATE_TOKEN/.test(error.message));
  await assert.rejects(uploadSecrets({ setup: async () => { throw new SetupError('Invalid config.local.json: check commandToRun.'); },
    spawn: () => assert.fail('Wrangler must not run when local validation fails') }), /commandToRun/);
});
