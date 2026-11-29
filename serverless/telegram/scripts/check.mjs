import { readdir, readFile, access } from 'node:fs/promises';
import { SourceTextModule } from 'node:vm';

const root = new URL('../tgcloud/', import.meta.url);
async function files(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const result = [];
  for (const entry of entries) {
    const url = new URL(entry.name + (entry.isDirectory() ? '/' : ''), directory);
    if (entry.isDirectory()) result.push(...await files(url));
    else if (entry.name.endsWith('.js')) result.push(url);
  }
  return result;
}

try {
  let count = 0;
  for (const file of await files(root)) {
    const relative = file.href.slice(root.href.length);
    if (!/^(schema\.js|lib\/.+\.js|handlers\/[^/]+\.js|endpoints\/[^/]+\.js)$/.test(relative)) {
      throw new Error('Unsupported Telegram module layout');
    }
    const module = new SourceTextModule(await readFile(file, 'utf8'));
    for (const specifier of module.dependencySpecifiers) {
      if (['sdk', 'sdk/db', 'sdk/api', 'sdk/fetch'].includes(specifier)) continue;
      if (!specifier.startsWith('.') || !specifier.endsWith('.js')) throw new Error('Unsupported runtime import');
      const target = new URL(specifier, file);
      if (!target.href.startsWith(root.href)) throw new Error('Runtime import escapes tgcloud');
      await access(target);
    }
    count++;
  }
  console.log(`Checked syntax and Telegram module boundaries for ${count} modules.`);
} catch {
  // Never include parser errors: a generated settings module contains secrets.
  console.error('Module check failed. Run npm run configure first, then check JavaScript syntax and imports inside tgcloud/.');
  process.exitCode = 1;
}
