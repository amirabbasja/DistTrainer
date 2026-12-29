// Browser source stays a string so the Worker bundler cannot inject its
// own helpers into functions serialized for the browser.
export const appScript = `(function dashboardApp() {
  const $ = id => document.getElementById(id);
  let studios = [], selected = null, tab = 'training', opened = null, directory = null, watchedJob = null;
  let epoch = 0, pollTimer = null, busy = false, noteOriginal = '';
  let configOpened = null, configBusy = false, configVersion = 0;
  const trainingRefreshes = new Set();
  const experimentDeletions = new Set();
  let experimentDeleteButtons = [];
  let experimentImageControls = [];
  let renderedTraining = {};
  let commandBusy = false;
  let settingsNew = false, settingsTarget = null, settingsRevision = 0, settingsSnapshot = null, settingsSessionId = null;
  let sessionImport = null;
  let computeStatuses = new Map(), statusRefresh = null;
  let activationDeadline = 0, activationExpiresAt = null;
  const pausedMessage = 'DistTrainer is paused. Click Start in the top bar to enable Studio interactions for 24 hours.';
  const active = () => activationDeadline > Date.now();
  function updateActivation(value) {
    activationExpiresAt = value?.expiresAt ?? null;
    activationDeadline = value?.active ? Date.now() + Math.max(0, value.expiresAt - value.serverNow) : 0;
    renderActivation();
  }
  function renderActivation() {
    const running = active();
    $('start-app').textContent = running ? 'Renew 24 hours' : 'Start';
    $('stop-app').disabled = !running;
    $('activation-status').textContent = running
      ? 'Active until ' + new Date(activationExpiresAt).toLocaleString()
      : 'Paused · click Start for 24 hours';
    $('activation-status').classList.toggle('active', running);
    $('refresh').disabled = !running;
    for (const button of document.querySelectorAll('[data-action]')) button.disabled = !running || (button.dataset.action === 'train' && !selected?.commandConfigured);
    $('keepalive').disabled = !running;
    $('startup').disabled = !running || !selected?.commandConfigured;
    $('refresh-training').disabled = !running || !selected || trainingRefreshes.has(selected?.name) || experimentDeletions.has(selected?.name);
    renderCommandAvailability();
    renderExperimentControls();
    renderConfig();
  }
  function studioInteraction(path, method = 'GET') {
    const parts = path.split('?')[0].split('/');
    if (parts[1] !== 'api' || parts[2] !== 'studios' || !parts[4]) return false;
    return ['status', 'action', 'files', 'file', 'trial-image', 'training-status', 'delete-experiment'].includes(parts[4])
      || parts[4] === 'training' && method !== 'GET' || parts[4] === 'jobs' && parts.at(-1) === 'log';
  }
  const themeKey = 'disttrainer-theme';
  function applyTheme(theme) {
    if (!['dark', 'gray', 'white'].includes(theme)) theme = 'dark';
    document.documentElement.dataset.theme = theme;
    $('appearance-theme').value = theme;
  }
  try { applyTheme(localStorage.getItem(themeKey)); } catch { applyTheme('dark'); }
  $('appearance-theme').addEventListener('change', () => {
    const theme = $('appearance-theme').value;
    applyTheme(theme);
    try { localStorage.setItem(themeKey, theme); } catch {}
  });
  const dirty = () => opened && $('editor').value !== opened.content;
  const configDirty = () => configOpened && $('config-editor').value !== configOpened.content;
  const endpoint = (route, name = selected?.name) => \`/api/studios/\${encodeURIComponent(name)}/\${route}\`;

  function notice(message, error = false) {
    $('notice').textContent = message;
    $('notice').classList.toggle('error', error);
    $('notice').hidden = !message;
  }
  function showLogin() {
    clearTimeout(pollTimer);
    activationDeadline = 0;
    computeStatuses = new Map();
    epoch++;
    resetConfig();
    $('workspace').hidden = true;
    $('login-view').hidden = false;
    clearSettingsSecrets();
    settingsTarget = null;
    settingsSnapshot = null;
  }
  async function api(path, options = {}) {
    const segments = path.split('?')[0].split('/');
    const operation = ['files', 'file'].includes(segments.at(-1)) || (segments.at(-1) === 'log' && segments.at(-3) === 'jobs');
    if (operation) {
      const url = new URL(path, location.origin);
      url.searchParams.set('requestId', options.requestId ?? crypto.randomUUID());
      path = url.pathname + url.search;
    }
    const version = epoch, started = Date.now();
    let waiting = false;
    while (true) {
    if (studioInteraction(path, options.method) && !active()) { renderActivation(); throw new Error(pausedMessage); }
    const response = await fetch(path, { credentials: 'same-origin', ...options,
      headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...options.headers },
      ...(options.body ? { body: JSON.stringify(options.body) } : {}) });
    const data = await response.json();
    if (data.activation) updateActivation(data.activation);
    if (response.status === 202 && data.pending) {
      if (version !== epoch || Date.now() - started > 330000) throw new Error('The agent operation is saved. Check Agent requests for its result before retrying.');
      waiting = true;
      notice('Waiting for the Studio agent…');
      await new Promise(resolve => setTimeout(resolve, 1000));
      continue;
    }
    if (!response.ok) {
      if (response.status === 401 && path !== '/api/login') showLogin();
      const error = new Error(data.error ?? \`Request failed (\${response.status})\`);
      error.status = response.status;
      throw error;
    }
    if (waiting && $('notice').textContent === 'Waiting for the Studio agent…') notice('');
    return data;
    }
  }
  async function task(button, operation) {
    if (button) button.disabled = true;
    try { await operation(); }
    catch (error) { notice(error.message, true); }
    finally { if (button) button.disabled = false; renderTrainingStatus(); renderActivation(); }
  }
  function element(tag, text, className) {
    const el = document.createElement(tag);
    if (text !== undefined) el.textContent = text;
    if (className) el.className = className;
    return el;
  }
  function formatBytes(size) { return size < 1024 ? \`\${size} B\` : \`\${(size / 1024).toFixed(1)} KiB\`; }
  function setCommandState(text) {
    $('command-state').textContent = text;
    $('command-state').classList.toggle('running', text === 'Running');
  }
  function renderServers() {
    $('server-count').textContent = studios.length;
    $('server-list').replaceChildren(...studios.map(server => {
      const button = element('button', undefined, 'server-item');
      button.type = 'button';
      button.setAttribute('aria-current', String(server.name === selected?.name));
      const info = element('span');
      info.append(element('strong', server.name), element('small', \`Compute: \${server.status}\`, server.status.toLowerCase() === 'running' ? 'running' : ''), element('small', trainingLabel(server), 'training-status ' + trainingState(server)));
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
    const observed = computeStatuses.get(selected.name);
    $('updated').textContent = !active() ? 'Paused · Studio interactions are disabled' : !observed ? 'Checking compute status…' : observed.error
      ? 'Compute status unavailable: ' + observed.error
      : \`Status checked \${new Date(observed.checkedAt).toLocaleTimeString()}\`;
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
    renderCommandAvailability();
    renderTrainingStatus();
    renderServers();
    renderActivation();
  }
  async function loadStudios(forceStatus = false) {
    const result = await api('/api/studios');
    const previous = new Map(studios.map(server => [server.name, server]));
    studios = result.studios;
    // The saved server status can predate an external shutdown indefinitely.
    // Only show compute observations made by this page while they are fresh.
    for (const server of studios) {
      const saved = previous.get(server.name);
      // List polls carry only the small status summary. Keep the detailed
      // snapshot from the user's refresh while it is still the same observation.
      if (saved?.agent?.id === server.agent?.id && saved?.training?.checkedAt === server.training?.checkedAt && server.training) {
        server.training = { ...saved?.training, ...server.training };
      }
      const observed = computeStatuses.get(server.name);
      server.status = !active() ? 'Paused' : observed && Date.now() < observed.retryAt ? observed.phase : 'Checking';
    }
    if (selected) selected = studios.find(server => server.name === selected.name) ?? null;
    const status = liveStatus(forceStatus);
    try {
      if (!selected && studios.length) await selectServer(studios[0]);
      else { renderSelected(); renderServers(); }
    } finally { await status; }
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
    if (configDirty() && !confirm('Discard unsaved config changes and switch servers?')) return;
    if ($('note').value !== noteOriginal && !confirm('Discard your unsaved server note?')) return;
    if (settingsDirty() && !confirm('Discard unsaved Studio settings and tokens?')) return;
    epoch++;
    selected = server;
    settingsNew = false;
    settingsTarget = null;
    settingsSnapshot = null;
    clearSettingsSecrets();
    directory = null;
    watchedJob = null;
    noteOriginal = server.note;
    $('note').value = server.note;
    $('command').value = '';
    $('output').textContent = 'Run a command or select a recent command to view its output.';
    setCommandState('Ready');
    $('recent-activity').open = false;
    $('log-path').textContent = '';
    $('refresh-output').disabled = true;
    $('directory').value = server.root;
    $('file-list').replaceChildren(element('p', 'Open a folder to browse files.', 'muted empty'));
    resetEditor();
    resetConfig();
    renderSelected();
    notice('');
    if (tab === 'overview' || tab === 'commands') await loadJobs();
    if (tab === 'files') await browse(server.root);
    if (tab === 'config') await loadConfig();
    if (tab === 'settings') await loadStudioSettings();
  }
  async function liveStatus(force = false) {
    if (!active()) return;
    if (statusRefresh) return statusRefresh;
    const observations = computeStatuses;
    const pending = (async () => {
      // Status calls share the backend's token-refresh lease. Keep them serial.
      for (const server of [...studios]) {
        if (!active() || observations !== computeStatuses || $('workspace').hidden) return;
        const previous = observations.get(server.name);
        if (!force && previous && Date.now() < previous.retryAt) continue;
        let phase = 'Unknown', error = null;
        try { phase = (await api(endpoint('status', server.name))).phase; }
        catch (failure) { error = failure; }
        if (!active() || observations !== computeStatuses || $('workspace').hidden) return;
        const checkedAt = Date.now();
        observations.set(server.name, { phase, checkedAt, error: error?.message,
          retryAt: checkedAt + (error ? 6000 : 5 * 60 * 1000) });
        const current = studios.find(item => item.name === server.name);
        if (current) current.status = phase;
        if (selected?.name === server.name) {
          selected.status = phase;
        }
        if (selected) renderSelected();
        else renderServers();
      }
    })();
    statusRefresh = pending;
    try { await pending; }
    finally { if (statusRefresh === pending) statusRefresh = null; }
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
      setCommandState('Queued');
      $('log-path').textContent = '';
      $('refresh-output').disabled = false;
    }
    schedulePoll(1500);
    await loadJobs();
  }
  function switchTab(name) {
    tab = name;
    for (const item of document.querySelectorAll('[data-tab]')) {
      const active = item.dataset.tab === name;
      item.setAttribute('aria-selected', String(active));
      item.tabIndex = active ? 0 : -1;
      $(item.dataset.tab).hidden = !active;
      if (active) item.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }
  for (const button of document.querySelectorAll('[data-tab]')) {
    button.addEventListener('click', () => task(null, async () => {
      switchTab(button.dataset.tab);
      if (!selected) return;
      if (tab === 'files' && !directory) await browse(selected.root);
      if (tab === 'config' && !configOpened) await loadConfig();
      if (tab === 'overview' || tab === 'commands') await loadJobs();
      if (tab === 'settings' && !settingsNew && settingsTarget !== selected.name) await loadStudioSettings();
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
  const studioFields = ['studio-alias', 'studio-auth-mode', 'studio-teamspace', 'studio-resource', 'studio-session',
    'studio-api-key', 'studio-user', 'studio-machine', 'studio-root', 'studio-command', 'studio-interruptible',
    'settings-agent-id', 'settings-agent-token', 'settings-agent-enabled', 'session-access-token', 'session-refresh-token', 'session-access-expiry', 'session-refresh-expiry'];
  function settingsValues() { return JSON.stringify(studioFields.map(id => $(id).type === 'checkbox' ? $(id).checked : $(id).value)); }
  function settingsDirty() { return settingsSnapshot !== null && settingsValues() !== settingsSnapshot; }
  function markSettingsSaved(ids) {
    const before = JSON.parse(settingsSnapshot ?? settingsValues()), current = JSON.parse(settingsValues());
    settingsSnapshot = JSON.stringify(studioFields.map((id, index) => ids.includes(id) ? current[index] : before[index]));
  }
  function clearSettingsSecrets() {
    sessionImport = null;
    for (const id of ['studio-api-key', 'settings-agent-token', 'session-access-token', 'session-refresh-token', 'generated-agent-token']) $(id).value = '';
    $('generated-token-panel').hidden = true;
  }
  function renderAuthFields() {
    const mode = $('studio-auth-mode').value;
    $('studio-session-field').hidden = mode !== 'session';
    $('studio-api-field').hidden = mode === 'session';
    $('studio-user-field').hidden = mode !== 'basic';
    $('studio-session').disabled = mode !== 'session';
    $('studio-api-key').disabled = mode === 'session';
    $('studio-user').disabled = mode !== 'basic';
    $('studio-user').required = mode === 'basic';
  }
  function fillStudioSettings(studio, isNew = false) {
    const fields = { 'studio-alias': studio.name ?? '', 'studio-auth-mode': studio.authMode ?? 'session',
      'studio-teamspace': studio.teamspaceId ?? '', 'studio-resource': studio.studioId ?? '',
      'studio-session': studio.sessionId ?? 'default', 'studio-user': studio.userID ?? '',
      'studio-machine': studio.machine ?? 'cpu-4', 'studio-root': studio.fileRoot ?? '/teamspace/studios/this_studio',
      'studio-command': studio.commandToRun ?? '' };
    for (const [id, value] of Object.entries(fields)) $(id).value = value;
    $('studio-interruptible').checked = studio.interruptible ?? false;
    $('studio-alias').readOnly = !isNew;
    $('settings-title').textContent = isNew ? 'Add Studio' : 'Studio settings · ' + studio.name;
    $('save-studio').textContent = isNew ? 'Add Studio' : 'Save Studio';
    $('cancel-studio').hidden = !isNew;
    $('reload-settings').hidden = isNew;
    $('settings-credentials').hidden = isNew;
    $('studio-api-status').textContent = studio.apiKeyConfigured ? 'API key configured. Leave blank to keep it.' : 'Enter an API key for this authentication mode.';
    renderAuthFields();
  }
  function localDate(value) {
    if (!value) return '';
    const date = new Date(value);
    return new Date(value - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  }
  async function loadStudioSettings({ preserveCredentials = false } = {}) {
    if (!selected) return;
    const version = epoch, name = selected.name;
    const data = await api(endpoint('settings', name));
    if (version !== epoch) return;
    const preserve = preserveCredentials && settingsTarget === name;
    const sameSession = preserve && settingsSessionId === (data.session?.id ?? null);
    if (!preserve) clearSettingsSecrets();
    else $('studio-api-key').value = '';
    settingsNew = false;
    settingsTarget = name;
    settingsRevision = data.studio.revision;
    fillStudioSettings(data.studio);
    if (!preserve || data.agent) $('settings-agent-id').value = data.agent?.id ?? '';
    $('settings-agent-id').readOnly = Boolean(data.agent);
    if (!preserve) $('settings-agent-enabled').checked = data.agent?.enabled ?? true;
    $('agent-token-info').textContent = data.agent ? 'Token configured for ' + data.agent.id + '. Leave the token blank to keep it.' : 'No agent registered for this Studio. Enter an ID and token, or generate one.';
    $('session-tokens-panel').hidden = !data.session;
    $('session-token-info').textContent = data.session ? 'Session ' + data.session.id + ' · ' + data.session.state + ' · Used by: ' + data.session.sharedBy.join(', ') : '';
    if (!sameSession) {
      sessionImport = null;
      $('session-access-token').value = '';
      $('session-refresh-token').value = '';
      $('session-access-expiry').value = localDate(data.session?.accessExpiresAt);
      $('session-refresh-expiry').value = localDate(data.session?.refreshExpiresAt);
    }
    settingsSessionId = data.session?.id ?? null;
    if (preserve) {
      markSettingsSaved(studioFields.filter(id => id.startsWith('studio-') || (!sameSession && id.startsWith('session-'))));
    } else settingsSnapshot = settingsValues();
  }
  $('studio-auth-mode').addEventListener('change', renderAuthFields);
  $('add-studio').addEventListener('click', () => task(null, async () => {
    if (settingsDirty() && !confirm('Discard unsaved Studio settings and tokens?')) return;
    epoch++;
    clearSettingsSecrets();
    settingsNew = true;
    settingsTarget = null;
    settingsRevision = 0;
    fillStudioSettings({}, true);
    settingsSnapshot = settingsValues();
    switchTab('settings');
    notice('');
    $('studio-alias').focus();
  }));
  $('reload-settings').addEventListener('click', () => task($('reload-settings'), async () => {
    if (settingsDirty() && !confirm('Discard unsaved Studio settings and tokens?')) return;
    await loadStudioSettings();
  }));
  $('cancel-studio').addEventListener('click', () => task(null, async () => {
    if (settingsDirty() && !confirm('Discard this new Studio?')) return;
    await loadStudioSettings();
  }));
  $('studio-form').addEventListener('submit', event => {
    event.preventDefault();
    task(event.submitter, async () => {
      if (!settingsNew && settingsTarget !== selected?.name) throw new Error('Reload settings before saving.');
      const isNew = settingsNew, name = $('studio-alias').value, version = epoch;
      const studio = { authMode: $('studio-auth-mode').value, teamspaceId: $('studio-teamspace').value,
        studioId: $('studio-resource').value, machine: $('studio-machine').value, fileRoot: $('studio-root').value,
        commandToRun: $('studio-command').value, interruptible: $('studio-interruptible').checked };
      if (studio.authMode === 'session') studio.sessionId = $('studio-session').value;
      else studio.apiKey = $('studio-api-key').value;
      if (studio.authMode === 'basic') studio.userID = $('studio-user').value;
      if (!isNew) studio.revision = settingsRevision;
      await api(isNew ? '/api/studios' : endpoint('settings', name), { method: isNew ? 'POST' : 'PUT', body: isNew ? { name, studio } : studio });
      if (version !== epoch) return;
      if (isNew) {
        clearSettingsSecrets();
        settingsSnapshot = null;
        settingsNew = false;
      }
      await loadStudios();
      const target = studios.find(item => item.name === name);
      if (selected?.name !== name) await selectServer(target);
      else await loadStudioSettings({ preserveCredentials: !isNew });
      notice('Studio ' + name + ' saved. Changes are available to website and Telegram controls.');
    });
  });
  async function saveAgentToken(generate) {
    if (!selected || settingsTarget !== selected.name || settingsNew) throw new Error('Save the Studio settings first.');
    const version = epoch, name = selected.name;
    const result = await api(endpoint('agent-token', name), { method: 'POST', body: {
      id: $('settings-agent-id').value, enabled: $('settings-agent-enabled').checked,
      ...(generate ? { generate: true } : { token: $('settings-agent-token').value }) } });
    if (version !== epoch) return;
    await loadStudios();
    if (version !== epoch) return;
    $('settings-agent-id').readOnly = true;
    $('settings-agent-token').value = '';
    $('agent-token-info').textContent = 'Token configured for ' + result.id + '. Leave the token blank to keep it.';
    markSettingsSaved(['settings-agent-id', 'settings-agent-token', 'settings-agent-enabled']);
    $('generated-agent-token').value = '';
    $('generated-token-panel').hidden = true;
    if (result.token) {
      $('generated-agent-token').value = result.token;
      $('generated-token-panel').hidden = false;
      $('generated-agent-token').select();
    }
    notice('Agent ' + result.id + ' saved. Use the saved token in the Studio agent.');
  }
  $('agent-token-form').addEventListener('submit', event => { event.preventDefault(); task(event.submitter, () => saveAgentToken(false)); });
  $('generate-agent-token').addEventListener('click', () => task($('generate-agent-token'), () => saveAgentToken(true)));
  $('session-token-form').addEventListener('submit', event => {
    event.preventDefault();
    task(event.submitter, async () => {
      if (!selected || settingsTarget !== selected.name || settingsNew) throw new Error('Save the Studio settings first.');
      const version = epoch;
      const body = { accessToken: $('session-access-token').value,
        refreshToken: $('session-refresh-token').value, accessExpiresAt: new Date($('session-access-expiry').value).getTime(),
        refreshExpiresAt: new Date($('session-refresh-expiry').value).getTime() };
      const payload = JSON.stringify(body);
      if (sessionImport?.payload !== payload) sessionImport = { payload, id: crypto.randomUUID().replaceAll('-', '') };
      await api(endpoint('login-tokens'), { method: 'POST', body: { ...body, importId: sessionImport.id } });
      if (version !== epoch) return;
      sessionImport = null;
      $('session-access-token').value = '';
      $('session-refresh-token').value = '';
      const data = await api(endpoint('settings'));
      if (version !== epoch) return;
      $('session-token-info').textContent = 'Session ' + data.session.id + ' · ' + data.session.state + ' · Used by: ' + data.session.sharedBy.join(', ');
      markSettingsSaved(['session-access-token', 'session-refresh-token', 'session-access-expiry', 'session-refresh-expiry']);
      notice('Lightning login tokens saved.');
    });
  });
  function commandUnavailableReason() {
    const agent = selected?.agent;
    if (!active()) return pausedMessage;
    if (!selected) return 'Select a Studio before running a command.';
    if (!agent) return 'Register and start a Studio agent in Settings before running shell commands.';
    if (!agent.enabled) return 'Enable this Studio’s agent in Settings before running shell commands.';
    if (!agent.capabilities.includes('exec')) return 'This Studio’s agent does not advertise exec. Restart your project agent with --allow-exec, preserving its agent ID and journal. Shell commands become available after its next poll.';
    return '';
  }
  function renderCommandAvailability() {
    const reason = commandUnavailableReason();
    $('command-agent-warning').textContent = reason;
    $('command-agent-warning').hidden = !reason;
    $('run-command').disabled = commandBusy || Boolean(reason);
  }
  function trainingState(server) {
    const agent = server?.agent;
    if (!agent?.enabled || !agent.lastSeen || Date.now() - agent.lastSeen > 30000) return 'na';
    return ['active', 'inactive'].includes(server.training?.state) ? server.training.state : 'na';
  }
  function trainingLabel(server) {
    const state = trainingState(server);
    return 'Training: ' + (state === 'active' ? 'Active' : state === 'inactive' ? 'Not active' : 'NA');
  }
  function renderTrainingStatus() {
    const pending = trainingRefreshes.has(selected?.name);
    $('training-status').textContent = trainingLabel(selected);
    $('training-status').className = 'training-status ' + trainingState(selected);
    $('refresh-training').disabled = !active() || !selected || pending || experimentDeletions.has(selected?.name);
    $('refresh-training').textContent = pending ? 'Refreshing…' : 'Refresh training status';
    $('training-checked').textContent = pending ? 'Waiting for the training manager…' : selected?.training?.checkedAt
      ? 'Last checked ' + new Date(selected.training.checkedAt).toLocaleString() + '. Refresh to check again.'
      : 'Training status is checked only when you refresh.';
    const error = trainingState(selected) === 'na' ? selected?.training?.error : null;
    $('training-error').textContent = error ?? '';
    $('training-error').hidden = !error || pending;
    renderTrainingDetails();
    renderExperimentControls();
  }
  const statusValue = value => typeof value === 'string' || typeof value === 'number' && Number.isFinite(value) ? String(value) : '—';
  const metricValue = value => typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString(undefined, { maximumSignificantDigits: 15 }) : '—';
  function trainingTable(headings, rows) {
    const table = element('table', undefined, 'training-table');
    const head = element('thead'), header = element('tr');
    for (const heading of headings) {
      const cell = element('th', heading);
      cell.setAttribute('scope', 'col');
      header.append(cell);
    }
    head.append(header);
    const body = element('tbody');
    for (const cells of rows) {
      const row = element('tr');
      for (const content of cells) {
        const cell = element('td');
        if (typeof content === 'string') cell.textContent = content;
        else cell.append(content);
        row.append(cell);
      }
      body.append(row);
    }
    table.append(head, body);
    const wrap = element('div', undefined, 'training-table-wrap');
    wrap.tabIndex = 0;
    wrap.append(table);
    return wrap;
  }
  function trialImage(experiment, trial, imageLoaders) {
    const name = selected.name, version = epoch;
    const details = element('details', undefined, 'trial-image');
    details.append(element('summary', 'wins_LQ.png'));
    const content = element('div', undefined, 'trial-image-content');
    const message = element('p', 'Open to load the saved image.', 'muted fine');
    message.setAttribute('role', 'status');
    const refresh = element('button', 'Refresh image', 'quiet');
    refresh.type = 'button';
    const image = element('img');
    image.alt = 'Experiment ' + statusValue(experiment.number) + ' · Trial ' + statusValue(trial.name) + ' wins';
    image.hidden = true;
    image.decoding = 'async';
    const download = element('a', 'Download PNG');
    download.hidden = true;
    download.download = 'experiment-' + statusValue(experiment.number) + '-trial-' + statusValue(trial.name) + '-wins_LQ.png';
    content.append(message, image, refresh, download);
    details.append(content);
    let pending = null, loaded = false;
    function load() {
      if (pending) return pending;
      if (version !== epoch) return Promise.resolve();
      pending = fetchImage().finally(() => { pending = null; });
      return pending;
    }
    async function fetchImage() {
      refresh.disabled = true;
      message.textContent = 'Loading wins_LQ.png from the Studio agent…';
      try {
        const directory = typeof trial.directory === 'string' ? trial.directory : typeof trial.path === 'string' ? trial.path
          : typeof experiment.experiment === 'string' && typeof trial.name === 'string' ? experiment.experiment + '/' + trial.name : null;
        if (!directory) throw new Error('This trial has no directory. Refresh training status.');
        const result = await api(endpoint('trial-image', name), { method: 'POST', body: {
          path: directory + '/wins_LQ.png', requestId: crypto.randomUUID(),
        } });
        if (version !== epoch) return;
        if (typeof result.dataUrl !== 'string' || !result.dataUrl.startsWith('data:image/png;base64,')) throw new Error('The agent returned an invalid image.');
        image.src = result.dataUrl;
        image.hidden = false;
        download.href = result.dataUrl;
        download.hidden = false;
        message.textContent = 'Saved ' + new Date(result.modified * 1000).toLocaleString();
        loaded = true;
      } catch (error) {
        if (version === epoch) message.textContent = (loaded ? 'Showing the previous snapshot. ' : '')
          + (error.status === 404 ? 'wins_LQ.png has not been saved for this trial yet.' : error.message);
      } finally {
        refresh.disabled = false;
      }
    }
    image.addEventListener('error', () => {
      image.hidden = true;
      download.hidden = true;
      loaded = false;
      message.textContent = 'The saved PNG could not be displayed. Refresh after the trainer finishes writing it.';
    });
    details.addEventListener('toggle', () => { if (details.open && !loaded) void load(); });
    refresh.addEventListener('click', () => { void load(); });
    imageLoaders.push(async () => {
      if (version !== epoch) return;
      details.open = true;
      if (!loaded) await load();
    });
    return details;
  }
  function trialTable(trials, includeRemaining = false, experiment = null, imageLoaders = []) {
    const headings = ['Trial', 'Completion', 'Saved episode', 'Timesteps / target', 'Average reward', 'Success rate (%)'];
    if (includeRemaining) headings.push('Timesteps remaining');
    if (experiment) headings.push('Progress image');
    return trainingTable(headings, trials.map(trial => {
      const progress = element('div', metricValue(trial.timesteps) + ' / ' + metricValue(trial.target_timesteps), 'training-trial-progress');
      if (Number.isFinite(trial.timesteps) && Number.isFinite(trial.target_timesteps) && trial.target_timesteps > 0) {
        const bar = element('progress');
        bar.max = trial.target_timesteps;
        bar.value = Math.max(0, Math.min(trial.timesteps, trial.target_timesteps));
        bar.setAttribute('aria-label', 'Trial ' + statusValue(trial.name) + ' saved timesteps');
        progress.append(bar);
      }
      const cells = [statusValue(trial.name), trial.completed === true ? 'Completed' : trial.completed === false ? 'Incomplete' : '—',
        metricValue(trial.episode), progress, metricValue(trial.average_reward), metricValue(trial.success_rate_percent)];
      if (includeRemaining) {
        const remaining = Number.isFinite(trial.timesteps) && Number.isFinite(trial.target_timesteps)
          && trial.timesteps >= 0 && trial.target_timesteps >= 0 ? Math.max(0, trial.target_timesteps - trial.timesteps) : null;
        cells.push(metricValue(remaining));
      }
      if (experiment) cells.push(trialImage(experiment, trial, imageLoaders));
      return cells;
    }));
  }
  function experimentHeading(experiment) {
    const heading = element('div', undefined, 'panel-heading');
    const state = ['running', 'stopped', 'exited'].includes(experiment.status) ? experiment.status : 'unknown';
    heading.append(element('h2', 'Experiment ' + statusValue(experiment.number)));
    const actions = element('div', undefined, 'training-experiment-actions');
    const button = element('button', 'Delete', 'danger');
    button.type = 'button';
    button.setAttribute('aria-label', 'Delete experiment ' + statusValue(experiment.number));
    button.addEventListener('click', () => task(null, () => removeExperiment(experiment)));
    experimentDeleteButtons.push({ button, experiment });
    actions.append(element('span', state, 'status ' + state), button);
    heading.append(actions);
    return heading;
  }
  function renderExperimentControls() {
    for (const control of experimentImageControls) {
      control.button.disabled = control.loading || !control.loaders.length || !active() || !selected?.agent?.enabled
        || !selected.agent.capabilities.includes('exec') || experimentDeletions.has(selected?.name) || trainingRefreshes.has(selected?.name);
    }
    for (const { button, experiment } of experimentDeleteButtons) {
      const pending = experimentDeletions.has(selected?.name);
      const stopped = ['stopped', 'exited'].includes(experiment.status);
      const reason = !active() ? pausedMessage : !selected?.agent?.enabled || !selected.agent.capabilities.includes('exec')
        ? 'An enabled Studio agent with exec is required to delete experiments.'
        : !stopped ? 'Stop this experiment before deleting its directory.'
        : !experiment.experiment ? 'This experiment has no directory.' : pending ? 'Deleting an experiment…'
        : trainingRefreshes.has(selected?.name) ? 'Wait for training status to finish refreshing.' : '';
      button.disabled = Boolean(reason);
      button.title = reason || 'Delete this experiment’s directory and all of its files';
    }
  }
  async function removeExperiment(experiment) {
    if (!selected || experimentDeletions.has(selected.name) || trainingRefreshes.has(selected.name)) return;
    const name = selected.name, version = epoch;
    if (!confirm('Delete Experiment ' + statusValue(experiment.number) + '? This permanently deletes its directory and all files:\\n' + experiment.experiment)) return;
    experimentDeletions.add(name);
    renderExperimentControls();
    renderTrainingStatus();
    try {
      await api(endpoint('delete-experiment', name), { method: 'POST', body: {
        number: String(experiment.number), path: experiment.experiment, requestId: crypto.randomUUID(),
      } });
      // Invalidate the snapshot before requesting fresh status; a failed refresh
      // must not leave deleted experiments and their controls on screen.
      const training = { state: 'na', checkedAt: null, error: null };
      const server = studios.find(server => server.name === name);
      if (server) server.training = training;
      if (version !== epoch) return;
      selected.training = training;
      renderTrainingStatus();
      renderServers();
      try { await refreshTraining(); }
      catch (error) {
        if (version === epoch) notice('Experiment ' + statusValue(experiment.number) + ' deleted. Could not refresh training status: ' + error.message, true);
        return;
      }
      if (version === epoch) notice('Experiment ' + statusValue(experiment.number) + ' deleted.');
    } catch (error) {
      if (version === epoch) throw error;
    } finally {
      experimentDeletions.delete(name);
      renderExperimentControls();
    }
  }
  function experimentTrials(experiment) {
    return Array.isArray(experiment.trials) ? experiment.trials.filter(trial => trial && typeof trial === 'object') : [];
  }
  function trialCompletion(experiment) {
    return element('p', metricValue(experiment.completed_trials) + ' / ' + metricValue(experiment.total_trials) + ' trials completed', 'training-completion');
  }
  function experimentCard(experiment) {
    const panel = element('article', undefined, 'panel training-experiment');
    panel.append(experimentHeading(experiment), trialCompletion(experiment));
    const trials = experimentTrials(experiment);
    const loaders = [], version = epoch;
    const button = element('button', 'Load all images', 'quiet');
    button.type = 'button';
    button.setAttribute('aria-label', 'Load all images for experiment ' + statusValue(experiment.number));
    const control = { button, loaders, loading: false };
    experimentImageControls.push(control);
    button.addEventListener('click', async () => {
      if (button.disabled || control.loading) return;
      control.loading = true;
      button.textContent = 'Loading images…';
      renderExperimentControls();
      try {
        // Studios execute one queued operation at a time. Load sequentially so
        // large experiments cannot flood the shared agent queue.
        for (const open of loaders) {
          if (version !== epoch || !active()) break;
          await open();
        }
      } finally {
        control.loading = false;
        button.textContent = 'Load all images';
        renderExperimentControls();
      }
    });
    const toolbar = element('div', undefined, 'training-image-toolbar');
    toolbar.append(button);
    panel.append(toolbar);
    if (trials.length) panel.append(trialTable(trials, false, experiment, loaders));
    else panel.append(element('p', 'No saved trials.', 'muted'));
    return panel;
  }
  function renderTrainingDetails() {
    const training = selected?.training;
    const details = training?.details;
    const state = trainingState(selected);
    if (renderedTraining.name === selected?.name && renderedTraining.details === details && renderedTraining.summary === training?.summary && renderedTraining.state === state) return;
    renderedTraining = { name: selected?.name, details, summary: training?.summary, state };
    $('training-details').hidden = !details;
    $('training-details-empty').hidden = Boolean(details);
    $('training-details-empty').textContent = training?.summary
      ? 'Only the readable summary is available. Enable exec on the Studio agent (--allow-exec) to load all progress fields.'
      : 'Refresh training status to load experiments, trials, processes, and warnings.';
    $('training-raw-panel').hidden = !details && !training?.summary;
    $('training-raw-title').textContent = details ? 'Full status JSON' : 'Training manager summary';
    $('training-raw').textContent = details ? JSON.stringify(details, null, 2) : training?.summary ?? '';
    $('training-experiments').replaceChildren();
    experimentDeleteButtons = [];
    experimentImageControls = [];
    $('training-experiments-title').textContent = 'Experiments';
    $('training-latest').replaceChildren();
    $('training-latest').hidden = !details;
    $('training-processes').replaceChildren();
    $('training-warnings').replaceChildren();
    $('training-warnings-panel').hidden = true;
    if (!details) return;
    const number = experiment => (typeof experiment.number === 'number' || typeof experiment.number === 'string' && experiment.number.trim() !== '')
      && Number.isFinite(Number(experiment.number)) ? Number(experiment.number) : -Infinity;
    const experiments = details.experiments.filter(experiment => experiment && typeof experiment === 'object')
      .sort((a, b) => number(b) - number(a));
    $('training-experiments-title').textContent = 'Experiments (' + experiments.length + ')';
    $('training-experiments').append(...experiments.map(experimentCard));
    renderExperimentControls();
    let runningTrials = 0;
    if (state === 'active') for (const experiment of experiments.filter(experiment => experiment.status === 'running')) {
      const trials = experimentTrials(experiment);
      const explicit = trials.filter(trial => trial.status === 'running' || trial.running === true);
      // Sequential managers without per-trial status run the first unfinished
      // trial. Do not include completed trials or the trials queued after it.
      const current = explicit.length ? explicit : trials.filter(trial => trial.completed === false
        && trial.status === undefined && trial.running === undefined).slice(0, 1);
      for (const trial of current) {
        $('training-latest').append(element('h3', 'Currently running: Experiment ' + statusValue(experiment.number) + ' · Trial ' + statusValue(trial.name)), trialTable([trial], true));
        runningTrials++;
      }
    }
    if (!runningTrials) $('training-latest').append(element('p', state === 'active'
      ? 'Currently running: Trial details unavailable.' : state === 'na' ? 'Currently running: Unavailable.' : 'Currently running: None.', 'muted'));
    if (!experiments.length) $('training-experiments').append(element('p', 'No recorded experiments.', 'muted training-progress-note'));
    const processes = details.processes.filter(process => process && typeof process === 'object');
    if (processes.length) $('training-processes').append(trainingTable(['PID', 'Command'], processes.map(process => [
      statusValue(process.pid), element('code', Array.isArray(process.command) ? process.command.filter(arg => typeof arg === 'string').join(' ') : statusValue(process.command)),
    ])));
    else $('training-processes').append(element('p', 'No training processes reported.', 'muted'));
    const warnings = details.warnings.filter(warning => typeof warning === 'string');
    $('training-warnings-panel').hidden = !warnings.length;
    $('training-warnings').append(...warnings.map(warning => element('li', warning)));
  }
  async function refreshTraining() {
    if (!selected || trainingRefreshes.has(selected.name)) return;
    const name = selected.name, version = epoch;
    trainingRefreshes.add(name);
    renderTrainingStatus();
    try {
      const result = await api(endpoint('training-status', name), { method: 'POST', body: { requestId: crypto.randomUUID() } });
      if (version !== epoch) return;
      const server = studios.find(server => server.name === name);
      if (server) server.training = result.training;
      if (selected?.name === name) selected.training = result.training;
      notice('');
    } catch (error) {
      if (version !== epoch) return;
      const server = studios.find(server => server.name === name);
      const training = { state: 'na', checkedAt: null, error: error.message };
      if (server) server.training = training;
      if (selected?.name === name) selected.training = training;
      throw error;
    } finally {
      trainingRefreshes.delete(name);
      renderTrainingStatus();
      renderServers();
    }
  }
  $('refresh-training').addEventListener('click', () => task(null, refreshTraining));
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
  function resetConfig() {
    configVersion++;
    configOpened = null;
    configBusy = false;
    $('config-editor').value = '';
    $('config-path').textContent = '';
    $('config-info').textContent = 'JSON · Ctrl/Cmd+S to save';
    renderConfig();
  }
  function renderConfig() {
    $('config-dirty').hidden = !configDirty();
    $('config-editor').disabled = !configOpened || configBusy;
    $('reload-config').disabled = !selected || configBusy || !active();
    $('save-config').disabled = !configDirty() || configBusy || !active();
  }
  async function loadConfig() {
    if (!selected || configBusy) return;
    if (configDirty() && !confirm('Discard unsaved config changes and reload conf.json?')) return;
    const version = ++configVersion;
    configBusy = true;
    $('config-info').textContent = 'Loading conf.json…';
    renderConfig();
    try {
      const result = await api(endpoint('file') + '?path=conf.json&project=spiking-rl');
      if (version !== configVersion) return;
      configOpened = result;
      $('config-editor').value = result.content;
      $('config-path').textContent = result.path;
      $('config-info').textContent = 'JSON · Ctrl/Cmd+S to save';
    } catch (error) {
      if (version !== configVersion) return;
      $('config-info').textContent = 'Could not load conf.json: ' + error.message;
      notice(error.message, true);
    } finally {
      if (version === configVersion) { configBusy = false; renderConfig(); }
    }
  }
  async function saveConfig() {
    if (!configDirty() || configBusy) return;
    const file = configOpened, content = $('config-editor').value;
    try { JSON.parse(content); }
    catch (error) { notice('Invalid JSON. Fix conf.json before saving: ' + error.message, true); return; }
    const version = configVersion;
    configBusy = true;
    $('config-info').textContent = 'Saving conf.json…';
    renderConfig();
    try {
      const result = await api(endpoint('file'), { method: 'PUT', body: { path: file.path, content, revision: file.revision } });
      if (version !== configVersion) return;
      configOpened = { ...file, ...result, content };
      $('config-info').textContent = 'conf.json saved.';
      notice('Saved ' + file.path + '.');
    } catch (error) {
      if (version !== configVersion) return;
      $('config-info').textContent = 'Could not save conf.json: ' + error.message;
      notice(error.message, true);
    } finally {
      if (version === configVersion) { configBusy = false; renderConfig(); }
    }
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
      setCommandState('Failed');
      $('output').textContent = job.message ?? job.error;
      watchedJob = null;
      $('refresh-output').disabled = true;
      return;
    }
    if (!job.execution) { setCommandState('Queued'); return; }
    const result = await api(endpoint(\`jobs/\${encodeURIComponent(jobId)}/log\`));
    if (version !== epoch || jobId !== watchedJob) return;
    const output = $('output');
    const atBottom = output.scrollTop + output.clientHeight >= output.scrollHeight - 30;
    output.textContent = \`\${result.truncated ? '[Earlier output omitted; showing the latest 64 KiB]\\n' : ''}\${result.output || (result.running ? 'Waiting for output…' : '(No output)')}\`;
    if (atBottom) output.scrollTop = output.scrollHeight;
    setCommandState(result.running ? 'Running' : \`Exited with code \${result.exitCode}\`);
    $('log-path').textContent = result.logPath;
    if (!result.running) { watchedJob = null; $('refresh-output').disabled = true; }
  }
  function schedulePoll(delay = 6000) {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(async () => {
      if ($('workspace').hidden) return;
      if (!document.hidden) {
        try { await loadStudios(); if (['overview', 'commands'].includes(tab)) await loadJobs(); if (watchedJob && active()) await loadOutput(); }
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
        await api('/api/login', { method: 'POST', body: { secret: $('access-key').value } });
        $('access-key').value = '';
        await enter();
      } catch (error) { $('login-error').textContent = error.message; showLogin(); }
      finally { button.disabled = false; }
    })();
  });
  $('logout').addEventListener('click', () => task($('logout'), async () => {
    if (dirty() && !confirm('Discard your unsaved file changes and sign out?')) return;
    if (configDirty() && !confirm('Discard your unsaved config changes and sign out?')) return;
    if (settingsDirty() && !confirm('Discard unsaved Studio settings and tokens and sign out?')) return;
    await api('/api/logout', { method: 'POST', body: {} });
    selected = null; opened = null; noteOriginal = ''; $('note').value = '';
    showLogin();
  }));
  $('start-app').addEventListener('click', () => task($('start-app'), async () => {
    await api('/api/activation', { method: 'POST', body: {} });
    notice('DistTrainer is active for 24 hours. Click Renew 24 hours to extend it.');
    await loadStudios(true);
    schedulePoll(200);
  }));
  $('stop-app').addEventListener('click', () => task($('stop-app'), async () => {
    await api('/api/activation', { method: 'POST', body: { action: 'stop' } });
    computeStatuses = new Map();
    for (const server of studios) server.status = 'Paused';
    renderSelected();
    renderServers();
    notice('DistTrainer is stopped. Studio interactions are paused; running compute and training continue.');
    schedulePoll();
  }));
  $('refresh').addEventListener('click', () => task($('refresh'), () => loadStudios(true)));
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
  $('config-editor').addEventListener('input', renderConfig);
  $('config-editor').addEventListener('keydown', event => {
    if ((event.ctrlKey || event.metaKey) && event.key === 's') { event.preventDefault(); task(null, saveConfig); }
  });
  $('save-config').addEventListener('click', () => task(null, saveConfig));
  $('reload-config').addEventListener('click', () => task(null, loadConfig));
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
    if (commandBusy) return;
    const version = epoch;
    commandBusy = true;
    task(event.submitter, async () => {
      try {
        const reason = commandUnavailableReason();
        if (reason) throw new Error(reason);
        watchedJob = null;
        $('refresh-output').disabled = true;
        $('log-path').textContent = '';
        setCommandState('Submitting');
        $('output').textContent = 'Submitting command…';
        await action('exec', { command: $('command').value });
      } catch (error) {
        if (version === epoch && !watchedJob) {
          $('refresh-output').disabled = true;
          $('log-path').textContent = '';
          setCommandState('Failed to submit');
          $('output').textContent = error.message;
        }
        throw error;
      } finally { commandBusy = false; }
    });
  });
  $('refresh-output').addEventListener('click', () => task($('refresh-output'), loadOutput));
  window.addEventListener('beforeunload', event => {
    if (dirty() || configDirty() || settingsDirty() || $('note').value !== noteOriginal) { event.preventDefault(); event.returnValue = ''; }
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden && !$('workspace').hidden) schedulePoll(200); });
  (async () => {
    try { await api('/api/session'); await enter(); }
    catch (error) { if (error.status !== 401) $('login-error').textContent = error.message; showLogin(); }
  })();
})();
`;
