// DSH Memory Bond adapter for the common host task benchmark.
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'

export default {
  name: 'dsh-memory-bond',
  async mount({ ctx }) {
    const plugin = await import('../dist/index.js')
    await ctx.plugin({ name: plugin.name, inject: plugin.inject, apply: plugin.apply },
      { turnReviewBudget: 0, historyBudget: 0 })
    assert.ok(ctx.get('projectMemoryReady'), 'Build the plugin before benchmarking')
  },
  async seed({ command }, records) {
    const invoke = async line => JSON.parse(await command(line))
    for (const record of records) {
      let result = await invoke('/project-memory remember ' + JSON.stringify({
        when: record.when, action: record.previous ?? record.action,
      }))
      assert.equal(result.status, 'saved')
      let ref = result.entries[0]
      if (record.previous) {
        result = await invoke('/project-memory revise ' + ref.id + '@' + ref.rev + ' ' + record.action)
        assert.equal(result.state, 'pending')
        const approved = await invoke('/project-memory confirm ' + [result.id, result.revision, result.digest, 'all'].join(' '))
        assert.equal(approved.entries[0].id, ref.id)
        assert.ok(approved.entries[0].rev > ref.rev)
        ref = approved.entries[0]
      }
      if (!record.proactive) {
        const changed = await invoke('/project-memory usage ' + ref.id + '@' + ref.rev + ' on_demand')
        ref = changed.entries[0]
      }
      if (record.withdrawn) await invoke('/project-memory forget ' + ref.id + '@' + ref.rev)
    }
  },
  async ready({ profile }) {
    const db = new DatabaseSync(join(profile, 'memory-bond', 'memory.sqlite'), { readOnly: true })
    try {
      const until = Date.now() + 120_000
      const pending = () => db.prepare('SELECT count(*) AS n FROM memory_vector_jobs').get().n
      while (pending() && Date.now() < until) await wait(100)
      assert.equal(pending(), 0, 'Both optional model packages are required for the hybrid arm')
      const models = db.prepare('SELECT model,dimensions,COUNT(*) AS vectors FROM memory_vectors GROUP BY model,dimensions ORDER BY model').all()
      assert.ok(models.some(m => m.dimensions === 384) && models.some(m => m.dimensions === 512), 'Expected both real BGE encoders')
      return models
    } finally { db.close() }
  },
  inspect({ events, mode, lookup, repo }) {
    if (!lookup) return
    const timing = events.findLast(event => event.type === 'plugin:project-memory/search-timing')?.data
    assert.ok(timing, 'Expected the host search timing receipt')
    if (mode === 'keyword') assert.equal(timing.encoderMs, 0, 'The keyword arm must not encode the query')
    if (mode === 'hybrid' && repo === 'main') {
      assert.equal(timing.coverage, 'complete', 'Expected a fully indexed bilingual corpus')
      assert.ok(timing.encoderMs > 0, 'The hybrid lookup must encode the query')
    }
    return { queryEncoded: timing.encoderMs > 0 }
  },
  contextualAction(messages) {
    const snapshot = messages.findLast(m => m.source?.kind === 'runtime-context')
    const index = snapshot?.source?.sections?.find(s => s.name === 'project-memory:index')?.text
    return index?.match(/ → (make step-[a-f\d]+) \[mem-/u)?.[1]
  },
  search(query, mode) { return { name: 'project_memory_search', args: { query, mode, scope: 'project' } } },
  result(text) {
    const data = JSON.parse(text)
    assert.ok(Array.isArray(data.rules), 'search returned an error: ' + text)
    return { action: data.rules[0]?.action, coverage: data.coverage }
  },
}
