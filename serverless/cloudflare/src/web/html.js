export const html = String.raw`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="description" content="Manage Studio agents, training, compute, and configuration.">
  <title>DistTrainer · Training workspace</title>
  <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 40 40'%3E%3Crect width='40' height='40' rx='10' fill='%2316b8a6'/%3E%3Cpath d='M11 11h8a9 9 0 0 1 0 18h-8z' fill='none' stroke='%230b1422' stroke-width='4'/%3E%3C/svg%3E">
  <link rel="stylesheet" href="/dashboard/styles.css">
  <script src="/dashboard/app.js" defer></script>
</head>
<body>
  <div class="appearance-bar"><span class="fine">Appearance</span><div class="theme-options" role="group" aria-label="Color theme"><button data-theme="dark" aria-pressed="true">Dark</button><button data-theme="gray" aria-pressed="false">Gray</button><button data-theme="white" aria-pressed="false">White</button></div></div>
  <section id="login-view" class="login-view">
    <div class="login-card">
      <div class="brand-mark" aria-hidden="true">D</div>
      <p class="eyebrow">DISTTRAINER</p><h1>Training workspace.</h1>
      <p class="muted">Control training through your Studio agents. Manage compute, configuration, and logs in one place.</p>
      <form id="login-form">
        <label for="access-key">Dashboard access key</label>
        <input id="access-key" name="secret" type="password" autocomplete="current-password" required placeholder="Enter your access key">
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
      <div class="sidebar-bottom"><p>Studio agents · Lightning compute</p><button id="logout" class="quiet">Sign out</button></div>
    </aside>
    <main>
      <header class="topbar"><span>Workspace <span class="separator">/</span> <strong id="breadcrumb">Servers</strong></span><button id="refresh" class="quiet">Refresh status</button></header>
      <div class="content">
        <div id="notice" class="notice" role="status" aria-live="polite" hidden></div>
        <section class="server-header"><div><p class="eyebrow">SERVER DETAILS</p><h1 id="server-name">Select a server</h1><p id="server-root" class="muted mono"></p></div><span id="server-status" class="status">Unknown</span></section>
        <div class="toolbar" aria-label="Compute controls"><span class="fine">Compute</span><button data-action="start">Start server</button><button data-action="stop">Stop server</button><button data-action="restart">Restart server</button><button data-action="pause" class="quiet">Pause recovery</button></div>
        <div class="tabs" role="tablist" aria-label="Server workspace">
          <button id="tab-training" role="tab" aria-selected="true" aria-controls="training" data-tab="training">Training</button>
          <button id="tab-overview" role="tab" aria-selected="false" aria-controls="overview" data-tab="overview" tabindex="-1">Overview</button>
          <button id="tab-files" role="tab" aria-selected="false" aria-controls="files" data-tab="files" tabindex="-1">Files &amp; config</button>
          <button id="tab-commands" role="tab" aria-selected="false" aria-controls="commands" data-tab="commands" tabindex="-1">Lightning shell</button>
        </div>
        <section id="training" role="tabpanel" aria-labelledby="tab-training">
          <article class="panel agent-panel"><div class="panel-heading"><div><h2>Studio agent</h2><p id="agent-id" class="muted mono">Checking registration…</p></div><span id="agent-status" class="status">Unknown</span></div><p id="agent-empty" class="muted" hidden></p><dl id="agent-details" class="agent-details" hidden><div><dt>Project</dt><dd id="agent-project" class="mono"></dd></div><div><dt>Host</dt><dd id="agent-host"></dd></div><div><dt>Last contact</dt><dd id="agent-seen"></dd></div><div><dt>Queue</dt><dd id="agent-queue"></dd></div></dl><p id="agent-busy" class="fine" hidden>Awaiting a result. The agent may be executing or disconnected; heartbeat silence does not prove failure.</p></article>
          <div id="training-workspace" hidden>
            <article class="panel training-controls"><div class="panel-heading"><div><h2>Training controls</h2><p class="muted">Training runs in the agent’s project. Stopping training keeps compute running.</p></div></div><label for="training-config">Configuration path</label><input id="training-config" class="mono" value="conf.json" placeholder="conf.json" autocomplete="off" spellcheck="false"><div class="toolbar"><button data-training="status">Check training status</button><button data-training="start" class="primary">Start training</button><button data-training="resume">Resume training</button><button data-training="stop">Stop training</button></div><p class="fine">Requests wait for the agent and expire after 5 minutes before execution. Queued does not mean running.</p></article>
            <div class="training-grid">
              <article class="panel"><div class="panel-heading"><h2>Configuration</h2><button id="read-config" data-training="config">Read config</button></div><form id="config-form"><label for="config-key">Key</label><input id="config-key" required placeholder="learning_rate" autocomplete="off"><label for="config-value">Value (JSON)</label><textarea id="config-value" class="mono" rows="2" required placeholder="0.001" spellcheck="false"></textarea><label class="checkbox-label"><input id="config-create" type="checkbox">Create key if missing</label><div class="form-footer"><span class="fine">Applies to future launches</span><button data-agent-action="set" type="submit">Save value</button></div></form></article>
              <article class="panel"><div class="panel-heading"><h2>Training logs</h2></div><form id="training-logs-form"><label for="training-log-path">Project log path</label><input id="training-log-path" class="mono" placeholder="logs/train.log" required autocomplete="off" spellcheck="false"><label for="training-log-lines">Lines</label><input id="training-log-lines" type="number" min="1" max="1000" value="100" required><div class="form-footer"><span class="fine">Up to 1,000 lines</span><button data-agent-action="logs" type="submit">Read logs</button></div></form></article>
            </div>
            <article id="agent-exec-panel" class="panel training-controls" hidden><div class="panel-heading"><h2>Agent command</h2><span class="tag">EXEC ENABLED</span></div><form id="agent-exec-form"><label for="agent-argv">Arguments (JSON array)</label><textarea id="agent-argv" class="mono" rows="2" required placeholder='["python3", "-V"]' spellcheck="false"></textarea><label for="agent-cwd">Working directory inside project</label><input id="agent-cwd" class="mono" value="." required><div class="form-footer"><span class="fine">Runs arguments directly</span><button data-agent-action="exec" type="submit">Run on agent</button></div></form></article>
          </div>
          <article class="panel output-panel"><div class="panel-heading"><h2>Agent result</h2><div><span id="training-state" class="fine" role="status">Ready</span> <button id="refresh-training" class="quiet">Refresh</button></div></div><p id="training-warning" class="result-warning" role="alert" hidden></p><pre id="training-output" tabindex="0">Select a training action to view its saved result.</pre><div class="output-footer"><span id="training-result-id" class="fine mono"></span><span id="training-result-meta" class="fine">Results remain available after closing this page.</span></div></article>
          <article class="panel activity-panel"><div class="panel-heading"><h2>Agent requests</h2><span class="fine">Latest 20 · Website &amp; Telegram</span></div><div id="training-history" class="activity"><p class="muted">No agent requests yet.</p></div></article>
        </section>
        <section id="overview" role="tabpanel" aria-labelledby="tab-overview" hidden>
          <div class="overview-grid">
            <article class="panel"><div class="panel-heading"><h2>Recovery &amp; startup</h2><span class="tag">AUTOMATION</span></div><div class="setting"><div><h3>Keep server running</h3><p>Recover a stopped session automatically.</p></div><button id="keepalive" aria-pressed="false">Enable</button></div><div class="setting"><div><h3>Run command on startup</h3><p id="startup-description">Launch the configured training command after startup.</p></div><button id="startup" aria-pressed="false">Enable</button></div><p id="last-error" class="error-text" hidden></p></article>
            <article class="panel"><div class="panel-heading"><h2>Server note</h2><span class="tag">PRIVATE</span></div><form id="note-form"><label class="sr-only" for="note">Server note</label><textarea id="note" rows="4" maxlength="1000" placeholder="What is this server working on?"></textarea><div class="form-footer"><span class="fine">Saved with this server</span><button type="submit">Save note</button></div></form></article>
          </div>
          <article class="panel training-controls"><div class="panel-heading"><div><h2>Lightning startup command</h2><p class="muted">Run the configured command through Lightning’s execution API.</p></div><button data-action="train" id="train-button">Run configured command</button></div></article>
          <article class="panel activity-panel"><div class="panel-heading"><h2>Recent activity</h2><button id="refresh-jobs" class="quiet">Refresh activity</button></div><div id="activity" class="activity"><p class="muted">No recent activity.</p></div></article>
        </section>
        <section id="files" role="tabpanel" aria-labelledby="tab-files" hidden>
          <div class="section-intro"><div><h2>Files &amp; configuration</h2><p class="muted">Browse and edit through Lightning’s execution API. For agent configuration, use Training.</p></div><span class="tag">256 KiB EDITOR LIMIT</span></div>
          <form id="path-form" class="path-bar"><button type="button" id="parent-folder" aria-label="Parent folder">Up</button><label class="sr-only" for="directory">Directory path</label><input id="directory" class="mono" autocomplete="off" spellcheck="false"><button type="submit">Open folder</button></form>
          <div class="file-workspace"><article class="panel file-browser"><div class="panel-heading"><h3>Workspace files</h3><span id="file-count" class="fine"></span></div><div id="file-list"><p class="muted empty">Open a folder to browse files.</p></div></article>
          <article class="panel editor-panel"><div class="panel-heading"><div class="editor-title"><h3 id="file-name">No file selected</h3><span id="dirty" class="unsaved" hidden>Unsaved changes</span></div><button id="download-file" class="quiet" disabled>Download</button></div><label class="sr-only" for="editor">File contents</label><textarea id="editor" class="editor" spellcheck="false" autocomplete="off" autocapitalize="off" disabled placeholder="Select a file from the browser to edit it."></textarea><div class="editor-footer"><span id="editor-info" class="fine">UTF-8 · Atomic saves with backups</span><div><button id="reload-file" disabled>Reload</button><button id="save-file" class="primary" disabled>Save changes</button></div></div></article></div>
        </section>
        <section id="commands" role="tabpanel" aria-labelledby="tab-commands" hidden>
          <div class="section-intro"><div><h2>Lightning shell</h2><p class="muted">Shell scripts use Lightning’s execution API. Agent commands are available in Training when exec is enabled.</p></div></div>
          <article class="panel"><form id="command-form"><div class="panel-heading"><label for="command">Shell command</label><span id="command-target" class="tag"></span></div><textarea id="command" rows="4" class="mono command-input" spellcheck="false" placeholder="ls -lah" required></textarea><div class="form-footer"><span class="fine">Working directory: /teamspace/studios/this_studio</span><button class="primary" type="submit">Run command</button></div></form></article>
          <article class="panel output-panel"><div class="panel-heading"><h3>Command output</h3><div><span id="command-state" class="fine">Ready</span> <button id="refresh-output" class="quiet" disabled>Refresh output</button></div></div><pre id="output" tabindex="0">Run a command or select a recent command to view its output.</pre><div class="output-footer"><span id="log-path" class="fine mono"></span><span class="fine">Latest 64 KiB · stdout &amp; stderr</span></div></article>
          <article class="panel activity-panel"><div class="panel-heading"><h2>Recent commands</h2></div><div id="command-history" class="activity"></div></article>
        </section>
        <footer class="page-footer"><span>DistTrainer</span><span id="updated">Server controls · Files · Commands</span></footer>
      </div>
    </main>
  </div>
</body>
</html>`;
