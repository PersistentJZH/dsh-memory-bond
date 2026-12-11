import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tempDirectory } from './temp-directory.ts'
import { MemoryStore, type DraftItem, type Ref } from '../src/store.ts'
import { semanticSlot } from '../src/personal.ts'
import { buildIndex, taskMatcher } from '../src/index-policy.ts'
import { validatePortableProject } from '../src/portable-store.ts'

const mac = 'mac-project', win = 'windows-project'
const source = (seq: number) => ({ storeId: 'secret-store', sessionId: 'private-chat', turnId: '1', origin: 'user' as const, seq })
const item = (action: string): DraftItem => ({
  action, when: '', exceptions: '', paths: [], conflicts_with_repo_guidance: false,
  user_quote: 'private quotation', evidence: { seq: 1, start: 0, end: 17 }
})
function open(t: TestContext) {
  const db = new MemoryStore(tempDirectory('portable-'))
  t.after(() => db.close())
  return db
}
function edit(db: MemoryStore, domain: string, r: Ref, action: string) {
  return db.commitManual(domain, 'local-session', { ...source(2), origin: 'manual' }, item(action), r).entries[0]
}
function seed(db: MemoryStore, domain: string, action = 'use pnpm') {
  return db.saveAutomatic(domain, 'private-chat', source(1), [item(action)]).entries[0]
}

test('portable import preserves reviewed project-wide applicability without the source quote', t => {
  const a = open(t), b = open(t)
  const draft: DraftItem = { ...item('Use metric units.'), kind:'rule', usage:'proactive',
    slot:semanticSlot('project', 'units'), semanticTopic:'units', generalAcrossTasks:true }
  const [ref] = a.saveAutomatic(mac, 'private-chat', source(1), [draft]).entries
  const [conditional] = a.saveAutomatic(mac, 'private-chat', source(2), [{
    ...item('Use narration.'), kind:'rule', usage:'proactive', when:'tutorial videos',
    slot:semanticSlot('project', 'narration'), semanticTopic:'narration',
  }]).entries
  const data = a.portable.exportProject(mac, false)
  const reviewed = data.records.find(record => record.id === ref.id)!
  assert.equal(reviewed.item.generalAcrossTasks, true)
  assert.equal(reviewed.item.user_quote, '')
  assert.equal(b.portable.apply(win, data, 'import').added, 2)
  assert.equal(b.read(win, ref.id)?.generalAcrossTasks, true)
  const placed = (task: string) => buildIndex(b.list(win), [], {}, () => taskMatcher(task)).included.map(row => row.id)
  assert.deepEqual(placed('Investigate a database lock'), [ref.id])
  assert.ok(placed('Plan tutorial videos').includes(conditional.id))
  const malformed = structuredClone(data)
  Object.assign(malformed.records[0].item, {generalAcrossTasks:'true'})
  assert.throws(() => validatePortableProject(malformed), {code:'invalid_portable_project'})
  for (const statement of [false, ' ', 'a'.repeat(4097)]) {
    const invalid = structuredClone(data)
    Object.assign(invalid.records[0].item, { statement })
    assert.throws(() => validatePortableProject(invalid), {code:'invalid_portable_project'})
  }
})

test('portable snapshots preserve identity, keep session evidence private, and distinguish duplicates, updates and parallel edits', t => {
  const a = open(t), b = open(t), ref = seed(a, mac)
  const v1 = a.portable.exportProject(mac, false, '/work/one')
  assert.equal(v1.records.length, 1)
  for (const secret of ['secret-store', 'private-chat', 'private quotation', '/work/one']) assert.ok(!JSON.stringify(v1).includes(secret))
  assert.equal(b.portable.preview(win, v1).added, 1)
  assert.equal(b.portable.projectId(win), undefined)
  assert.equal(b.portable.apply(win, v1, 'import', undefined, 'D:/one').added, 1)
  assert.equal(b.portable.boundRoot(v1.projectId), 'D:/one')
  assert.equal(b.portable.apply(win, v1, 'import').existing, 1)
  assert.equal(b.read(win, ref.id)?.user_quote, '')
  const withQuote = a.portable.exportProject(mac, true)
  assert.equal(b.portable.apply(win, withQuote, 'import').updated, 1)
  assert.equal(b.read(win, ref.id)?.user_quote, 'private quotation')
  b.clearQuote(win, ref.id, ref.rev, 'local-session')
  b.portable.apply(win, withQuote, 'import')
  assert.equal(b.read(win, ref.id)?.user_quote, '')

  const second = edit(a, mac, ref, 'prefer pnpm install')
  const updated = a.portable.exportProject(mac)
  assert.equal(b.portable.apply(win, updated, 'import').updated, 1)
  assert.equal(b.portable.apply(win, v1, 'import').existing, 1)
  edit(a, mac, second, 'prefer frozen lockfile')
  edit(b, win, second, 'prefer offline mirror')
  const fork = a.portable.exportProject(mac)
  const conflict = b.portable.apply(win, fork, 'import')
  assert.equal(conflict.conflicts, 1)
  assert.equal(conflict.conflictDetails[0].id, ref.id)
  assert.equal(b.read(win, ref.id)?.action, 'prefer offline mirror')
  const resolved = b.portable.apply(win, fork, 'import', undefined, undefined, undefined, { [ref.id]: 'local' })
  assert.equal(resolved.conflictDetails[0].resolvable, true)
  assert.equal(b.portable.preview(win, fork).conflicts, 0)
  const back = b.portable.exportProject(win)
  assert.equal(a.portable.apply(mac, back, 'import').updated, 1)
  assert.equal(a.read(mac, ref.id)?.action, 'prefer offline mirror')
})

test('portable deletion and quote guards travel without bodies and prevent replay on an empty receiver', t => {
  const a = open(t), b = open(t), c = open(t), ref = seed(a, mac)
  const old = a.portable.exportProject(mac, true)
  a.clearQuote(mac, ref.id, ref.rev, 'session')
  const stripped = a.portable.exportProject(mac, true)
  b.portable.apply(win, stripped, 'import')
  b.portable.apply(win, old, 'import')
  assert.equal(b.read(win, ref.id)?.user_quote, '')
  a.clear(mac, ref.id, ref.rev, 'session')
  const erased = a.portable.exportProject(mac, true)
  assert.ok(!JSON.stringify(erased).includes('use pnpm'))
  c.portable.apply(win, erased, 'import')
  assert.equal(c.portable.apply(win, old, 'import').skipped, 1)
  assert.equal(c.list(win).length, 0)
  const snap = b.maintenance.backup(win)
  assert.equal(b.portable.apply(win, erased, 'import').removed, 1)
  assert.equal(b.maintenance.restore(win, snap.id, 'local').restored, 0)
  assert.equal(b.portable.exportProject(win).erased.includes(ref.id), true)
})

test('portable erasure received before restoring an old primary image remains effective', t => {
  const dir = tempDirectory('portable-recovery-')
  const file = join(dir, 'memory-bond', 'memory.sqlite'), image = join(dir, 'old.sqlite')
  const a = open(t), ref = seed(a, mac)
  let receiver = new MemoryStore(dir)
  receiver.portable.apply(win, a.portable.exportProject(mac, true), 'import')
  receiver.close()
  copyFileSync(file, image)
  rmSync(file)
  a.clear(mac, ref.id, ref.rev, 'session')
  receiver = new MemoryStore(dir)
  receiver.portable.apply(win, a.portable.exportProject(mac), 'import')
  receiver.close()
  copyFileSync(image, file)
  receiver = new MemoryStore(dir)
  t.after(() => receiver.close())
  assert.equal(receiver.read(win, ref.id), undefined)
  assert.equal(receiver.maintenance.hasRetainedQuote(win, ref.id), false)
})

test('portable guards, retention and rebind preserve scope and reject stale previews', t => {
  const a = open(t), b = open(t), ref = seed(a, mac)
  const data = a.portable.exportProject(mac, true)
  assert.throws(() => validatePortableProject({
    ...data, records: [{
      ...data.records[0], item: {
        ...data.records[0].item,
        guidance: { origin: '.', status: 'clear', files: [{ path: 'x', external: '/tmp/private', hash: 'a'.repeat(64) }] }
      }
    }]
  }), { code: 'invalid_portable_project' })
  assert.throws(() => b.portable.apply('profile:personal', data, 'import'), { code: 'portable_binding_conflict' })
  const stamp = b.uiChangeStamp([win])
  seed(b, win, 'a different memory')
  assert.throws(() => b.portable.apply(win, data, 'import', undefined, 'D:/app', stamp), { code: 'stale_preview' })
  b.portable.apply(win, data, 'import', undefined, 'D:/app')
  assert.throws(() => b.portable.apply('new', data, 'import'), { code: 'portable_binding_conflict' })
  b.portable.apply('new', data, 'import', win, 'D:/renamed')
  assert.equal(b.portable.boundDomain(data.projectId), 'new')
  assert.equal(b.portable.boundRoot(data.projectId), 'D:/renamed')
  const first = a.maintenance.backup(mac), other = a.maintenance.backup('other')
  const keep = a.maintenance.backup(mac, 1)
  assert.deepEqual(a.maintenance.listBackups(mac).map(s => s.id), [keep.id])
  assert.equal(a.maintenance.deleteBackup(mac, other.id).deleted, false)
  assert.throws(() => a.maintenance.restore(mac, first.id, 'restore'), { code: 'not_found' })
  a.revoke(mac, ref.id, ref.rev)
  assert.equal(a.maintenance.deleteBackup(mac, keep.id).deleted, true)
  assert.ok(a.portable.exportProject(mac).removed.includes(ref.id))
})

test('two-phase export validates every project before binding and catches a concurrent source purge', t => {
  const dir = tempDirectory('portable-race-'), first = new MemoryStore(dir), second = new MemoryStore(dir)
  t.after(() => { first.close(); second.close() })
  const ref = seed(first, mac)
  const plans = [first.portable.prepareExport('other', false), first.portable.prepareExport(mac, true)]
  assert.equal(first.portable.projectId('other'), undefined)
  second.clearQuote(mac, ref.id, ref.rev, 'clear')
  assert.throws(() => first.portable.commitExports(plans), { code: 'stale_preview' })
  assert.equal(first.portable.projectId('other'), undefined)
  assert.equal(first.portable.projectId(mac), undefined)
})

test('an empty receiver changes its preview stamp when an unseen tombstone arrives', t => {
  const a = open(t), b = open(t), ref = seed(a, mac)
  const old = a.portable.exportProject(mac, true)
  const stamp = b.uiChangeStamp([win])
  a.revoke(mac, ref.id, ref.rev)
  b.portable.apply(win, a.portable.exportProject(mac), 'sync')
  assert.throws(() => b.portable.apply(win, old, 'sync', undefined, undefined, stamp), { code: 'stale_preview' })
})

test('renaming the checkout and rebinding an older snapshot preserves a newer local edit', t => {
  const a = open(t), original = seed(a, mac)
  const old = a.portable.exportProject(mac, true, '/old')
  edit(a, mac, original, 'new instruction')
  a.portable.apply('moved', old, 'relocate', mac, '/new')
  const kept = a.read('moved', original.id)
  assert.equal(kept?.action, 'new instruction')
  assert.equal(kept?.user_quote, '')
  assert.equal(a.portable.projectId('moved'), old.projectId)
})

test('conflict preview distinguishes identical actions with different conditions without showing quotes', t => {
  const a = open(t), b = open(t), ref = seed(a, mac)
  b.portable.apply(win, a.portable.exportProject(mac, true), 'import')
  for (const [db, domain, when] of [[a, mac, 'before production'], [b, win, 'before staging']] as const) {
    db.commitManual(domain, 'session', { ...source(2), origin: 'manual' }, { ...item('use pnpm'), when }, ref)
  }
  const data = a.portable.exportProject(mac, true)
  const { conflictDetails } = b.portable.preview(win, data)
  assert.match(conflictDetails[0].local, /before staging/)
  assert.match(conflictDetails[0].incoming, /before production/)
  assert.ok(!JSON.stringify(conflictDetails).includes('private quotation'))
  const choose = { [ref.id]: 'incoming' as const }
  assert.equal(b.portable.apply(win, data, 'import', undefined, undefined, undefined, choose).updated, 1)
  assert.equal(b.read(win, ref.id)?.when, 'before production')
  assert.equal(b.portable.preview(win, data).conflicts, 0)
})

test('an older reconciled primary does not announce a deletion for a superseded version or replay it', t => {
  const dir = tempDirectory('portable-reconcile-')
  const file = join(dir, 'memory-bond', 'memory.sqlite'), image = join(dir, 'old.sqlite')
  let a = new MemoryStore(dir)
  const ref = seed(a, mac), old = a.portable.exportProject(mac, true)
  a.close()
  copyFileSync(file, image)
  a = new MemoryStore(dir)
  edit(a, mac, ref, 'newer decision')
  const fresh = a.portable.exportProject(mac, true)
  a.close()
  copyFileSync(image, file)
  a = new MemoryStore(dir)
  t.after(() => a.close())
  assert.ok(!a.portable.exportProject(mac).removed.includes(ref.id))
  assert.equal(a.portable.apply(mac, old, 'import').skipped, 1)
  assert.equal(a.portable.apply(mac, fresh, 'import').added, 1)
  assert.equal(a.read(mac, ref.id)?.action, 'newer decision')
})
