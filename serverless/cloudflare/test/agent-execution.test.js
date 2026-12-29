import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { AgentExecution, AgentPending } from '../src/agent-execution.js';
import { AgentStore, tokenHash } from '../src/agent-store.js';
import { Database } from '../src/database.js';
import { fileOperation } from '../src/files.js';
import { environment } from './helpers.js';
import { dashboard } from '../src/dashboard.js';
import { loadSettings, tick } from '../src/worker.js';
import { refreshTrainingStatus, cachedTrainingStatus } from '../src/training-status.js';
import { managerStatus } from './training-fixture.js';
import { deleteExperiment } from '../src/training-experiments.js';
import { Store } from '../src/store.js';

const agentDir = fileURLToPath(new URL('../agent/', import.meta.url));
async function pythonAgent(command, root) {
  const program = 'import json,sys; sys.path.insert(0,sys.argv[1]); from studio_agent import Agent; a=Agent(sys.argv[2],sys.argv[2]+"/journal",None); print(json.dumps(a.execute(json.load(sys.stdin)))); a.close()';
  return new Promise((resolve, reject) => {
    const child = spawn('python3', ['-c', program, agentDir, root]);
    let output = '', error = '';
    child.stdout.on('data', chunk => output += chunk);
    child.stderr.on('data', chunk => error += chunk);
    child.on('error', reject);
    child.on('exit', code => code ? reject(new Error(error)) : resolve(JSON.parse(output)));
    child.stdin.end(JSON.stringify(command));
  });
}
async function fixture() {
  const root = await mkdtemp(`${tmpdir()}/disttrainer-real-agent-`);
  const env = environment();
  const config = JSON.parse(env.BOT_CONFIG);
  config.studios.main.fileRoot = root;
  env.BOT_CONFIG = JSON.stringify(config);
  env.DB.sqlite.prepare('INSERT INTO training_agents (id, studio, token_sha256, registered_at, capabilities) VALUES (?, ?, ?, ?, ?)')
    .run('agent-main', 'main', await tokenHash('fake-agent-token'), Date.now(), '["exec"]');
  const db = new Database(env.DB), store = new AgentStore(db);
  const execute = async () => {
    const command = await store.poll('agent-main', ['exec'], Date.now());
    assert.ok(command);
    const result = await pythonAgent(command, root);
    await store.saveResult(command.id, 'agent-main', result, Date.now());
    return { command, result };
  };
  return { root, env, db, store, execute, client: id => new AgentExecution('main', config.studios.main, db, id), cleanup: () => rm(root, { recursive: true, force: true }) };
}

test('bundled Python agent validates commands, journals results, bounds output, handles timeout and prevents duplicate instances', async () => {
  await promisify(execFile)('python3', ['-m', 'unittest', 'discover', '-s', agentDir, '-p', 'test_*.py'], { timeout: 20000 });
});

test('exec-only agent reads the nested Spiking-RL manager on demand with immutable requests', async () => {
  const s = await fixture();
  try {
    await s.store.heartbeat('agent-main', { hostname: 'test', project_dir: s.root, capabilities: ['exec'] }, Date.now());
    const project = s.root + '/Spiking_RL';
    await mkdir(project);
    await writeFile(project + '/status.json', JSON.stringify(managerStatus));
    await writeFile(project + '/manager.py', `import json, sys
from pathlib import Path
assert sys.argv[1:] == ['status', '--json']
assert Path.cwd() == Path(__file__).parent
path = Path('calls')
path.write_text(path.read_text() + 'x' if path.exists() else 'x')
status = json.loads(Path('status.json').read_text())
status['running'] = Path('running').exists()
print(json.dumps(status))
`);
    const request = crypto.randomUUID();
    await assert.rejects(refreshTrainingStatus(s.db, 'main', request), AgentPending);
    await assert.rejects(refreshTrainingStatus(s.db, 'main', request), AgentPending);
    assert.equal((await s.execute()).result.status, 'succeeded');
    assert.equal((await refreshTrainingStatus(s.db, 'main', request)).state, 'inactive');
    assert.equal(await readFile(project + '/calls', 'utf8'), 'x');
    await writeFile(project + '/running', '');
    const next = crypto.randomUUID();
    await assert.rejects(refreshTrainingStatus(s.db, 'main', next), AgentPending);
    await s.execute();
    const observation = await refreshTrainingStatus(s.db, 'main', next);
    assert.equal(observation.state, 'active');
    assert.deepEqual(observation.details, managerStatus);
    assert.equal((await cachedTrainingStatus(s.db, await s.store.agent('agent-main'))).state, 'active');
    assert.equal(await readFile(project + '/calls', 'utf8'), 'xx');
  } finally { await s.cleanup(); }
});

test('real agent executes quoted shell scripts and file RPCs, including 256 KiB saves, without Lightning', async () => {
  const s = await fixture();
  try {
    const client = s.client('quoted');
    await assert.rejects(client.run('printf "%s\\n" "it\'s quoted"'), AgentPending);
    await s.execute();
    assert.match(await client.run('printf "%s\\n" "it\'s quoted"'), /it's quoted\n$/);
    const path = s.root + '/config.json';
    await writeFile(path, 'original');
    const read = s.client('read');
    await assert.rejects(fileOperation(read, 'read', s.root, { path }), AgentPending);
    await s.execute();
    const opened = await fileOperation(read, 'read', s.root, { path });
    const content = 'x'.repeat(256 * 1024);
    const save = s.client('write');
    await assert.rejects(fileOperation(save, 'write', s.root, { path, content, revision: opened.revision }), AgentPending);
    await s.execute();
    const result = await fileOperation(save, 'write', s.root, { path, content, revision: opened.revision });
    assert.equal(await readFile(path, 'utf8'), content);
    assert.equal(await readFile(result.backup, 'utf8'), 'original');
    assert.equal((await s.store.list())[0].pending, 0);
  } finally { await s.cleanup(); }
});

test('real agent deletes only the manager-listed experiment and returns the saved receipt on retry', async () => {
  const s = await fixture();
  try {
    const project = s.root + '/Spiking_RL', path = project + "/experiments/it's quoted/7";
    await mkdir(path, { recursive: true });
    await writeFile(path + '/result.json', '{"reward":1}');
    await writeFile(project + '/keep.txt', 'sibling');
    await symlink(project + '/keep.txt', path + '/external-link');
    await writeFile(project + '/status.json', JSON.stringify({ running: false, processes: [], experiments: [
      { number: '7', experiment: path, status: 'exited', pids: [] },
    ] }));
    await writeFile(project + '/manager.py', `import sys
from pathlib import Path
assert sys.argv[1:] == ['status', '--json']
calls = Path('calls')
calls.write_text(calls.read_text() + 'x' if calls.exists() else 'x')
print(Path('status.json').read_text())
`);
    const input = { number: '7', path, requestId: crypto.randomUUID() };
    await assert.rejects(deleteExperiment(s.db, 'main', input), AgentPending);
    await assert.rejects(deleteExperiment(s.db, 'main', input), AgentPending);
    assert.equal((await s.execute()).result.status, 'succeeded');
    assert.deepEqual(await deleteExperiment(s.db, 'main', input), { deleted: true, number: '7', path });
    await assert.rejects(stat(path), { code: 'ENOENT' });
    assert.equal(await readFile(project + '/keep.txt', 'utf8'), 'sibling');
    assert.equal(await readFile(project + '/calls', 'utf8'), 'x');
    assert.equal((await deleteExperiment(s.db, 'main', input)).deleted, true);
    assert.equal(await readFile(project + '/calls', 'utf8'), 'x', 'retries never rerun the deletion');
    await assert.rejects(deleteExperiment(s.db, 'main', { ...input, path: project }), error => error.status === 409);
  } finally { await s.cleanup(); }
});

test('real agent loads a bounded PNG preview, retains a stable receipt, and refuses unsafe files', async () => {
  const s = await fixture();
  try {
    const directory = s.root + "/Spiking_RL/experiments/7/trial's 2";
    await mkdir(directory, { recursive: true });
    const path = directory + '/wins_LQ.png';
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aH1sAAAAASUVORK5CYII=', 'base64');
    await writeFile(path, png);
    const preview = s.client('preview');
    await assert.rejects(fileOperation(preview, 'image', s.root, { path }), AgentPending);
    await assert.rejects(fileOperation(preview, 'image', s.root, { path }), AgentPending);
    const receipt = await s.execute();
    assert.match(receipt.command.id, /^web-training-image-/);
    const result = await fileOperation(preview, 'image', s.root, { path });
    assert.equal(result.dataUrl, 'data:image/png;base64,' + png.toString('base64'));
    assert.equal(result.size, png.length);
    assert.equal(result.path, path);
    assert.ok(result.modified > 0);
    await writeFile(path, 'changed');
    assert.equal((await fileOperation(preview, 'image', s.root, { path })).dataUrl, result.dataUrl, 'poll retries reuse the same snapshot');
    for (const [label, target, content, expected] of [
      ['missing', directory + '/absent/wins_LQ.png', null, 404],
      ['invalid', path, Buffer.from('not a PNG'), 415],
      ['oversized', path, Buffer.concat([png, Buffer.alloc(1024 * 1024)]), 413],
      ['wrong-name', directory + '/secret.txt', Buffer.from('private'), 400],
      ['escape', s.root + '/../../etc/passwd', null, 403],
    ]) {
      if (content) await writeFile(target, content);
      const client = s.client(label);
      await assert.rejects(fileOperation(client, 'image', s.root, { path: target }), AgentPending);
      await s.execute();
      await assert.rejects(fileOperation(client, 'image', s.root, { path: target }), error => error.status === expected);
    }
    await symlink('/etc/passwd', directory + '/link');
    const client = s.client('symlink');
    await assert.rejects(fileOperation(client, 'image', s.root, { path: directory + '/link' }), AgentPending);
    await s.execute();
    await assert.rejects(fileOperation(client, 'image', s.root, { path: directory + '/link' }), error => error.status === 403);
    const keep = s.client('ordinary-command');
    await assert.rejects(keep.run('printf keep'), AgentPending);
    await s.execute();
    const ordinary = await keep.run('printf keep');
    assert.match(ordinary, /keep$/);
    await new Store(s.db).cleanup(Date.now() + 86400001);
    assert.equal(s.env.DB.sqlite.prepare("SELECT count(*) n FROM training_commands WHERE id LIKE 'web-training-image-%'").get().n, 0);
    assert.equal(await keep.run('printf keep'), ordinary, 'preview cleanup preserves ordinary command receipts');
  } finally { await s.cleanup(); }
});

test('real agent refuses changed, running, external, root and symlink experiment targets', async () => {
  const s = await fixture();
  try {
    const project = s.root + '/Spiking_RL', path = project + '/experiments/7';
    await mkdir(path, { recursive: true });
    await writeFile(path + '/keep.txt', 'experiment');
    await writeFile(s.root + '/keep.txt', 'outside checkout');
    await symlink(path, project + '/alias');
    await writeFile(project + '/manager.py', "from pathlib import Path\nprint(Path('status.json').read_text())\n");
    const experiment = { number: '7', experiment: path, status: 'exited', pids: [] };
    for (const [change, requestPath, processes, expected] of [
      [{ status: 'running' }, path, [], 409],
      [{ pids: [123] }, path, [], 409],
      [{}, project + '/different', [], 409],
      [{ number: '8' }, path, [], 409],
      [{ experiment: project }, project, [], 403],
      [{ experiment: s.root }, s.root, [], 403],
      [{ experiment: project + '/alias' }, project + '/alias', [], 403],
      [{}, path, [{ command: ['python3', 'train.py', '--output-dir=' + path + '/trial1'] }], 409],
      [{}, path, [{ command: ['python3', 'train.py', '--output-dir', 'experiments/7/trial1'] }], 409],
    ]) {
      await writeFile(project + '/status.json', JSON.stringify({ running: false, processes, experiments: [{ ...experiment, ...change }] }));
      const input = { number: '7', path: requestPath, requestId: crypto.randomUUID() };
      await assert.rejects(deleteExperiment(s.db, 'main', input), AgentPending);
      assert.equal((await s.execute()).result.status, 'succeeded');
      await assert.rejects(deleteExperiment(s.db, 'main', input), error => error.status === expected);
      assert.equal(await readFile(path + '/keep.txt', 'utf8'), 'experiment');
      assert.equal(await readFile(s.root + '/keep.txt', 'utf8'), 'outside checkout');
    }
  } finally { await s.cleanup(); }
});

test('production scheduler queues shell launch through an agent, exposes logs and never calls Lightning execute', async () => {
  const s = await fixture();
  const calls = [];
  const fetcher = async (url, options) => {
    calls.push(url);
    if (url.endsWith('/codestatus')) return Response.json({ inUse: { phase: 'CLOUD_SPACE_INSTANCE_STATE_RUNNING' } });
    if (url.endsWith('/oidc/token')) return Response.json({ access_token: 'fake-access', expires_in: 3600 });
    if (url.startsWith('https://api.telegram.org/')) return Response.json({ ok: true });
    assert.fail('Unexpected outbound request: ' + url);
  };
  try {
    const config = JSON.parse(s.env.BOT_CONFIG);
    config.studios.main.authMode = 'service-account'; config.studios.main.apiKey = 'fake-key';
    s.env.BOT_CONFIG = JSON.stringify(config);
    const { Store } = await import('../src/store.js');
    const jobs = new Store(s.db), now = Date.now();
    await jobs.enqueue({ action: 'exec', targets: ['main'], options: { command: 'printf "agent output\\n"; exit 7' } }, 'web-shell-test', now);
    await tick(s.env, now, { fetcher });
    const pending = s.env.DB.sqlite.prepare('SELECT * FROM jobs').get();
    assert.equal(pending.done_at, null);
    assert.ok(JSON.parse(pending.options).agentCommandId);
    assert.equal((await s.execute()).result.status, 'succeeded');
    await tick(s.env, now + 60001, { fetcher });
    const saved = s.env.DB.sqlite.prepare('SELECT * FROM jobs').get();
    assert.ok(saved.done_at);
    const logPath = JSON.parse(saved.options).execution.logPath;
    for (let i = 0; i < 50; i++) { try { await readFile(logPath.replace('.log', '.exit')); break; } catch { await new Promise(resolve => setTimeout(resolve, 10)); } }
    const reader = s.client('log');
    await assert.rejects(fileOperation(reader, 'log', s.root, { path: logPath }), AgentPending);
    await s.execute();
    const log = await fileOperation(reader, 'log', s.root, { path: logPath });
    assert.equal(log.exitCode, 7); assert.equal(log.running, false); assert.match(log.output, /agent output/);
    assert.equal(calls.some(url => url.endsWith('/execute')), false);
  } finally { await s.cleanup(); }
});

test('dashboard file requests poll one immutable agent operation and never need the Lightning lease', async () => {
  const s = await fixture();
  try {
    s.env.DASHBOARD_SECRET = 'd'.repeat(64);
    const dependencies = { loadSettings, tick: async () => {}, clientFactory: () => assert.fail('Files must not call Lightning') };
    let cookie = '';
    const send = (path, method = 'GET', body) => dashboard(new Request('https://example.test' + path, { method,
      headers: { Cookie: cookie, ...(body === undefined ? {} : { Origin: 'https://example.test', 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), s.env, {}, dependencies);
    const login = await send('/api/login', 'POST', { secret: s.env.DASHBOARD_SECRET });
    cookie = login.headers.get('Set-Cookie').split(';')[0];
    await mkdir(s.root + '/Spiking_RL');
    await writeFile(s.root + '/Spiking_RL/conf.json', '{"algorithm":"PPO"}');
    const path = '/api/studios/main/file?path=conf.json&project=spiking-rl&requestId=' + crypto.randomUUID();
    const pending = await send(path);
    assert.equal(pending.status, 202);
    assert.deepEqual(await (await send(path)).json(), await pending.json());
    assert.equal(s.env.DB.sqlite.prepare('SELECT count(*) n FROM training_commands').get().n, 1);
    await s.execute();
    const opened = await (await send(path)).json();
    assert.equal(opened.path, s.root + '/Spiking_RL/conf.json');
    assert.equal(opened.content, '{"algorithm":"PPO"}');
    const savePath = '/api/studios/main/file?requestId=' + crypto.randomUUID();
    const body = { path: opened.path, content: '{"algorithm":"DDQN"}', revision: opened.revision };
    assert.equal((await send(savePath, 'PUT', body)).status, 202);
    assert.equal((await send(savePath, 'PUT', body)).status, 202);
    await s.execute();
    const saved = await (await send(savePath, 'PUT', body)).json();
    assert.equal(await readFile(saved.backup, 'utf8'), opened.content);
    assert.equal(await readFile(opened.path, 'utf8'), body.content);
    s.env.DB.sqlite.exec('UPDATE training_agents SET enabled=0');
    assert.equal((await send('/api/studios/main/files')).status, 409);
  } finally { await s.cleanup(); }
});
