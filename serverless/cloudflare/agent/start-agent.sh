#!/usr/bin/env bash
# Install beside studio_agent.py; call from ~/.lightning_studio/on_start.sh.
set -euo pipefail
agent_directory="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
agent_configuration="${1:-$HOME/.config/disttrainer/agent.json}"
agent_log_directory="${DISTTRAINER_LOG_DIR:-$HOME/.local/state/disttrainer-agent}"
command -v python3 >/dev/null
command -v flock >/dev/null
[[ -r "$agent_configuration" && -r "$agent_directory/studio_agent.py" ]]
mkdir -p "$agent_log_directory"
chmod 700 "$agent_log_directory"
# The launcher lock prevents duplicate boot hooks from starting another daemon.
# The Python journal also locks the agent ID, independently of this launcher.
nohup bash -c '
  exec 9>"$1/launcher.lock"
  flock -n 9 || exit 0
  exec python3 "$2/studio_agent.py" --config "$3" --poll-interval "${DISTTRAINER_POLL_INTERVAL:-5}"
' bash "$agent_log_directory" "$agent_directory" "$agent_configuration" \
  >>"$agent_log_directory/agent.log" 2>&1 </dev/null &
printf 'Agent launch requested. Log: %s/agent.log\n' "$agent_log_directory"
