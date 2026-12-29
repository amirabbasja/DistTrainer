export const WEBSITE_URL = 'https://disttrainer-cloudflare.yaratermial.workers.dev/dashboard';

export const HELP = `<b>DistTrainer</b>
Manage your Lightning Studios.

<b>Website</b>
<code>/website</code> — Get the website link
<a href="${WEBSITE_URL}">Open DistTrainer website</a>

<b>Status</b>
<code>/list</code> — Show Studio names
<code>/status STUDIO</code> — Check one Studio
<code>/status_all</code> — Check all Studios in one result

<b>Notes</b>
<code>/note STUDIO TEXT</code> — Add or replace its status note
<code>/note_delete STUDIO</code> — Delete its note
Notes appear in italics in status replies. Up to 1000 characters; multiple lines are supported.

<b>Start &amp; stop</b>
<code>/start_single STUDIO</code> — Start a Studio
<code>/start_all</code> — Start all Studios
<code>/restart STUDIO</code> — Restart a running Studio
<code>/restart_all</code> — Restart all running Studios
<code>/stop_single STUDIO</code> — Stop a Studio and disable recovery
<code>/stop_all</code> — Stop all and disable recovery

<b>Automatic recovery</b>
<code>/keepalive STUDIO</code> — Restart it if it stops
<code>/keepalive_all</code> — Enable recovery for all
<code>/pause STUDIO</code> — Disable recovery; leave it running
<code>/pause_all</code> — Disable recovery for all

<b>Startup command</b>
<code>/startup_cmd_on STUDIO</code> — Enable commandToRun on startup
<code>/startup_cmd_off STUDIO</code> — Disable it; current work continues
<code>/startup_cmd_on_all</code> / <code>/startup_cmd_off_all</code> — Apply to all

<b>Training</b>
<code>/training_help</code> — Control training through polling studio agents
<code>/help training</code> — Training commands and options

<b>Shell commands</b>
<code>/exec STUDIO COMMAND</code> — Run a shell command once
<code>/exec studio_1 ls -lah</code>
<code>/exec studio_1 cd my_project &amp;&amp; bash setup.sh</code>
Requires an installed Studio agent with exec enabled. Starts compute if needed; on_start.sh must start the agent. The bot replies with a log path; command output is saved there, not sent to chat.

Replace STUDIO with a name from /list.
Starting a Studio does not require a training command.

Queued actions begin processing immediately. Startup follow-ups and retries run every minute. A busy queue can take longer.`;

export const TRAINING_HELP = `<b>DistTrainer · Training</b>
For polling studio agents, use <code>/training_help</code>.
The commands below run through the Studio agent. Install and register an agent with exec enabled first.
Requires <code>commandToRun</code> in your Studio configuration.

<b>Run a command</b>
<code>/train_single STUDIO</code> — Run on one Studio
<code>/train_all</code> — Run on all Studios
<code>/train_multiple STUDIO ...</code> — Run on selected Studios

<b>Training recovery</b>
<code>/keepalive STUDIO train</code> — Keep the Studio and command running
<code>/keepalive_all train</code> — Enable for all
<code>/stop_training</code> — Pause recovery; current work continues

<b>Options</b>
Add these after a training command:
• <code>forever</code> — Enable training recovery
• <code>force_new_run</code> — Pass --forcenewrun to your script
• <code>force_config {"learning_rate": 0.001}</code> — Pass JSON configuration

<b>Example</b>
<code>/train_single STUDIO forever</code>

Training recovery relaunches the command after it exits, including successful completion.
Use /help to return to Studio controls.`;

export function parseCommand(text, studios) {
  const parts = text.trim().split(/\s+/);
  let action = parts.shift().replace(/^\//, "").split("@")[0].toLowerCase();
  if (action === 'note' || action === 'note_delete') {
    const usage = action === 'note' ? '/note STUDIO TEXT' : '/note_delete STUDIO';
    const match = action === 'note'
      ? text.trim().match(/^\S+\s+(\S+)\s+([\s\S]+)$/)
      : text.trim().match(/^\S+\s+(\S+)$/);
    if (!match) throw new Error(`Usage: ${usage}`);
    const [, name, note] = match;
    if (!Object.hasOwn(studios, name)) throw new Error('Unknown or missing studio. Send /list.');
    if (note?.length > 1000) throw new Error('Notes can contain at most 1000 characters.');
    return { action, targets: [name], options: action === 'note' ? { note } : {} };
  }
  if (action === 'exec') {
    // Parse the envelope separately: splitting/rejoining shell text changes
    // quoted whitespace, multiline scripts, heredocs and line continuations.
    const match = text.match(/^\s*\S+\s+(\S+)[ \t\r\n]([\s\S]*)$/);
    if (!match || !match[2].trim()) throw new Error('Usage: /exec STUDIO COMMAND');
    const [, name, command] = match;
    if (!Object.hasOwn(studios, name)) throw new Error('Unknown or missing studio. Send /list.');
    if (command.includes('\0')) throw new Error('Shell commands cannot contain null characters.');
    return { action: 'exec', targets: [name], options: { command } };
  }
  if (action === 'help' && parts.length === 1 && parts[0].toLowerCase() === 'training') {
    return { reply: TRAINING_HELP, parseMode: 'HTML' };
  }
  if ((action === 'website' && !parts.length) || (action === 'help' && parts.length === 1 && parts[0].toLowerCase() === 'website')) {
    return { reply: `DistTrainer website:\n${WEBSITE_URL}` };
  }
  if (["help", "start"].includes(action) && !parts.length) return { reply: HELP, parseMode: 'HTML' };
  if (action === "list") return { reply: `Available studios:\n${Object.keys(studios).join("\n")}` };
  if (action === "tick" && !parts.length) return { tick: true };
  if (["start", "stop", "restart"].includes(action) && parts[0] === "single") parts.shift();
  if (action === "stop_training") action = "pause_all";
  let targets;
  if (action.endsWith("_all")) {
    action = action.slice(0, -4);
    targets = Object.keys(studios);
  } else if (action === "train_multiple") {
    action = "train";
    targets = [];
    while (parts.length && !["forever", "force_new_run", "force_config"].includes(parts[0])) targets.push(parts.shift());
  } else {
    action = action.replace(/_single$/, "");
    targets = [parts.shift()];
  }
  if (!["status", "start", "stop", "restart", "keepalive", "pause", "train", "startup_cmd_on", "startup_cmd_off"].includes(action)) throw new Error("Unknown command. Send /help.");
  if (!targets.length || targets.some(name => !Object.hasOwn(studios, name))) throw new Error("Unknown or missing studio. Send /list.");
  targets = [...new Set(targets)];
  const options = {};
  while (parts.length) {
    const option = parts.shift();
    if (option === "train" && action === "keepalive") options.train = true;
    else if (option === "forever" && action === "train") options.forever = true;
    else if (option === "force_new_run" && action === "train") options.forceNewRun = true;
    else if (option === "force_config" && action === "train") {
      try { options.config = JSON.parse(parts.join(" ")); } catch { throw new Error("force_config needs valid JSON"); }
      parts.length = 0;
    } else throw new Error(`Unsupported option: ${option}`);
  }
  if (action === "train" || action === "startup_cmd_on" || options.train) {
    if (targets.some(name => !studios[name].commandToRun)) throw new Error("Training requires commandToRun in the studio configuration");
  }
  if (action === "train" && options.forever) {
    action = "keepalive";
    options.train = true;
  }
  return { action, targets, options };
}
