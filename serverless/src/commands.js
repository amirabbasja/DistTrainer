export const HELP = `DistTrainer serverless commands (a leading / is optional):
list
status STUDIO | status_all
start_single STUDIO | start_all
stop_single STUDIO | stop_all
keepalive STUDIO [train] | keepalive_all [train]
pause STUDIO | pause_all | stop_training
train_single STUDIO [forever] [force_new_run] [force_config JSON]
train_all [forever] [force_new_run] [force_config JSON]
train_multiple STUDIO ... [forever] [force_new_run]

keepalive restarts stopped sessions. Add train to also relaunch commandToRun when it exits.
pause disables recovery and cancels older queued starts/training; it leaves running compute alone.
stop also disables recovery and stops compute.
Commands are queued durably; processing begins on a minute tick.`;

export function parseCommand(text, studios) {
  const parts = text.trim().split(/\s+/);
  let action = parts.shift().replace(/^\//, "").split("@")[0].toLowerCase();
  if (["help", "start"].includes(action) && !parts.length) return { reply: HELP };
  if (action === "list") return { reply: `Available studios:\n${Object.keys(studios).join("\n")}` };
  if (["start", "stop"].includes(action) && parts[0] === "single") parts.shift();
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
  if (!["status", "start", "stop", "keepalive", "pause", "train"].includes(action)) throw new Error("Unknown command. Send /help.");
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
  if (action === "train" || options.train) {
    if (targets.some(name => !studios[name].commandToRun)) throw new Error("Training requires commandToRun in the studio configuration");
  }
  if (action === "train" && options.forever) {
    action = "keepalive";
    options.train = true;
  }
  return { action, targets, options };
}
