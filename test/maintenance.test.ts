import { tempDirectory } from './temp-directory.ts'
import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { type DraftItem, MemoryStore, type Source } from '../src/store.ts'
import type { HostEvent, Host } from '../src/host.ts'
import { importable, verifyImported } from '../src/maintenance-import.ts'
import { ProjectMemory } from '../src/service.ts'
import { maintenanceCommand } from '../src/maintenance.ts'
import { resolveDomain } from '../src/domain.ts'

const d = 'project-a',
  other = 'project-b',
  stream = 'jsonl-test',
  session = 'original',
  recipient = 'review'
const src = (seq: number): Source => ({
  storeId: stream,
  sessionId: session,
  turnId: String(seq),
  seq,
  time: 1000 + seq,
  origin: 'user',
})
const row = (action: string, seq: number): DraftItem => ({
  action,
  when: '',
  exceptions: '',
  paths: [],
  user_quote: action,
  evidence: { seq, start: 0, end: action.length },
  conflicts_with_repo_guidance: false,
})
function scope() {
  return tempDirectory('memory-maintenance-')
}
function seed(store: MemoryStore, action: string, seq: number, domain = d) {
  return store.saveAutomatic(domain, session, src(seq), [row(action, seq)]).entries[0]
}
function queue(store: MemoryStore, seq: number, domain = d) {
  return store.maintenance.enqueue(
    domain,
    stream,
    session,
    [{ source: src(seq), proof: 'proof-' + seq }],
    seq,
    recipient,
  )
}
function open(t: TestContext, profile: string) {
  const store = new MemoryStore(profile)
  t.after(() => store.close())
  return store
}

test('legacy snapshot rows report the UTF-8 size of their own content without a backfill', t => {
  const folder = scope()
  const backups = join(folder, 'memory-bond', 'backups')
  mkdirSync(backups, {recursive:true})
  const archive = new DatabaseSync(join(backups, 'projects.sqlite'))
  const rule = JSON.stringify({action:'先备份📦', user_quote:'请保留来源'})
  try {
    archive.exec(`CREATE TABLE snapshots(domain TEXT,id TEXT,created INTEGER,PRIMARY KEY(domain,id));
      CREATE TABLE entries(domain TEXT,backup TEXT,id TEXT,rev INTEGER,rule TEXT,PRIMARY KEY(domain,backup,id))`)
    const snap = archive.prepare('INSERT INTO snapshots VALUES(?,?,?)')
    snap.run(d, 'empty', 1)
    snap.run(d, 'populated', 2)
    snap.run(other, 'empty', 3)
    const entry = archive.prepare('INSERT INTO entries VALUES(?,?,?,?,?)')
    entry.run(d, 'populated', 'memory-1', 1, rule)
    entry.run(other, 'empty', 'memory-2', 1, rule)
  } finally { archive.close() }
  const store = open(t, folder)
  assert.ok(Buffer.byteLength(rule) > rule.length)
  assert.deepEqual(store.maintenance.listBackups(d), [
    {id:'populated', created:2, entries:1, contentBytes:Buffer.byteLength(rule), source:'unknown'},
    {id:'empty', created:1, entries:0, contentBytes:0, source:'unknown'},
  ])
})

test('snapshot sizes track new content, quote redaction and body removal across open stores', t => {
  const folder = scope()
  const store = open(t, folder)
  const reader = open(t, folder)
  const empty = store.maintenance.backup(d)
  const secret = seed(store, '签名后再发布 📦', 1)
  seed(store, '发布检查', 2)
  const full = store.maintenance.backup(d)
  function size(id: string) {
    return reader.maintenance.listBackups(d).find(item => item.id === id)!.contentBytes
  }
  const archive = new DatabaseSync(join(folder, 'memory-bond', 'backups', 'projects.sqlite'), {readOnly:true})
  t.after(() => archive.close())
  const actualBytes = () => archive.prepare('SELECT rule FROM entries WHERE domain=? AND backup=?').all(d, full.id)
    .reduce((sum, row) => sum + Buffer.byteLength(String(row.rule)), 0)
  assert.equal(size(empty.id), 0)
  const before = size(full.id)
  assert.equal(before, actualBytes())
  const beforeVersion = reader.maintenance.backupVersion()
  store.clearQuote(d, secret.id, secret.rev, recipient)
  const redacted = size(full.id)
  assert.equal(redacted, actualBytes())
  assert.ok(redacted < before)
  const redactedVersion = reader.maintenance.backupVersion()
  assert.ok(redactedVersion > beforeVersion)
  store.clear(d, secret.id, secret.rev, recipient)
  assert.ok(reader.maintenance.backupVersion() > redactedVersion)
  assert.equal(size(full.id), actualBytes())
  assert.ok(size(full.id) > 0 && size(full.id) < redacted)
  assert.equal(size(empty.id), 0)
})

test('two connections share cursor, per-day quota and lease. Expired workers and changed source proofs cannot publish', (t) => {
  const folder = scope(),
    a = open(t, folder),
    b = open(t, folder)
  queue(a, 1)
  queue(a, 2)
  queue(a, 3)
  assert.equal(queue(b, 1), 0)
  const claim = (s: MemoryStore, n?: number, t = 1) =>
    s.maintenance.claim(d, stream, session, recipient, n, t)
  assert.equal(claim(a, 0), undefined)
  const one = claim(a, 1)!
  assert.equal(claim(b, 1), undefined)
  const two = claim(b, undefined)!
  assert.notEqual(two.source.seq, one.source.seq)
  assert.equal(b.maintenance.complete(two, 'replaced transcript', [row('private', 2)], 2).state, 'skipped')
  const retry = claim(b, undefined, 60_002)!
  assert.equal(retry.source.seq, one.source.seq)
  assert.equal(a.maintenance.complete(one, one.proof, [row('stale', 1)], 60_003).state, 'stale')
  const done = b.maintenance.complete(retry, retry.proof, [row('为发布附上校验值', 1)], 60_004)
  assert.equal(done.state, 'pending')
  assert.equal(a.list(d).length, 0)
  assert.equal(a.inbox(d, recipient).length, 1)
  assert.equal(a.maintenance.complete(retry, retry.proof, [row('late', 1)], 60_005).state, 'stale')
  assert.equal(claim(a, 1, 86_400_001)!.source.seq, 3)
  assert.deepEqual(a.inbox(other, recipient), [])
})

test('corrections and withdrawals block leased tasks and earlier historical utterances even after reopening', (t) => {
  const folder = scope(),
    store = open(t, folder)
  const old = seed(store, 'release with a checksum', 1)
  queue(store, 2)
  const job = store.maintenance.claim(d, stream, session, recipient, undefined)!
  const fresh = store.commitManual(
    d,
    recipient,
    { ...src(8), origin: 'manual' },
    row('release with a signed manifest', 8),
    old,
  )
  assert.equal(store.maintenance.complete(job, job.proof, [row('body from old epoch', 2)]).state, 'skipped')
  const reopened = open(t, folder)
  const repeated = (seq: number, action: string) => {
    queue(reopened, seq)
    const job = reopened.maintenance.claim(d, stream, session, recipient, undefined)!
    return reopened.maintenance.complete(job, job.proof, [row(action, seq)]).state
  }
  assert.equal(repeated(3, 'release with a checksum'), 'skipped')
  reopened.revoke(d, old.id, fresh.entries[0].rev)
  assert.equal(repeated(4, 'release with a signed manifest'), 'skipped')
  assert.equal(repeated(5, 'another convention'), 'pending')
  assert.equal(reopened.inbox(d, recipient).length, 1)
  assert.deepEqual(reopened.list(d), [])
})

test('logical backup after primary DB loss restores only current authorized snapshots, with stable ids, redacted quotes, and no derivative vectors', (t) => {
  const folder = scope(),
    primary = new MemoryStore(folder)
  const revoked = seed(primary, 'sensitive obsolete rule', 1),
    corrected = seed(primary, 'obsolete publication step', 2)
  const keep = seed(primary, 'durable sibling', 3),
    redacted = seed(primary, 'short retained quote', 4)
  primary.pin(d, keep.id, keep.rev, true)
  primary.cacheVector(d, keep.id, keep.rev, 'english-v1', 'test-hash', new Float32Array([0.5, 0.25]))
  const first = primary.maintenance.backup(d)
  primary.revoke(d, revoked.id, revoked.rev)
  const updated = primary.commitManual(
    d,
    recipient,
    { ...src(9), origin: 'manual' },
    { ...row('signed publication step', 9), statement: 'The publishing procedure requires a signed release.' },
    corrected,
  ).entries[0]
  primary.clearQuote(d, redacted.id, redacted.rev, recipient)
  const after = primary.maintenance.backup(d)
  primary.close()
  rmSync(join(folder, 'memory-bond', 'memory.sqlite'))
  const restored = open(t, folder)
  assert.throws(() => restored.maintenance.restore(other, first.id, recipient), { code: 'not_found' })
  assert.equal(restored.maintenance.restore(d, first.id, recipient).restored, 2)
  assert.equal(restored.maintenance.restore(d, after.id, recipient).restored, 1)
  assert.equal(restored.maintenance.restore(d, after.id, recipient).restored, 0)
  assert.equal(restored.read(d, keep.id)?.pinned, true)
  assert.equal(restored.read(d, corrected.id, updated.rev)?.action, 'signed publication step')
  assert.equal(restored.read(d, corrected.id, updated.rev)?.statement, 'The publishing procedure requires a signed release.')
  assert.equal(restored.read(d, corrected.id, 1), undefined)
  assert.equal(restored.read(d, revoked.id), undefined)
  assert.equal(restored.read(d, redacted.id)?.user_quote, '')
  assert.equal(restored.read(d, redacted.id)?.quoteType, 'receipt')
  assert.equal(restored.vector(d, keep.id, 1, 'english-v1', 'test-hash'), undefined)
  assert.equal(restored.saveAutomatic(d, session, src(1), [row('sensitive obsolete rule', 1)]).state, 'stale')
  assert.deepEqual(restored.cards(d, recipient), [])
  assert.deepEqual(restored.list(other), [])
})

test('strong clear erases all local revision bodies and backup copies. Manual CAS rolls back and preserves unrelated history', (t) => {
  const folder = scope(),
    store = open(t, folder)
  const old = seed(store, 'confidential body 1', 1),
    sibling = seed(store, 'sibling', 2)
  const b = store.maintenance.backup(d)
  const manual = { ...src(5), origin: 'manual' } as Source
  const second = store.commitManual(d, recipient, manual, row('confidential body 2', 5), old, 'owner_card')
  assert.deepEqual(
    store.commitManual(d, recipient, manual, row('confidential body 2', 5), old, 'owner_card'),
    second,
  )
  assert.throws(() => store.commitManual(d, recipient, manual, row('different body', 5), old), {
    code: 'conflict',
  })
  assert.throws(() => store.clear(d, old.id, 1, recipient), { code: 'conflict' })
  assert.equal(store.read(d, old.id)?.quoteType, 'receipt')
  store.maintenance.backup(d)
  store.clear(d, old.id, 2, recipient)
  const db = new DatabaseSync(join(folder, 'memory-bond', 'memory.sqlite'), { readOnly: true })
  const archive = new DatabaseSync(join(folder, 'memory-bond', 'backups', 'projects.sqlite'), {
    readOnly: true,
  })
  try {
    assert.deepEqual(
      db
        .prepare('SELECT payload FROM revisions WHERE id=?')
        .all(old.id)
        .map((r) => r.payload),
      ['{}', '{}'],
    )
    assert.deepEqual(
      db
        .prepare('SELECT source,quote FROM evidence WHERE id=?')
        .all(old.id)
        .map((e) => [e.source, e.quote]),
      [
        ['{}', ''],
        ['{}', ''],
      ],
    )
    assert.equal(archive.prepare('SELECT count(*) AS n FROM entries WHERE id=?').get(old.id)?.n, 0)
  } finally {
    db.close()
    archive.close()
  }
  assert.equal(store.maintenance.restore(d, b.id, recipient).restored, 0)
  assert.equal(store.read(d, sibling.id)?.action, 'sibling')
  assert.deepEqual(store.inbox(d, recipient), [])
})

test('vectors are scoped by head, model and exact content; retirement drops all model caches', (t) => {
  const folder = scope(),
    store = open(t, folder),
    ref = seed(store, 'first rule', 1)
  const values = new Float32Array([0.125, -0.25, 0.5]).subarray(1)
  store.cacheVector(d, ref.id, 1, 'model-a', 'body', values)
  store.cacheVector(d, ref.id, 1, 'model-a', 'bad', new Float32Array([NaN]))
  assert.deepEqual(store.vector(d, ref.id, 1, 'model-a', 'body'), values)
  for (const args of [
    [other, 'model-a', 'body'],
    [d, 'model-b', 'body'],
    [d, 'model-a', 'stale'],
  ])
    assert.equal(store.vector(args[0], ref.id, 1, args[1], args[2]), undefined)
  store.commitManual(d, recipient, { ...src(4), origin: 'manual' }, row('updated', 4), ref)
  store.cacheVector(d, ref.id, 1, 'model-b', 'old', values)
  const db = new DatabaseSync(join(folder, 'memory-bond', 'memory.sqlite'), { readOnly: true })
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM memory_vectors').get()?.n, 0)
  } finally {
    db.close()
  }
})

test('episode bodies expire at 14 days, authenticated same-domain failure signatures recognize a new root through day 90; forgetting removes signatures', (t) => {
  const folder = scope(),
    store = open(t, folder)
  const at = Date.now(),
    day = 86400000
  const episode = store.commitManual(
    d,
    recipient,
    { ...src(6), origin: 'manual' },
    {
      ...row('private failure analysis', 6),
      kind: 'episode',
      knowledge: { verification: 'unverified', anchors: [] },
    },
  ).entries[0]
  const key = 'bash /private/test-command failure-7'
  const ref = [d, episode.id, episode.rev] as const
  assert.equal(store.recordEpisodeFailure(...ref, key, 'first-root', at + 1).count, 1)
  assert.equal(store.recordEpisodeFailure(...ref, key, 'first-root', at + 10).count, 1)
  const snapshot = store.maintenance.backup(d)
  assert.equal(store.episodeStats(d, episode.id, at + 15 * day).count, 1)
  assert.equal(store.read(d, episode.id), undefined)
  assert.equal(store.maintenance.restore(d, snapshot.id, recipient).restored, 0)
  store.recurEpisodes(other, key, 'foreign-root', at + 20 * day)
  store.recurEpisodes(d, key, 'second-root', at + 30 * day)
  store.recurEpisodes(d, key, 'second-root', at + 31 * day)
  assert.equal(store.episodeStats(d, episode.id, at + 32 * day).count, 2)
  const db = new DatabaseSync(join(folder, 'memory-bond', 'memory.sqlite'), { readOnly: true })
  try {
    assert.equal(db.prepare('SELECT payload FROM revisions WHERE id=?').get(episode.id)?.payload, '{}')
    const stored = db.prepare('SELECT signature,root_hash FROM episode_failures WHERE id=?').all(episode.id)
    assert.equal(stored.length, 2)
    assert.ok(stored.every((r) => Object.values(r).every((v) => /^[a-f0-9]{64}$/u.test(String(v)))))
  } finally {
    db.close()
  }
  store.revoke(d, episode.id, episode.rev)
  assert.equal(store.episodeStats(d, episode.id).count, 0)
  store.recurEpisodes(d, key, 'new-root', at + 40 * day)
  assert.equal(store.episodeStats(d, episode.id).count, 0)
  const otherEpisode = store.commitManual(
    d,
    recipient,
    { ...src(7), origin: 'manual' },
    { ...row('other episode', 7), kind: 'episode' },
  ).entries[0]
  store.recordEpisodeFailure(d, otherEpisode.id, 1, key, 'fresh-root')
  assert.equal(store.episodeStats(d, otherEpisode.id, at + 92 * day).count, 0)
})

test('opening an older primary image reconciles quote deletions and retired heads before it can serve content; a newer backup repairs it', (t) => {
  const dir = scope(),
    file = join(dir, 'memory-bond', 'memory.sqlite'),
    rollback = join(dir, 'old-image.sqlite')
  const original = new MemoryStore(dir)
  const old = seed(original, 'release-v1', 1),
    erased = seed(original, 'erase this', 2),
    quote = seed(original, 'retained text', 3)
  original.close()
  copyFileSync(file, rollback)
  const live = new MemoryStore(dir)
  live.commitManual(d, recipient, { ...src(9), origin: 'manual' }, row('release-v2', 9), old)
  live.clear(d, erased.id, erased.rev, recipient)
  live.clearQuote(d, quote.id, quote.rev, recipient)
  const id = live.maintenance.backup(d).id
  live.close()
  copyFileSync(rollback, file)
  const recovered = open(t, dir)
  assert.equal(recovered.read(d, old.id), undefined)
  assert.equal(recovered.read(d, erased.id), undefined)
  assert.equal(recovered.read(d, quote.id)?.user_quote, '')
  assert.equal(recovered.maintenance.restore(d, id, recipient).restored, 1)
  assert.equal(recovered.read(d, old.id)?.action, 'release-v2')
})

test('pre-install historical import reconstructs cwd changes but excludes inherited, subagent-generated, foreign, post-replacement, and marked records', async (t) => {
  const dir = realpathSync(scope()),
    a = join(dir, 'project-a'),
    b = join(dir, 'project-b')
  mkdirSync(a)
  mkdirSync(b)
  const project = resolveDomain(dir, a, [a, b])!,
    time = Date.now() + 1
  const events: HostEvent[] = []
  const add = (type: string, data: HostEvent['data'], stamp = time) =>
    events.push({ seq: events.length, type, time: stamp, data })
  const user = (text: string, source = 'user', stamp = time) =>
    add('user/message', { content: [{ type: 'text', text }], source: { kind: source } }, stamp)
  add('turn/start', { turn: 1 })
  user('inherited')
  add('turn/start', { turn: 2 })
  user('no local cwd')
  add('working-directory/change', { cwd: a })
  user('allowed')
  add('working-directory/change', { cwd: b })
  user('foreign')
  add('working-directory/change', { cwd: a })
  user('not a user', 'runtime-context')
  user('before the directory existed', 'user', 1)
  user('plugin bound foreign event')
  add('plugin:project-memory/source', { memoryGeneration: 0, sourceSeq: 11, domainId: 'other', turnId: '2', storeId: stream })
  const h = {
    id: session,
    header: { id: session, cwd: a, createdAt: 0 },
    inheritedEventCount: 2,
    read: async (offset: number, size: number) => ({ events: events.slice(offset, offset + size) }),
    close: async () => {},
  }
  const scanned = await importable(h, project, stream, [a, b], () => true)
  assert.deepEqual([...scanned.found.keys()], [5])
  const proof = scanned.found.get(5)!
  assert.ok(verifyImported(proof, events[5], project, [a, b]))
  assert.equal(
    verifyImported(
      proof,
      { ...events[5], data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'changed' }] } },
      project,
      [a, b],
    ),
    false,
  )
})

function historyFixture(t: TestContext) {
  const dir = realpathSync(scope()),
    cwd = join(dir, 'checkout')
  mkdirSync(cwd)
  const header = { id: session, cwd, createdAt: Date.now() },
    events: HostEvent[] = []
  const agent = {
    id: session,
    session: { id: session, header, inheritedEventCount: 0, snapshotEvents: () => events },
  }
  const persistence = {
    root: join(dir, 'log'),
    flush: async () => {},
    open: async () => ({
      id: session,
      header,
      inheritedEventCount: 0,
      read: async (at: number, size: number) => ({ events: events.slice(at, at + size) }),
      close: async () => {},
    }),
  }
  const ctx = {
    get: (name: string) => (name === 'sessionPersistence' ? persistence : undefined),
    agents: { get: () => agent },
    workingDirectory: { get: () => cwd },
    emit: () => {},
  } as unknown as Host
  const memory = new ProjectMemory(ctx, dir, { nonGitRoots: [cwd] }, () => 0)
  t.after(() => memory.store.close())
  const domain = memory.rootDomain(agent, true),
    storeId = memory.storeId(agent.session)
  return { memory, agent, events, domain, storeId }
}

test('history and explicit import skip sources captured while memory was disabled', async t => {
  const { memory, agent, events, domain, storeId } = historyFixture(t)
  const quote = '本项目每周五归档测试摘要。'
  events.push(
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'user/message', time: Date.now(), data: { source: { kind: 'user' }, content: [{ type: 'text', text: quote }] } },
    { seq: 2, type: 'plugin:project-memory/source', data: { sourceSeq: 1, storeId, domainId: domain.id, turnId: '1', memoryGeneration: null } },
    { seq: 3, type: 'tool/call', data: { turn: 1, name: 'project_memory_propose', arguments: JSON.stringify({ items: [
      { scope: 'project', kind: 'rule', topic: '归档', action: quote, user_quote: quote },
    ] }) } },
    { seq: 4, type: 'turn/end', data: { turn: 1 } },
  )
  let clock = Date.now() + 10
  t.mock.method(Date, 'now', () => clock)
  memory.store.setMemoryEnabled(false)
  // Native messages in an inaccessible or read-only session can lack any live source binding.
  events.push(
    { seq: 5, type: 'turn/start', time: clock, data: { turn: 2 } },
    { seq: 6, type: 'user/message', time: clock, data: { source: { kind: 'user' }, content: [{ type: 'text', text: quote }] } },
    { seq: 7, type: 'tool/call', time: clock, data: { turn: 2, name: 'project_memory_propose', arguments: JSON.stringify({ items: [
      { scope: 'project', kind: 'rule', topic: '归档', action: quote, user_quote: quote },
    ] }) } },
    { seq: 8, type: 'turn/end', time: clock, data: { turn: 2 } },
  )
  await assert.rejects(maintenanceCommand(memory, agent, 'history', session), { code: 'memory_disabled' })
  clock += 10
  memory.store.setMemoryEnabled(true)
  assert.equal(memory.store.memoryEnabledAt(clock - 11), true)
  assert.equal(memory.store.memoryEnabledAt(clock - 10), false)
  assert.equal(memory.store.memoryEnabledAt(clock), false)
  assert.equal(memory.store.memoryEnabledAt(clock + 1), true)
  for (const query of [session, 'import ' + session]) {
    await assert.rejects(maintenanceCommand(memory, agent, 'history', query), { code: 'not_found' })
  }
  assert.deepEqual(memory.store.inbox(domain.id, agent.id), [])
})

test('bound history uses only the recorded model proposal and preserves exact evidence', async t => {
  const { memory, agent, events, domain, storeId } = historyFixture(t)
  const utterance = '请记住：项目事实：我们的服务使用 rust。'
  events.push(
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    {
      seq: 1,
      type: 'user/message',
      time: Date.now(),
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: utterance }] },
    },
    {
      seq: 2,
      type: 'plugin:project-memory/source',
      data: { memoryGeneration: 0, sourceSeq: 1, storeId, domainId: domain.id, turnId: '1' },
    },
  )
  assert.deepEqual(await maintenanceCommand(memory, agent, 'history', session), {
    queued: 1,
    processed: 0,
    proposals: [],
  })
  const ordinary = '以后每次发布请列出摘要'
  events.push(
    { seq: 3, type: 'turn/start', data: { turn: 2 } },
    {
      seq: 4,
      type: 'user/message',
      time: Date.now(),
      data: {
        source: { kind: 'user' },
        content: [{ type: 'text', text: utterance + ordinary + '。以后叫我小林。' }],
      },
    },
    {
      seq: 5,
      type: 'plugin:project-memory/source',
      data: { memoryGeneration: 0, sourceSeq: 4, storeId, domainId: domain.id, turnId: '2' },
    },
  )
  events.push({ seq: 6, type: 'tool/call', data: { turn: 2, name: 'project_memory_propose',
    arguments: JSON.stringify({ items: [{ scope: 'project', kind: 'rule', topic: '交付说明',
      action: ordinary, user_quote: ordinary, usage: 'proactive' }] }) } })
  events.push({ seq: 7, type: 'turn/end', data: { turn: 2 } })
  await maintenanceCommand(memory, agent, 'history', session)
  const offers = memory.store.inbox(domain.id, agent.id)
  assert.equal(offers.length, 1)
  assert.deepEqual(
    offers[0].items.map((item) => item.user_quote),
    [ordinary],
  )
  assert.deepEqual(offers[0].items[0].evidence, {
    seq: 4,
    start: utterance.length,
    end: utterance.length + ordinary.length,
  })
})


test('historical project proposals honor earlier and later vetoes, form refusals and secret proposal fields', async t => {
  const { memory, agent, events, domain, storeId } = historyFixture(t)
  let turn = 0
  const append = (type: string, data: HostEvent['data'], metadata: Partial<HostEvent> = {}) => {
    const event = { seq: events.length, type, time: Date.now(), data, ...metadata }
    events.push(event)
    return event
  }
  const user = (text: string) => {
    const event = append('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text }] })
    append('plugin:project-memory/source', { memoryGeneration: 0, sourceSeq: event.seq, storeId, domainId: domain.id, turnId: String(turn) })
  }
  for (const veto of ['before', 'after', 'form', 'field']) {
    append('turn/start', { turn: ++turn })
    if (veto === 'before') user('这轮不要保存。')
    const quote = '标本登记后寄到西区' + turn + '号室。'
    user(quote)
    append('tool/call', { name: 'project_memory_propose', turn, arguments: JSON.stringify({ items: [{
      scope: 'project', topic: '标本登记', kind: 'rule', user_quote: quote, action: quote,
      ...(veto === 'field' && { keywords: ['API key: abcde'] }),
    }] }) })
    if (veto === 'after') user('刚才的事情不用记录。')
    if (veto === 'form') {
      const callId = 'call-' + turn
      const call = append('tool/call', { name: 'ask_user_question', callId, turn, step: 2,
        arguments: JSON.stringify({ questions: [{ id: 'note', question: '还要补充什么？' }] }) })
      append('tool/result', { turn, step: 2, message: {
        role: 'tool', toolCallId: callId, source: { kind: 'tool', callId },
        content: [{ type: 'text', text: JSON.stringify({ answers: [{ id: 'note', selected: [], custom: '这轮不要记。' }] }) }],
      } }, { surfaceOp: 'append', sourceEventSeqs: [call.seq] })
    }
    append('turn/end', { turn })
  }
  await maintenanceCommand(memory, agent, 'history', session)
  assert.deepEqual(memory.store.inbox(domain.id, agent.id), [])
})
