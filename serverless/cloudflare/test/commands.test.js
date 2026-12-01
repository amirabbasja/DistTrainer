import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCommand } from '../src/commands.js';

const studios = { main: {} };

test('exec preserves shell text, quoting, pipelines, newlines and heredocs', () => {
  const command = `cat <<'EOF'\nit's  two spaces\nEOF\nprintf '%s\\n' "$(pwd)" | cat && echo forever force_config train\n`;
  for (const prefix of ['/exec', '/exec@mybot', 'exec']) {
    assert.deepEqual(parseCommand(`${prefix} main ${command}`, studios), {
      action: 'exec', targets: ['main'], options: { command },
    });
  }
  assert.equal(parseCommand(`/exec main \n  ${command}`, studios).options.command, `\n  ${command}`);
});

test('exec requires one known Studio and a nonempty shell command', () => {
  for (const text of ['/exec', '/exec main', '/exec main \n\t']) {
    assert.throws(() => parseCommand(text, studios), /Usage: \/exec STUDIO COMMAND/);
  }
  for (const text of ['/exec missing ls', '/exec all ls', '/exec __proto__ ls']) {
    assert.throws(() => parseCommand(text, studios), /Unknown or missing studio/);
  }
  assert.throws(() => parseCommand('/exec main echo \0', studios), /null characters/);
});
