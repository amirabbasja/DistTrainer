import { AgentStore, tokenHash } from './agent-store.js';
import { sql } from './database.js';
import { executionCommand, trainingCommand, shellQuote } from './lightning.js';
import { FILE_SCRIPT } from './files.js';

export class AgentExecutionError extends Error {
  constructor(message, status = 409) { super(message); this.status = status; }
}
export class AgentPending extends Error {
  constructor(id) { super('Waiting for the Studio agent'); this.id = id; }
}

// Pass large scripts as small argv chunks, then feed bash over stdin. This also
// supports file saves above Linux's single-argument size limit.
function argumentChunks(command) {
  const chunks = [];
  const points = Array.from(command);
  for (let i = 0; i < points.length; i += 16000) chunks.push(points.slice(i, i + 16000).join(''));
  return chunks;
}
export function scriptArguments(command) {
  return ['python3', '-c', 'import subprocess,sys; sys.exit(subprocess.run(["bash","-l"],input="".join(sys.argv[1:]),text=True).returncode)', ...argumentChunks(command)];
}

export class AgentExecution {
  constructor(name, studio, db, requestId = crypto.randomUUID()) {
    Object.assign(this, { name, studio, db, requestId });
    this.store = new AgentStore(db);
  }
  async requireAgent() {
    const agent = await this.db.get(sql`SELECT * FROM training_agents WHERE studio = ${this.name}`);
    if (!agent?.enabled) throw new AgentExecutionError('Install and register an enabled Studio agent before running commands or opening files. See the agent setup guide.');
    if (!JSON.parse(agent.capabilities).includes('exec')) throw new AgentExecutionError('The Studio agent must advertise exec. Start the bundled agent, or restart your project agent with --allow-exec.');
    return agent;
  }
  async run(command, key = this.requestId) {
    return this.request({ argv: scriptArguments(command), cwd: '.' }, key);
  }
  async file(operation, root, options) {
    const program = 'import sys; data="".join(sys.argv[1:]); sys.argv=["disttrainer-file",data]\n' + FILE_SCRIPT;
    return this.request({ argv: ['python3', '-c', program, ...argumentChunks(JSON.stringify({ ...options, operation, root }))], cwd: '.' }, this.requestId, operation === 'image' ? 'image' : 'rpc');
  }
  async request(args, key, prefix = 'rpc') {
    const agent = await this.requireAgent();
    const requestId = prefix + '-' + await tokenHash(`${this.name}:${key}`);
    const id = `web-training-${requestId}`;
    let item = await this.store.command(id);
    if (item && (item.agent_id !== agent.id || JSON.stringify(JSON.parse(item.command_json).args) !== JSON.stringify(args))) {
      throw new AgentExecutionError('This request ID already belongs to another operation. Reload and try again.');
    }
    if (!item) {
      if ((await this.db.get(sql`SELECT count(*) AS n FROM training_commands WHERE completed_at IS NULL`)).n >= 100) throw new AgentExecutionError('The agent queue is full. Wait for pending work to finish.', 429);
      item = await this.store.enqueueWeb(agent, 'exec', args, requestId, Date.now());
    }
    if (!item.result_json && item.first_delivery === null && item.expires_at <= Math.floor(Date.now() / 1000)) {
      await this.store.expire(Date.now());
      item = await this.store.command(id);
    }
    if (!item.result_json) throw new AgentPending(id);
    const result = JSON.parse(item.result_json);
    if (result.status === 'indeterminate') throw new AgentExecutionError('The agent could not determine whether this operation finished. Check the saved agent result before issuing another request.');
    if (result.status !== 'succeeded' || result.truncated) throw new AgentExecutionError(result.truncated
      ? 'Agent output was truncated; this operation cannot be read safely.'
      : `Agent command failed${result.exit_code === null ? '' : ` (exit ${result.exit_code})`}. Check the saved agent result.`, 502);
    return result.output;
  }
  async launch(script, key, logPath = null) {
    const launcher = `python3 -c ${shellQuote('import json,subprocess,sys; child=subprocess.Popen(["bash","-l"],stdin=subprocess.PIPE,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,start_new_session=True); child.stdin.write(sys.argv[1].encode()); child.stdin.close(); print(json.dumps({"sessionName":"agent-"+str(child.pid)}))')} ${shellQuote(script)}`;
    const output = await this.run(launcher, key);
    let receipt;
    try { receipt = JSON.parse(output.trim().split('\n').at(-1)); } catch { throw new AgentExecutionError('The agent did not return a command receipt.', 502); }
    if (typeof receipt?.sessionName !== 'string') throw new AgentExecutionError('The agent did not return a command receipt.', 502);
    return { ...receipt, ...(logPath ? { logPath } : {}) };
  }
  async execute(command, id) {
    const receipt = await tokenHash(id);
    const directory = `${this.studio.fileRoot ?? '/teamspace/studios/this_studio'}/.disttrainer/${this.studio.studioId}`;
    return this.launch(executionCommand(command, receipt, directory, this.studio.fileRoot ?? '/teamspace/studios/this_studio'), `shell:${id}`, `${directory}/commands/${receipt}.log`);
  }
  async train(options, id) {
    let command = this.studio.commandToRun;
    if (options.forceNewRun) command += ' --forcenewrun';
    if (Object.hasOwn(options, 'config')) command += ' --forceconfig --config ' + shellQuote(JSON.stringify(options.config));
    const directory = `${this.studio.fileRoot ?? '/teamspace/studios/this_studio'}/.disttrainer/${this.studio.studioId}`;
    return this.launch(trainingCommand({ ...this.studio, commandToRun: command }, await tokenHash(id), directory), `train:${id}`);
  }
}
