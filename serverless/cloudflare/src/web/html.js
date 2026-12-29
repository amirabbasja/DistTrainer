export const html = String.raw`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="description" content="Manage Studio agents, training, compute, and configuration.">
  <title>DistTrainer · Training workspace</title>
  <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect x='1' y='1' width='30' height='30' rx='2' fill='%23191919' stroke='%23a3a3a3'/%3E%3Cpath d='m8 10 6 6-6 6m10 0h6' fill='none' stroke='%23f5f5f5' stroke-width='2.5' stroke-linecap='square'/%3E%3C/svg%3E">
  <link rel="stylesheet" href="/dashboard/styles.css">
  <script src="/dashboard/app.js" defer></script>
</head>
<body>
  <div class="appearance-bar"><label for="appearance-theme" class="fine">Appearance</label><select id="appearance-theme"><option value="dark">Dark</option><option value="gray">Gray</option><option value="white">White</option></select></div>
  <section id="login-view" class="login-view">
    <div class="login-card">
      <div class="brand-mark" aria-hidden="true">D</div>
      <p class="eyebrow">DISTTRAINER</p><h1>Training workspace.</h1>
      <p class="muted">Control training through your Studio agents. Manage compute, configuration, and logs in one place.</p>
      <form id="login-form">
        <label for="access-key">Login password</label>
        <input id="access-key" name="secret" type="password" autocomplete="current-password" required placeholder="Enter your password">
        <button type="submit" class="primary full">Open workspace</button>
      </form>
      <p id="login-error" class="error-text" role="alert"></p>
    </div>
  </section>
  <div id="workspace" class="workspace" hidden>
    <aside class="sidebar">
      <a class="brand" href="/dashboard"><span class="brand-mark small" aria-hidden="true">D</span><span>DistTrainer<small>TRAINING WORKSPACE</small></span></a>
      <div class="sidebar-label">YOUR SERVERS <span id="server-count">0</span></div>
      <nav id="server-list" aria-label="Servers"></nav>
      <button id="add-studio" class="add-studio">+ Add Studio</button>
      <div class="sidebar-bottom"><p>Studio agents · Lightning compute</p><button id="logout" class="quiet">Sign out</button></div>
    </aside>
    <main>
      <header class="topbar"><span>Workspace <span class="separator">/</span> <strong id="breadcrumb">Servers</strong></span><div class="topbar-actions"><span id="activation-status" class="fine" role="status" aria-live="polite">Paused · click Start for 24 hours</span><button id="start-app" class="primary" title="Enable Studio interactions for 24 hours">Start</button><button id="stop-app" title="Pause Studio interactions; running compute and training continue" disabled>Stop</button><button id="refresh" class="quiet">Refresh status</button></div></header>
      <div class="content">
        <div id="notice" class="notice" role="status" aria-live="polite" hidden></div>
        <section class="server-header"><div><p class="eyebrow">SERVER DETAILS</p><h1 id="server-name">Select a server</h1><p id="server-root" class="muted mono"></p></div><span id="server-status" class="status">Unknown</span></section>
        <p class="fine">Click Start in the top bar every 24 hours to enable Studio interactions. While active, compute status refreshes every 5 minutes when this page is visible.</p>
        <div class="toolbar" aria-label="Compute controls"><span class="fine">Compute</span><button data-action="start">Start server</button><button data-action="stop">Stop server</button><button data-action="restart">Restart server</button><button data-action="pause" class="quiet">Pause recovery</button></div>
        <div class="tabs" role="tablist" aria-label="Server workspace">
          <button id="tab-training" role="tab" aria-selected="true" aria-controls="training" data-tab="training">Training</button>
          <button id="tab-overview" role="tab" aria-selected="false" aria-controls="overview" data-tab="overview" tabindex="-1">Overview</button>
          <button id="tab-files" role="tab" aria-selected="false" aria-controls="files" data-tab="files" tabindex="-1">Files</button>
          <button id="tab-config" role="tab" aria-selected="false" aria-controls="config" data-tab="config" tabindex="-1">Config</button>
          <button id="tab-commands" role="tab" aria-selected="false" aria-controls="commands" data-tab="commands" tabindex="-1">Commands</button>
          <button id="tab-settings" role="tab" aria-selected="false" aria-controls="settings" data-tab="settings" tabindex="-1">Settings</button>
        </div>
        <section id="training" role="tabpanel" aria-labelledby="tab-training">
          <article class="panel"><div class="panel-heading"><h2>Training status</h2><button id="refresh-training">Refresh training status</button></div><p id="training-status" class="training-status na" role="status" aria-live="polite">Training: NA</p><p id="training-checked" class="fine">Training status is checked only when you refresh.</p><p id="training-error" class="muted" hidden></p><div id="training-latest" class="training-latest" hidden></div></article>
          <p class="fine training-progress-note">Progress is read from saved files, usually updated every five episodes and at final stop conditions, so it can lag behind training. Missing metrics appear as —. An exited experiment has ended without a manager stop; check trial completion and logs to distinguish success from an error.</p>
          <p id="training-details-empty" class="muted training-progress-note">Refresh training status to load experiments, trials, processes, and warnings.</p>
          <div id="training-details" hidden>
            <details id="training-experiments-panel" class="panel activity-panel"><summary id="training-experiments-title">Experiments</summary><div id="training-experiments" class="training-experiments"></div></details>
            <details id="training-processes-panel" class="panel activity-panel training-processes"><summary>Running processes</summary><div id="training-processes" class="activity-content"></div></details>
            <article id="training-warnings-panel" class="panel training-warnings" hidden><div class="panel-heading"><h2>Manager warnings</h2></div><ul id="training-warnings"></ul></article>
          </div>
          <details id="training-raw-panel" class="panel activity-panel" hidden><summary id="training-raw-title">Full status JSON</summary><pre id="training-raw" class="training-json" tabindex="0"></pre></details>
        </section>
        <section id="overview" role="tabpanel" aria-labelledby="tab-overview" hidden>
          <div class="overview-grid">
            <article class="panel"><div class="panel-heading"><h2>Recovery &amp; startup</h2><span class="tag">AUTOMATION</span></div><div class="setting"><div><h3>Keep server running</h3><p>Recover a stopped session automatically.</p></div><button id="keepalive" aria-pressed="false">Enable</button></div><div class="setting"><div><h3>Run command on startup</h3><p id="startup-description">Launch the configured training command after startup.</p></div><button id="startup" aria-pressed="false">Enable</button></div><p id="last-error" class="error-text" hidden></p></article>
            <article class="panel"><div class="panel-heading"><h2>Server note</h2><span class="tag">PRIVATE</span></div><form id="note-form"><label class="sr-only" for="note">Server note</label><textarea id="note" rows="4" maxlength="1000" placeholder="What is this server working on?"></textarea><div class="form-footer"><span class="fine">Saved with this server</span><button type="submit">Save note</button></div></form></article>
          </div>
          <article class="panel training-controls"><div class="panel-heading"><div><h2>Startup command</h2><p class="muted">Run the configured command through this Studio’s agent.</p></div><button data-action="train" id="train-button">Run configured command</button></div></article>
          <details id="recent-activity" class="panel activity-panel"><summary>Recent activity</summary><div class="activity-content"><div class="activity-toolbar"><button id="refresh-jobs" class="quiet">Refresh activity</button></div><div id="activity" class="activity"><p class="muted">No recent activity.</p></div></div></details>
        </section>
        <section id="files" role="tabpanel" aria-labelledby="tab-files" hidden>
          <div class="section-intro"><div><h2>Files</h2><p class="muted">Browse and edit files through the Studio agent.</p></div><span class="tag">256 KiB EDITOR LIMIT</span></div>
          <form id="path-form" class="path-bar"><button type="button" id="parent-folder" aria-label="Parent folder">Up</button><label class="sr-only" for="directory">Directory path</label><input id="directory" class="mono" autocomplete="off" spellcheck="false"><button type="submit">Open folder</button></form>
          <div class="file-workspace"><article class="panel file-browser"><div class="panel-heading"><h3>Workspace files</h3><span id="file-count" class="fine"></span></div><div id="file-list"><p class="muted empty">Open a folder to browse files.</p></div></article>
          <article class="panel editor-panel"><div class="panel-heading"><div class="editor-title"><h3 id="file-name">No file selected</h3><span id="dirty" class="unsaved" hidden>Unsaved changes</span></div><button id="download-file" class="quiet" disabled>Download</button></div><label class="sr-only" for="editor">File contents</label><textarea id="editor" class="editor" spellcheck="false" autocomplete="off" autocapitalize="off" disabled placeholder="Select a file from the browser to edit it."></textarea><div class="editor-footer"><span id="editor-info" class="fine">UTF-8 · Atomic saves with backups</span><div><button id="reload-file" disabled>Reload</button><button id="save-file" class="primary" disabled>Save changes</button></div></div></article></div>
        </section>
        <section id="config" role="tabpanel" aria-labelledby="tab-config" hidden>
          <div class="section-intro"><div><h2>Config</h2><p class="muted">Edit the Spiking-RL project’s conf.json. Saving overwrites the file and keeps a backup of the previous version.</p></div><span class="tag">JSON · 256 KiB LIMIT</span></div>
          <article class="panel editor-panel"><div class="panel-heading"><div class="editor-title"><h3>conf.json</h3><span id="config-dirty" class="unsaved" hidden>Unsaved changes</span></div><button id="reload-config" type="button" disabled>Reload config</button></div><p id="config-path" class="fine mono"></p><label class="sr-only" for="config-editor">conf.json contents</label><textarea id="config-editor" class="editor" spellcheck="false" autocomplete="off" autocapitalize="off" disabled placeholder="Open Config to load conf.json."></textarea><div class="editor-footer"><span id="config-info" class="fine" role="status">JSON · Ctrl/Cmd+S to save</span><button id="save-config" type="button" class="primary" disabled>Save conf.json</button></div></article>
        </section>
        <section id="commands" role="tabpanel" aria-labelledby="tab-commands" hidden>
          <div class="section-intro"><div><h2>Commands</h2><p class="muted">Shell scripts run through this Studio’s agent. Install and register an agent with exec enabled before running commands.</p></div></div>
          <article class="panel"><p id="command-agent-warning" class="result-warning" role="alert" hidden></p><form id="command-form"><div class="panel-heading"><label for="command">Shell command</label><span id="command-target" class="tag"></span></div><textarea id="command" rows="4" class="mono command-input" spellcheck="false" placeholder="ls -lah" required></textarea><div class="form-footer"><span class="fine">Working directory: this Studio’s file root</span><button id="run-command" class="primary" type="submit" disabled>Run command</button></div></form></article>
          <article class="panel output-panel"><div class="panel-heading"><h3>Command output</h3><div><span id="command-state" class="fine">Ready</span> <button id="refresh-output" class="quiet" disabled>Refresh output</button></div></div><pre id="output" tabindex="0">Run a command or select a recent command to view its output.</pre><div class="output-footer"><span id="log-path" class="fine mono"></span><span class="fine">Latest 64 KiB · stdout &amp; stderr</span></div></article>
          <article class="panel activity-panel"><div class="panel-heading"><h2>Recent commands</h2></div><div id="command-history" class="activity"></div></article>
        </section>
        <section id="settings" role="tabpanel" aria-labelledby="tab-settings" hidden>
          <article class="panel settings-panel"><div class="panel-heading"><div><h2 id="settings-title">Studio settings</h2><p class="muted">Changes are saved for the website and Telegram controls.</p></div><button id="reload-settings" type="button" class="quiet">Reload settings</button></div>
            <form id="studio-form" autocomplete="off"><div class="settings-grid">
              <div><label for="studio-alias">Studio alias</label><input id="studio-alias" required maxlength="64" pattern="[A-Za-z0-9_-]+" placeholder="studio_2"></div>
              <div><label for="studio-auth-mode">Lightning authentication</label><select id="studio-auth-mode"><option value="session">Session tokens</option><option value="service-account">Service account API key</option><option value="basic">Basic API key</option></select></div>
              <div><label for="studio-teamspace">Teamspace ID</label><input id="studio-teamspace" required pattern="[A-Za-z0-9_-]+" spellcheck="false"></div>
              <div><label for="studio-resource">Studio resource ID</label><input id="studio-resource" required pattern="[A-Za-z0-9_-]+" spellcheck="false"></div>
              <div id="studio-session-field"><label for="studio-session">Session ID</label><input id="studio-session" value="default" required maxlength="64" pattern="[A-Za-z0-9_-]+"><p class="fine">Studios with the same session ID share login tokens.</p></div>
              <div id="studio-api-field" hidden><label for="studio-api-key">API key</label><input id="studio-api-key" type="password" autocomplete="new-password" placeholder="Enter API key"><p id="studio-api-status" class="fine">Leave blank to keep the saved key.</p></div>
              <div id="studio-user-field" hidden><label for="studio-user">Lightning user ID</label><input id="studio-user" autocomplete="off"></div>
              <div><label for="studio-machine">Machine</label><input id="studio-machine" value="cpu-4" required placeholder="cpu-4"></div>
              <div><label for="studio-root">File browser root</label><input id="studio-root" class="mono" value="/teamspace/studios/this_studio" required></div>
            </div><label for="studio-command">Startup command (optional)</label><textarea id="studio-command" class="mono" rows="2" spellcheck="false" placeholder="python train.py"></textarea><label class="checkbox-label"><input id="studio-interruptible" type="checkbox">Use interruptible compute</label><div class="form-footer"><span id="settings-save-info" class="fine">Credentials stay blank when reopening this form.</span><div class="button-group"><button id="cancel-studio" type="button" hidden>Cancel</button><button id="save-studio" class="primary" type="submit">Save Studio</button></div></div></form>
          </article>
          <div id="settings-credentials">
            <article class="panel settings-panel"><div class="panel-heading"><div><h2>Agent token</h2><p id="agent-token-info" class="muted">Register an agent or replace its token.</p></div></div><form id="agent-token-form" autocomplete="off"><div class="settings-grid"><div><label for="settings-agent-id">Agent ID</label><input id="settings-agent-id" required maxlength="128" pattern="[A-Za-z0-9][A-Za-z0-9_.-]*" placeholder="studio_2_agent"></div><div><label for="settings-agent-token">New token</label><input id="settings-agent-token" type="password" autocomplete="new-password" placeholder="Enter a token or generate one"></div></div><label class="checkbox-label"><input id="settings-agent-enabled" type="checkbox" checked>Agent enabled</label><div class="form-footer"><span class="fine">Update the Studio agent’s token after replacing it here.</span><div class="button-group"><button id="generate-agent-token" type="button">Generate &amp; save token</button><button type="submit">Save agent</button></div></div></form><div id="generated-token-panel" class="generated-token" hidden><label for="generated-agent-token">New agent token — copy it before leaving</label><input id="generated-agent-token" class="mono" type="text" readonly autocomplete="off"><p class="fine">Existing tokens cannot be retrieved later. Keep the same agent ID and journal when updating its token.</p></div></article>
            <article id="session-tokens-panel" class="panel settings-panel" hidden><div class="panel-heading"><div><h2>Lightning session tokens</h2><p id="session-token-info" class="muted"></p></div></div><form id="session-token-form" autocomplete="off"><div class="settings-grid"><div><label for="session-access-token">Access token</label><input id="session-access-token" type="password" required autocomplete="new-password"></div><div><label for="session-refresh-token">Refresh token</label><input id="session-refresh-token" type="password" required autocomplete="new-password"></div><div><label for="session-access-expiry">Access token expires</label><input id="session-access-expiry" type="datetime-local" required></div><div><label for="session-refresh-expiry">Refresh token expires</label><input id="session-refresh-expiry" type="datetime-local" required></div></div><div class="form-footer"><span class="fine">Paste the access and refresh tokens from the same Lightning login.</span><button type="submit">Save login tokens</button></div></form></article>
          </div>
        </section>
        <footer class="page-footer"><span>DistTrainer</span><span id="updated">Agents · Compute · Settings</span></footer>
      </div>
    </main>
  </div>
</body>
</html>`;
