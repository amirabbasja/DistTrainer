import { AgentExecution, AgentExecutionError } from './agent-execution.js';
import { TRAINING_MANAGER_SCRIPT } from './training-status.js';

// Resolve the target from a fresh manager snapshot on the Studio. The browser
// supplies the displayed path as a match condition, never an arbitrary rm path.
export const DELETE_EXPERIMENT_SCRIPT = TRAINING_MANAGER_SCRIPT + String.raw`
import shutil

def fail(message, status=409):
    print(json.dumps({'error': message, 'status': status}))
    sys.exit(0)

def main():
    args = json.loads(sys.argv[1])
    result = subprocess.run([sys.executable, str(manager), 'status', '--json'], cwd=manager.parent, capture_output=True, text=True, check=True)
    status = json.loads(result.stdout)
    if not isinstance(status.get('running'), bool) or not isinstance(status.get('experiments'), list) or not isinstance(status.get('processes'), list):
        fail('The training manager returned an invalid status.', 502)
    matches = [item for item in status['experiments'] if isinstance(item, dict) and str(item.get('number')) == args['number']]
    if len(matches) != 1 or matches[0].get('experiment') != args['path']:
        fail('The experiment changed or is no longer listed. Refresh training status before deleting.')
    experiment = matches[0]
    if experiment.get('status') not in ('stopped', 'exited') or experiment.get('pids'):
        fail('Stop this experiment before deleting its directory.')
    raw = pathlib.Path(experiment['experiment'])
    path = raw if raw.is_absolute() else manager.parent / raw
    resolved = path.resolve(strict=True)
    if resolved == manager.parent or manager.parent not in resolved.parents:
        fail('The experiment directory must be inside the training checkout.', 403)
    # Never delete through symlinks, including aliases to other experiments.
    for part in (path, *path.parents):
        if part.is_symlink():
            fail('Experiment directories cannot contain symbolic links in their path.', 403)
        if part == manager.parent:
            break
    if not resolved.is_dir():
        fail('The experiment path is not a directory.', 400)
    for process in status.get('processes', []):
        command = process.get('command', []) if isinstance(process, dict) else []
        if isinstance(command, list):
            for arg in command:
                if not isinstance(arg, str):
                    continue
                value = arg.split('=', 1)[-1] if arg.startswith('-') else arg
                process_path = (manager.parent / value).resolve()
                if process_path == resolved or resolved in process_path.parents:
                    fail('A training process is still using this experiment. Stop it before deleting.')
    shutil.rmtree(resolved)
    return {'deleted': True, 'number': args['number'], 'path': args['path']}

try:
    print(json.dumps(main()))
except FileNotFoundError:
    fail('The experiment directory was not found. Refresh training status.', 404)
except PermissionError:
    fail('Permission denied when deleting the experiment directory.', 403)
except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
    fail('Could not verify or delete the experiment directory. Refresh status and check the Studio agent.', 502)
`;

export async function deleteExperiment(db, name, input) {
  if (typeof input?.requestId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(input.requestId)
    || typeof input.number !== 'string' || !/^\d{1,30}$/.test(input.number)
    || typeof input.path !== 'string' || !input.path || input.path.length > 4096 || /[\x00-\x1f]/.test(input.path)) {
    throw new AgentExecutionError('Choose an experiment and provide a valid request ID.', 400);
  }
  const client = new AgentExecution(name, {}, db, input.requestId);
  const output = await client.request({ argv: ['python3', '-c', DELETE_EXPERIMENT_SCRIPT,
    JSON.stringify({ number: input.number, path: input.path })], cwd: '.' }, 'delete-experiment:' + input.requestId);
  let result;
  try { result = JSON.parse(output.trim().split('\n').at(-1)); }
  catch { throw new AgentExecutionError('The Studio agent did not return a deletion result.', 502); }
  if (result?.error) throw new AgentExecutionError(result.error, result.status);
  if (result?.deleted !== true || result.number !== input.number || result.path !== input.path) {
    throw new AgentExecutionError('The Studio agent did not confirm deletion. Refresh training status before retrying.', 502);
  }
  return result;
}
