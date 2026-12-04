import assert from 'node:assert/strict'
import test from 'node:test'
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
