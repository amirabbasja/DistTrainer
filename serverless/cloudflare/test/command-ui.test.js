import test from 'node:test';
import assert from 'node:assert/strict';
import { Script } from 'node:vm';
import { setImmediate } from 'node:timers/promises';
import { appScript } from '../src/web/app.js';
import { html } from '../src/web/html.js';
import { managerStatus } from './training-fixture.js';

// Exercise the shipped event handlers and fetch boundary without a browser dependency.
async function browser(agent, submit = () => Response.json({ id: 'shell-job', queued: true }, { status: 202 }),
  jobs = () => Response.json({ jobs: [] }), compute = {}) {
  function node(tagName) {
    return { tagName, value: '', textContent: '', hidden: false, disabled: false, dataset: {}, children: [], listeners: {},
      classList: { toggle() {} }, setAttribute() {}, scrollIntoView() {},
      append(...items) { this.children.push(...items); },
      replaceChildren(...items) { this.children = items; },
      get childElementCount() { return this.children.length; },
      addEventListener(type, listener) { this.listeners[type] = listener; } };
  }
  const nodes = new Map();
  for (const [, id] of html.matchAll(/\bid="([^"]+)"/g)) nodes.set(id, node());
  const get = id => { assert.ok(nodes.has(id), `Missing DOM element: ${id}`); return nodes.get(id); };
  const tabs = [...html.matchAll(/id="(tab-[^"]+)"[^>]*data-tab="([^"]+)"/g)].map(([, id, tab]) => {
    get(id).dataset.tab = tab;
    return get(id);
  });
  const studio = { name: 'acc2', status: 'Running', root: '/project', note: '', agent, training: compute.training };
  const other = { ...studio, name: 'other' };
  let now = Date.now();
  class Clock extends Date { static now() { return now; } }
  const requests = [];
  const timers = [];
  new Script(appScript).runInNewContext({
    document: { getElementById: get, querySelectorAll: selector => selector === '[data-tab]' ? tabs : [], createElement: node,
      documentElement: node(), addEventListener() {}, hidden: false },
    window: { addEventListener() {} }, localStorage: { getItem() {}, setItem() {} },
    setTimeout: fn => timers.push(fn), clearTimeout() {}, location: { origin: 'https://example.test' },
    crypto, URL, Date: Clock, confirm: message => compute.confirm?.(message) ?? true,
    fetch: async (path, options) => {
      requests.push({ path, options });
      if (path === '/api/session') return Response.json({ authenticated: true });
      if (path === '/api/activation') {
        const stop = JSON.parse(options.body ?? '{}').action === 'stop';
        compute.activation = { active: !stop, expiresAt: stop ? now : now + 86400000, serverNow: now };
        return Response.json({ activation: compute.activation });
      }
      if (path === '/api/studios') return Response.json({ studios: compute.multiple ? [studio, other] : [studio],
        activation: compute.activation ? { ...compute.activation, active: compute.activation.active && compute.activation.expiresAt > now, serverNow: now }
          : { active: true, expiresAt: now + 86400000, serverNow: now } });
      if (path.endsWith('/status')) return compute.status ? compute.status(path) : Response.json({ phase: 'Running', ready: true });
      if (path.endsWith('/training')) return Response.json({ agent: studio.agent, commands: [] });
      if (path.endsWith('/training-status')) return compute.refreshTraining(path, options);
      if (path.endsWith('/delete-experiment')) return compute.deleteExperiment(path, options);
      if (path.endsWith('/trial-image')) return compute.trialImage(path, options);
      if (path.endsWith('/jobs')) return jobs();
      if (path.endsWith('/action')) return submit();
      if (new URL(path, 'https://example.test').pathname.endsWith('/file')) return compute.file(path, options);
      assert.fail(`Unexpected request: ${path}`);
    },
  });
  const flush = async () => { for (let i = 0; i < 3; i++) await setImmediate(); };
  await flush();
  assert.equal(get('workspace').hidden, false);
  assert.equal(get('login-error').textContent, '');
  return { get, requests, studio, flush, advance: ms => { now += ms; },
    start: async () => { get('start-app').listeners.click(); await flush(); },
    stop: async () => { get('stop-app').listeners.click(); await flush(); },
    refreshTraining: async () => { get('refresh-training').listeners.click(); await flush(); },
    selectStudio: async index => { get('server-list').children[index].listeners.click(); await flush(); },
    tab: async name => { get('tab-' + name).listeners.click(); await flush(); },
    refresh: async () => { get('refresh').listeners.click(); await flush(); },
    poll: async () => { await timers.at(-1)(); await flush(); },
    submit: async () => {
      get('command').value = 'python3 Spiking_RL/manager.py images --latest --telegram';
      get('command-form').listeners.submit({ preventDefault() {}, submitter: get('run-command') });
      await flush();
    } };
}

const online = { id: 'spiking-acc2', enabled: true, connection: 'online', capabilities: ['status'], pending: 0, lastSeen: Date.now() };
const descendants = node => [node, ...node.children.flatMap(descendants)];
const textOf = node => descendants(node).map(child => child.textContent).join(' ');

test('Config loads the project conf.json, preserves drafts across tabs, and saves nested values to the same file', async () => {
  let content = '{"algorithm":"PPO","algorithm_options":{"learning_rate":0.003},"debug":true}';
  let revision = 'a'.repeat(64);
  const b = await browser(online, undefined, undefined, { file: (path, options) => {
    if (options.method === 'PUT') {
      const input = JSON.parse(options.body);
      assert.equal(input.path, '/project/Spiking_RL/conf.json');
      assert.equal(input.revision, revision);
      content = input.content;
      revision = 'b'.repeat(64);
      return Response.json({ path: input.path, revision, backup: '/project/.disttrainer/backups/config.bak' });
    }
    assert.equal(new URL(path, 'https://example.test').searchParams.get('project'), 'spiking-rl');
    return Response.json({ path: '/project/Spiking_RL/conf.json', content, revision });
  } });
  assert.equal(b.requests.some(r => r.path.includes('/file?')), false);
  await b.tab('config');
  assert.equal(b.get('config').hidden, false);
  assert.equal(b.get('files').hidden, true);
  assert.equal(b.get('config-editor').value, content);
  const edited = JSON.stringify({ algorithm: 'PPO', algorithm_options: { learning_rate: 0.001 }, debug: false }, null, 2);
  b.get('config-editor').value = edited;
  b.get('config-editor').listeners.input();
  assert.equal(b.get('config-dirty').hidden, false);
  await b.tab('training');
  await b.tab('config');
  assert.equal(b.get('config-editor').value, edited);
  assert.equal(b.requests.filter(r => r.path.includes('/file?')).length, 1);
  b.get('save-config').listeners.click();
  await b.flush();
  assert.equal(content, edited);
  assert.equal(b.get('config-dirty').hidden, true);
  assert.equal(b.get('save-config').disabled, true);
  assert.match(b.get('notice').textContent, /Saved \/project\/Spiking_RL\/conf.json/);
});

test('Config rejects invalid JSON and retains edits on save conflicts', async () => {
  const b = await browser(online, undefined, undefined, { file: (path, options) => options.method === 'PUT'
    ? Response.json({ error: 'File changed on the server. Reload it before saving again.' }, { status: 409 })
    : Response.json({ path: '/project/conf.json', content: '{}', revision: 'a'.repeat(64) }) });
  await b.tab('config');
  b.get('config-editor').value = '{"debug":';
  b.get('config-editor').listeners.input();
  b.get('save-config').listeners.click();
  await b.flush();
  assert.match(b.get('notice').textContent, /Invalid JSON/);
  assert.equal(b.requests.some(r => r.options.method === 'PUT'), false);
  b.get('config-editor').value = '{"debug":false}';
  b.get('save-config').listeners.click();
  await b.flush();
  assert.match(b.get('notice').textContent, /File changed on the server/);
  assert.equal(b.get('config-editor').value, '{"debug":false}');
  assert.equal(b.get('config-dirty').hidden, false);
  assert.equal(b.get('save-config').disabled, false);
});

test('Config confirms discarding edits on reload and Studio switches and supports keyboard saving', async () => {
  let approve = false;
  const b = await browser(online, undefined, undefined, { multiple: true, confirm: () => approve,
    file: (path, options) => Response.json({ path: '/project/conf.json', content: '{}', revision: 'a'.repeat(64) }) });
  await b.tab('config');
  b.get('config-editor').value = '{"agents":2}';
  b.get('config-editor').listeners.input();
  b.get('reload-config').listeners.click();
  await b.flush();
  assert.equal(b.requests.filter(r => r.path.includes('/file?')).length, 1);
  await b.selectStudio(1);
  assert.equal(b.get('server-name').textContent, 'acc2');
  let prevented = false;
  b.get('config-editor').listeners.keydown({ ctrlKey: true, key: 's', preventDefault() { prevented = true; } });
  await b.flush();
  assert.equal(prevented, true);
  assert.equal(b.requests.filter(r => r.options.method === 'PUT').length, 1);
  b.get('config-editor').value = '{"agents":3}';
  approve = true;
  await b.selectStudio(1);
  assert.equal(b.get('server-name').textContent, 'other');
  assert.equal(b.get('config-editor').value, '{}');
  assert.equal(b.get('config-dirty').hidden, true);
});

test('switching Studios while Config loads ignores late content from the previous Studio', async () => {
  let finish;
  const b = await browser(online, undefined, undefined, { multiple: true, file: path => path.includes('/acc2/')
    ? new Promise(resolve => { finish = resolve; })
    : Response.json({ path: '/project/Spiking-RL/conf.json', content: '{"name":"other"}', revision: 'b'.repeat(64) }) });
  await b.tab('config');
  await b.selectStudio(1);
  finish(Response.json({ path: '/project/conf.json', content: '{"name":"acc2"}', revision: 'a'.repeat(64) }));
  await b.flush();
  assert.equal(b.get('config-editor').value, '{"name":"other"}');
  assert.equal(b.get('config-path').textContent, '/project/Spiking-RL/conf.json');
  assert.equal(b.get('config-editor').disabled, false);
});

test('Config reports a missing file and allows reloading after it becomes available', async () => {
  let missing = true;
  const b = await browser(online, undefined, undefined, { file: () => missing
    ? Response.json({ error: 'Spiking-RL conf.json not found.' }, { status: 404 })
    : Response.json({ path: '/project/conf.json', content: '{}', revision: 'a'.repeat(64) }) });
  await b.tab('config');
  assert.match(b.get('config-info').textContent, /not found/);
  assert.equal(b.get('config-editor').disabled, true);
  assert.equal(b.get('save-config').disabled, true);
  missing = false;
  b.get('reload-config').listeners.click();
  await b.flush();
  assert.equal(b.get('config-editor').value, '{}');
  assert.equal(b.get('config-editor').disabled, false);
});

test('opening a paused dashboard makes no Studio requests until Start is clicked', async () => {
  const b = await browser({ ...online, capabilities: ['exec'] }, undefined, undefined, {
    activation: { active: false, expiresAt: null, serverNow: Date.now() },
  });
  assert.equal(b.requests.filter(r => r.path.endsWith('/status')).length, 0);
  assert.equal(b.get('start-app').textContent, 'Start');
  assert.equal(b.get('server-status').textContent, 'Paused');
  assert.equal(b.get('run-command').disabled, true);
  assert.equal(b.get('refresh-training').disabled, true);
  await b.start();
  assert.equal(b.requests.filter(r => r.path === '/api/activation' && r.options.method === 'POST').length, 1);
  assert.equal(b.requests.filter(r => r.path.endsWith('/status')).length, 1);
  assert.equal(b.get('start-app').textContent, 'Renew 24 hours');
  assert.equal(b.get('run-command').disabled, false);
});

test('dashboard expiry disables Studio requests and only an explicit click renews activation', async () => {
  const now = Date.now();
  const b = await browser({ ...online, capabilities: ['exec'] }, undefined, undefined, {
    activation: { active: true, expiresAt: now + 86400000, serverNow: now },
  });
  b.advance(86400000);
  await b.poll();
  const count = b.requests.filter(r => r.path.endsWith('/status')).length;
  assert.equal(b.get('start-app').textContent, 'Start');
  assert.equal(b.get('refresh').disabled, true);
  assert.equal(b.get('server-status').textContent, 'Paused');
  await b.refresh();
  await b.submit();
  assert.equal(b.requests.filter(r => r.path.endsWith('/status')).length, count);
  assert.equal(b.requests.filter(r => r.path.endsWith('/action')).length, 0);
  assert.equal(b.requests.filter(r => r.path === '/api/activation').length, 0);
  await b.start();
  assert.equal(b.get('start-app').textContent, 'Renew 24 hours');
  assert.ok(b.requests.filter(r => r.path.endsWith('/status')).length > count);
});

test('Stop immediately pauses the dashboard and stops live checks until Start is clicked again', async () => {
  const b = await browser({ ...online, capabilities: ['exec'] });
  assert.equal(b.get('stop-app').disabled, false);
  await b.stop();
  assert.equal(b.get('stop-app').disabled, true);
  assert.equal(b.get('start-app').textContent, 'Start');
  assert.equal(b.get('server-status').textContent, 'Paused');
  assert.equal(b.get('run-command').disabled, true);
  const checks = b.requests.filter(r => r.path.endsWith('/status')).length;
  await b.poll();
  await b.submit();
  assert.equal(b.requests.filter(r => r.path.endsWith('/status')).length, checks);
  assert.equal(b.requests.filter(r => r.path.endsWith('/action')).length, 0);
  await b.start();
  assert.equal(b.get('stop-app').disabled, false);
  assert.ok(b.requests.filter(r => r.path.endsWith('/status')).length > checks);
});

test('compute status checks Lightning on entry and updates every Studio after an external shutdown', async () => {
  let phase = 'Running';
  const b = await browser(online, undefined, undefined, { multiple: true,
    status: () => Response.json({ phase, ready: phase === 'Running' }) });
  const statuses = () => b.requests.filter(r => r.path.endsWith('/status'));
  assert.deepEqual(statuses().map(r => r.path), ['/api/studios/acc2/status', '/api/studios/other/status']);
  assert.equal(b.get('server-status').textContent, 'Running');
  phase = 'Stopped';
  b.advance(6000);
  await b.poll();
  assert.equal(statuses().length, 2, 'regular data polls reuse fresh compute observations');
  b.advance(24000);
  await b.poll();
  assert.equal(statuses().length, 2, 'compute no longer refreshes after 30 seconds');
  b.advance(269999);
  await b.poll();
  assert.equal(statuses().length, 2, 'compute observations remain fresh until five minutes');
  b.advance(1);
  await b.poll();
  assert.equal(b.studio.status, 'Running', 'the saved list status is still stale');
  assert.equal(b.get('server-status').textContent, 'Stopped');
  for (const button of b.get('server-list').children) {
    assert.equal(button.children[1].children[1].textContent, 'Compute: Stopped');
  }
  assert.equal(statuses().length, 4);
  b.advance(6000);
  await b.poll();
  assert.equal(b.get('server-status').textContent, 'Stopped', 'cached list polls cannot restore stale Running');
});

test('the first compute check replaces a stale saved Running status without manual refresh', async () => {
  const b = await browser(online, undefined, undefined, {
    status: () => Response.json({ phase: 'Stopped', ready: false }) });
  assert.equal(b.get('server-status').textContent, 'Stopped');
});

test('a failed refresh discards an earlier live Running observation', async () => {
  let failing = false;
  const b = await browser(online, undefined, undefined, {
    status: () => failing ? Response.json({ error: 'Lightning unavailable' }, { status: 502 })
      : Response.json({ phase: 'Running', ready: true }) });
  assert.equal(b.get('server-status').textContent, 'Running');
  failing = true;
  b.advance(300000);
  await b.poll();
  assert.equal(b.get('server-status').textContent, 'Unknown');
  assert.equal(b.get('server-status').className, 'status unknown');
  assert.match(b.get('updated').textContent, /Lightning unavailable/);
});

test('failed compute checks show Unknown, keep agent controls usable, and retry without blocking other Studios', async () => {
  let failing = true;
  const b = await browser({ ...online, capabilities: ['exec'] }, undefined, undefined, { multiple: true,
    status: path => failing && path.includes('/acc2/')
      ? Response.json({ error: 'Another server operation is in progress' }, { status: 409 })
      : Response.json({ phase: 'Stopped', ready: false }) });
  assert.equal(b.get('server-status').textContent, 'Unknown');
  assert.equal(b.get('run-command').disabled, false);
  assert.equal(b.get('server-list').children[1].children[1].children[1].textContent, 'Compute: Stopped');
  b.advance(6000);
  await b.poll();
  assert.equal(b.get('server-status').textContent, 'Unknown', 'failed checks must not restore the saved Running value');
  failing = false;
  b.advance(6000);
  await b.poll();
  assert.equal(b.get('server-status').textContent, 'Stopped');
});

test('manual refresh checks compute immediately even when the last observation is fresh', async () => {
  let phase = 'Running';
  const b = await browser(online, undefined, undefined, {
    status: () => Response.json({ phase, ready: phase === 'Running' }) });
  phase = 'Stopped';
  await b.refresh();
  assert.equal(b.get('server-status').textContent, 'Stopped');
  assert.equal(b.requests.filter(r => r.path.endsWith('/status')).length, 2);
});

test('training status appears below compute without agent text and queries the manager only on demand', async () => {
  const b = await browser(online, undefined, undefined, {
    training: { state: 'active', checkedAt: Date.now(), error: null },
    refreshTraining: () => Response.json({ training: { state: 'inactive', checkedAt: Date.now(), error: null } }),
  });
  const labels = () => b.get('server-list').children[0].children[1].children;
  assert.deepEqual(labels().map(node => node.textContent), ['acc2', 'Compute: Running', 'Training: Active']);
  assert.equal(labels()[2].className, 'training-status active');
  assert.equal(b.get('training-status').textContent, 'Training: Active');
  await b.poll();
  await b.refresh();
  assert.equal(b.requests.some(r => /\/training(?:-status)?$/.test(r.path)), false);
  await b.refreshTraining();
  assert.equal(b.get('training-status').textContent, 'Training: Not active');
  assert.equal(labels()[2].className, 'training-status inactive');
  const requests = b.requests.filter(r => r.path.endsWith('/training-status'));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].options.method, 'POST');
  assert.ok(JSON.parse(requests[0].options.body).requestId);
});

test('inaccessible agents show grey NA even with a cached active observation', async () => {
  for (const agent of [null, { ...online, enabled: false }, { ...online, lastSeen: Date.now() - 60000 }]) {
    const b = await browser(agent, undefined, undefined, { training: { state: 'active', checkedAt: Date.now() } });
    assert.equal(b.get('training-status').textContent, 'Training: NA');
    assert.equal(b.get('training-status').className, 'training-status na');
    assert.equal(b.get('server-list').children[0].children[1].children[2].className, 'training-status na');
  }
});

test('training refresh disables duplicate clicks and displays manager failures as NA', async () => {
  let finish;
  const b = await browser(online, undefined, undefined, {
    training: { state: 'active', checkedAt: Date.now() },
    refreshTraining: () => new Promise(resolve => { finish = resolve; }),
  });
  await b.refreshTraining();
  await b.refreshTraining();
  assert.equal(b.get('refresh-training').disabled, true);
  assert.equal(b.requests.filter(r => r.path.endsWith('/training-status')).length, 1);
  finish(Response.json({ error: 'Training manager unavailable' }, { status: 502 }));
  await b.flush();
  assert.equal(b.get('refresh-training').disabled, false);
  assert.equal(b.get('training-status').textContent, 'Training: NA');
  assert.equal(b.get('training-error').textContent, 'Training manager unavailable');
});

test('training cards show trial progress without metadata, preserve null and zero metrics, and survive list polls', async () => {
  const checkedAt = Date.now();
  const b = await browser(online, undefined, undefined, {
    refreshTraining: () => Response.json({ training: { state: 'active', checkedAt, error: null, details: managerStatus } }),
  });
  assert.equal(b.get('training-details').hidden, true);
  await b.refreshTraining();
  assert.equal(b.get('training-details').hidden, false);
  const cards = b.get('training-experiments').children;
  assert.equal(cards.length, 2);
  assert.ok(cards.every(card => descendants(card).find(node => node.tagName === 'button').disabled), 'deletion requires an exec-capable agent');
  assert.match(textOf(cards[0]), /Experiment 7\s+running Delete 1 \/ 2 trials completed/);
  for (const path of [managerStatus.experiments[0].experiment, managerStatus.experiments[0].source_config,
    managerStatus.experiments[0].config, managerStatus.experiments[0].log]) assert.equal(textOf(cards[0]).includes(path), false);
  assert.equal(descendants(cards[0]).some(node => node.className === 'training-metadata'), false);
  assert.match(textOf(cards[0]), /0\.0000123/);
  assert.match(textOf(cards[0]), /75\.5/);
  const rows = descendants(cards[0]).find(node => node.tagName === 'tbody').children;
  assert.equal(rows[0].children[2].textContent, '10');
  assert.equal(rows[1].children[2].textContent, '—');
  assert.equal(rows[1].children[4].textContent, '—');
  assert.equal(descendants(cards[0]).filter(node => node.tagName === 'progress').length, 1);
  const exitedRows = descendants(cards[1]).find(node => node.tagName === 'tbody').children;
  assert.equal(exitedRows[0].children[1].textContent, 'Incomplete');
  assert.equal(exitedRows[0].children[2].textContent, '0');
  assert.equal(exitedRows[0].children[4].textContent, '0');
  assert.equal(exitedRows[0].children[5].textContent, '0');
  assert.match(textOf(cards[1]), /exited/);
  assert.ok(textOf(cards[1]).includes('<script>trial</script>'), 'manager text is displayed literally');
  assert.match(textOf(b.get('training-processes')), /1234\s+python3 run_experiments.py/);
  assert.equal(b.get('training-warnings-panel').hidden, false);
  assert.equal(b.get('training-warnings').children[0].textContent, managerStatus.warnings[0]);
  assert.deepEqual(JSON.parse(b.get('training-raw').textContent), managerStatus);
  b.studio.training = { state: 'active', checkedAt, error: null };
  await b.poll();
  assert.equal(b.get('training-experiments').children[0], cards[0], 'a list poll preserves the rendered snapshot and table scroll');
  assert.equal(b.requests.filter(r => r.path.endsWith('/training-status')).length, 1);
});

test('trial images load only when opened, cache on reopen and list polls, and refresh and download independently', async () => {
  let finish;
  const b = await browser({ ...online, capabilities: ['exec'] }, undefined, undefined, {
    refreshTraining: () => Response.json({ training: { state: 'active', checkedAt: Date.now(), details: managerStatus } }),
    trialImage: () => new Promise(resolve => { finish = resolve; }),
  });
  await b.refreshTraining();
  const previews = descendants(b.get('training-experiments')).filter(node => node.className === 'trial-image');
  assert.equal(previews.length, 3);
  const requests = () => b.requests.filter(r => r.path.endsWith('/trial-image'));
  assert.equal(requests().length, 0);
  const preview = previews[0];
  preview.open = true;
  preview.listeners.toggle();
  preview.listeners.toggle();
  await b.flush();
  assert.equal(requests().length, 1);
  assert.equal(JSON.parse(requests()[0].options.body).path, '/project/experiments/7/1/wins_LQ.png');
  const dataUrl = 'data:image/png;base64,iVBORw0KGgo=';
  finish(Response.json({ dataUrl, modified: 1767000000, size: 8 }));
  await b.flush();
  const image = descendants(preview).find(node => node.tagName === 'img');
  const download = descendants(preview).find(node => node.tagName === 'a');
  assert.equal(image.src, dataUrl);
  assert.equal(image.hidden, false);
  assert.equal(download.href, dataUrl);
  assert.equal(download.download, 'experiment-7-trial-1-wins_LQ.png');
  preview.open = false;
  preview.listeners.toggle();
  preview.open = true;
  preview.listeners.toggle();
  await b.poll();
  assert.equal(requests().length, 1);
  descendants(preview).find(node => node.tagName === 'button').listeners.click();
  await b.flush();
  assert.equal(requests().length, 2);
  assert.notEqual(JSON.parse(requests()[0].options.body).requestId, JSON.parse(requests()[1].options.body).requestId);
  finish(Response.json({ dataUrl, modified: 1767000010 }));
  await b.flush();
});

test('Load all images opens only its experiment, shares in-flight reads and reuses loaded previews', async () => {
  const replies = [];
  const b = await browser({ ...online, capabilities: ['exec'] }, undefined, undefined, {
    refreshTraining: () => Response.json({ training: { state: 'active', checkedAt: Date.now(), details: managerStatus } }),
    trialImage: () => new Promise(resolve => { replies.push(resolve); }),
  });
  await b.refreshTraining();
  const cards = b.get('training-experiments').children;
  const previews = card => descendants(card).filter(node => node.className === 'trial-image');
  const button = descendants(cards[0]).find(node => node.textContent === 'Load all images');
  const requests = () => b.requests.filter(r => r.path.endsWith('/trial-image'));
  assert.equal(requests().length, 0);
  previews(cards[0])[0].open = true;
  previews(cards[0])[0].listeners.toggle();
  await b.flush();
  button.listeners.click();
  button.listeners.click();
  await b.flush();
  assert.equal(button.disabled, true);
  assert.equal(requests().length, 1, 'bulk loading waits for the existing manual read');
  const png = { dataUrl: 'data:image/png;base64,iVBORw0KGgo=', modified: 1767000000 };
  replies[0](Response.json(png));
  await b.flush();
  assert.equal(requests().length, 2);
  assert.deepEqual(requests().map(r => JSON.parse(r.options.body).path), [
    '/project/experiments/7/1/wins_LQ.png', '/project/experiments/7/2/wins_LQ.png',
  ]);
  assert.ok(previews(cards[0]).every(node => node.open));
  assert.ok(previews(cards[1]).every(node => !node.open), 'other experiments remain closed');
  replies[1](Response.json({ error: 'Not saved yet' }, { status: 404 }));
  await b.flush();
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, 'Load all images');
  assert.match(textOf(previews(cards[0])[1]), /has not been saved/);
  button.listeners.click();
  await b.flush();
  assert.equal(requests().length, 3, 'the second click retries only the missing image');
  assert.equal(JSON.parse(requests()[2].options.body).path, '/project/experiments/7/2/wins_LQ.png');
  replies[2](Response.json(png));
  await b.flush();
  button.listeners.click();
  await b.flush();
  assert.equal(requests().length, 3, 'loaded snapshots are reused');
  await b.stop();
  assert.equal(button.disabled, true);
});

test('trial previews report missing images and prevent new requests while paused', async () => {
  const b = await browser({ ...online, capabilities: ['exec'] }, undefined, undefined, {
    refreshTraining: () => Response.json({ training: { state: 'active', checkedAt: Date.now(), details: managerStatus } }),
    trialImage: () => Response.json({ error: 'File or directory not found' }, { status: 404 }),
  });
  await b.refreshTraining();
  const preview = descendants(b.get('training-experiments')).find(node => node.className === 'trial-image');
  preview.open = true;
  preview.listeners.toggle();
  await b.flush();
  assert.match(textOf(preview), /has not been saved/);
  assert.equal(descendants(preview).find(node => node.tagName === 'img').hidden, true);
  await b.stop();
  descendants(preview).find(node => node.tagName === 'button').listeners.click();
  await b.flush();
  assert.equal(b.requests.filter(r => r.path.endsWith('/trial-image')).length, 1);
  assert.match(textOf(preview), /DistTrainer is paused/);
});

test('training shows empty results and supports older agents without inventing missing metrics', async () => {
  const empty = { running: false, experiments: [], processes: [], warnings: [] };
  let training = { state: 'inactive', checkedAt: Date.now(), details: empty };
  const b = await browser(online, undefined, undefined, { refreshTraining: () => Response.json({ training }) });
  await b.refreshTraining();
  assert.match(textOf(b.get('training-experiments')), /No recorded experiments/);
  assert.match(textOf(b.get('training-latest')), /Currently running: None/);
  assert.match(textOf(b.get('training-processes')), /No training processes reported/);
  assert.equal(b.get('training-warnings-panel').hidden, true);
  training = { state: 'inactive', checkedAt: Date.now(), details: null, summary: 'No running experiments found.' };
  await b.refreshTraining();
  assert.equal(b.get('training-details').hidden, true);
  assert.equal(b.get('training-latest').hidden, true);
  assert.equal(b.get('training-latest').children.length, 0);
  assert.equal(b.get('training-raw-title').textContent, 'Training manager summary');
  assert.equal(b.get('training-raw').textContent, training.summary);
  assert.match(b.get('training-details-empty').textContent, /Enable exec/);
});

test('experiments stay collapsed and sort numerically while status shows only the running trial', async () => {
  assert.match(html, /<details id="training-experiments-panel"[^>]*><summary/);
  assert.doesNotMatch(html, /<details id="training-experiments-panel"[^>]*\bopen\b/);
  const details = structuredClone(managerStatus);
  const latest = { ...structuredClone(details.experiments[0]), number: '10', status: 'stopped', pids: [],
    started_at: '2026-12-20T10:00:00+00:00', trials: [
      { name: '1', completed: false, episode: 12, timesteps: 1200, target_timesteps: 2000, average_reward: 0, success_rate_percent: 50 },
      { name: '2', completed: false, episode: null, timesteps: null, target_timesteps: 2000, average_reward: null },
      { name: '3', completed: true, episode: 20, timesteps: 2200, target_timesteps: 2000, average_reward: -1 },
      { name: '4', completed: false, episode: 0, timesteps: 0, target_timesteps: 1000, average_reward: 0 },
      { name: '5', completed: false, episode: 3, timesteps: 300, target_timesteps: null },
    ] };
  details.experiments = [null, { ...details.experiments[1], number: '2' }, latest, details.experiments[0]];
  details.experiments[3].trials.push({ name: '3', completed: false, episode: null });
  Object.assign(details.experiments[3].trials[1], { episode: 12, timesteps: 1200, average_reward: 0, success_rate_percent: 50 });
  let training = { state: 'active', checkedAt: Date.now(), details };
  const b = await browser(online, undefined, undefined, { refreshTraining: () => Response.json({ training }) });
  assert.equal(b.get('training-latest').hidden, true);
  await b.refreshTraining();
  const cards = b.get('training-experiments').children;
  assert.deepEqual(cards.map(card => card.children[0].children[0].textContent), ['Experiment 10', 'Experiment 7', 'Experiment 2']);
  assert.equal(b.get('training-experiments-title').textContent, 'Experiments (3)');
  const summary = b.get('training-latest');
  assert.equal(summary.hidden, false);
  assert.match(textOf(summary), /Currently running: Experiment 7 · Trial 2/);
  assert.doesNotMatch(textOf(summary), /Experiment 10|Trial 1|Trial 3/);
  assert.equal(b.get('training-status').textContent, 'Training: Active', 'overall activity can belong to an older experiment');
  const rows = descendants(summary).find(node => node.tagName === 'tbody').children;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].children[2].textContent, '12');
  assert.equal(rows[0].children[4].textContent, '0');
  assert.equal(rows[0].children[5].textContent, '50');
  assert.equal(rows[0].children[6].textContent, '800');
  assert.deepEqual(JSON.parse(b.get('training-raw').textContent), details, 'sorting preserves the manager snapshot');
  const summaryHeading = summary.children[0];
  b.studio.training = { state: training.state, checkedAt: training.checkedAt, error: null };
  b.get('training-experiments-panel').open = true;
  await b.poll();
  assert.equal(b.get('training-experiments-panel').open, true);
  assert.equal(b.get('training-latest').children[0], summaryHeading);
  training = { ...training, details: { ...details, experiments: [details.experiments[3]] } };
  await b.refreshTraining();
  assert.match(textOf(summary), /Currently running: Experiment 7 · Trial 2/);
  assert.equal(b.get('training-experiments-panel').open, true, 'refresh preserves the user’s expanded section');
  assert.equal(b.get('training-experiments-title').textContent, 'Experiments (1)');
});

test('running trial status honors explicit running flags and handles missing, zero and over-target progress', async () => {
  const details = structuredClone(managerStatus);
  const trial = details.experiments[0].trials[1];
  trial.status = 'running';
  details.experiments[0].trials.unshift({ name: 'queued', completed: false, status: 'queued', average_reward: 999 });
  let state = 'active';
  const b = await browser(online, undefined, undefined, {
    refreshTraining: () => Response.json({ training: { state, checkedAt: Date.now(), details } }),
  });
  const row = () => descendants(b.get('training-latest')).find(node => node.tagName === 'tbody').children[0];
  await b.refreshTraining();
  assert.equal(row().children[0].textContent, '2');
  assert.equal(row().children[2].textContent, '—');
  assert.equal(row().children[4].textContent, '—');
  assert.equal(row().children[6].textContent, '—');
  Object.assign(trial, { timesteps: 0, episode: 0, average_reward: 0 });
  await b.refreshTraining();
  assert.equal(row().children[2].textContent, '0');
  assert.equal(row().children[4].textContent, '0');
  assert.equal(row().children[6].textContent, '2,000');
  trial.timesteps = 2100;
  await b.refreshTraining();
  assert.equal(row().children[6].textContent, '0');
  state = 'inactive';
  await b.refreshTraining();
  assert.match(textOf(b.get('training-latest')), /Currently running: None/);
  assert.equal(descendants(b.get('training-latest')).some(node => node.tagName === 'table'), false);
});

test('experiment deletion confirms the exact directory, prevents duplicate clicks and refreshes after success', async () => {
  let details = structuredClone(managerStatus), finish;
  const confirmations = [];
  let approve = false;
  const b = await browser({ ...online, capabilities: ['exec'] }, undefined, undefined, {
    confirm: message => { confirmations.push(message); return approve; },
    refreshTraining: () => Response.json({ training: { state: 'active', checkedAt: Date.now(), details } }),
    deleteExperiment: () => new Promise(resolve => { finish = resolve; }),
  });
  await b.refreshTraining();
  const cards = b.get('training-experiments').children;
  const buttons = cards.map(card => descendants(card).find(node => node.tagName === 'button'));
  assert.equal(buttons[0].disabled, true, 'running experiments cannot be deleted');
  assert.equal(buttons[1].disabled, false);
  await buttons[1].listeners.click();
  await b.flush();
  assert.equal(b.requests.filter(r => r.path.endsWith('/delete-experiment')).length, 0);
  assert.match(confirmations[0], /Experiment 6[\s\S]*\/project\/experiments\/6/);
  approve = true;
  buttons[1].listeners.click();
  await b.flush();
  assert.equal(buttons[1].disabled, true);
  assert.equal(b.get('refresh-training').disabled, true);
  buttons[1].listeners.click();
  await b.flush();
  const requests = b.requests.filter(r => r.path.endsWith('/delete-experiment'));
  assert.equal(requests.length, 1);
  const input = JSON.parse(requests[0].options.body);
  assert.equal(input.number, '6');
  assert.equal(input.path, '/project/experiments/6');
  assert.match(input.requestId, /^[a-f0-9-]{36}$/);
  details = { ...details, experiments: [details.experiments[0]] };
  finish(Response.json({ deleted: true, number: '6', path: input.path }));
  await b.flush();
  assert.equal(b.get('training-experiments').children.length, 1);
  assert.match(b.get('notice').textContent, /Experiment 6 deleted/);
  assert.equal(b.get('refresh-training').disabled, false);
});

test('failed experiment deletion keeps the directory visible and reports the error', async () => {
  const b = await browser({ ...online, capabilities: ['exec'] }, undefined, undefined, {
    refreshTraining: () => Response.json({ training: { state: 'active', checkedAt: Date.now(), details: managerStatus } }),
    deleteExperiment: () => Response.json({ error: 'Stop this experiment before deleting its directory.' }, { status: 409 }),
  });
  await b.refreshTraining();
  const button = descendants(b.get('training-experiments').children[1]).find(node => node.tagName === 'button');
  await button.listeners.click();
  await b.flush();
  assert.match(b.get('notice').textContent, /Stop this experiment/);
  assert.equal(b.get('training-experiments').children.length, 2);
  assert.equal(button.disabled, false);
  await b.stop();
  assert.equal(button.disabled, true);
});

test('a failed status refresh after deletion clears the deleted snapshot and reports deletion success', async () => {
  let deleted = false;
  const b = await browser({ ...online, capabilities: ['exec'] }, undefined, undefined, {
    refreshTraining: () => deleted ? Response.json({ error: 'Manager unavailable' }, { status: 502 })
      : Response.json({ training: { state: 'active', checkedAt: Date.now(), details: managerStatus } }),
    deleteExperiment: () => { deleted = true; return Response.json({ deleted: true }); },
  });
  await b.refreshTraining();
  const button = descendants(b.get('training-experiments').children[1]).find(node => node.tagName === 'button');
  await button.listeners.click();
  await b.flush();
  assert.equal(b.get('training-details').hidden, true);
  assert.equal(b.get('training-experiments').children.length, 0);
  assert.match(b.get('notice').textContent, /Experiment 6 deleted\. Could not refresh training status/);
});

test('switching Studios during deletion does not display the receipt or deleted data on the other Studio', async () => {
  let finish;
  const b = await browser({ ...online, capabilities: ['exec'] }, undefined, undefined, {
    multiple: true,
    refreshTraining: () => Response.json({ training: { state: 'active', checkedAt: Date.now(), details: managerStatus } }),
    deleteExperiment: () => new Promise(resolve => { finish = resolve; }),
  });
  await b.refreshTraining();
  const button = descendants(b.get('training-experiments').children[1]).find(node => node.tagName === 'button');
  button.listeners.click();
  await b.flush();
  await b.selectStudio(1);
  finish(Response.json({ deleted: true }));
  await b.flush();
  assert.equal(b.get('server-name').textContent, 'other');
  assert.equal(b.get('training-details').hidden, true);
  assert.doesNotMatch(b.get('notice').textContent, /Experiment 6 deleted/);
  await b.selectStudio(0);
  assert.equal(b.get('training-details').hidden, true, 'returning to the original Studio cannot restore the deleted snapshot');
});

test('switching Studios during a training refresh cannot show the previous Studio’s details', async () => {
  let finish;
  const b = await browser(online, undefined, undefined, {
    multiple: true, refreshTraining: () => new Promise(resolve => { finish = resolve; }),
  });
  await b.refreshTraining();
  await b.selectStudio(1);
  finish(Response.json({ training: { state: 'active', checkedAt: Date.now(), details: managerStatus } }));
  await b.flush();
  assert.equal(b.get('server-name').textContent, 'other');
  assert.equal(b.get('training-details').hidden, true);
  assert.equal(b.get('training-raw').textContent, '');
  assert.equal(b.get('training-latest').hidden, true);
  assert.equal(b.get('training-latest').children.length, 0);
  assert.equal(b.get('refresh-training').disabled, false);
});

test('Commands explains missing exec before submission and unlocks after the agent advertises it', async () => {
  const b = await browser({ ...online });
  assert.equal(b.get('run-command').disabled, true);
  assert.equal(b.get('command-agent-warning').hidden, false);
  assert.match(b.get('command-agent-warning').textContent, /--allow-exec/);
  await b.submit();
  assert.equal(b.requests.some(r => r.path.endsWith('/action')), false);
  assert.equal(b.get('command-state').textContent, 'Failed to submit');
  assert.match(b.get('output').textContent, /--allow-exec/);
  b.studio.agent = { ...online, capabilities: ['status', 'exec'] };
  await b.poll();
  assert.equal(b.get('command-agent-warning').hidden, true);
  assert.equal(b.get('run-command').disabled, false);
  await b.submit();
  assert.equal(b.get('command-state').textContent, 'Queued');
  const [request] = b.requests.filter(r => r.path.endsWith('/action'));
  assert.equal(JSON.parse(request.options.body).command, b.get('command').value);
});

test('Commands renders server submission errors in its output panel', async () => {
  const b = await browser({ ...online, capabilities: ['exec'] }, () => Response.json(
    { error: 'The Studio agent must advertise exec.' }, { status: 409 }));
  await b.submit();
  assert.equal(b.get('command-state').textContent, 'Failed to submit');
  assert.equal(b.get('output').textContent, 'The Studio agent must advertise exec.');
  assert.equal(b.get('refresh-output').disabled, true);
  assert.equal(b.get('run-command').disabled, false);
});

test('a history refresh error does not report an accepted command as a failed submission', async () => {
  const b = await browser({ ...online, capabilities: ['exec'] }, undefined,
    () => Response.json({ error: 'History temporarily unavailable' }, { status: 503 }));
  await b.submit();
  assert.equal(b.get('command-state').textContent, 'Queued');
  assert.equal(b.get('refresh-output').disabled, false);
  assert.match(b.get('output').textContent, /Command queued/);
});

test('Commands explains unregistered and disabled agents but permits an offline exec agent to start compute', async () => {
  for (const [agent, expected] of [[null, /Register and start/], [{ ...online, enabled: false }, /Enable this Studio/]]) {
    const b = await browser(agent);
    assert.equal(b.get('run-command').disabled, true);
    assert.match(b.get('command-agent-warning').textContent, expected);
  }
  const b = await browser({ ...online, capabilities: ['exec'], connection: 'disconnected' });
  assert.equal(b.get('run-command').disabled, false);
});
