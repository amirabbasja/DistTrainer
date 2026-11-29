// The same parameterized SQL interface used by the workflow, backed by D1.
export function sql(strings, ...values) { return { text: strings.join('?'), values }; }

export class Database {
  constructor(binding) { this.binding = binding; }
  statement(query) { return this.binding.prepare(query.text).bind(...query.values); }
  async run(query) { return this.statement(query).run(); }
  async get(query) { return this.statement(query).first(); }
}
