import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { semanticSlot } from '../src/personal.ts'
import { encoderId } from '../src/encoder.ts'
import { MemoryStore, type DraftItem } from '../src/store.ts'

function fixture(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'dsh-consolidation-'))
  const store = new MemoryStore(folder)
  const peer = new MemoryStore(folder)
  t.after(() => { peer.close(); store.close(); rmSync(folder, { recursive: true, force: true }) })
  let seq = 0
  function save(domain: string, sessionId: string, topic: string, extra: Partial<DraftItem> = {}) {
    ++seq
    const subject = extra.subject ?? '构建服务'
    const item: DraftItem = {
      action: '运行支付集成测试', semanticTopic: topic, subject, slot: semanticSlot('project', topic, subject),
      usage: 'proactive', kind: 'rule', keywords: ['付款检查'], paths: [], when: '', exceptions: '',
      user_quote: '原会话引文仅供核验 ' + seq, conflicts_with_repo_guidance: false,
      evidence: { seq, start: 0, end: 6 }, ...extra,
    }
    const source = { sessionId, seq, storeId: 'host', time: Date.now() + seq, turnId: String(seq), origin: 'user' as const }
    return store.saveAutomatic(domain, sessionId, source, [item]).entries[0]
  }
  return { store, peer, state: store.consolidation, save, folder, path: join(folder, 'memory-bond', 'memory.sqlite') }
}
const hour = 3_600_000
const day = 24 * hour

test('incrementally pairs existing and new cross-session revisions while keeping protected sources out', t => {
  const { store, state, save } = fixture(t)
  const first = save('repo', 'one', '发布校验')
  save('repo', 'one', '构建校验')
  assert.equal(state.next('repo'), undefined)
  assert.equal(state.status().lastScanAt, null)
  state.configure({enabled:true})
  assert.equal(state.next('repo'), undefined)
  assert.equal(typeof state.status().lastScanAt, 'number')
  save('foreign', 'other', '发布入口')
  save('repo', 'two', '保密检查', {sensitive:true, usage:'on_demand'})
  const alternateSubject = save('repo', 'two', '其他主体', {subject:'构建团队'})
  const pin = save('repo', 'two', '固定检查')
  store.pin('repo', pin.id, pin.rev, true)
  const clean = save('repo', 'two', '已清除引文')
  store.clearQuote('repo', clean.id, clean.rev, 'two')
  save('repo', 'two', '不同分支', {hard: {branch: 'release'}})
  assert.equal(state.next('repo', ref => ref.id !== alternateSubject.id), undefined)
  const differentlyNamed = state.next('repo')!
  assert.equal(differentlyNamed.right.subject, '构建团队')
  const second = save('repo', 'two', '支付回归')
  const pair = state.next('repo', ref => ref.id === first.id || ref.id === second.id)!
  assert.deepEqual([pair.left.id, pair.right.id], [first.id, second.id])
  assert.doesNotMatch(JSON.stringify(pair), /原会话引文|sessionId|storeId|user_quote|keywords|evidence/)
  assert.equal(state.next('repo', () => false), undefined)
  assert.deepEqual(state.suggestions('foreign'), [])
  assert.equal(state.next('profile:personal'), undefined)
})

test('late document vectors propose differently worded claims without a shared keyword or subject label', t => {
  const { store, state, save } = fixture(t)
  state.configure({enabled:true})
  const one = save('repo', 'one', 'Palette', {subject: 'artist', action:'favor scarlet', keywords:[]})
  const two = save('repo', 'two', 'Hue', {subject:'illustrator', action:'prefer crimson', keywords:[], usage:'on_demand'})
  const other = save('repo', 'three', 'Temperature', {subject:'station', action:'warm weather', keywords:[]})
  assert.equal(state.next('repo'), undefined)
  const model = encoderId('en') + '/passage-0'
  store.cacheVector('repo', other.id, other.rev, model, 'c', new Float32Array([0, 1]))
  store.cacheVector('repo', one.id, one.rev, model, 'a', new Float32Array([1, 0]))
  store.cacheVector('repo', two.id, two.rev, model, 'b', new Float32Array([0.98, 0.2]))
  const pair = state.next('repo')!
  assert.deepEqual([pair.left.id, pair.right.id], [one.id, two.id])
  assert.equal(state.next('repo', ref => ref.id !== one.id), undefined)
  assert.deepEqual(state.suggestions('repo'), [])
})

test('connections share the hourly limit per project, and an expired worker cannot overwrite a retry', t => {
  const { state, peer, save } = fixture(t)
  let now = Date.UTC(2026, 11, 3, 21)
  t.mock.method(Date, 'now', () => now)
  for (const domain of ['one','two','three']) {
    save(domain, 'one', '发布校验')
    save(domain, 'two', '支付回归')
  }
  state.configure({ enabled: true })
  const a = state.next('one')!, b = peer.consolidation.next('two')!, c = state.next('three')!
  const lease = state.reserve('one', a)!
  assert.ok(lease)
  assert.equal(peer.consolidation.reserve('one', a), undefined)
  const second = peer.consolidation.reserve('two', b)!
  assert.ok(second)
  assert.equal(state.finish(lease, 'distinct'), true)
  assert.equal(state.finish(lease, 'duplicate'), false)
  assert.equal(state.finish(second, 'failed'), true)
  const third = state.reserve('three', c)!
  now += 6 * 60_000
  assert.equal(state.current(third), false)
  assert.deepEqual(state.suggestions('three'), [])
  const more = save('one', 'three', '其他入口')
  now += hour - 6 * 60_000 - 1
  assert.equal(peer.consolidation.next('one'), undefined)
  ++now
  assert.equal(peer.consolidation.next('one')!.right.id, more.id)
  now += day
  assert.equal(state.next('one', ref => ref.id !== more.id), undefined) // distinct is final for these versions
  assert.deepEqual(state.next('two'), b)
  assert.deepEqual(state.next('three'), c) // retry a crashed worker
  const retry = state.reserve('three', c)!
  state.finish(third, 'duplicate')
  assert.equal(state.current(retry), true)
  assert.equal(state.finish(retry, 'duplicate'), true)
  assert.deepEqual(state.suggestions('three'), [{left:{id:c.left.id,rev:1},right:{id:c.right.id,rev:1}}])
})

test('unpinning a scanned revision reconsiders both earlier and later heads and preserves decisions', t => {
  const { state, peer, save, folder, path } = fixture(t)
  let now = Date.UTC(2026, 11, 3, 12)
  t.mock.method(Date, 'now', () => now)
  const earlier = save('repo', 'one', '发布校验')
  const pinned = save('repo', 'two', '付款校验')
  const later = save('repo', 'one', '支付回归')
  peer.pin('repo', pinned.id, pinned.rev, true)
  state.configure({ enabled: true })
  assert.equal(state.next('repo'), undefined)
  peer.pin('repo', pinned.id, pinned.rev, false)

  // Older profiles have the unpin receipt and revision cursor, but no unpin cursor.
  const legacy = new DatabaseSync(path)
  try { legacy.exec('DROP TABLE IF EXISTS consolidation_unpin_scans') } finally { legacy.close() }
  const reopened = new MemoryStore(folder)
  try {
    const review = reopened.consolidation
    const first = review.next('repo', ref => ref.id !== later.id)
    assert.ok(first)
    assert.deepEqual([first.left.id, first.right.id], [earlier.id, pinned.id])
    const second = review.next('repo', ref => ref.id !== earlier.id)
    assert.ok(second)
    assert.deepEqual([second.left.id, second.right.id], [pinned.id, later.id])
    review.finish(review.reserve('repo', first)!, 'duplicate')
    review.decide('repo', earlier, pinned, null, 'owner')
    peer.pin('repo', pinned.id, pinned.rev, true)
    now += hour
    assert.equal(state.next('repo'), undefined)
    peer.pin('repo', pinned.id, pinned.rev, false)
    assert.equal(state.next('repo', ref => ref.id !== later.id), undefined)
    assert.deepEqual(state.next('repo'), second)
  } finally { reopened.close() }
})

test('changes to consolidation or memory consent invalidate an in-flight comparison', t => {
  const { peer, store, state, save } = fixture(t)
  let now = Date.UTC(2026, 11, 3, 12)
  t.mock.method(Date, 'now', () => now)
  state.configure({enabled:true})
  save('repo', 'one', '项目校验')
  save('repo', 'two', '支付入口')
  const first = state.next('repo')!
  const job = state.reserve('repo', first)!
  peer.consolidation.configure({enabled:true})
  assert.equal(state.current(job), true)
  peer.consolidation.configure({enabled:false})
  peer.consolidation.configure({enabled:true})
  assert.equal(state.current(job), false)
  assert.equal(state.finish(job, 'duplicate'), true)
  assert.equal(state.status().lastRun!.outcome, 'stale')
  assert.deepEqual(state.suggestions('repo'), [])
  now += day
  const retry = state.reserve('repo', state.next('repo')!)!
  store.setMemoryEnabled(false)
  assert.throws(() => peer.consolidation.configure({enabled:false}), {code:'memory_disabled'})
  assert.equal(peer.consolidation.current(retry), false)
  store.setMemoryEnabled(true)
  assert.equal(peer.consolidation.status().enabled, true)
  assert.equal(state.current(retry), false)
  state.finish(retry, 'duplicate')
  assert.deepEqual(state.suggestions('repo'), [])
})

test('reopening removes obsolete accounting columns and preserves memory, settings, and pending decisions', t => {
  const { state, save, folder, path } = fixture(t)
  state.configure({enabled:true})
  const original = save('repo', 'one', '项目校验')
  save('repo', 'two', '支付入口')
  state.finish(state.reserve('repo', state.next('repo')!)!, 'duplicate')
  const status = state.status(), suggestions = state.suggestions('repo')
  const db = new DatabaseSync(path)
  try {
    db.exec(`ALTER TABLE consolidation_settings ADD COLUMN budget INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE consolidation_runs ADD COLUMN reserved INTEGER NOT NULL DEFAULT 200;
      ALTER TABLE consolidation_runs ADD COLUMN actual INTEGER;
      ALTER TABLE consolidation_pairs DROP COLUMN priority;`)
    const reopened = new MemoryStore(folder)
    try {
      const columns = (table: string) => db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map(row => row.name)
      assert.deepEqual(columns('consolidation_settings'), ['singleton','enabled','generation'])
      assert.ok(columns('consolidation_pairs').includes('priority'))
      assert.equal(db.prepare("SELECT cursor FROM consolidation_scans WHERE domain='repo'").get()?.cursor, -1)
      assert.ok(!columns('consolidation_runs').includes('reserved') && !columns('consolidation_runs').includes('actual'))
      assert.deepEqual(reopened.consolidation.status(), status)
      assert.deepEqual(reopened.consolidation.suggestions('repo'), suggestions)
      assert.ok(reopened.read('repo', original.id))
      save('other', 'three', '项目校验')
      save('other', 'four', '支付入口')
      const pair = reopened.consolidation.next('other')!
      assert.ok(reopened.consolidation.reserve('other', pair))
    } finally { reopened.close() }
  } finally { db.close() }
})

test('accept and dismiss compare both live versions and never rewrite the retained source', t => {
  const { store, peer, state, save, path } = fixture(t)
  let now = Date.UTC(2026, 11, 3, 12)
  t.mock.method(Date, 'now', () => now)
  state.configure({ enabled:true })
  function suggest(domain: string) {
    const a = save(domain, 'first-session', '测试约定')
    const b = save(domain, 'second-session', '支付入口')
    const lease = state.reserve(domain, state.next(domain)!)!
    state.finish(lease, 'duplicate')
    assert.equal(state.suggestions(domain).length, 1)
    return {a,b}
  }
  const {a,b} = suggest('accept')
  const original = store.read('accept', a.id, a.rev)
  assert.throws(() => state.decide('accept', a, b, {id:'no-match',rev:1}, 'owner'), /invalid_input/)
  assert.throws(() => state.decide('other', a, b, a, 'owner'), /conflict/)
  const db = new DatabaseSync(path)
  try {
    db.exec(`CREATE TRIGGER fail_consolidation_test BEFORE UPDATE OF state ON revisions
      WHEN NEW.state='revoked' BEGIN SELECT RAISE(ABORT,'interrupted'); END`)
    assert.throws(() => state.decide('accept', a, b, a, 'owner'), /interrupted/)
    assert.equal(state.suggestions('accept').length, 1)
    assert.ok(store.read('accept', b.id))
    db.exec('DROP TRIGGER fail_consolidation_test')
  } finally { db.close() }
  state.decide('accept', b, a, a, 'owner')
  assert.deepEqual(store.read('accept', a.id, a.rev), original)
  assert.equal(peer.read('accept', b.id), undefined)
  assert.deepEqual(state.suggestions('accept'), [])
  assert.throws(() => peer.consolidation.decide('accept', a, b, b, 'owner'), /conflict/)
  const dismissed = suggest('dismiss')
  state.decide('dismiss', dismissed.a, dismissed.b, null, 'owner')
  const stale = suggest('stale')
  store.revoke('stale', stale.a.id, stale.a.rev)
  assert.deepEqual(state.suggestions('stale'), [])
  assert.throws(() => state.decide('stale', stale.a, stale.b, stale.b, 'owner'), /conflict/)
  const redacted = suggest('redacted')
  store.clearQuote('redacted', redacted.a.id, redacted.a.rev, 'owner')
  assert.deepEqual(state.suggestions('redacted'), [])
  assert.throws(() => state.decide('redacted', redacted.a, redacted.b, redacted.b, 'owner'), /conflict/)
  now += 2 * day
  assert.equal(state.next('dismiss'), undefined)
  assert.ok(store.read('dismiss', dismissed.a.id))
  assert.ok(store.read('dismiss', dismissed.b.id))
})
