import { tempDirectory } from './temp-directory.ts'
import { semanticSlot } from '../src/personal.ts'
import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { MemoryStore, StoreError } from '../src/store.ts'
import type { DraftItem, Source, Proposal } from '../src/store.ts'

const source: Source = {storeId:'s',sessionId:'user-session',turnId:'turn-1',seq:7}
const row = (when: string,action: string): DraftItem => ({
  user_quote:when + '时执行 ' + action, action, when, exceptions:'', paths:['payments/'],
  conflicts_with_repo_guidance:false, slot:'test.integration.entrypoint',
})
const rc = row('发布候选','make integration')
const night = row('夜间','make test-all')
const domain = 'aurora'
const session = source.sessionId
const hasCode = (code: string) => (err: unknown) => err instanceof StoreError && err.code === code
function setup(t: { after(fn: () => void): void }) {
  const profile = tempDirectory('dsh-memory-test-')
  const store = new MemoryStore(profile)
  t.after(() => store.close())
  return {profile,store}
}
function accept(store: MemoryStore,p: Proposal) {
  return store.review(domain,session,p.id,p.revision,p.digest,p.items.map((_,index) => ({index})))
}

test('paused memory preserves pending decisions, allows rejection and edits, and discards stale automatic workers', t => {
  const { store, profile } = setup(t)
  const other = new MemoryStore(profile)
  t.after(() => other.close())
  const generation = other.enabledGeneration()
  const [existing] = accept(store, store.propose(domain, session, source, [rc])).entries
  const nextSource = { ...source, seq: source.seq + 1 }
  const pending = store.propose(domain, session, nextSource, [night])
  store.setMemoryEnabled(false)
  assert.throws(() => accept(other, pending), hasCode('memory_disabled'))
  assert.equal(other.proposal(domain, session, pending.id)?.state, 'pending')
  assert.equal(other.review(domain, session, pending.id, pending.revision, pending.digest, []).state, 'rejected')
  const edited = other.commitManual(domain, session, { ...nextSource, origin: 'manual' },
    { ...rc, action: 'run the release suite' }, existing)
  assert.equal(edited.entries[0].id, existing.id)
  store.setMemoryEnabled(true)
  assert.equal(other.saveAutomatic(domain, session, nextSource, [night], undefined, generation).state, 'stale')
  assert.equal(other.list(domain).length, 1)
})

test('opening an existing v4 profile enables one-time feedback for its saved memories', t => {
  const profile = tempDirectory('dsh-memory-upgrade-')
  const observed = { ...source, origin: 'user' as const }
  const item = { ...rc, evidence: { seq: source.seq, start: 0, end: rc.user_quote.length } }
  const original = new MemoryStore(profile)
  const [ref] = original.saveAutomatic(domain, session, observed, [item]).entries
  original.close()

  const previous = new DatabaseSync(join(profile, 'memory-bond', 'memory.sqlite'))
  assert.equal(previous.prepare('PRAGMA user_version').get()?.user_version, 4)
  previous.exec('DROP TABLE one_time_spans')
  previous.close()

  const upgraded = new MemoryStore(profile)
  t.after(() => upgraded.close())
  assert.equal(upgraded.read(domain, ref.id)?.action, item.action)
  assert.equal(upgraded.undoAutomatic(domain, session, ref, observed.storeId).status, 'revoked')
  assert.equal(upgraded.saveAutomatic(domain, session, observed, [item]).state, 'stale')
})

test('one-time feedback blocks overlapping evidence across reviews and scopes, leaving other clauses and later choices eligible', t => {
  const { store, profile } = setup(t)
  const observed = { ...source, origin: 'user' as const }
  const first = { ...rc, slot: undefined, user_quote: 'Keep it simple', action: 'Keep it simple',
    evidence: { seq: source.seq, start: 0, end: 14 } }
  const [ref] = store.saveAutomatic(domain, session, observed, [first]).entries
  assert.throws(() => store.undoAutomatic(domain, 'another-chat', ref, observed.storeId), hasCode('invalid_source'))
  assert.throws(() => store.undoAutomatic(domain, session, ref, 'other-store'), hasCode('invalid_source'))
  assert.equal(store.undoAutomatic(domain, session, ref, observed.storeId).status, 'revoked')

  const reopened = new MemoryStore(profile)
  t.after(() => reopened.close())
  assert.equal(reopened.read(domain, ref.id), undefined)
  const fragment = { ...first, action: 'simple', user_quote: 'simple', evidence: { seq: source.seq, start: 8, end: 14 } }
  const another = { ...first, action: 'use English', user_quote: 'use English', evidence: { seq: source.seq, start: 16, end: 27 } }
  assert.equal(reopened.maintenance.blockedHistory('other', observed, fragment), true)
  assert.equal(reopened.saveAutomatic('other', session, observed, [fragment]).state, 'stale')
  assert.equal(reopened.saveAutomatic('other', session, observed, [another]).state, 'saved')
  const later = { ...observed, seq: observed.seq + 1, turnId: 'new-turn' }
  assert.equal(reopened.saveAutomatic(domain, session, later, [{ ...first,
    evidence: { ...first.evidence, seq: later.seq } }]).state, 'saved')
})

test('batch commits once, validates exact card, survives reopen, isolates identical repository data',t => {
  const {store,profile} = setup(t)
  const one = {...rc,evidence:{seq:source.seq,start:3,end:19}}
  const two = {...night,evidence:{seq:source.seq+1,start:5,end:20}}
  const p = store.propose(domain,session,source,[one,two])
  assert.equal(store.propose(domain,session,{...source,seq:two.evidence.seq},[two,one]).id,p.id)
  assert.deepEqual(store.list(domain),[])
  assert.equal(store.proposal('borealis',session,p.id),undefined)
  assert.equal(store.proposal(domain,'other',p.id),undefined)
  assert.throws(() => store.review(domain,session,p.id,p.revision,'bad',[{index:0}]),hasCode('conflict'))
  assert.throws(() => store.review(domain,session,p.id,p.revision,p.digest,[{index:0},{index:0}]),hasCode('invalid_selection'))
  assert.deepEqual(store.list(domain),[])
  const receipt = accept(store,p)
  assert.deepEqual(accept(store,p),receipt)
  assert.equal(store.inbox(domain,session).length,0)
  assert.deepEqual(store.turn(domain,session,source.turnId)[0].receipt,receipt)
  const cold = new MemoryStore(profile)
  try {
    const variants = cold.list(domain)
    assert.equal(variants.length,2)
    assert.equal(new Set(variants.map(r => r.familyId)).size,1)
    const ref = receipt.entries[0]
    assert.equal(cold.read(domain,ref.id,1)?.action,rc.action)
    assert.equal(cold.read('borealis',ref.id),undefined)
    assert.deepEqual(cold.history('borealis',ref.id),[])
    assert.throws(() => cold.propose(domain,session,{...source,seq:13},[rc]),hasCode('duplicate'))
    const other = cold.propose('borealis',session,source,[rc])
    cold.review('borealis',session,other.id,other.revision,other.digest,[{index:0}])
    assert.equal(cold.list('borealis').length,1)
    assert.equal(cold.read('borealis',ref.id),undefined)
  } finally {cold.close()}
})

test('CAS refresh, scoped withdrawal notices, stale review and rollbacks',t => {
  const {store} = setup(t)
  const first = accept(store,store.propose(domain,session,source,[rc,night]))
  const [target,unchanged] = first.entries
  store.recordDelivery(domain,'exposed',[target,unchanged],{step:7})
  const correct = row(rc.when,'just integration')
  const p = store.propose(domain,session,{...source,seq:16},[correct])
  store.pin(domain,unchanged.id,unchanged.rev,true,session)
  assert.throws(() => store.review(domain,session,p.id,1,p.digest,[{index:0,replace:target}]),hasCode('conflict'))
  const fresh = store.refresh(domain,session,p.id)!
  assert.equal(fresh.revision,2)
  const edited = store.review(domain,session,p.id,fresh.revision,fresh.digest,[{index:0,replace:target}]).entries[0]
  assert.deepEqual(edited,{id:target.id,rev:2})
  assert.equal(store.read(domain,target.id,1),undefined)
  store.revoke(domain,target.id,2,session)
  assert.deepEqual(store.withdrawn(domain,'exposed'),[target.id])
  assert.deepEqual(store.withdrawn(domain,'fresh'),[])
  assert.deepEqual(store.withdrawn('borealis','exposed'),[])
  assert.deepEqual(store.list(domain).map(r=>r.id),[unchanged.id])
  assert.equal(store.read(domain,target.id),undefined)
})

test('retained quotes reflect edits, rejected/retried/expired cards never commit',t => {
  const {store,profile} = setup(t)
  const p = store.propose(domain,session,source,[rc,night])
  const edited = {...rc,user_quote:'',action:'确认后的做法'}
  const ref = store.review(domain,session,p.id,1,p.digest,[{index:0,item:edited}]).entries[0]
  assert.equal(store.read(domain,ref.id)?.quoteType,'receipt')
  assert.equal(store.read(domain,ref.id)?.user_quote,'')
  assert.deepEqual(store.proposal(domain,session,p.id)?.items,[])
  assert.throws(() => accept(store,p),hasCode('conflict'))
  const reject = store.propose(domain,session,{...source,seq:55},[night])
  assert.equal(store.review(domain,session,reject.id,1,reject.digest,[]).state,'rejected')
  assert.throws(() => accept(store,reject),hasCode('conflict'))
  const expired = store.propose(domain,session,{...source,seq:56},[night])
  const db = new DatabaseSync(join(profile,'memory-bond','memory.sqlite'))
  db.prepare('UPDATE proposals SET created=0 WHERE id=?').run(expired.id)
  db.close()
  assert.throws(() => accept(store,expired),hasCode('conflict'))
  assert.equal(store.proposal(domain,session,expired.id)?.state,'expired')
  assert.deepEqual(store.proposal(domain,session,expired.id)?.items,[])
  assert.equal(store.list(domain).length,1)
})

test('two independent writer processes race on the same head; exactly one commits its entire batch',async t => {
  const {store,profile} = setup(t)
  const target = accept(store,store.propose(domain,session,source,[rc])).entries[0]
  const worker = `
    import { MemoryStore } from ${JSON.stringify(new URL('../src/store.ts',import.meta.url).href)}
    const [profile,domain,session,id,digest,replace] = process.argv.slice(1)
    const store = new MemoryStore(profile)
    process.send('ready')
    process.once('message',() => {
      try {
        store.review(domain,session,id,1,digest,[{index:0},{index:1,replace:JSON.parse(replace)}])
        process.send('confirmed')
      } catch (e) {process.send(e.code)}
      finally {store.close();process.disconnect()}
    })
  `
  const jobs = [0,1].map(i => {
    const source2 = {...source,seq:100+i}
    const p = store.propose(domain,session,source2,[row('独立新规则'+i,'make other'+i),row(rc.when,'just integration'+i)])
    const proc = spawn(process.execPath,['--input-type=module','-e',worker,profile,domain,session,p.id,p.digest,JSON.stringify(target)],
      {stdio:['ignore','ignore','inherit','ipc']})
    // Attach completion handlers before either process can send readiness.
    const exit = once(proc,'exit')
    const ready = Promise.race([once(proc,'message').then(([msg]) => assert.equal(msg,'ready')),
      exit.then(()=>{throw new Error('writer exited before starting')})])
    return {proc,ready,exit}
  })
  try {
    await Promise.all(jobs.map(j=>j.ready))
    const responses = jobs.map(j=>once(j.proc,'message'))
    jobs.forEach(j=>j.proc.send('commit'))
    assert.deepEqual((await Promise.all(responses)).map(([result]) => result).sort(),['confirmed','conflict'])
    await Promise.all(jobs.map(j=>j.exit))
  } finally { jobs.forEach(j=>{if (j.proc.exitCode === null) j.proc.kill()}) }
  assert.equal(store.read(domain,target.id)?.rev,2)
  assert.equal(store.list(domain).length,2)
  assert.equal(store.epoch(domain),2)
})

function connection(profile: string) {
  return new DatabaseSync(join(profile,'memory-bond','memory.sqlite'))
}
function body(db: DatabaseSync, project: string, id: string, rev: number) {
  return db.prepare(`SELECT r.action,r.payload,r.retired,e.quote,e.source,e.type FROM revisions r
    JOIN evidence e USING(domain,id,rev) WHERE r.domain=? AND r.id=? AND r.rev=?`).get(project,id,rev)!
}
function insertOne(store: MemoryStore, project: string, item: DraftItem, seq: number) {
  const p = store.propose(project,session,{...source,seq},[item])
  return store.review(project,session,p.id,p.revision,p.digest,[{index:0}]).entries[0]
}
function revise(store: MemoryStore, ref: {id:string;rev:number}, item: DraftItem, seq: number) {
  const p = store.propose(domain,session,{...source,seq},[item])
  return store.review(domain,session,p.id,p.revision,p.digest,[{index:0,replace:ref}]).entries[0]
}

test('semantic facts cannot be promoted and a previously proactive fact can be set to on demand', t => {
  const {store, profile} = setup(t)
  const fact: DraftItem = {...rc, kind:'fact', semanticTopic:'name', slot:semanticSlot('project','name'), usage:'on_demand'}
  assert.throws(() => insertOne(store, domain, {...fact, usage:'proactive'}, 1), hasCode('fact_on_demand'))
  const ref = insertOne(store, domain, fact, 2)
  const db = connection(profile)
  try {
    db.prepare("UPDATE revisions SET payload=json_set(payload,'$.usage','proactive'),proactive=1 WHERE domain=? AND id=? AND rev=?")
      .run(domain, ref.id, ref.rev)
  } finally {
    db.close()
  }
  assert.equal(store.read(domain, ref.id)?.usage, 'proactive')
  const downgraded = store.setUsage(domain, session, ref, 'on_demand')
  assert.deepEqual(downgraded, {id:ref.id, rev:ref.rev + 1})
  assert.equal(store.read(domain, ref.id)?.usage, 'on_demand')
  assert.throws(() => store.setUsage(domain, session, downgraded, 'proactive'), hasCode('fact_on_demand'))
})

test('retention cleanup atomically erases a due domain after a failed attempt and leaves other projects alone',t => {
  const {store,profile} = setup(t)
  const other = 'borealis'
  const a = insertOne(store,domain,rc,70)
  const b = insertOne(store,other,rc,70)
  store.revoke(domain,a.id,1,session)
  store.revoke(other,b.id,1,session)
  const db = connection(profile)
  try {
    db.exec("UPDATE revisions SET retired=0 WHERE state='revoked'")
    db.exec(`CREATE TRIGGER interrupt_retention BEFORE UPDATE OF payload ON revisions
      WHEN OLD.state='revoked' BEGIN SELECT RAISE(ABORT,'simulated_cleanup_failure'); END`)
    assert.throws(()=>store.cards(domain,session),/simulated_cleanup_failure/u)
    // A second connection must see either the complete retired version or the complete erasure.
    assert.equal(body(db,domain,a.id,1).quote,rc.user_quote)
    assert.equal(body(db,domain,a.id,1).action,rc.action)
    db.exec('DROP TRIGGER interrupt_retention')
    store.cards(domain,session)
    assert.equal(body(db,domain,a.id,1).source,'{}')
    assert.equal(body(db,domain,a.id,1).payload,'{}')
    assert.equal(body(db,other,b.id,1).quote,rc.user_quote)
    store.cards(other,session)
    assert.equal(body(db,other,b.id,1).quote,'')
  } finally {db.close()}
})

test('zero-day retention erases superseded/revoked bodies before the writer returns',t => {
  const {profile} = setup(t)
  const zero = new MemoryStore(profile,0), db = connection(profile)
  try {
    const old = insertOne(zero,domain,rc,72)
    const now = revise(zero,old,row(rc.when,'just integration'),73)
    assert.equal(body(db,domain,old.id,1).payload,'{}')
    assert.equal(body(db,domain,old.id,1).quote,'')
    assert.equal(zero.read(domain,now.id,2)?.user_quote,row(rc.when,'just integration').user_quote)
    zero.revoke(domain,now.id,2)
    assert.equal(body(db,domain,now.id,2).quote,'')
    assert.equal(body(db,domain,now.id,2).action,'')
  } finally {db.close();zero.close()}
})

test('audit retention prunes high-volume telemetry events but keeps governance events and recent rows', (t) => {
  const { store, profile } = setup(t)
  const ref = insertOne(store, domain, rc, source.seq)
  const db = connection(profile)
  try {
    const old = Date.now() - 91 * 86400000
    const recent = Date.now()
    const ins = db.prepare('INSERT INTO audit(domain,session,event,memory,rev,meta,time) VALUES(?,?,?,?,?,?,?)')
    ins.run(domain, session, 'attempt', ref.id, ref.rev, '{}', old)
    ins.run(domain, session, 'revoke', ref.id, ref.rev, '{}', old)
    ins.run(domain, session, 'attempt', ref.id, ref.rev, '{}', recent)
    store.cards(domain, session) // the only thing due is audit -- this alone must still trigger the sweep
    const count = (event: string, time: number) =>
      Number(db.prepare('SELECT count(*) AS n FROM audit WHERE domain=? AND event=? AND time=?').get(domain, event, time)?.n)
    assert.equal(count('attempt', old), 0)
    assert.equal(count('revoke', old), 1)
    assert.equal(count('attempt', recent), 1)
  } finally {
    db.close()
  }
})

test('recordDelivery audits a new delivery once but never re-audits a retried delivery of the same already-known ref', (t) => {
  const { store, profile } = setup(t)
  const ref = insertOne(store, domain, rc, source.seq)
  for (let i = 0; i < 5; i++) store.recordDelivery(domain, 'agent-session', [ref], { retry: i })
  const db = connection(profile)
  try {
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM audit WHERE domain=? AND memory=? AND event='delivery'").get(domain, ref.id)?.n,
      1,
    )
    assert.equal(db.prepare('SELECT count(*) AS n FROM deliveries WHERE domain=? AND id=?').get(domain, ref.id)?.n, 1)
  } finally {
    db.close()
  }
})

test('two statements in one batch retain the first quote and account for both evidence spans', t => {
  const { store } = setup(t)
  const slot = semanticSlot('project', 'Test command')!
  const first = { ...rc, semanticTopic: 'Test command', slot, evidence: {seq: 7, start: 0, end: 25} }
  const repeat = { ...first, user_quote: 'Again: ' + rc.user_quote, evidence: {seq: 8, start: 3, end: 35} }
  const { entries: [ref], state } = store.saveAutomatic(domain, session, source, [first, repeat], undefined, undefined, [slot, slot])
  assert.equal(state, 'saved')
  assert.equal(store.read(domain, ref.id)?.user_quote, first.user_quote)
  const ranges = store.turnReviews.handledRanges([domain], session, source.turnId, source.storeId)
  assert.deepEqual(ranges.get(7), [[0, 25]])
  assert.deepEqual(ranges.get(8), [[3, 35]])
})

test('the same source occurrence cannot return a receipt for a different claim', t => {
  const { store } = setup(t)
  const slot = semanticSlot('project', 'Archive value')!
  const item = { ...rc, slot, semanticTopic: 'Archive value', action: 'north', user_quote: 'north or south',
    evidence: { seq: source.seq, start: 0, end: 14 } }
  const submit = (row: DraftItem) => store.saveAutomatic(domain, session, source, [row], undefined, undefined, [slot])
  const saved = submit(item)
  assert.equal(saved.state, 'saved')
  assert.deepEqual(submit({ ...item, action: 'south' }), { state: 'stale', entries: [] })
  assert.deepEqual(submit({ ...item, exceptions: 'only this week' }), { state: 'stale', entries: [] })
  assert.equal(store.read(domain, saved.entries[0].id)?.action, 'north')
  assert.deepEqual(submit(item), { state: 'duplicate', entries: saved.entries })
})

test('reopening cannot assign the identical submitted claim and source span to another resolved target and value', t => {
  const { store, profile } = setup(t)
  const user = { ...source, origin: 'user' as const }
  const proposed = semanticSlot('project', 'format')!
  const resolved = (topic: string, action: string): DraftItem => ({ ...rc, slot: semanticSlot('project', topic),
    semanticTopic: topic, action, user_quote: 'Switch from compact to extended.', evidence: { seq: user.seq, start: 0, end: 32 } })
  const original = resolved('document format', 'extended')
  const other = resolved('summary format', 'compact')
  const first = store.saveAutomatic(domain, session, user, [original], undefined, undefined, [proposed])
  assert.equal(first.state, 'saved')
  const reopened = new MemoryStore(profile)
  try {
    const submit = (item: DraftItem) => reopened.saveAutomatic(domain, session, user, [item], undefined, undefined, [proposed])
    assert.deepEqual(submit(other), { state: 'stale', entries: [] })
    assert.deepEqual(submit(original), { state: 'duplicate', entries: first.entries })
    assert.deepEqual(reopened.list(domain).map(rule => rule.action), ['extended'])
    assert.equal(submit({ ...other, user_quote: 'compact', evidence: { seq: user.seq, start: 12, end: 19 } }).state, 'saved',
      'a separate claim span can support a separately resolved fact')
  } finally { reopened.close() }
})

test('a withdrawn alias occurrence remains suppressed after pruning and reopening, while a new statement can be saved', t => {
  const { store, profile } = setup(t)
  const slot = semanticSlot('project', 'Test command')!
  const alias = semanticSlot('project', 'Integration entrypoint')!
  const item = { ...rc, slot, semanticTopic: 'Test command', keywords: ['Integration entrypoint'] }
  const repeat = { ...source, sessionId: 'second-session', seq: 12 }
  const [ref] = store.saveAutomatic(domain, session, source, [item], undefined, undefined, [slot]).entries
  assert.equal(store.saveAutomatic(domain, repeat.sessionId, repeat, [item], undefined, undefined, [alias]).state, 'duplicate')
  store.revoke(domain, ref.id, ref.rev)
  const db = connection(profile)
  try {
    db.prepare('UPDATE revisions SET retired=? WHERE domain=? AND id=?').run(Date.now() - 91 * 86400000, domain, ref.id)
    store.cards(domain, session)
    assert.equal(db.prepare('SELECT count(*) AS n FROM automatic_sources WHERE domain=? AND id=?').get(domain, ref.id)?.n, 0)
  } finally { db.close() }
  const reopened = new MemoryStore(profile)
  try {
    const proposal = { ...item, semanticTopic: 'Integration entrypoint', slot: alias }
    const save = (s: Source) => reopened.saveAutomatic(domain, s.sessionId, s, [proposal], undefined, undefined, [alias])
    assert.equal(save(repeat).state, 'stale')
    assert.equal(save({ ...repeat, seq: 13 }).state, 'saved')
  } finally { reopened.close() }
})

test('automatic_sources rows for a retired revision are pruned once its retention window elapses, but the slot stays protected', (t) => {
  const { store, profile } = setup(t)
  const first = store.saveAutomatic(
    domain,
    'sessA',
    { storeId: 'A', sessionId: 'sessA', turnId: 't1', seq: 10, time: 1000, origin: 'user' },
    [nameItem('小李')],
  )
  store.saveAutomatic(
    domain,
    'sessA',
    { storeId: 'A', sessionId: 'sessA', turnId: 't2', seq: 20, time: 2000, origin: 'user' },
    [nameItem('小王')],
  )
  const db = connection(profile)
  try {
    const rows = (rev: number) =>
      Number(
        db
          .prepare('SELECT count(*) AS n FROM automatic_sources WHERE domain=? AND id=? AND rev=?')
          .get(domain, first.entries[0].id, rev)?.n,
      )
    assert.ok(rows(1) > 0)
    db.prepare('UPDATE revisions SET retired=? WHERE domain=? AND id=? AND rev=1').run(
      Date.now() - 91 * 86400000,
      domain,
      first.entries[0].id,
    )
    store.cards(domain, 'sessA')
    assert.equal(rows(1), 0)
    assert.ok(rows(2) > 0) // the live head's own provenance row is untouched
    // The slot is still protected by the live head's own (never-pruned) provenance row: an older,
    // cross-stream replay of the superseded value is still rejected.
    const stale = store.saveAutomatic(
      domain,
      'sessB',
      { storeId: 'B', sessionId: 'sessB', turnId: 't', seq: 1, time: 1500, origin: 'user' },
      [nameItem('小李')],
    )
    assert.equal(stale.state, 'stale')
    assert.equal(store.read(domain, first.entries[0].id)?.action, '称呼用户为 小王')
  } finally {
    db.close()
  }
})

test('list()/read() and the episode-expiry guard stay index-driven, not scanning a domain\'s total history', (t) => {
  const { store } = setup(t)
  // Seed the exact shape store.ts's own retention sweep leaves behind: a large pile of blanked
  // superseded/revoked revisions plus one live head. `store.db` is reachable at runtime despite the
  // TS `private` annotation (type stripping erases it); this is the only way to seed at this scale
  // without paying the full saveAutomatic/review cost per row.
  const db = (store as unknown as { db: DatabaseSync }).db
  db.exec('BEGIN')
  db.prepare('INSERT OR IGNORE INTO memory_domains(domain) VALUES(?)').run(domain)
  db.prepare(
    `INSERT INTO proposals(domain,id,session,turn,source,items,created,rev,epoch,digest,idem,state)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(domain, 'p-seed', session, '0', '{}', '[]', Date.now(), 1, 0, 'digest-seed', 'idem-seed', 'confirmed')
  const insRev = db.prepare(
    `INSERT INTO revisions(domain,id,rev,batch,previous,family,slot,action,condition,paths,payload,confirmed,state,fingerprint)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  )
  const insEv = db.prepare('INSERT INTO evidence(domain,id,rev,type,quote,source) VALUES(?,?,?,?,?,?)')
  const total = 40_000
  for (let i = 0; i < total; i++) {
    insRev.run(domain, 'mem-seed-' + i, 1, 'p-seed', null, 'fam-' + i, null, 'echo ' + i, '', '[]', '{}', Date.now() - 1000, 'revoked', 'fp-seed-' + i)
    insEv.run(domain, 'mem-seed-' + i, 1, 'receipt', '', '{}')
  }
  const live = 'mem-live'
  const livePayload = JSON.stringify({ action: 'live action', when: '', exceptions: '', paths: [], conflicts_with_repo_guidance: false })
  insRev.run(domain, live, 1, 'p-seed', null, 'fam-live', null, 'live action', '', '[]', livePayload, Date.now(), 'confirmed', 'fp-live')
  insEv.run(domain, live, 1, 'user_quote', 'live quote', '{}')
  db.prepare('INSERT INTO heads(domain,id,rev) VALUES(?,?,?)').run(domain, live, 1)
  db.exec('COMMIT')
  // Correctness: only the one live head comes back, regardless of the pile of blanked history.
  assert.deepEqual(store.list(domain).map((r) => r.id), [live])
  assert.equal(store.read(domain, live)?.action, 'live action')
  // Performance: a generous, non-timing-fragile threshold. Measured on this machine, at this same
  // 40,000-row scale: ~0.05-0.12ms/call fixed (CROSS JOIN in headQuery; INDEXED BY in
  // expireEpisodes) vs. ~6.5-24ms/call with either hint reverted -- a >100x gap either way, so a
  // 2ms threshold has wide margin on both sides without depending on a fast/idle machine.
  const time = (fn: () => void, iters: number) => {
    const start = process.hrtime.bigint()
    for (let i = 0; i < iters; i++) fn()
    return Number(process.hrtime.bigint() - start) / 1e6 / iters
  }
  assert.ok(time(() => store.list(domain), 10) < 2, 'list() regressed to a full-history scan')
  assert.ok(time(() => store.read(domain, live), 10) < 2, 'read() regressed to a full-history scan')
})

test('clear-quote uses CAS, clears all revisions and exact pending source spans while preserving unrelated rows',t => {
  const {store,profile} = setup(t)
  const evidence = {seq:source.seq,start:1,end:21}
  const old = insertOne(store,domain,{...rc,evidence},source.seq)
  const now = revise(store,old,{...row(rc.when,'just integration'),evidence:{seq:8,start:10,end:25}},8)
  const other = insertOne(store,'borealis',{...rc,evidence},source.seq)
  const keep = {...night,evidence:{seq:source.seq,start:25,end:48}}
  const mixed = store.propose(domain,session,source,[{...row('同一原话的另一种写法','make test'),evidence},keep])
  const replace = store.propose(domain,session,{...source,seq:93},[{...row(rc.when,'make next'),replace:now}])
  assert.throws(()=>store.clearQuote(domain,now.id,1,session),hasCode('conflict'))
  assert.throws(()=>store.clearQuote('borealis',now.id,2,session),hasCode('not_found'))
  store.clearQuote(domain,now.id,2,session)
  const db = connection(profile)
  try {
    for (const rev of [1,2]) {
      const erased = body(db,domain,now.id,rev)
      assert.equal(erased.type,'receipt')
      assert.equal(erased.quote,'')
      assert.equal(erased.source,'{}')
      assert.equal(JSON.parse(String(erased.payload)).evidence,undefined)
    }
    assert.equal(store.read(domain,now.id,2)?.action,'just integration')
    assert.equal(body(db,'borealis',other.id,1).quote,rc.user_quote)
    const preserved = store.proposal(domain,session,mixed.id)!
    assert.equal(preserved.revision,mixed.revision+1)
    assert.equal(preserved.state,'pending')
    assert.deepEqual(preserved.items,[keep])
    assert.throws(()=>accept(store,mixed),hasCode('conflict'))
    assert.equal(store.proposal(domain,session,replace.id)?.state,'cancelled')
    assert.equal(accept(store,preserved).entries.length,1)
  } finally {db.close()}
})

test('commit-time placement rolls back on failure and restores the exact receipt on retry',t => {
  const {store,profile} = setup(t)
  const p = store.propose(domain,session,source,[rc,night])
  const selected = [{index:0},{index:1}]
  const submit = (placement: (refs:{id:string;rev:number}[]) => {entries:{id:string;rev:number;indexed:boolean}[];displaced:string[]}) =>
    store.review(domain,session,p.id,p.revision,p.digest,selected,{decision:selected,placement})
  const cold = new MemoryStore(profile)
  try {
    assert.throws(()=>submit(refs=>{
      assert.equal(store.list(domain).length,refs.length)
      assert.deepEqual(cold.list(domain),[])
      throw Error('simulated_placement_failure')
    }),/simulated_placement_failure/u)
    assert.equal(store.epoch(domain),0)
    assert.deepEqual(cold.list(domain),[])
    assert.deepEqual(cold.keywordMatches([domain], 'integration'), [])
    assert.equal(cold.nextVectorJob(), undefined)
    assert.equal(cold.proposal(domain,session,p.id)?.state,'pending')
    const receipt = submit(refs=>({entries:refs.map((r,i)=>({...r,indexed:i===0})),displaced:['previous-indexed-id']}))
    assert.deepEqual(cold.keywordMatches([domain], 'integration').map(hit => hit.id), [receipt.entries[0].id])
    store.revoke(domain,receipt.entries[0].id,1)
    assert.deepEqual(cold.keywordMatches([domain], 'integration'), [])
    assert.deepEqual(cold.review(domain,session,p.id,p.revision,p.digest,[],{decision:selected}),receipt)
    assert.deepEqual(cold.proposal(domain,session,p.id)?.receipt,receipt)
    assert.throws(()=>cold.review(domain,session,p.id,p.revision,p.digest,[],{decision:'reject'}),hasCode('conflict'))
  } finally {cold.close()}
})

const nameItem = (name: string): DraftItem => ({
  action: '称呼用户为 ' + name,
  user_quote: '我叫' + name,
  when: '称呼用户时',
  paths: [],
  exceptions: '',
  conflicts_with_repo_guidance: false,
  slot: semanticSlot('global', '常用称呼')!,
})

test('automatic event commits atomically across a restart without human cards; provenance and replays are distinct', (t) => {
  const { store, profile } = setup(t)
  const user = { ...source, time: 100, origin: 'user' as const }
  const a = { ...nameItem('小李'), evidence: { seq: source.seq, start: 0, end: 4 } }
  const b = { ...night, evidence: { seq: source.seq, start: 7, end: 18 } }
  const db = connection(profile)
  try {
    db.exec(`CREATE TRIGGER fail_automatic_event BEFORE INSERT ON automatic_sources
      BEGIN SELECT RAISE(ABORT,'simulated_receipt_failure'); END`)
    assert.throws(() => store.saveAutomatic(domain, session, user, [a, b]), /simulated_receipt_failure/u)
    assert.deepEqual(store.list(domain), [])
    assert.deepEqual(store.cards(domain, session), [])
    assert.deepEqual(store.history(domain), [])
    db.exec('DROP TRIGGER fail_automatic_event')
    const result = store.saveAutomatic(domain, session, user, [a, b])
    assert.equal(result.state, 'saved')
    assert.equal(result.entries.length, 2)
    assert.equal(store.epoch(domain), 1)
    const cold = new MemoryStore(profile)
    try {
      const replay = cold.saveAutomatic(domain, session, user, [b, a])
      assert.equal(replay.state, 'duplicate')
      assert.deepEqual(new Set(replay.entries.map((r) => r.id)), new Set(result.entries.map((r) => r.id)))
      assert.deepEqual(cold.inbox(domain, session), [])
      assert.deepEqual(cold.cards(domain, session), [])
      assert.deepEqual(cold.turn(domain, session, user.turnId), [])
      assert.equal(cold.list('borealis').length, 0)
      assert.equal(
        cold.list(domain).every((r) => r.channel === 'automatic' && r.quoteType === 'user_quote'),
        true,
      )
      assert.deepEqual(
        cold.history(domain).map((e) => e.event),
        ['auto_save', 'auto_save'],
      )
      const batch = db.prepare('SELECT id FROM proposals').get()!
      assert.equal(cold.proposal(domain, session, String(batch.id)), undefined)
    } finally {
      cold.close()
    }
  } finally {
    db.close()
  }
})

test('new display names revise the canonical head; duplicate and stale events never undo a correction or forget', (t) => {
  const { store } = setup(t)
  const save = (seq: number, name: string, sessionId = session, time = seq) =>
    store.saveAutomatic(domain, sessionId, { ...source, sessionId, seq, time }, [nameItem(name)])
  const first = save(10, '小林'),
    rc = store.saveAutomatic(domain, session, { ...source, seq: 12 }, [rcItem('make one')])
  const changed = save(20, '小李', 's2', 20)
  assert.deepEqual(changed, { state: 'saved', entries: [{ id: first.entries[0].id, rev: 2 }] })
  assert.equal(store.read(domain, changed.entries[0].id)?.action, '称呼用户为 小李')
  assert.equal(save(10, '小林').state, 'stale')
  assert.equal(save(15, '小王').state, 'stale')
  assert.equal(save(2, '更早', 'older-session', 2).state, 'stale')
  assert.equal(save(21, '小李', 's2', 21).state, 'duplicate')
  const sameCondition = store.saveAutomatic(domain, session, { ...source, seq: 23 }, [rcItem('make two')])
  assert.notEqual(sameCondition.entries[0].id, rc.entries[0].id)
  store.revoke(domain, changed.entries[0].id, 2)
  assert.equal(save(21, '小李', 's2', 21).state, 'stale')
  assert.equal(save(20, '小李', 's2', 20).state, 'stale')
  assert.equal(store.list(domain).length, 2)
  const fresh = save(22, '小周', 's2', Date.now() + 1)
  assert.equal(fresh.state, 'saved')
  assert.notEqual(fresh.entries[0].id, changed.entries[0].id)
})

test('a personal-slot item with no timestamp at all can never silently revert an already-corrected slot', (t) => {
  const { store } = setup(t)
  const first = store.saveAutomatic(domain, 'sessA', { ...source, storeId: 'A', sessionId: 'sessA', seq: 10, time: 1000 }, [
    nameItem('小李'),
  ])
  store.saveAutomatic(domain, 'sessA', { ...source, storeId: 'A', sessionId: 'sessA', seq: 20, time: 2000 }, [
    nameItem('小王'),
  ])
  // A brand-new stream re-quotes the OLD (already-superseded) name, with no `time` field at all.
  const untimed = { storeId: 'B', sessionId: 'sessB', turnId: 't3', seq: 1, origin: 'user' as const }
  const reverted = store.saveAutomatic(domain, 'sessB', untimed, [nameItem('小李')])
  assert.equal(reverted.state, 'stale')
  assert.equal(store.read(domain, first.entries[0].id)?.action, '称呼用户为 小王')
  // The very first value for a slot has nothing to protect yet, so an untimed item can still seed it.
  const virgin = store.saveAutomatic('fresh-domain', 'sessC', { storeId: 'C', sessionId: 'sessC', turnId: 't1', seq: 1, origin: 'user' }, [
    nameItem('小周'),
  ])
  assert.equal(virgin.state, 'saved')
})

function rcItem(action: string) {
  return { ...row('同一场景', action), slot: undefined }
}

test('an old manual card is never implicitly committed; explicit /remember saves only a command receipt', (t) => {
  const { store } = setup(t)
  const p = store.propose(domain, session, source, [rc])
  assert.deepEqual(store.saveAutomatic(domain, session, source, [rc]), { state: 'stale', entries: [] })
  assert.equal(store.proposal(domain, session, p.id)?.state, 'pending')
  assert.equal(store.list(domain).length, 0)
  const explicit = store.saveAutomatic(domain, session, { ...source, seq: 17, origin: 'manual' }, [
    { ...night, user_quote: 'not a historical quote', evidence: { seq: 7, start: 10, end: 16 } },
  ])
  const manual = store.read(domain, explicit.entries[0].id)!
  assert.equal(manual.user_quote, '')
  assert.equal(manual.quoteType, 'receipt')
  assert.equal(manual.channel, 'user_command')
  assert.deepEqual(store.history(domain,manual.id).map(e => [e.event,e.outcome]),[['confirm','user_command']])
  assert.equal(manual.evidence, undefined)
  assert.equal(manual.source.origin, 'manual')
  assert.equal(store.cards(domain, session).length, 1)
})

test('independent writer processes converge on the newest display name regardless of lock acquisition order', async (t) => {
  const { store, profile } = setup(t)
  const worker = `
    import {MemoryStore} from ${JSON.stringify(new URL('../src/store.ts', import.meta.url).href)}
    const [profile,domain,source,item]=process.argv.slice(1)
    const store=new MemoryStore(profile), event=JSON.parse(source)
    process.send('ready')
    process.once('message',()=>{
      try {process.send(store.saveAutomatic(domain,event.sessionId,event,[JSON.parse(item)]))}
      finally {store.close();process.disconnect()}
    })
  `
  const jobs = [10, 20].map((seq) => {
    const event = { ...source, seq, time: seq, sessionId: 'session-' + seq }
    const proc = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        worker,
        profile,
        domain,
        JSON.stringify(event),
        JSON.stringify(nameItem('人' + seq)),
      ],
      { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
    )
    const exit = once(proc, 'exit')
    const ready = Promise.race([
      once(proc, 'message').then(([m]) => assert.equal(m, 'ready')),
      exit.then(() => {
        throw Error('writer failed to start')
      }),
    ])
    return { proc, exit, ready }
  })
  try {
    await Promise.all(jobs.map((j) => j.ready))
    const replies = jobs.map((j) => once(j.proc, 'message'))
    jobs.forEach((j) => j.proc.send('write'))
    const [older, newer] = (await Promise.all(replies)).map(([result]) => result)
    assert.ok(['saved', 'stale'].includes(older.state))
    assert.equal(newer.state, 'saved')
    await Promise.all(jobs.map((j) => j.exit))
    const [head, ...rest] = store.list(domain)
    assert.deepEqual(rest, [])
    assert.equal(head.action, '称呼用户为 人20')
    assert.equal(head.rev, older.state === 'saved' ? 2 : 1)
  } finally {
    jobs.forEach((j) => {
      if (j.proc.exitCode === null) j.proc.kill()
    })
  }
})

test('automatic policy epoch rejects a stale check and alternate quotes from an old event cannot revive a rule', (t) => {
  const { store } = setup(t)
  const initial = store.epoch(domain)
  const first = store.saveAutomatic(
    domain,
    session,
    source,
    [{ ...night, evidence: { seq: source.seq, start: 1, end: 10 } }],
    initial,
  )
  assert.throws(
    () => store.saveAutomatic(domain, session, { ...source, seq: 80 }, [rc], initial),
    hasCode('conflict'),
  )
  assert.equal(store.list(domain).length, 1)
  const ref = first.entries[0]
  store.revoke(domain, ref.id, ref.rev)
  const replay = store.saveAutomatic(
    domain,
    session,
    source,
    [{ ...night, user_quote: '更长的原始片段', evidence: { seq: source.seq, start: 0, end: 12 } }],
    store.epoch(domain),
  )
  assert.deepEqual(replay, { state: 'stale', entries: [] })
  assert.deepEqual(store.list(domain), [])
})

test('a stale (superseded) item in a saveAutomatic batch never discards its independently fresh batch-mate, in either order', (t) => {
  const { store } = setup(t)
  const one = { ...rc, evidence: { seq: source.seq, start: 0, end: 10 } }
  const original = store.saveAutomatic(domain, session, source, [one]).entries[0]
  // Explicitly revise it, so resubmitting the original recording now points at a superseded revision.
  const revisedP = store.propose(domain, session, { ...source, seq: 50 }, [row(rc.when, 'just integration')])
  store.review(domain, session, revisedP.id, revisedP.revision, revisedP.digest, [
    { index: 0, replace: original },
  ])
  const two = { ...night, evidence: { seq: source.seq, start: 11, end: 21 } }
  const retry = store.saveAutomatic(domain, session, source, [one, two])
  assert.equal(retry.state, 'saved')
  assert.ok(store.list(domain).some((r) => r.action === night.action))
  // Order must not matter: a fresh item resolved earlier in the same loop must not be wiped out by
  // a stale sibling resolved later either.
  const three = { ...row('另一独立场景', 'make another'), evidence: { seq: source.seq + 2, start: 0, end: 5 } }
  const reordered = store.saveAutomatic(domain, session, { ...source, seq: source.seq + 2 }, [three, one])
  assert.equal(reordered.state, 'saved')
  assert.ok(store.list(domain).some((r) => r.action === 'make another'))
})

test('a suppressed (explicitly rejected) item in a saveAutomatic batch never discards an unrelated fresh item', (t) => {
  const { store } = setup(t)
  const blocked = { ...rc, evidence: { seq: source.seq, start: 0, end: 10 } }
  // The envelope seq differs from blocked's own evidence seq (propose()'s own doc comment: a batch
  // can cite multiple messages, so each item binds its own source). Once reviewed, `items` is
  // blanked, so only the envelope seq -- not blocked's evidence seq -- could still match a future
  // card lookup; this isolates the rejection-suppression path from the (intentionally separate) card check.
  const p = store.propose(domain, session, { ...source, seq: 999 }, [blocked])
  store.review(domain, session, p.id, p.revision, p.digest, [])
  assert.equal(store.proposal(domain, session, p.id)?.state, 'rejected')
  const fresh = { ...night, evidence: { seq: source.seq, start: 11, end: 21 } }
  const result = store.saveAutomatic(domain, session, source, [blocked, fresh])
  assert.equal(result.state, 'saved')
  assert.ok(store.list(domain).some((r) => r.action === night.action))
  assert.ok(!store.list(domain).some((r) => r.action === rc.action))
})

test('a pending manual card still holds its entire automatic event by design, unlike the per-item skips above', (t) => {
  const { store } = setup(t)
  const p = store.propose(domain, session, source, [rc])
  const fresh = { ...night, evidence: { seq: source.seq, start: 11, end: 21 } }
  const result = store.saveAutomatic(domain, session, source, [rc, fresh])
  assert.deepEqual(result, { state: 'stale', entries: [] })
  assert.equal(store.list(domain).length, 0)
  assert.equal(store.proposal(domain, session, p.id)?.state, 'pending')
})

test('mixed profile turns independently correct, order, and withdraw each of the three canonical preferences', (t) => {
  const { store } = setup(t)
  const preference = (slot: string, action: string): DraftItem => ({
    ...nameItem(''),
    slot,
    action,
    user_quote: action,
    when: '对话时',
  })
  const language = (lang: string) => preference(semanticSlot('global', '语言')!, lang)
  const style = (format: string) => preference(semanticSlot('global', '格式')!, format)
  const save = (seq: number, rows: DraftItem[]) =>
    store.saveAutomatic(domain, session, { ...source, seq, time: seq }, rows)
  const bySlot = () => Object.fromEntries(store.list(domain).map((r) => [r.slot!, r]))
  // Identical rendered fields can legitimately belong to different canonical slots.
  assert.equal(save(10, [nameItem('小林'), language('待商定'), style('待商定')]).entries.length, 3)
  const before = bySlot()
  assert.equal(save(30, [style('简洁')]).state, 'saved')
  const mixed = save(20, [style('详细'), language('中文'), nameItem('小周')])
  assert.equal(mixed.state, 'saved')
  assert.equal(mixed.entries.length, 2)
  const now = bySlot()
  for (const slot of [semanticSlot('global', '常用称呼')!, semanticSlot('global', '语言')!, semanticSlot('global', '格式')!].sort()) {
    assert.equal(now[slot].id, before[slot].id)
    assert.equal(now[slot].rev, 2)
  }
  assert.equal(now[semanticSlot('global', '常用称呼')!].action, '称呼用户为 小周')
  assert.equal(now[semanticSlot('global', '语言')!].action, '中文')
  assert.equal(now[semanticSlot('global', '格式')!].action, '简洁')
  const languageHead = now[semanticSlot('global', '语言')!]
  store.revoke(domain, languageHead.id, languageHead.rev, session)
  assert.deepEqual(save(20, [language('中文')]), { state: 'stale', entries: [] })
  assert.equal(save(31, [style('正式')]).state, 'saved')
  assert.equal(bySlot()[semanticSlot('global', '常用称呼')!].rev, 2)
  assert.deepEqual(Object.keys(bySlot()).sort(), [semanticSlot('global', '常用称呼')!, semanticSlot('global', '格式')!].sort())
  const direct = style('客观')
  const candidate = store.propose(domain, session, { ...source, seq: 32 }, [direct])
  assert.throws(() => accept(store, candidate), hasCode('conflict'))
  const ref = bySlot()[semanticSlot('global', '格式')!]
  const manual = store.propose(domain, session, { ...source, seq: 33 }, [{ ...direct, slot: undefined }])
  assert.throws(
    () =>
      store.review(domain, session, manual.id, manual.revision, manual.digest, [
        { index: 0, replace: { id: ref.id, rev: 2 } },
      ]),
    hasCode('conflict'),
  )
  const correction = store.review(domain, session, manual.id, manual.revision, manual.digest, [
    { index: 0, replace: ref },
  ])
  assert.equal(store.read(domain, correction.entries[0].id)?.slot, semanticSlot('global', '格式')!)
})

test('the new memory schema rejects an earlier profile without rewriting its records', () => {
  const profile = tempDirectory('dsh-memory-old-schema-')
  new MemoryStore(profile).close()
  const path = join(profile, 'memory-bond', 'memory.sqlite')
  const old = new DatabaseSync(path)
  old.exec("PRAGMA user_version=3; CREATE TABLE previous_profile(value TEXT); INSERT INTO previous_profile VALUES('kept')")
  old.close()
  assert.throws(() => new MemoryStore(profile), hasCode('unsupported_schema'))
  const reopened = new DatabaseSync(path, {readOnly:true})
  try {
    assert.equal(reopened.prepare('SELECT value FROM previous_profile').get()?.value, 'kept')
    assert.equal(reopened.prepare('PRAGMA user_version').get()?.user_version, 3)
  } finally { reopened.close() }
})
