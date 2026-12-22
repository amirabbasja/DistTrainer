import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, readFile, mkdir, symlink, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileOperation, MAX_FILE_BYTES } from '../src/files.js';
import { executionCommand, LightningClient } from '../src/lightning.js';

const exec = promisify(execFile);
const client = { run: async command => (await exec('bash', ['-c', command], { maxBuffer: 4 * 1024 * 1024, timeout: 10000 })).stdout };

test('real file RPC lists hidden files, reads quoted Unicode names, and atomically saves with backups and conflicts', async () => {
  const root = await mkdtemp(`${tmpdir()}/disttrainer-files-`);
  const name = "it's a $(touch INJECTED) 配置.config";
  const path = `${root}/${name}`;
  const original = '[training]\nname = "baseline"\n';
  try {
    await mkdir(`${root}/folder`);
    await writeFile(path, original, { mode: 0o640 });
    await writeFile(`${root}/.config`, 'hidden = true\n');
    const listing = await fileOperation(client, 'list', root, { path: root });
    assert.equal(listing.parent, null);
    assert.equal(listing.entries[0].name, 'folder');
    assert.ok(listing.entries.some(entry => entry.name === '.config'));
    const opened = await fileOperation(client, 'read', root, { path: name });
    assert.equal(opened.content, original);
    assert.match(opened.revision, /^[a-f0-9]{64}$/);
    const content = 'description = "it\'s edited"\nvalue = "$(touch INJECTED)"\nسلام\n';
    const result = await fileOperation(client, 'write', root, { path, content, revision: opened.revision });
    assert.equal(await readFile(path, 'utf8'), content);
    assert.equal(await readFile(result.backup, 'utf8'), original);
    assert.equal((await stat(path)).mode & 0o777, 0o640);
    assert.equal((await stat(result.backup)).mode & 0o777, 0o600);
    await assert.rejects(stat(`${root}/INJECTED`), { code: 'ENOENT' });
    await assert.rejects(fileOperation(client, 'write', root, { path, content: 'overwrite', revision: opened.revision }), error => error.status === 409);
    assert.equal(await readFile(path, 'utf8'), content);
    const readBack = await fileOperation(client, 'read', root, { path });
    const noChange = await fileOperation(client, 'write', root, { path, content, revision: readBack.revision });
    assert.equal(noChange.backup, null);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('file RPC blocks traversal, external symlinks, binary and oversized files', async () => {
  const directory = await mkdtemp(`${tmpdir()}/disttrainer-paths-`);
  const root = `${directory}/root`;
  try {
    await mkdir(root);
    await writeFile(`${directory}/secret`, 'private');
    await symlink(`${directory}/secret`, `${root}/outside`);
    await writeFile(`${root}/binary`, Buffer.from([0, 1, 2]));
    await writeFile(`${root}/large`, 'a'.repeat(MAX_FILE_BYTES + 1));
    for (const path of ['../secret', `${directory}/secret`, 'outside']) {
      await assert.rejects(fileOperation(client, 'read', root, { path }), error => error.status === 403);
    }
    assert.equal((await fileOperation(client, 'list', root, { path: root })).entries.find(entry => entry.name === 'outside').type, 'blocked');
    await assert.rejects(fileOperation(client, 'read', root, { path: 'binary' }), error => error.status === 415);
    await assert.rejects(fileOperation(client, 'read', root, { path: 'large' }), error => error.status === 413);
    await assert.rejects(fileOperation(client, 'read', root, { path: 'missing' }), error => error.status === 404);
    await assert.rejects(fileOperation(client, 'read', root, { path: root }), error => error.status === 400);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('concurrent saves from the same revision permit one writer and preserve the original', async () => {
  const root = await mkdtemp(`${tmpdir()}/disttrainer-save-race-`);
  try {
    const path = `${root}/.config`;
    await writeFile(path, 'original');
    const opened = await fileOperation(client, 'read', root, { path });
    const results = await Promise.allSettled(['first', 'second'].map(content => fileOperation(client, 'write', root, { path, content, revision: opened.revision })));
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(results.find(result => result.status === 'rejected').reason.status, 409);
    assert.equal(await readFile(results.find(result => result.status === 'fulfilled').value.backup, 'utf8'), 'original');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('save rejects a backup directory symlink before creating anything outside the root', async () => {
  const directory = await mkdtemp(`${tmpdir()}/disttrainer-backup-boundary-`);
  try {
    const root = `${directory}/root`, outside = `${directory}/outside`;
    await mkdir(root); await mkdir(outside);
    await writeFile(`${root}/.config`, 'original');
    await symlink(outside, `${root}/.disttrainer`);
    const opened = await fileOperation(client, 'read', root, { path: '.config' });
    await assert.rejects(fileOperation(client, 'write', root, { path: '.config', content: 'edited', revision: opened.revision }), error => error.status === 403);
    await assert.rejects(stat(`${outside}/backups`), { code: 'ENOENT' });
    assert.equal(await readFile(`${root}/.config`, 'utf8'), 'original');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('shell logs include stderr, bounded tails, nonzero exit codes, and remain deduplicated', async () => {
  const root = await mkdtemp(`${tmpdir()}/disttrainer-logs-`);
  try {
    const command = executionCommand('printf "hello\\n"; printf "error\\n" >&2; exit 7', 'first', root, root);
    await assert.rejects(exec('bash', ['-c', command]), error => error.code === 7);
    await exec('bash', ['-c', command]);
    const log = await fileOperation(client, 'log', root, { path: `${root}/commands/first.log` });
    assert.match(log.output, /hello\nerror\n$/);
    assert.equal(log.exitCode, 7);
    assert.equal(log.running, false);
    assert.equal(log.output.match(/hello/g).length, 1);
    await writeFile(`${root}/commands/long.log`, 'x'.repeat(100000));
    const tail = await fileOperation(client, 'log', root, { path: `${root}/commands/long.log` });
    assert.equal(tail.output.length, 65536);
    assert.equal(tail.truncated, true);
    assert.equal(tail.running, true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('short file commands use the synchronous Lightning response and reject failed commands', async () => {
  const studio = { authMode: 'session', teamspaceId: 'team', studioId: 'studio' };
  const calls = [];
  const adapter = new LightningClient(studio, async (url, options) => {
    calls.push({ url, ...options });
    return Response.json({ exitCode: 0, output: '{"content":"text"}\n' });
  }, { token: async () => 'private-token' });
  assert.equal(await adapter.run('python3 -c script'), '{"content":"text"}\n');
  assert.deepEqual(JSON.parse(calls[0].body), { command: 'python3 -c script', detached: false });
  const failed = new LightningClient(studio, async () => Response.json({ exitCode: 1, output: 'PRIVATE' }), { token: async () => 'token' });
  await assert.rejects(failed.run('x'), error => !error.message.includes('PRIVATE'));
});
