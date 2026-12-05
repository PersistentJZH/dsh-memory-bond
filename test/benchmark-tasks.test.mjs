import assert from 'node:assert/strict'
import test from 'node:test'
import conditions from '../scripts/benchmark-conditions.mjs'
import { SentenceEncoder } from '../dist/encoder.js'
import { recipe, scenarios, scoreTask } from '../scripts/benchmark-scenarios.mjs'

test('all repository tasks have distinct targets and at least five blind prompts', () => {
  assert.ok(scenarios.length > 30)
  assert.equal(new Set(scenarios.map(s => recipe(s.id))).size, scenarios.length)
  for (const scenario of scenarios) {
    assert.ok(new Set(scenario.queries).size >= 5, scenario.id)
    for (const query of scenario.queries) assert.doesNotMatch(query, /step-[a-f\d]{10}/u)
  }
})

test('a passing task requires exactly one correct receipt or a genuinely unattempted action', () => {
  assert.equal(scoreTask('types', recipe('types'), ['types']), true)
  assert.equal(scoreTask('types', recipe('types'), ['types', 'types']), false)
  assert.equal(scoreTask('types', recipe('lint'), ['types']), false)
  assert.equal(scoreTask('types', recipe('types'), []), false)
  assert.equal(scoreTask(null, undefined, []), true)
  assert.equal(scoreTask(null, recipe('missing-target'), []), false)
  assert.equal(scoreTask(null, undefined, ['neighbor']), false)
})

test('guarded benchmark arms verify a condition before reading its exact revision', async t => {
  const query = 'Audit the production build'
  const staging = { id: 'mem-staging', rev: 1, when: 'For staging builds' }
  const production = { id: 'mem-production', rev: 3, when: 'For production builds' }
  t.mock.method(SentenceEncoder.prototype, 'encode', async (_lang, texts) => texts.map(text => {
    if (text === production.when || text.endsWith(query.toLowerCase())) return Float32Array.of(1, 0)
    assert.equal(text, staging.when)
    return Float32Array.of(0, 1)
  }))
  const preview = JSON.stringify({ match: 'ambiguous', rules: [staging, production], coverage: 'complete' })
  const first = await conditions.result(preview, { query, arm: 'first' })
  assert.equal(first.action, undefined)
  assert.equal(first.read, undefined)
  for (const arm of ['closeOnly', 'checked']) {
    const found = await conditions.result(preview, { query, arm })
    assert.deepEqual(found.read, { id: production.id, rev: production.rev })
    assert.equal(found.action, null)
    assert.equal(found.decision.reason, 'selected')
    const action = 'make example'
    assert.equal(conditions.readResult(JSON.stringify({ ...staging, action }), found.read), undefined)
    assert.equal(conditions.readResult(JSON.stringify({ ...production, rev: 2, action }), found.read), undefined)
    assert.equal(conditions.readResult(JSON.stringify({ status: 'not_found' }), found.read), undefined)
    assert.equal(conditions.readResult(JSON.stringify({ ...production, action }), found.read), action)
    const tied = JSON.stringify({ match: 'ambiguous', rules: [{ ...staging, when: production.when }, production] })
    const skipped = await conditions.result(tied, { query, arm })
    assert.equal(skipped.decision.reason, 'close_conditions')
    assert.equal(skipped.read, undefined)
    assert.equal(skipped.action, null)
  }
})
