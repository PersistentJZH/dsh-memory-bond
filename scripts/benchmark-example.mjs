// Minimal standalone DSH plugin and adapter for exercising the external contract.
const recordsByCwd = new Map()
const words = text => new Set(text.toLowerCase().match(/[\p{Script=Han}]|[a-z0-9]+/gu) ?? [])

export default {
  name: 'example-keyword-plugin',
  modes: ['keyword'],
  async mount({ ctx }) {
    ctx.tools.register({
      name: 'example_recall',
      description: 'Look up a convention in this project.',
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
      output: {
        schema: { type: 'string' },
        render: (_input, text) => [{ type: 'text', text }],
      },
      execute({ query }, { agent }) {
        const records = recordsByCwd.get(ctx.workingDirectory.get(agent.session)) ?? []
        const queryWords = [...words(query)]
        let action = '', best = 0
        for (const record of records) {
          const score = queryWords.filter(w => record.words.has(w)).length
          if (score > best) {
            best = score
            action = record.action
          }
        }
        return action
      },
    })
  },
  async seed({ cwd }, records) {
    recordsByCwd.set(cwd, records.filter(r => !r.withdrawn).map(r => ({ words: words(r.when), action: r.action })))
  },
  search(query) { return { name: 'example_recall', args: { query } } },
  result(text) { return { action: text || null } },
}
