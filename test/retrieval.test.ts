import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import test, { type TestContext } from 'node:test'
import { MemoryStore } from '../src/store.ts'
import type { DraftItem, Source, Rule } from '../src/store.ts'
import { Retrieval, newSearchTrace } from '../src/retrieval.ts'
import { encoderId, SentenceEncoder, type Encoder } from '../src/encoder.ts'

// Exercise SQLite and ranking with deterministic vectors. Host verification uses the optional ONNX models.
const domain = 'proj'

function fixture(t: TestContext) {
  const profile = mkdtempSync(join(tmpdir(), 'retrieval-test-'))
  const store = new MemoryStore(profile)
  t.after(() => {
    store.close()
    rmSync(profile, { recursive: true, force: true })
  })
  return store
}
let seq = 0
function insert(store: MemoryStore, draft: Partial<DraftItem> & { action: string }): Rule {
  seq += 1
  const source: Source = { storeId: 's', sessionId: 'sess', turnId: 't' + seq, seq, origin: 'manual' }
  const item: DraftItem = {
    user_quote: '',
    when: '',
    exceptions: '',
    paths: [],
    conflicts_with_repo_guidance: false,
    ...draft,
  }
  const { id, rev } = store.commitManual(domain, 'sess', source, item).entries[0]
  return store.read(domain, id, rev)!
}
const row = (rule: Rule) => ({ rule, domain })

test('reopening a profile backfills label lookup from current heads and consent cleanup removes all aliases', t => {
  const profile = mkdtempSync(join(tmpdir(),'memory-topic-migration-'))
  t.after(() => rmSync(profile,{recursive:true,force:true}))
  const old = new MemoryStore(profile)
  const retired = insert(old,{action:'closed', semanticTopic:'retired topic',keywords:['retired alias']})
  const active = insert(old,{action:'open', semanticTopic:'active topic',keywords:['ＦＩＬＥ　Tag']})
  old.revoke(domain,retired.id,retired.rev)
  old.close()
  const raw = new DatabaseSync(join(profile,'memory-bond','memory.sqlite'))
  raw.exec(`DROP TRIGGER queue_legacy_topic_insert; DROP TRIGGER queue_legacy_topic_update; DROP TRIGGER retire_topic_labels;
    DROP TABLE memory_unindexed_topics; DROP TABLE memory_topic_labels; DROP INDEX memory_scope_vector_models`)
  raw.close()
  const upgraded = new MemoryStore(profile)
  try {
    assert.deepEqual(upgraded.topicRefs(domain,'RETIRED ALIAS'),[])
    assert.deepEqual(upgraded.topicRefs(domain,'file  tag'),[{domain,id:active.id,rev:active.rev}])
    // A writer can publish a head without updating its derived labels. The other
    // connection must be able to look it up before the index has been backfilled.
    const writer = new DatabaseSync(join(profile,'memory-bond','memory.sqlite'))
    try {
      writer.exec(`BEGIN IMMEDIATE; DELETE FROM memory_topic_labels;
        UPDATE heads SET rev=rev WHERE id=(SELECT id FROM revisions WHERE state='confirmed' LIMIT 1); COMMIT`)
      assert.deepEqual(upgraded.topicRefs(domain,'file TAG'),[{domain,id:active.id,rev:active.rev}])
      assert.equal(writer.prepare('SELECT count(*) AS n FROM memory_unindexed_topics').get()?.n,1)
      const other = new MemoryStore(profile)
      try { assert.deepEqual(other.topicRefs(domain,'file tag'),[{domain,id:active.id,rev:active.rev}]) }
      finally { other.close() }
      assert.equal(writer.prepare('SELECT count(*) AS n FROM memory_unindexed_topics').get()?.n,0)
    } finally { writer.close() }
    upgraded.clear(domain,active.id,active.rev)
    assert.deepEqual(upgraded.topicRefs(domain,'file tag'),[])
    const check = new DatabaseSync(join(profile,'memory-bond','memory.sqlite'),{readOnly:true})
    try { assert.equal(check.prepare('SELECT COUNT(*) AS n FROM memory_topic_labels').get()?.n,0) }
    finally { check.close() }
  } finally { upgraded.close() }
})

// A unit query vector [1, 0] makes dot(query, [cos, sin]) === cos exactly, so tests can pick
// the exact cosine a stubbed document should produce relative to the (also stubbed) query.
const vec = (cos: number) => new Float32Array([cos, Math.sqrt(Math.max(0, 1 - cos * cos))])
const zhInstruction = '为这个句子生成表示以用于检索相关文章：'
const enInstruction = 'Represent this sentence for searching relevant passages: '
function stub(vectorFor: (text: string) => Float32Array | undefined) {
  const calls: { lang: 'en' | 'zh'; texts: string[] }[] = []
  const encoder: Encoder = {
    async encode(lang, texts) {
      calls.push({ lang, texts })
      return texts.map((text) => {
        if (text.startsWith(zhInstruction) || text.startsWith(enInstruction)) return vec(1) // the query itself
        const v = vectorFor(text)
        if (!v) throw new Error('stub encoder got an unexpected text: ' + text)
        return v
      })
    },
    close() {},
  }
  return { encoder, calls }
}

test('keyword mode ranks by lexical overlap and never calls the encoder', async (t) => {
  const store = fixture(t)
  const match = insert(store, { action: '部署前先执行数据库迁移脚本' })
  const other = insert(store, { action: '代码评审时检查命名规范' })
  const rows = [row(match), row(other)]
  const encoder: Encoder = {
    async encode() {
      throw new Error('keyword mode must never call the encoder')
    },
    close() {},
  }
  const hits = await new Retrieval(store, encoder).search(rows, '数据库迁移', 'keyword')
  assert.deepEqual(
    hits.map((r) => r.id),
    [match.id],
  )
})

test('an exact mem-<id> or mem-<id>@rev query bypasses ranking regardless of content', async (t) => {
  const store = fixture(t)
  const a = insert(store, { action: '与查询完全无关的内容甲' })
  const b = insert(store, { action: '与查询完全无关的内容乙' })
  const rows = [row(a), row(b)]
  const retrieval = new Retrieval(store, { encode: async () => [], close() {} })
  assert.deepEqual((await retrieval.search(rows, a.id, 'keyword')).map((r) => r.id), [a.id])
  assert.deepEqual(
    (await retrieval.search(rows, a.id + '@' + a.rev, 'keyword')).map((r) => r.id),
    [a.id],
  )
  assert.deepEqual(await retrieval.search(rows, a.id + '@999', 'keyword'), [])
})

test('a blank query returns every eligible row unranked', async (t) => {
  const store = fixture(t)
  const a = insert(store, { action: '甲规则' })
  const b = insert(store, { action: '乙规则' })
  const rows = [row(a), row(b)]
  const retrieval = new Retrieval(store, { encode: async () => [], close() {} })
  assert.deepEqual(
    (await retrieval.search(rows, '   ', 'keyword')).map((r) => r.id),
    [a.id, b.id],
  )
})

test('no eligible rows returns no results without consulting the encoder', async (t) => {
  const store = fixture(t)
  const retrieval = new Retrieval(store, {
    encode: async () => {
      throw new Error('must not be called when there is nothing to rank')
    },
    close() {},
  })
  assert.deepEqual(await retrieval.search([], 'anything', 'hybrid'), [])
})

test('tied keyword scores sort by rule id', async (t) => {
  const store = fixture(t)
  // Both share the exact same tokens relative to the query, so BM25 ties exactly.
  const z = insert(store, { action: 'shared topic keyword overlap', when: 'zzz' })
  const a = insert(store, { action: 'shared topic keyword overlap', when: 'aaa' })
  const rows = [row(z), row(a)]
  const retrieval = new Retrieval(store, { encode: async () => [], close() {} })
  const hits = await retrieval.search(rows, 'shared topic keyword overlap', 'keyword')
  const [first, second] = [z, a].sort((x, y) => x.id.localeCompare(y.id))
  assert.deepEqual(
    hits.map((r) => r.id),
    [first.id, second.id],
  )
})

test('ranked condition checks retain all close alternatives and positive hits with the same subject and topic', async t => {
  const store = fixture(t)
  const retrieval = new Retrieval(store, { encode: async () => [], close() {} })
  const base = { subject: 'Build', semanticTopic: 'release', paths: ['Src', 'docs'] }
  const lead = insert(store, { ...base, action: 'make Release' })
  const reordered = insert(store, { ...base, action: 'make docs', paths: ['docs', 'Src'] })
  const sameAction = insert(store, { ...base, action: lead.action, exceptions: 'during a freeze' })
  const otherTeam = insert(store, { ...base, subject: 'Finance', action: 'send a report', when: 'after review' })
  const near = insert(store, { action: 'make verify', when: 'before signing' })
  const boundary = insert(store, { ...base, semanticTopic: 'packaging', action: 'make release', paths: ['src', 'docs'] })
  const distant = insert(store, { action: 'send an update', when: 'during a freeze' })
  const sameTopic = insert(store, { ...base, subject: 'ＢＵＩＬＤ', semanticTopic: ' Release ', action: 'make stage', exceptions: 'during a freeze' })
  const unmatched = insert(store, { ...base, action: 'make staging', exceptions: 'at night' })
  const scores = [100, 99, 98, 97, 95, 90, 89, 10, 0]
  const rules = [lead, reordered, sameAction, otherTeam, near, boundary, distant, sameTopic, unmatched]
  const hits = rules.map(({ id, rev }, i) => ({ id, rev, domain, score: scores[i] }))
  const trace = newSearchTrace()
  const result = await retrieval.search(rules.map(row), 'release', 'keyword', {}, trace, hits)
  assert.deepEqual(result, rules.slice(0, -1))
  assert.equal(trace.match, 'ranked')
  assert.deepEqual(trace.conditionCandidates, [lead, reordered, sameAction, near, boundary, sameTopic].map(({ id, rev }) => ({ domain, id, rev })))

  const mixed = [lead, reordered, sameAction]
  await retrieval.search(mixed.map(row), 'release', 'keyword', {}, trace, hits)
  assert.deepEqual(trace.conditionCandidates, mixed.map(({ id, rev }) => ({ domain, id, rev })))

  await retrieval.search([row(lead), row(reordered)], 'release', 'keyword', {}, trace, hits)
  assert.equal(trace.conditionCandidates, undefined)
  await retrieval.search([row(lead), row(sameAction)], 'release', 'keyword', {}, trace, hits)
  assert.equal(trace.conditionCandidates, undefined)
  await retrieval.search([row(lead), row(distant)], 'release', 'keyword', {}, trace, hits)
  assert.equal(trace.conditionCandidates, undefined)
})

test('an exact alias collision can require different actions under different conditions even without a scored match', async t => {
  const store = fixture(t)
  const retrieval = new Retrieval(store, { languages: [], encode: async () => [], close() {} })
  const base = { subject: 'Build', keywords: ['release policy'] }
  const manual = insert(store, { ...base, action: 'sign manually', semanticTopic: 'signing' })
  const ci = insert(store, { ...base, action: 'use the pipeline', semanticTopic: 'pipeline', when: 'in CI' })
  const trace = newSearchTrace()
  const result = await retrieval.search([row(manual), row(ci)], 'unmatched', undefined,
    { subject: 'Build', topic: 'release policy' }, trace, [])
  assert.equal(trace.match, 'ambiguous')
  assert.equal(result.length, 2)
  assert.deepEqual(trace.conditionCandidates, result.map(({ id, rev }) => ({ domain, id, rev })))
})

test('semantic mode includes a document only once its cosine reaches the 0.45 threshold', async (t) => {
  const store = fixture(t)
  const above = insert(store, { action: 'above threshold marker-above' })
  const below = insert(store, { action: 'below threshold marker-below' })
  const rows = [row(above), row(below)]
  const { encoder } = stub((text) => {
    if (text.includes('marker-above')) return vec(0.46)
    if (text.includes('marker-below')) return vec(0.44)
  })
  const retrieval = new Retrieval(store, encoder)
  for (const r of rows) await retrieval.vectors.indexRule(r)
  const hits = await retrieval.search(rows, 'anything', 'semantic')
  assert.deepEqual(
    hits.map((r) => r.id),
    [above.id],
  )
})

test('hybrid mode adds 0.9x the semantic score on top of keyword evidence; each mode alone would miss one side', async (t) => {
  const store = fixture(t)
  const lexical = insert(store, { action: 'use database migration scripts marker-lex for releases' })
  const semanticOnly = insert(store, { action: 'payment gateway health check runbook marker-sem' })
  const rows = [row(lexical), row(semanticOnly)]
  const { encoder } = stub((text) => {
    if (text.includes('marker-lex')) return vec(0.2) // below 0.45: no semantic credit at all
    if (text.includes('marker-sem')) return vec(0.9) // well above 0.45
  })
  const retrieval = new Retrieval(store, encoder)
  for (const r of rows) await retrieval.vectors.indexRule(r)
  const query = 'database migration scripts'
  assert.deepEqual(
    (await retrieval.search(rows, query, 'keyword')).map((r) => r.id),
    [lexical.id],
  )
  assert.deepEqual(
    (await retrieval.search(rows, query, 'semantic')).map((r) => r.id),
    [semanticOnly.id],
  )
  assert.deepEqual(
    (await retrieval.search(rows, query, 'hybrid')).map((r) => r.id).sort(),
    [lexical.id, semanticOnly.id].sort(),
  )
})

test('foreground review admits lexical hits and semantic-only hits with just a secondary passage indexed', async t => {
  const store = fixture(t)
  const lexical = insert(store, {action:'Update the zebra document before merging'})
  const partial = insert(store, {action:'Tidy the folder; check the name'})
  const unrelated = insert(store, {action:'Rotate the certificates'})
  const retrieval = new Retrieval(store, stub(() => vec(1)).encoder)
  const passage = 'Tidy the folder'
  store.cacheVector(domain,partial.id,partial.rev,encoderId('en')+'/passage-1',
    createHash('sha256').update(passage).digest('hex'),vec(1))
  const query = 'zebra'
  const lexicalHits = retrieval.keywordHits([domain],query,{})
  const candidates = retrieval.reviewRefs([domain],query,{},lexicalHits)
  assert.deepEqual(candidates.map(r=>r.id).sort(),[lexical.id,partial.id].sort())
  assert.ok(!candidates.some(r=>r.id === unrelated.id))
  const single = t.mock.method(store,'headVectors',()=>{throw Error('ranking should batch vector reads')})
  const batches = t.mock.method(store,'headVectorsMany')
  const result = await retrieval.search(store.readMany(domain,candidates).map(row),query,undefined,{},newSearchTrace(),lexicalHits)
  assert.deepEqual(result.map(r=>r.id).sort(),[lexical.id,partial.id].sort())
  assert.equal(single.mock.callCount(),0)
  assert.equal(batches.mock.callCount(),1)
})

test('a query only takes the semantic path for documents sharing its own detected language', async (t) => {
  const store = fixture(t)
  const en = insert(store, { action: 'restart the payment gateway to restore availability marker-en' })
  const zh = insert(store, { action: '重启网关可以快速恢复服务可用性 marker-zh' })
  const rows = [row(en), row(zh)]
  const { encoder, calls } = stub((text) => {
    if (text.includes('marker-en')) return vec(0.9)
    if (text.includes('marker-zh')) return vec(0.9)
  })
  const retrieval = new Retrieval(store, encoder)

  for (const r of rows) await retrieval.vectors.indexRule(r)
  calls.length = 0
  const zhHits = await retrieval.search(rows, '网关重启恢复服务', 'semantic')
  assert.deepEqual(
    zhHits.map((r) => r.id),
    [zh.id],
  )
  assert.ok(
    calls.every((c) => c.texts.every((text) => !text.includes('marker-en'))),
    'the english document must never reach the encoder for a chinese query',
  )

  calls.length = 0
  const enHits = await retrieval.search(rows, 'restart gateway to restore availability', 'semantic')
  assert.deepEqual(
    enHits.map((r) => r.id),
    [en.id],
  )
  assert.ok(
    calls.every((c) => c.texts.every((text) => !text.includes('marker-zh'))),
    'the chinese document must never reach the encoder for an english query',
  )
})

test('a mixed-script query can retrieve from an English index even when it also contains Chinese', async (t) => {
  const store = fixture(t)
  const en = insert(store, { action: 'investigate payment gateway outage via rollback runbook marker-en' })
  const rows = [row(en)]
  const { encoder, calls } = stub(() => vec(0.9))
  const retrieval = new Retrieval(store, encoder)
  await retrieval.vectors.indexRule(rows[0])
  calls.length = 0
  const hits = await retrieval.search(rows, 'failure 如何处理', 'semantic')
  assert.deepEqual(
    hits.map((r) => r.id),
    [en.id],
  )
  assert.deepEqual(calls.map(call => call.lang), ['en'])
})

test('a same-language paraphrase contributes lexical and semantic matches without reducing the primary score', async t => {
  const store = fixture(t)
  const first = row(insert(store, {action: 'migration test'}))
  const second = row(insert(store, {action: 'restore audit'}))
  const rows = [first, second]
  const retrieval = new Retrieval(store, {async encode(_lang, texts) {
    return texts.map(text => text.includes('migration') || text.includes('move') ? vec(1) : vec(0))
  }, close() {}})
  for (const item of rows) await retrieval.vectors.indexRule(item)
  for (const mode of ['keyword', 'semantic'] as const) {
    const query = mode === 'keyword' ? 'migration' : 'move'
    const found = await retrieval.search(rows, query, mode, {alternateQuery:'restore'})
    assert.deepEqual(new Set(found.map(hit => hit.id)), new Set(rows.map(item => item.rule.id)))
  }
})

function writeWorkerFixture(dir: string, filename: string, source: string) {
  const path = join(dir, filename)
  writeFileSync(path, source)
  return pathToFileURL(path)
}

test(
  'encode() times out and replaces a worker that received a request but never answered it',
  { timeout: 15000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'retrieval-worker-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const marker = join(dir, 'hung-once')
    const workerUrl = writeWorkerFixture(
      dir,
      'hang-once.mjs',
      `import { parentPort } from 'node:worker_threads'
import { existsSync, writeFileSync } from 'node:fs'
const marker = ${JSON.stringify(marker)}
// Hangs on the very first message any worker spawned from this file ever receives (simulating
// a stalled, not crashed, inference call); a worker started after that keeps answering normally.
parentPort.on('message', (m) => {
  if (!existsSync(marker)) {
    writeFileSync(marker, '1')
    return
  }
  parentPort.postMessage({ id: m.id, vectors: m.texts.map(() => new Float32Array([1, 0])) })
})
`,
    )
    // The same deadline bounds the replacement worker's first answer: leave room for a start on a busy machine.
    const encoder = new SentenceEncoder(workerUrl, 1500, Infinity)
    t.after(() => encoder.close())
    await assert.rejects(() => encoder.encode('en', ['x']), /embedding_unavailable/)
    const [v] = await encoder.encode('en', ['y'])
    assert.deepEqual(Array.from(v), [1, 0])
  },
)

test(
  'an idle encoder unloads its worker and reloads a fresh one on the next encode() call',
  { timeout: 5000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'retrieval-worker-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const counter = join(dir, 'spawns')
    const workerUrl = writeWorkerFixture(
      dir,
      'counting.mjs',
      `import { parentPort } from 'node:worker_threads'
import { appendFileSync } from 'node:fs'
// Marks every time a fresh copy of this worker starts, so the test can tell a genuinely new
// worker served the second call rather than the same (never-unloaded) one answering twice.
appendFileSync(${JSON.stringify(counter)}, 'x')
parentPort.on('message', (m) => {
  parentPort.postMessage({ id: m.id, vectors: m.texts.map(() => new Float32Array([1, 0])) })
})
`,
    )
    const encoder = new SentenceEncoder(workerUrl, 5000, 50)
    t.after(() => encoder.close())
    await encoder.encode('en', ['x'])
    assert.equal(readFileSync(counter, 'utf8').length, 1)
    await new Promise((r) => setTimeout(r, 400))
    await encoder.encode('en', ['y'])
    assert.equal(readFileSync(counter, 'utf8').length, 2, 'a second worker process must have started')
  },
)

test('a cold semantic index returns immediately; incomplete coverage preserves cached matches', async (t) => {
  const store = fixture(t)
  const cached = insert(store, { action: 'alpha bravo charlie' })
  const fresh = insert(store, { action: 'delta echo foxtrot' })
  const rows = [row(cached), row(fresh)]
  const { encoder, calls } = stub(() => vec(0.9))
  const retrieval = new Retrieval(store, encoder)
  const cold = newSearchTrace()
  const hits = await retrieval.search(rows, 'alpha', 'hybrid', {}, cold)
  assert.deepEqual(hits.map(r => r.id), [cached.id])
  assert.equal(cold.coverage, 'missing')
  assert.equal(calls.length, 0)
  await retrieval.vectors.indexRule(row(cached))
  calls.length = 0
  const partial = newSearchTrace()
  const matches = await retrieval.search(rows, 'golf hotel india', 'semantic', {}, partial)
  assert.deepEqual(matches.map(r => r.id), [cached.id])
  assert.equal(partial.coverage, 'partial')
  assert.deepEqual(calls.map(c => c.texts), [[enInstruction + 'golf hotel india']])
  await retrieval.vectors.indexRule(row(fresh))
  const full = newSearchTrace()
  assert.equal((await retrieval.search(rows, 'golf', 'semantic', {}, full)).length, 2)
  assert.equal(full.coverage, 'complete')
})

test('query encoder failure is reported in hybrid and explicit semantic searches', async (t) => {
  const store = fixture(t)
  const rows = [row(insert(store, { action: 'deploy database migration' }))]
  await new Retrieval(store, stub(() => vec(0.9)).encoder).vectors.indexRule(rows[0])
  const retrieval = new Retrieval(store, {encode: async () => { throw Error('worker failure') }, close() {}})
  const trace = newSearchTrace()
  const hits = await retrieval.search(rows, 'database', 'hybrid', {}, trace)
  assert.equal(hits[0].id, rows[0].rule.id)
  assert.equal(hits.degraded, true)
  assert.equal(trace.coverage, 'unavailable')
  await assert.rejects(() => retrieval.search(rows, 'database', 'semantic'), /embedding_unavailable/)
})

test('model-supplied subject and topic/alias fast path requires a unique exact visible pair', async (t) => {
  const store = fixture(t)
  const first = insert(store, { action: 'use orchid paper', subject: 'A team', semanticTopic: 'receipts', keywords: ['ledger cover'] })
  const second = insert(store, { action: 'use cream paper', subject: 'B team', semanticTopic: 'receipts' })
  const rows = [row(first), row(second)]
  const { encoder, calls } = stub(() => vec(0.9))
  const retrieval = new Retrieval(store, encoder)
  const trace = newSearchTrace()
  const options = { subject: 'Ａ   TEAM', topic: 'LEDGER COVER' }
  assert.deepEqual((await retrieval.search(rows, 'what color?', undefined, options, trace)).map(r => r.id), [first.id])
  assert.equal(trace.match, 'exact_topic')
  assert.equal(trace.coverage, undefined)
  assert.equal(calls.length, 0)
  const ambiguousRow = insert(store, { action: 'ask purchasing for the next edition', subject:'A team', semanticTopic:'purchasing', keywords:['ledger cover'] })
  const ambiguous = newSearchTrace()
  const tied = await retrieval.search([...rows, row(ambiguousRow)], 'what color?', undefined, options, ambiguous)
  assert.equal(ambiguous.match, 'ambiguous')
  assert.equal(ambiguous.conditionCandidates, undefined)
  assert.deepEqual(tied.map(r => r.id).sort(), [first.id,ambiguousRow.id].sort())
  const explicit = newSearchTrace()
  await retrieval.search(rows, 'what color?', 'keyword', options, explicit)
  assert.equal(explicit.match, 'ranked')
  const partial = newSearchTrace()
  await retrieval.search(rows, 'receipts', undefined, {subject:'A team', topic:'receipt'}, partial)
  assert.equal(partial.match, 'ranked')
  assert.equal((await retrieval.search(rows, 'paper', 'keyword', {subject:'C team'})).length, 0)
})

test('late passage encoding cannot republish a revoked revision', async (t) => {
  const store = fixture(t)
  const rule = insert(store, {action:'the superseded action'})
  let release!: () => void, started!: () => void
  const gate = new Promise<void>(r => {release=r})
  const begun = new Promise<void>(r => {started=r})
  const cache = t.mock.method(store,'cacheVector')
  const retrieval = new Retrieval(store,{
    async encode(_lang,texts) { started(); await gate; return texts.map(() => vec(1)) }, close() {},
  })
  const indexing = retrieval.vectors.indexRule(row(rule))
  await begun
  store.revoke(domain,rule.id,rule.rev,'sess')
  release()
  await indexing
  assert.equal(cache.mock.callCount(),0)
})

test('startup drains existing heads and later commits queue only missing passages', async (t) => {
  const store = fixture(t)
  const existing = insert(store, {action:'restart backlog'})
  const { encoder, calls } = stub(() => vec(0.9))
  const retrieval = new Retrieval(store,encoder)
  let cached!: () => void
  let written = new Promise<void>(r => {cached=r})
  const cache = store.cacheVector.bind(store)
  t.mock.method(store,'cacheVector',(...args: Parameters<typeof cache>) => { cache(...args); cached() })
  retrieval.vectors.start()
  try {
    await written
    written = new Promise<void>(r => {cached=r})
    const next = insert(store, {action:'second write'})
    await written
    const hits = await retrieval.search([row(existing),row(next)], 'different words','semantic')
    assert.equal(hits.length,2)
    assert.equal(calls.filter(c => c.texts.includes('restart backlog')).length,1)
  } finally { retrieval.close() }
})

test('a queued user query runs ahead of the remaining background backlog', async (t) => {
  const store = fixture(t)
  const existing = row(insert(store, {action:'indexed context'}))
  await new Retrieval(store,stub(() => vec(1)).encoder).vectors.indexRule(existing)
  insert(store,{action:'first unindexed document'})
  insert(store,{action:'second unindexed document'})
  let release!: () => void, started!: () => void
  const gate = new Promise<void>(r => {release=r})
  const begun = new Promise<void>(r => {started=r})
  const calls: string[][] = []
  const retrieval = new Retrieval(store,{
    async encode(_lang,texts) {
      calls.push(texts)
      if (calls.length === 1) { started(); await gate }
      return texts.map(() => vec(1))
    },
    close() {},
  })
  retrieval.vectors.start()
  try {
    await begun
    const query = retrieval.search([existing], 'paperwork','semantic')
    release()
    assert.equal((await query)[0].id,existing.rule.id)
    assert.deepEqual(calls[1],[enInstruction + 'paperwork'])
  } finally { retrieval.close() }
})

test('a failed background encode is retried without a foreground search or another write', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const store = fixture(t)
  const rule = insert(store,{action:'transient worker failure'})
  let attempts = 0
  const deferred = Promise.withResolvers<void>()
  const defer = store.deferVectorJob.bind(store)
  t.mock.method(store, 'deferVectorJob', (...args: Parameters<typeof defer>) => {
    defer(...args)
    deferred.resolve()
  })
  const cached = Promise.withResolvers<void>()
  const cache = store.cacheVector.bind(store)
  t.mock.method(store, 'cacheVector', (...args: Parameters<typeof cache>) => {
    cache(...args)
    cached.resolve()
  })
  const retrieval = new Retrieval(store,{
    async encode(_lang,texts) {
      if (++attempts === 1) throw Error('transient')
      return texts.map(() => vec(1))
    },
    close() {},
  })
  try {
    retrieval.vectors.start()
    await deferred.promise
    t.mock.timers.tick(4999)
    assert.equal(store.nextVectorJob(), undefined)
    assert.equal(attempts, 1)
    t.mock.timers.tick(1)
    await cached.promise
    assert.equal(attempts,2)
    assert.equal((await retrieval.search([row(rule)],'other wording','semantic'))[0].id,rule.id)
  } finally { retrieval.close() }
})

test('restoring a logical backup rebuilds passage embeddings from the restored head', async (t) => {
  const profile = mkdtempSync(join(tmpdir(),'retrieval-restore-'))
  t.after(() => rmSync(profile,{recursive:true,force:true}))
  const original = new MemoryStore(profile)
  const rule = insert(original,{action:'archived migration guide'})
  const backup = original.maintenance.backup(domain)
  original.close()
  rmSync(join(profile,'memory-bond','memory.sqlite'))

  const recovered = new MemoryStore(profile)
  const retrieval = new Retrieval(recovered,stub(() => vec(1)).encoder)
  let ready!: () => void
  const rebuilt = new Promise<void>(r => {ready=r})
  const cache = recovered.cacheVector.bind(recovered)
  t.mock.method(recovered,'cacheVector',(...args: Parameters<typeof cache>) => {cache(...args); ready()})
  try {
    retrieval.vectors.start()
    assert.equal(recovered.maintenance.restore(domain,backup.id,'operator').restored,1)
    await rebuilt
    const trace = newSearchTrace()
    const found = await retrieval.search([row(recovered.read(domain,rule.id)!)],'documentation updates','semantic',{},trace)
    assert.equal(found[0].id,rule.id)
    assert.equal(trace.coverage,'complete')
  } finally { retrieval.close(); recovered.close() }
})

test('FTS preserves mixed, short and punctuation substrings, scopes and current revisions', t => {
  const store = fixture(t)
  const previous = insert(store, { action: '香港特区，UTC+8', usage: 'proactive' })
  const other = insert(store, { action: '按需核对月末表格', usage: 'on_demand' })
  const ids = (q: string, scopes = [domain]) => store.keywordMatches(scopes, q).map(hit => hit.id)
  for (const q of ['港特', '区', '，', 'Ｃ＋８']) assert.deepEqual(ids(q), [previous.id])
  assert.deepEqual(ids('月末', ['another-project']), [])
  assert.deepEqual(store.indexHeads(domain).map(rule => rule.id), [previous.id])
  assert.deepEqual([...store.onDemandHeads(domain)].map(rule => rule.id), [other.id])
  const source: Source = { storeId: 's', sessionId: 'sess', turnId: 'new', seq: ++seq, origin: 'manual' }
  const next = store.commitManual(domain, 'sess', source, { ...previous, action: '改用东京当地时间' }, previous).entries[0]
  assert.deepEqual(ids('港特'), [])
  assert.deepEqual(store.keywordMatches([domain], '东京').map(hit => hit.rev), [next.rev])
  store.clear(domain, next.id, next.rev)
  assert.deepEqual(ids('东京'), [])
})

test('incremental vector work skips unchanged heads and survives a restart after a partial drain', t => {
  const profile = mkdtempSync(join(tmpdir(), 'dsh-vector-queue-'))
  t.after(() => rmSync(profile, {recursive:true,force:true}))
  const store = new MemoryStore(profile)
  const first = insert(store, {action:'first indexed passage'})
  const second = insert(store, {action:'interrupted remaining passage'})
  const job = store.nextVectorJob()!
  assert.equal(job.id, first.id)
  store.finishVectorJob(domain, first.id, first.rev)
  store.pin(domain, first.id, first.rev, true)
  store.close()
  const restarted = new MemoryStore(profile)
  try {
    assert.equal(restarted.nextVectorJob()?.id, second.id)
    restarted.finishVectorJob(domain, second.id, second.rev)
    assert.equal(restarted.nextVectorJob(), undefined)
    const third = insert(restarted, {action:'one new passage'})
    assert.equal(restarted.nextVectorJob()?.id, third.id)
    restarted.revoke(domain, third.id, third.rev)
    assert.equal(restarted.nextVectorJob(), undefined)
  } finally { restarted.close() }
})

test('an equivalent query can retrieve either language without crossing vector spaces', async (t) => {
  const store = fixture(t)
  const en = row(insert(store, { action: 'Audit the restoration of a database backup' }))
  const zh = row(insert(store, { action: '归档每季度的恢复演习结果' }))
  const { encoder, calls } = stub(() => vec(0.8))
  const retrieval = new Retrieval(store, encoder)
  for (const doc of [en, zh]) await retrieval.vectors.indexRule(doc)
  calls.length = 0
  const query = '用户数据还原演练'
  assert.deepEqual((await retrieval.search([en, zh], query, 'semantic')).map(hit => hit.id), [zh.rule.id])
  calls.length = 0
  const trace = newSearchTrace()
  const results = await retrieval.search([en, zh], query, 'semantic', { alternateQuery: 'database backup recovery drill' }, trace)
  assert.equal(trace.coverage, 'complete')
  assert.deepEqual(new Set(results.map(hit => hit.id)), new Set([en.rule.id, zh.rule.id]))
  assert.deepEqual(calls.map(call => [call.lang, call.texts[0]]), [
    ['zh', zhInstruction + query], ['en', enInstruction + 'database backup recovery drill'],
  ])
  assert.deepEqual(await retrieval.search([en], '海龟孵化', 'keyword', { alternateQuery: 'turtle incubation' }), [])
  assert.deepEqual(await retrieval.search([en], en.rule.id + '@99', 'hybrid', { alternateQuery: '备份' }), [])
})
