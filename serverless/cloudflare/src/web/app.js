// Browser source stays a string so the Worker bundler cannot inject its
// own helpers into functions serialized for the browser.
export const appScript = `(function dashboardApp() {
  const $ = id => document.getElementById(id);
  let studios = [], selected = null, tab = 'overview', opened = null, directory = null, watchedJob = null;
  let epoch = 0, pollTimer = null, busy = false, noteOriginal = '';
  const dirty = () => opened && $('editor').value !== opened.content;
  const endpoint = (route, name = selected?.name) => \`/api/studios/\${encodeURIComponent(name)}/\${route}\`;

  function notice(message, error = false) {
    $('notice').textContent = message;
    $('notice').classList.toggle('error', error);
    $('notice').hidden = !message;
  }
  function showLogin() {
    clearTimeout(pollTimer);
    epoch++;
    $('workspace').hidden = true;
    $('login-view').hidden = false;
  }
  async function api(path, options = {}) {
    const response = await fetch(path, { credentials: 'same-origin', ...options,
      headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...options.headers },
      ...(options.body ? { body: JSON.stringify(options.body) } : {}) });
    const data = await response.json();
    if (!response.ok) {
      if (response.status === 401 && path !== '/api/login') showLogin();
      const error = new Error(data.error ?? \`Request failed (\${response.status})\`);
      error.status = response.status;
      throw error;
    }
    return data;
  }
  async function task(button, operation) {
    if (button) button.disabled = true;
    try { await operation(); }
    catch (error) { notice(error.message, true); }
    finally { if (button) button.disabled = false; }
  }
  function element(tag, text, className) {
    const el = document.createElement(tag);
    if (text !== undefined) el.textContent = text;
    if (className) el.className = className;
    return el;
  }
  function formatBytes(size) { return size < 1024 ? \`\${size} B\` : \`\${(size / 1024).toFixed(1)} KiB\`; }
  function renderServers() {
    $('server-count').textContent = studios.length;
    $('server-list').replaceChildren(...studios.map(server => {
      const button = element('button', undefined, 'server-item');
      button.type = 'button';
      button.setAttribute('aria-current', String(server.name === selected?.name));
      const info = element('span');
      info.append(element('strong', server.name), element('small', \`\${server.status} · \${server.machine}\`));
      button.append(element('span', '▤', 'server-icon'), info);
      button.addEventListener('click', () => task(button, () => selectServer(server)));
      return button;
    }));
  }
  function renderSelected() {
    if (!selected) return;
    $('server-name').textContent = selected.name;
    $('breadcrumb').textContent = selected.name;
    $('server-root').textContent = selected.root;
    $('server-status').textContent = selected.status;
    $('server-status').className = \`status \${selected.status.toLowerCase()}\`;
    $('train-button').disabled = !selected.commandConfigured;
    $('startup').disabled = !selected.commandConfigured;
    $('startup').setAttribute('aria-pressed', String(selected.startupCommand));
    $('startup').textContent = selected.startupCommand ? 'Disable' : 'Enable';
    $('startup-description').textContent = selected.commandConfigured ? 'Launch the configured training command after startup.' : 'Set commandToRun in the server configuration to enable this.';
    $('keepalive').setAttribute('aria-pressed', String(selected.keepalive));
    $('keepalive').textContent = selected.keepalive ? 'Disable' : 'Enable';
    if (document.activeElement !== $('note') && $('note').value === noteOriginal) {
      $('note').value = selected.note;
      noteOriginal = selected.note;
    }
    $('last-error').textContent = selected.lastError ?? '';
    $('last-error').hidden = !selected.lastError;
    $('command-target').textContent = selected.name;
    renderServers();
  }
  async function loadStudios() {
    const result = await api('/api/studios');
    studios = result.studios;
    if (selected) selected = studios.find(server => server.name === selected.name) ?? null;
    if (!selected && studios.length) await selectServer(studios[0]);
    else renderSelected();
  }
  function resetEditor() {
    opened = null;
    $('editor').value = '';
    $('editor').disabled = true;
    $('file-name').textContent = 'No file selected';
    $('dirty').hidden = true;
    for (const id of ['save-file', 'reload-file', 'download-file']) $(id).disabled = true;
    $('editor-info').textContent = 'UTF-8 · Atomic saves with backups';
  }
  async function selectServer(server) {
    if (selected?.name === server.name) return;
    if (dirty() && !confirm('Discard unsaved file changes and switch servers?')) return;
    if ($('note').value !== noteOriginal && !confirm('Discard your unsaved server note?')) return;
    epoch++;
    selected = server;
    directory = null;
    watchedJob = null;
    noteOriginal = server.note;
    $('note').value = server.note;
    $('command').value = '';
    $('output').textContent = 'Run a command or select a recent command to view its output.';
    $('command-state').textContent = 'Ready';
    $('log-path').textContent = '';
    $('refresh-output').disabled = true;
    $('directory').value = server.root;
    $('file-list').replaceChildren(element('p', 'Open a folder to browse files.', 'muted empty'));
    resetEditor();
    renderSelected();
    notice('');
    try { await liveStatus(); }
    catch (error) { notice(error.message, true); }
    await loadJobs();
    if (tab === 'files') await browse(server.root);
  }
  async function liveStatus() {
    const version = epoch;
    const result = await api(endpoint('status'));
    if (version !== epoch) return;
    selected.status = result.phase;
    renderSelected();
    $('updated').textContent = \`Status checked \${new Date().toLocaleTimeString()}\`;
  }
  async function action(actionName, extra = {}) {
    if (!selected) return;
    const name = selected.name;
    const version = epoch;
    const result = await api(endpoint('action', name), { method: 'POST', body: { action: actionName, ...extra } });
    if (version !== epoch) return;
    notice(\`\${actionName === 'exec' ? 'Command' : actionName.replaceAll('_', ' ')} queued for \${name}. Startup and other pending work may take a minute.\`);
    if (actionName === 'exec') {
      watchedJob = result.id;
      $('output').textContent = 'Command queued. Waiting for the server and command log…';
      $('command-state').textContent = 'Queued';
      $('log-path').textContent = '';
      $('refresh-output').disabled = false;
    }
    await loadJobs();
    schedulePoll(1500);
  }
  function switchTab(name) {
    tab = name;
    for (const item of document.querySelectorAll('[data-tab]')) {
      const active = item.dataset.tab === name;
      item.setAttribute('aria-selected', String(active));
      item.tabIndex = active ? 0 : -1;
      $(item.dataset.tab).hidden = !active;
    }
  }
  for (const button of document.querySelectorAll('[data-tab]')) {
    button.addEventListener('click', () => task(null, async () => {
      switchTab(button.dataset.tab);
      if (tab === 'files' && !directory) await browse(selected.root);
    }));
    button.addEventListener('keydown', event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const buttons = [...document.querySelectorAll('[data-tab]')];
      let index = buttons.indexOf(button);
      index = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
      buttons[index].focus();
      buttons[index].click();
    });
  }
  async function browse(path) {
    const version = epoch;
    const result = await api(\`\${endpoint('files')}?path=\${encodeURIComponent(path)}\`);
    if (version !== epoch) return;
    directory = result;
    $('directory').value = result.path;
    $('parent-folder').disabled = !result.parent;
    $('file-count').textContent = \`\${result.entries.length}\${result.truncated ? '+' : ''} items\`;
    $('file-list').replaceChildren(...result.entries.map(entry => {
      const button = element('button', undefined, \`file-row\${opened?.path === entry.path ? ' selected' : ''}\`);
      button.type = 'button';
      button.title = entry.path;
      button.disabled = entry.type === 'blocked';
      const label = element('span');
      label.append(element('span', entry.type === 'directory' ? '▣' : '≡', 'kind'), document.createTextNode(entry.name));
      button.append(label, element('small', entry.type === 'directory' ? 'Folder' : entry.type === 'blocked' ? 'Unavailable' : formatBytes(entry.size), 'fine'));
      button.addEventListener('click', () => task(button, () => entry.type === 'directory' ? browse(entry.path) : openFile(entry.path)));
      return button;
    }));
    if (!result.entries.length) $('file-list').append(element('p', 'This directory is empty.', 'muted empty'));
    if (result.truncated) notice('Showing the first 500 entries. Open a subfolder to narrow the list.');
  }
  function editorChanged() {
    const changed = Boolean(dirty());
    $('dirty').hidden = !changed;
    $('save-file').disabled = !changed || busy;
    if (opened) $('editor-info').textContent = \`UTF-8 · \${$('editor').value.split('\\n').length} lines · \${formatBytes(new TextEncoder().encode($('editor').value).length)}\`;
  }
  async function openFile(path, reload = false) {
    if (dirty() && !confirm(reload ? 'Discard your unsaved changes and reload the server file?' : 'Discard unsaved changes and open another file?')) return;
    const version = epoch;
    const result = await api(\`\${endpoint('file')}?path=\${encodeURIComponent(path)}\`);
    if (version !== epoch) return;
    opened = result;
    $('editor').value = result.content;
    $('editor').disabled = false;
    $('file-name').textContent = result.path.split('/').at(-1);
    $('file-name').title = result.path;
    $('reload-file').disabled = false;
    $('download-file').disabled = false;
    editorChanged();
    for (const row of $('file-list').querySelectorAll('.file-row')) row.classList.toggle('selected', row.title === path);
    notice('');
  }
  async function saveFile() {
    if (!opened || busy) return;
    const version = epoch, file = opened, content = $('editor').value;
    busy = true;
    $('save-file').disabled = true;
    try {
      const result = await api(endpoint('file'), { method: 'PUT', body: { path: file.path, content, revision: file.revision } });
      if (version !== epoch || opened !== file) return;
      opened = { ...file, ...result, content };
      notice(result.backup ? \`Saved \${file.path}. Previous version: \${result.backup}\` : \`Saved \${file.path}.\`);
    } finally { busy = false; editorChanged(); }
  }
  function jobRow(job, commandsOnly = false) {
    const row = element('div', undefined, 'activity-row');
    const content = element('div');
    if (commandsOnly) {
      const button = element('button', job.command ?? 'Shell command', 'command-history-button mono');
      button.type = 'button';
      button.addEventListener('click', () => task(button, async () => {
        watchedJob = job.id;
        $('refresh-output').disabled = false;
        $('output').textContent = 'Loading command output…';
        await loadOutput();
        schedulePoll(2000);
      }));
      content.append(button);
    } else content.append(element('strong', job.action.replaceAll('_', ' ')));
    content.append(element('small', \`\${new Date(job.createdAt).toLocaleString()}\${job.error ? \` · \${job.error}\` : ''}\`));
    row.append(content, element('span', job.error ? 'Failed' : job.doneAt ? (job.action === 'exec' ? 'Submitted' : 'Complete') : 'Queued', \`job-state \${job.error ? 'error' : job.doneAt ? 'complete' : ''}\`));
    return row;
  }
  async function loadJobs() {
    if (!selected) return;
    const version = epoch;
    const result = await api(endpoint('jobs'));
    if (version !== epoch) return;
    $('activity').replaceChildren(...result.jobs.map(job => jobRow(job)));
    $('command-history').replaceChildren(...result.jobs.filter(job => job.action === 'exec').map(job => jobRow(job, true)));
    if (!result.jobs.length) $('activity').append(element('p', 'No recent activity yet.', 'muted'));
    if (!$('command-history').childElementCount) $('command-history').append(element('p', 'Your commands will appear here.', 'muted'));
  }
  async function loadOutput() {
    if (!watchedJob) return;
    const version = epoch, jobId = watchedJob;
    const job = await api(endpoint(\`jobs/\${encodeURIComponent(jobId)}\`));
    if (version !== epoch || jobId !== watchedJob) return;
    if (job.error) {
      $('command-state').textContent = 'Failed';
      $('output').textContent = job.message ?? job.error;
      watchedJob = null;
      $('refresh-output').disabled = true;
      return;
    }
    if (!job.execution) { $('command-state').textContent = 'Queued'; return; }
    const result = await api(endpoint(\`jobs/\${encodeURIComponent(jobId)}/log\`));
    if (version !== epoch || jobId !== watchedJob) return;
    const output = $('output');
    const atBottom = output.scrollTop + output.clientHeight >= output.scrollHeight - 30;
    output.textContent = \`\${result.truncated ? '[Earlier output omitted; showing the latest 64 KiB]\\n' : ''}\${result.output || (result.running ? 'Waiting for output…' : '(No output)')}\`;
    if (atBottom) output.scrollTop = output.scrollHeight;
    $('command-state').textContent = result.running ? 'Running' : \`Exited with code \${result.exitCode}\`;
    $('log-path').textContent = result.logPath;
    if (!result.running) { watchedJob = null; $('refresh-output').disabled = true; }
  }
  function schedulePoll(delay = 6000) {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(async () => {
      if ($('workspace').hidden) return;
      if (!document.hidden) {
        try { await loadStudios(); await loadJobs(); if (watchedJob) await loadOutput(); }
        catch (error) { notice(error.message, true); }
      }
      if (!$('workspace').hidden) schedulePoll(watchedJob ? 2500 : 6000);
    }, delay);
  }
  async function enter() {
    $('login-view').hidden = true;
    $('workspace').hidden = false;
    await loadStudios();
    schedulePoll();
  }
  $('login-form').addEventListener('submit', event => {
    event.preventDefault();
    const button = event.submitter;
    button.disabled = true;
    $('login-error').textContent = '';
    (async () => {
      try {
        await api('/api/login', { method: 'POST', body: { secret: $('access-key').value.trim() } });
        $('access-key').value = '';
        await enter();
      } catch (error) { $('login-error').textContent = error.message; showLogin(); }
      finally { button.disabled = false; }
    })();
  });
  $('logout').addEventListener('click', () => task($('logout'), async () => {
    if (dirty() && !confirm('Discard your unsaved file changes and sign out?')) return;
    await api('/api/logout', { method: 'POST', body: {} });
    selected = null; opened = null; noteOriginal = ''; $('note').value = '';
    showLogin();
  }));
  $('refresh').addEventListener('click', () => task($('refresh'), liveStatus));
  $('refresh-jobs').addEventListener('click', () => task($('refresh-jobs'), loadJobs));
  for (const button of document.querySelectorAll('[data-action]')) button.addEventListener('click', () => task(button, () => action(button.dataset.action)));
  $('keepalive').addEventListener('click', () => task($('keepalive'), () => action(selected.keepalive ? 'pause' : 'keepalive')));
  $('startup').addEventListener('click', () => task($('startup'), () => action(selected.startupCommand ? 'startup_cmd_off' : 'startup_cmd_on')));
  $('note-form').addEventListener('submit', event => {
    event.preventDefault();
    task(event.submitter, async () => {
      const note = $('note').value;
      await action(note.trim() ? 'note' : 'note_delete', { note });
      noteOriginal = note;
    });
  });
  $('path-form').addEventListener('submit', event => { event.preventDefault(); task(event.submitter, () => browse($('directory').value)); });
  $('parent-folder').addEventListener('click', () => task($('parent-folder'), () => directory?.parent && browse(directory.parent)));
  $('editor').addEventListener('input', editorChanged);
  $('editor').addEventListener('keydown', event => {
    if ((event.ctrlKey || event.metaKey) && event.key === 's') { event.preventDefault(); task(null, saveFile); }
  });
  $('save-file').addEventListener('click', () => task(null, saveFile));
  $('reload-file').addEventListener('click', () => task($('reload-file'), () => opened && openFile(opened.path, true)));
  $('download-file').addEventListener('click', () => {
    if (!opened) return;
    const url = URL.createObjectURL(new Blob([$('editor').value], { type: 'text/plain;charset=utf-8' }));
    const link = element('a');
    link.href = url; link.download = opened.path.split('/').at(-1); link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  $('command-form').addEventListener('submit', event => {
    event.preventDefault();
    task(event.submitter, async () => { await action('exec', { command: $('command').value }); });
  });
  $('refresh-output').addEventListener('click', () => task($('refresh-output'), loadOutput));
  window.addEventListener('beforeunload', event => {
    if (dirty() || $('note').value !== noteOriginal) { event.preventDefault(); event.returnValue = ''; }
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden && !$('workspace').hidden) schedulePoll(200); });
  (async () => {
    try { await api('/api/session'); await enter(); }
    catch (error) { if (error.status !== 401) $('login-error').textContent = error.message; showLogin(); }
  })();
})();
`;
