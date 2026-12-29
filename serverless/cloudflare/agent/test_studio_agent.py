import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import time
import unittest
from studio_agent import Agent, Transport, bounded_result, MAX_RESULT


class AgentTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.agent = Agent(self.root, self.root / 'state', None, timeout=1)

    def tearDown(self):
        self.agent.close()
        self.temp.cleanup()

    def command(self, argv, name='test', **args):
        return dict(id=name, action='exec', args=dict(argv=argv, **args), expires_at=time.time() + 300)

    def test_execution_journal_survives_restart_and_prevents_reexecution(self):
        command = self.command([sys.executable, '-c', 'from pathlib import Path; p=Path("count"); p.write_text(p.read_text()+"x" if p.exists() else "x"); print("done")'])
        first = self.agent.execute(command)
        self.assertEqual(first['status'], 'succeeded')
        self.assertEqual(first['output'], 'done\n')
        self.agent.close()
        self.agent = Agent(self.root, self.root / 'state', None)
        self.assertEqual(self.agent.execute(command), first)
        self.assertEqual((self.root / 'count').read_text(), 'x')

    def test_interrupted_command_becomes_indeterminate_without_execution(self):
        command = self.command([sys.executable, '-c', 'open("unexpected","w").close()'])
        self.agent.db.execute('INSERT INTO commands VALUES (?, ?, NULL)', ('test', json.dumps(command, sort_keys=True, ensure_ascii=False)))
        self.agent.db.commit()
        self.assertEqual(self.agent.execute(command)['status'], 'indeterminate')
        self.assertFalse((self.root / 'unexpected').exists())

    def test_expiry_cwd_and_argument_validation(self):
        command = self.command([sys.executable, '-c', 'print("must not run")'])
        command['expires_at'] = time.time() - 1
        self.assertEqual(self.agent.execute(command)['status'], 'failed')
        for index, args in enumerate([{'argv': ['echo', 'x'], 'cwd': '..'}, {'argv': ['echo', '\0']}, {'argv': []}]):
            result = self.agent.execute(dict(id='bad-' + str(index), action='exec', args=args, expires_at=time.time() + 100))
            self.assertEqual(result['status'], 'failed')

    def test_timeout_output_and_single_instance(self):
        result = self.agent.execute(self.command([sys.executable, '-c', 'import time; print("before",flush=True); time.sleep(20)']))
        self.assertTrue(result['timed_out'])
        self.assertEqual(result['status'], 'failed')
        self.assertIn('before', result['output'])
        with self.assertRaises(ValueError):
            Agent(self.root, self.root / 'state', None)

    def test_result_size_transport_and_immutable_ids(self):
        result = bounded_result(dict(status='succeeded', output='\x01' * 1000000, exit_code=0, truncated=False))
        self.assertLessEqual(len(json.dumps(result, ensure_ascii=False).encode()), MAX_RESULT)
        self.assertTrue(result['truncated'])
        for url in ['http://example.com', 'https://example.com/api', 'https://user:pass@example.com']:
            with self.assertRaises(ValueError):
                Transport(url, 'agent', 'token')
        first = self.command([sys.executable, '-c', 'print("one")'])
        self.agent.execute(first)
        with self.assertRaises(ValueError):
            self.agent.execute(self.command([sys.executable, '-c', 'print("two")']))


if __name__ == '__main__':
    unittest.main()
