import { strict as assert } from 'node:assert'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { buildIndex } from '../src/index-policy.ts'
import { isKnowledge } from '../src/knowledge.ts'
import { isPersonalSlot, semanticSlot } from '../src/personal.ts'
import { Retrieval } from '../src/retrieval.ts'
import { MemoryStore, type DraftItem, type Source } from '../src/store.ts'

const session = 'session'
const domain = 'profile'
function fixture(t: TestContext) {
  const path = mkdtempSync(join(tmpdir(), 'semantic-memory-test-'))
  const store = new MemoryStore(path)
  t.after(() => { store.close(); rmSync(path, { recursive: true, force: true }) })
  return store
}
const eventTime = Date.now() + 1000
function event(seq: number): Source {
  return { storeId: 'events', sessionId: session, turnId: 'turn-' + seq, seq, time: eventTime + seq }
}
function birth(seq: number, value: string): DraftItem {
  const user_quote = '我出生于' + value
  return {
    slot: semanticSlot('global', 'Birth date'), semanticTopic: 'Birth date', kind: 'fact', sensitive: true,
    action: '出生日期为' + value, keywords: ['生日', '年龄', '几岁'], user_quote, when: '', exceptions: '',
    paths: [], conflicts_with_repo_guidance: false, evidence: { seq, start: 0, end: user_quote.length },
  }
}

test('independent subjects share a topic without changing each other; an observed source cannot resurrect a revoked revision', t => {
  const store = fixture(t)
  const first = birth(1, '1999年1月2日')
  const second = { ...birth(2, '2000年1月2日'), subject: '搭档', slot: semanticSlot('global', 'Birth date', '搭档') }
  const [own] = store.saveAutomatic(domain, session, event(1), [first]).entries
  const [other] = store.saveAutomatic(domain, session, event(2), [second]).entries
  assert.notEqual(own.id, other.id)
  assert.equal(store.list(domain).length, 2)
  store.revoke(domain, own.id, own.rev)
  assert.equal(store.saveAutomatic(domain, session, event(1), [first]).state, 'stale')
  assert.deepEqual(store.list(domain).map(r => r.id), [other.id])
})

test('identity normalizes width, whitespace and case without collisions across scopes or subjects', () => {
  const base = semanticSlot('global', 'A:B', 'Ｃ D')
  assert.equal(base, semanticSlot('global', 'a:b', '  c   d '))
  assert.notEqual(base, semanticSlot('project', 'A:B', 'Ｃ D'))
  assert.notEqual(base, semanticSlot('global', 'A:B', 'Ｃ'))
  assert.notEqual(semanticSlot('global', 'a:b', 'c'), semanticSlot('global', 'b', 'c:a'))
  assert.notEqual(semanticSlot('global', 'a'), semanticSlot('global', 'a', 'null'))
  assert.equal(semanticSlot('global', 'bad\0value'), undefined)
})

test('separate conditions and path scopes have stable identities independent of path order', () => {
  const at = (when: string, paths: string[]) => semanticSlot('project', '集成测试入口', '客户端', { when, paths })
  const merge = at('合并前', ['src', 'test'])
  assert.equal(merge, at('合并前', ['test', 'src']))
  assert.notEqual(merge, at('发布前', ['src', 'test']))
  assert.notEqual(merge, at('合并前', ['docs']))
  assert.equal(at('', []), semanticSlot('project', '集成测试入口', '客户端'))
})

test('open facts are reachable by relevant questions without publishing the subject or its value at startup', async t => {
  const store = fixture(t)
  const ref = store.saveAutomatic(domain, session, event(1), [birth(1, '1999年1月2日')]).entries[0]
  const rule = store.read(domain, ref.id)!
  assert.equal(isPersonalSlot(rule.slot), true)
  assert.equal(isKnowledge(rule), false)
  const index = buildIndex([rule], [])
  assert.doesNotMatch(index.text, /生日|年龄|1999|Birth date/i)
  assert.match(index.text, /project_memory_search/)
  assert.equal(index.included.length, 0)
  const retrieval = new Retrieval(store, { close() {}, async encode() { throw Error('not available') } })
  assert.deepEqual((await retrieval.search([{ domain, rule }], '我今年几岁', 'keyword')).map(x => x.id), [ref.id])
  assert.deepEqual(await retrieval.search([{ domain, rule }], '修复构建错误', 'keyword'), [])
})

test('an atomic scope correction preserves the original evidence, withdraws the profile head and binds retries to the new revision', t => {
  const store = fixture(t)
  const profile = 'profile:personal', project = 'project-A'
  const source = { ...event(5), origin: 'user' as const }
  const option = { userSeq: 1, callSeq: 3, resultSeq: 5, questionId: 'style', question: 'Which format?', label: 'One paragraph' }
  const item: DraftItem = {
    slot: semanticSlot('global', 'Release notes', 'self'), subject: 'self', semanticTopic: 'Release notes',
    action: 'Always use this format: One paragraph', when: 'for releases', exceptions: 'except hotfixes', paths: [],
    usage: 'proactive', kind: 'preference', user_quote: 'Always use this format', conflicts_with_repo_guidance: false,
    evidence: { seq: 5, start: 2, end: 24 }, source: { ...source, formSelection: option },
  }
  const earlier = 'Keep release notes concise'
  const [before] = store.saveAutomatic(profile, session, { ...event(2), origin: 'user' }, [{
    ...item, action: earlier, user_quote: earlier, source: undefined, evidence: { seq: 2, start: 0, end: earlier.length },
  }]).entries
  const [old] = store.saveAutomatic(profile, session, source, [item]).entries
  assert.deepEqual(old, { id: before.id, rev: before.rev + 1 })
  const snapshot = store.maintenance.backup(profile)
  store.recordDelivery(profile, session, [old])
  const clarification = 'Only in this project.'
  const correction = { ...event(9), origin: 'user' as const }
  const span = { seq: 9, start: 1, end: 1 + clarification.length }
  const epochs = new Map([[project, store.epoch(project)], [profile, store.epoch(profile)]])
  const generation = store.enabledGeneration()!
  const move = () => store.narrowToProject(project, old, correction, clarification, span, generation, epochs, () =>
    ({ hard: {}, guidance: { files: [], origin: '.', status: 'clear' } }))
  assert.equal(store.soleTurnAgreement([project, profile], source, old), true)
  const db = new DatabaseSync(join(store.directory, 'memory.sqlite'))
  const originalImage = join(store.directory, 'before-scope.sqlite')
  try {
    db.prepare('VACUUM INTO ?').run(originalImage)
    // Reject the last mutation after the destination and source fences have been staged.
    db.exec(`CREATE TRIGGER interrupt_narrow BEFORE UPDATE OF state ON revisions WHEN OLD.domain='profile:personal' AND NEW.state='revoked'
      BEGIN SELECT raise(ABORT,'interrupted correction'); END`)
    assert.throws(move, /interrupted correction/)
    assert.ok(store.read(profile, old.id, old.rev))
    assert.equal(store.list(project).length, 0)
    assert.equal(store.narrowedProjectRef(project, old, correction, clarification), undefined)
    db.exec('DROP TRIGGER interrupt_narrow')
  } finally { db.close() }
  const { entries: [ref], status } = move()
  assert.equal(status, 'saved')
  const saved = store.read(project, ref.id)!
  assert.deepEqual([saved.action, saved.kind, saved.when, saved.exceptions, saved.usage, saved.subject],
    [item.action, item.kind, item.when, item.exceptions, item.usage, item.subject])
  assert.deepEqual(saved.evidence, item.evidence)
  assert.equal(saved.source.turnId, source.turnId)
  assert.deepEqual(saved.source.formSelection, option)
  assert.deepEqual(saved.source.scopeClarification, { ...span, turnId: correction.turnId, previous: old })
  assert.equal(store.read(profile, old.id), undefined)
  assert.deepEqual(store.withdrawn(profile, session), [old.id])
  assert.equal(store.maintenance.restore(profile, snapshot.id, session).restored, 0)
  assert.equal(store.saveAutomatic(profile, session, source, [item]).state, 'stale')
  assert.deepEqual(move(), { status: 'duplicate', entries: [ref] })
  assert.equal(store.narrowedProjectRef(project, old, correction, clarification + '!'), undefined)
  assert.equal(store.narrowedProjectRef('project-B', old, correction, clarification), undefined)
  const latest = store.setUsage(project, session, ref, 'on_demand')
  assert.equal(store.narrowedProjectRef(project, old, correction, clarification), undefined)
  const backup = store.maintenance.backup(project)
  const recoveryProfile = mkdtempSync(join(tmpdir(), 'scope-recovery-'))
  const archive = join('memory-bond', 'backups', 'projects.sqlite')
  mkdirSync(join(recoveryProfile, 'memory-bond', 'backups'), { recursive: true })
  copyFileSync(join(store.directory, 'backups', 'projects.sqlite'), join(recoveryProfile, archive))
  copyFileSync(originalImage, join(recoveryProfile, 'memory-bond', 'memory.sqlite'))
  const recovered = new MemoryStore(recoveryProfile)
  t.after(() => { recovered.close(); rmSync(recoveryProfile, { recursive: true, force: true }) })
  assert.equal(recovered.maintenance.restore(project, backup.id, session).restored, 1)
  for (const memory of [store, recovered]) {
    const restored = memory.read(project, latest.id, latest.rev)!
    assert.deepEqual(restored.source.formSelection, option)
    assert.deepEqual(restored.source.scopeClarification, saved.source.scopeClarification)
    memory.clearQuote(project, latest.id, latest.rev, session)
    assert.deepEqual(memory.read(project, latest.id)?.source, {})
    const primary = new DatabaseSync(join(memory.directory, 'memory.sqlite'), { readOnly: true })
    const snapshots = new DatabaseSync(join(memory.directory, 'backups', 'projects.sqlite'), { readOnly: true })
    try {
      // Opening the older primary image must replay the exact transfer, without purging the earlier revision.
      const version = primary.prepare(`SELECT r.action,r.payload,e.quote,e.source FROM revisions r JOIN evidence e
        USING(domain,id,rev) WHERE r.domain=? AND r.id=? AND r.rev=?`)
      assert.deepEqual({ ...version.get(profile, old.id, old.rev) }, {action:'', payload:'{}', quote:'', source:'{}'})
      assert.equal(version.get(profile, before.id, before.rev)?.quote, earlier)
      assert.equal(primary.prepare(`SELECT 1 FROM proposals WHERE domain=? AND
        (json_type(source,'$.formSelection') IS NOT NULL OR json_type(source,'$.scopeClarification') IS NOT NULL)`).get(project), undefined)
      assert.equal(snapshots.prepare(`SELECT 1 FROM entries WHERE domain=? AND
        (json_type(rule,'$.source.formSelection') IS NOT NULL OR json_type(rule,'$.source.scopeClarification') IS NOT NULL)`).get(project), undefined)
    } finally { primary.close(); snapshots.close() }
  }
})

test('scope correction preserves the profile when either epoch, the project destination or permissions conflict', t => {
  const store = fixture(t)
  const profile = 'profile:personal', project = 'project-A'
  const source = { ...event(1), origin: 'user' as const }
  const first: DraftItem = { action: 'Use paragraphs', when: '', exceptions: '', paths: [], user_quote: 'Use paragraphs',
    conflicts_with_repo_guidance: false, kind: 'rule', usage: 'proactive', semanticTopic: 'Release notes',
    slot: semanticSlot('global', 'Release notes'), evidence: { seq: 1, start: 0, end: 14 } }
  const second: DraftItem = { ...first, action: 'List fixes', semanticTopic: 'Bullets', slot: semanticSlot('global', 'Bullets') }
  const [old] = store.saveAutomatic(profile, session, source, [first, second]).entries
  assert.equal(store.soleTurnAgreement([project, profile], source, old), false)
  const epochs = new Map([[project, store.epoch(project)], [profile, store.epoch(profile)]])
  const move = () => store.narrowToProject(project, old, { ...event(3), origin: 'user' },
    'Only here', { seq: 3, start: 0, end: 9 }, 0, epochs, () => ({ hard: {}, guidance: {} }))
  store.pin(profile, old.id, old.rev, true)
  assert.throws(move, { code: 'conflict' })
  epochs.set(profile, store.epoch(profile))
  assert.throws(move, { code: 'protected_revision' })
  store.pin(profile, old.id, old.rev, false)
  epochs.set(profile, store.epoch(profile))
  const local = { ...first, slot: semanticSlot('project', first.semanticTopic!) }
  store.saveAutomatic(project, session, source, [local])
  assert.throws(move, { code: 'conflict' })
  epochs.set(project, store.epoch(project))
  assert.throws(move, { code: 'conflict' })
  store.setMemoryEnabled(false)
  assert.throws(move, { code: 'memory_disabled' })
  assert.deepEqual(store.read(profile, old.id)?.action, first.action)
  assert.equal(store.list(project).length, 1)
})
