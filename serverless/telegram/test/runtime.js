import { createContext, SourceTextModule, SyntheticModule } from 'node:vm';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';

// Load the actual deployed modules in a V8 context without Node, Web Crypto,
// global fetch, timers, URLSearchParams, or other undocumented runtime globals.
export async function runtime(settings, options = {}) {
  const sqlite = new DatabaseSync(':memory:');
  const db = {
    async run(query) {
      const statement = sqlite.prepare(query.text);
      if (statement.columns().length) return { rows: statement.all(...query.values) };
      const result = statement.run(...query.values);
      return { rowsAffected: result.changes, lastInsertRowid: result.lastInsertRowid, rows: [] };
    },
    async get(query) { return sqlite.prepare(query.text).get(...query.values) ?? null; },
  };
  const tables = [];
  function column(name, type) {
    return {
      name, type, required: false, primary: false,
      primaryKey() { this.primary = true; return this; },
      notNull() { this.required = true; return this; },
      default(value) { this.defaultValue = value; return this; },
    };
  }
  const databaseSDK = {
    sql(strings, ...values) { return { text: strings.join('?'), values }; },
    table(name, columns) { tables.push({ name, columns }); return columns; },
    text: name => column(name, 'TEXT'), integer: name => column(name, 'INTEGER'),
  };
  const messages = [];
  const api = options.api ?? { async sendMessage(message) { messages.push(message.text); return { message_id: messages.length }; } };
  const fetch = options.fetch ?? (() => { throw new Error('Unexpected provider HTTP call'); });
  const context = createContext({ console });
  const cache = new Map();
  const root = new URL('../tgcloud/', import.meta.url);
  const synthetic = (identifier, exports) => new SyntheticModule(Object.keys(exports), function () {
    for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
  }, { context, identifier });
  cache.set('sdk', synthetic('sdk', { api, db, fetch }));
  cache.set('sdk/db', synthetic('sdk/db', databaseSDK));
  cache.set(new URL('lib/settings.js', root).href, synthetic('settings', { default: settings }));
  async function moduleFor(identifier) {
    if (cache.has(identifier)) return cache.get(identifier);
    const relative = identifier.slice(root.href.length).replace(/\.js$/, '');
    const source = options.sources?.[relative] ?? await readFile(new URL(identifier), 'utf8');
    const module = new SourceTextModule(source, { context, identifier });
    cache.set(identifier, module);
    return module;
  }
  async function load(path) {
    const module = await moduleFor(new URL(path, root).href);
    if (module.status === 'unlinked') await module.link((specifier, parent) => {
      if (specifier === 'sdk' || specifier === 'sdk/db') return moduleFor(specifier);
      if (!specifier.startsWith('.') || !specifier.endsWith('.js')) throw new Error(`Invalid runtime import: ${specifier}`);
      const identifier = new URL(specifier, parent.identifier).href;
      if (!identifier.startsWith(root.href)) throw new Error('Import escapes tgcloud');
      return moduleFor(identifier);
    });
    if (module.status === 'linked') await module.evaluate();
    return module.namespace;
  }
  await load('schema.js');
  for (const { name, columns } of tables) {
    const declarations = Object.values(columns).map(c =>
      `"${c.name}" ${c.type}${c.primary ? ' PRIMARY KEY' : ''}${c.required ? ' NOT NULL' : ''}` +
      (c.defaultValue === undefined ? '' : ` DEFAULT '${String(c.defaultValue).replaceAll("'", "''")}'`));
    sqlite.exec(`CREATE TABLE "${name}" (${declarations.join(', ')})`);
  }
  const handler = (await load('handlers/message.js')).default;
  const engine = await load('lib/engine.js');
  const { loadConfig } = await load('lib/config.js');
  const config = loadConfig(settings);
  const platform = { db, api, fetch, ...options };
  return {
    sqlite, db, messages, load,
    send: (text, id = 1, overrides = {}, now) => engine.handleMessage(
      { text, chat: { id: settings.chatId }, from: { id: settings.allowedUserIds[0] }, ...overrides },
      { update: { update_id: id } }, settings, platform, now),
    handler, tick: now => engine.tick(config, platform, now),
  };
}
