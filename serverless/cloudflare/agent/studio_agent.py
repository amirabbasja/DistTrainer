#!/usr/bin/env python3
"""DistTrainer command agent. Python 3.9+, standard library only; protocol v1."""
import argparse
import fcntl
import json
import logging
import os
from pathlib import Path
import re
import signal
import socket
import sqlite3
import subprocess
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

LOG = logging.getLogger('disttrainer-agent')
IDENTIFIER = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,127}\Z')
MAX_RESULT = 4 * 1024 * 1024


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class Transport:
    def __init__(self, url, agent_id, token, allow_http=False):
        parsed = urllib.parse.urlsplit(url)
        if (parsed.scheme != 'https' and not (allow_http and parsed.scheme == 'http' and parsed.hostname in ('localhost', '127.0.0.1'))) or not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment or parsed.path not in ('', '/'):
            raise ValueError('Use a root HTTPS server URL, without credentials or query parameters')
        if not IDENTIFIER.fullmatch(agent_id):
            raise ValueError('Invalid agent ID')
        if not isinstance(token, str) or not re.fullmatch(r'[\x21-\x7e]{1,512}', token):
            raise ValueError('Invalid agent token')
        self.base = url.rstrip('/') + '/api/agents/' + agent_id
        self.token = token
        self.opener = urllib.request.build_opener(NoRedirect)

    def post(self, path, body):
        request = urllib.request.Request(self.base + path, data=json.dumps(body, ensure_ascii=False).encode(), method='POST', headers={
            'Authorization': 'Bearer ' + self.token, 'Content-Type': 'application/json', 'User-Agent': 'DistTrainer-Studio-Agent/1.0'})
        with self.opener.open(request, timeout=30) as response:
            if response.status != 200 or 'application/json' not in response.headers.get('Content-Type', ''):
                raise ValueError('Expected a JSON response from the Worker')
            raw = response.read(4 * 1024 * 1024 + 1)
            if len(raw) > 4 * 1024 * 1024:
                raise ValueError('Server response too large')
            return json.loads(raw)


def bounded_result(result):
    if len(json.dumps(result, ensure_ascii=False).encode()) > MAX_RESULT:
        result['truncated'] = True
        output = result['output']
        low, high = 0, len(output)
        while low < high:
            middle = (low + high + 1) // 2
            result['output'] = output[:middle]
            if len(json.dumps(result, ensure_ascii=False).encode()) <= MAX_RESULT:
                low = middle
            else:
                high = middle - 1
        result['output'] = output[:low]
    return result


class Agent:
    def __init__(self, project, state_dir, transport, timeout=120):
        self.project = Path(project).resolve(strict=True)
        if not self.project.is_dir():
            raise ValueError('Project directory must be a directory')
        self.state_dir = Path(state_dir)
        self.state_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.lock = (self.state_dir / 'agent.lock').open('a')
        try:
            fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            self.lock.close()
            raise ValueError('Another agent is already using this ID and journal')
        self.db = sqlite3.connect(self.state_dir / 'journal.sqlite3')
        self.db.execute('PRAGMA journal_mode=WAL')
        self.db.execute('PRAGMA synchronous=FULL')
        self.db.execute('CREATE TABLE IF NOT EXISTS commands (id TEXT PRIMARY KEY, command TEXT NOT NULL, result TEXT)')
        self.db.commit()
        self.transport = transport
        self.timeout = timeout

    def close(self):
        self.db.close()
        self.lock.close()

    def result(self, status, output, code=None, **extra):
        return dict(status=status, output=output, exit_code=code, truncated=False, **extra)

    def execute(self, command):
        if not isinstance(command, dict) or not isinstance(command.get('id'), str) or not IDENTIFIER.fullmatch(command['id']):
            raise ValueError('Invalid command envelope')
        command_id = command['id']
        envelope = json.dumps(command, sort_keys=True, ensure_ascii=False)
        saved = self.db.execute('SELECT command, result FROM commands WHERE id=?', (command_id,)).fetchone()
        if saved:
            if saved[0] != envelope:
                raise ValueError('Command ID was reused with different contents')
            if saved[1]:
                return json.loads(saved[1])
            result = self.result('indeterminate', 'The agent restarted after this command was recorded. It may already have executed; it was not repeated.')
        else:
            # Commit intent before starting a subprocess. A restart cannot guess
            # that an interrupted command is safe to repeat.
            self.db.execute('INSERT INTO commands (id, command) VALUES (?, ?)', (command_id, envelope))
            self.db.commit()
            if not isinstance(command.get('expires_at'), (int, float)) or command['expires_at'] <= time.time():
                result = self.result('failed', 'Expired before execution; no program was started.')
            elif command.get('action') != 'exec':
                result = self.result('failed', 'This command agent supports exec. Use a project-specific training agent for other actions.')
            else:
                result = self.run(command.get('args', {}))
        result = bounded_result(result)
        self.db.execute('UPDATE commands SET result=? WHERE id=?', (json.dumps(result, ensure_ascii=False), command_id))
        self.db.commit()
        return result

    def run(self, args):
        if not isinstance(args, dict):
            return self.result('failed', 'Invalid exec arguments.')
        argv = args.get('argv')
        if not isinstance(argv, list) or not argv or not argv[0] or any(not isinstance(value, str) or '\0' in value for value in argv):
            return self.result('failed', 'exec needs a nonempty argument array without null bytes.')
        try:
            cwd_value = args.get('cwd', '.')
            if not isinstance(cwd_value, str):
                raise ValueError('Invalid working directory')
            cwd = (self.project / cwd_value).resolve(strict=True)
            if cwd != self.project and self.project not in cwd.parents:
                raise ValueError('Working directory must be inside the project')
            if not cwd.is_dir():
                raise ValueError('Working directory is not a directory')
        except (OSError, ValueError):
            return self.result('failed', 'Working directory must exist inside the project.')
        started = time.time()
        environment = dict(os.environ)
        environment.pop('DISTTRAINER_AGENT_TOKEN', None)
        with tempfile.TemporaryFile() as output:
            try:
                process = subprocess.Popen(argv, cwd=cwd, env=environment, stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.STDOUT, start_new_session=True)
            except OSError:
                return self.result('failed', 'Could not start the requested program.')
            timed_out = False
            try:
                code = process.wait(timeout=self.timeout)
            except subprocess.TimeoutExpired:
                timed_out = True
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                code = process.wait()
            output.seek(0)
            data = output.read(2 * 1024 * 1024 + 1)
        return bounded_result(dict(status='succeeded' if code == 0 and not timed_out else 'failed', exit_code=code,
            output=data[:2 * 1024 * 1024].decode('utf-8', errors='replace'), truncated=len(data) > 2 * 1024 * 1024,
            timed_out=timed_out, started_at=started, finished_at=time.time()))

    def once(self):
        # Retry saved results before requesting later work. A lost HTTP response
        # does not launch the program again.
        response = self.transport.post('/poll', dict(protocol_version=1, hostname=socket.gethostname(), project_dir=str(self.project), capabilities=['exec']))
        command = response.get('command')
        if command is not None:
            result = self.execute(command)
            accepted = self.transport.post('/commands/' + command['id'] + '/result', result)
            if accepted.get('accepted') is not True:
                raise ValueError('Result was not acknowledged')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', required=True, help='Private JSON configuration path')
    parser.add_argument('--poll-interval', type=float, default=5)
    parser.add_argument('--timeout', type=float, default=120)
    options = parser.parse_args()
    if not 1 <= options.poll_interval <= 300 or not 1 <= options.timeout <= 600:
        parser.error('Use a poll interval from 1–300 seconds and timeout from 1–600 seconds')
    config = json.loads(Path(options.config).read_text())
    agent_id = config['agent_id']
    transport = Transport(config['server_url'], agent_id, config['token'])
    project = Path(config.get('project_dir', '/teamspace/studios/this_studio'))
    state_dir = config.get('state_dir', str(project / '.disttrainer-agent' / agent_id))
    agent = Agent(project, state_dir, transport, options.timeout)
    logging.basicConfig(level=logging.INFO, format='%(asctime)s %(message)s')
    delay = options.poll_interval
    try:
        while True:
            try:
                agent.once()
                delay = options.poll_interval
            except urllib.error.HTTPError as error:
                LOG.warning('Server returned HTTP %s; retrying without repeating saved commands', error.code)
                delay = min(max(delay * 2, 5), 60)
            except (urllib.error.URLError, TimeoutError, OSError, ValueError):
                LOG.warning('Agent connection or protocol error; retrying without repeating saved commands')
                delay = min(max(delay * 2, 5), 60)
            time.sleep(delay)
    except KeyboardInterrupt:
        pass
    finally:
        agent.close()


if __name__ == '__main__':
    main()
