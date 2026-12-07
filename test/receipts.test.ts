import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { ProjectMemory } from '../src/service.ts'
import type { Host, HostEvent, Session } from '../src/host.ts'

function fixture(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'project-memory-receipts-'))
  const repo = join(base, 'repo')
  mkdirSync(repo)
  const events: HostEvent[] = []
  const session: Session = {
    id: 'root',
    header: { cwd: repo, createdAt: 1 },
    inheritedEventCount: 0,
    snapshotEvents: () => events,
  }
  const agent = { id: session.id, session }
  let readOnly = false
  const host = {
    agents: { get: () => agent },
    workingDirectory: { get: () => repo },
    get: (name: string) => name === 'sandboxPolicy' ? { resolve: () => ({ mode: readOnly ? 'read-only' : 'write' }) } : undefined,
    emit: () => {},
    logger: { warn: () => {} },
  } as unknown as Host
  const memory = new ProjectMemory(host, base, { nonGitRoots: [repo] }, (_session, type, data) => {
    const seq = events.length
    events.push({ seq, type, data })
    return seq
  })
  t.after(() => {
    memory.store.close()
    rmSync(base, { recursive: true, force: true })
  })
  let turn = 0
  async function say(text: string) {
    events.push({ seq: events.length, type: 'turn/start', data: { turn: ++turn } })
    const event: HostEvent = {
      seq: events.length,
      time: Date.now(),
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text }] },
    }
    memory.captureTask(agent, event.data, turn)
    events.push(event)
    memory.capture(session, event)
    await Promise.resolve()
    return event
  }
  return { memory, agent, say, events, d: memory.domain(agent)! }
}

test('write receipts count foreground calls and measured comparisons, with per-item reasons and no proposal text', async t => {
  const { memory, agent, say, events } = fixture(t)
  await say('Synthetic source')
  const append = (type: string, data: HostEvent['data'], metadata?: Pick<HostEvent, 'surfaceOp' | 'sourceEventSeqs'>) => {
    const seq = events.length
    events.push({type, data, seq, ...metadata})
    return seq
  }
  const call = (id: string, name = 'project_memory_propose') =>
    append('tool/call', {turn:1, step:2, name, callId:id, arguments:'sensitive proposal text'})
  const finish = (seq: number, id: string, reply: unknown) => append('tool/result', {turn:1, step:2, message:{
    role:'tool', toolCallId:id, source:{kind:'tool',callId:id}, content:[{type:'text',text:JSON.stringify(reply)}],
  }}, {surfaceOp:'append',sourceEventSeqs:[seq]})
  const answer = () => append('assistant/message', {turn:1,step:3,message:{role:'assistant',content:[{type:'text',text:'Done'}]}})
  const counts = {interpretation:1,repositoryGuidance:2}
  const mixed = {status:'partial',reviewRequests:counts,results:[
    {status:'saved',id:'not-for-this-view'}, {status:'skipped',reason:'topic_mismatch'}, {status:'skipped',reason:'insufficient_evidence'},
  ]}
  const first = call('a')
  finish(first, 'another-call', {status:'memory_disabled'})
  finish(first, 'a', mixed)
  finish(first, 'a', mixed)
  const early = answer()
  finish(call('b'), 'b', {status:'skipped', results:[{status:'skipped',reason:'stale_revision'}]})
  finish(call('c'), 'c', {status:'private source text'})
  finish(call('d'), 'd', {status:'duplicate',reviewRequests:{interpretation:0,repositoryGuidance:0}})
  finish(call('e','project_memory_search'), 'e', mixed)
  append('working-directory/change', {cwd:'/foreign-project'})
  finish(call('f'), 'f', mixed)
  const result = memory.turnReceipts(agent, answer()).writes!
  assert.deepEqual(result, {attempts:4, measured:2, interpretation:1, repositoryGuidance:2, failures:[
    {attempt:1,item:2,reason:'topic_mismatch'}, {attempt:1,item:3,reason:'insufficient_evidence'},
    {attempt:2,item:1,reason:'stale_revision'}, {attempt:3,item:undefined,reason:'unspecified'},
  ]})
  assert.equal(memory.turnReceipts(agent, early).writes?.attempts, 1)
  assert.doesNotMatch(JSON.stringify(result), /private|sensitive proposal text|not-for-this-view/)
})

test('usage is revisioned; placement, actual delivery and original evidence remain distinguishable', async t => {
  const { memory, agent, say, d } = fixture(t)
  const action = '标注展柜标签时用潮汐刻度'
  await say(action)
  const draft = { scope: 'global', kind: 'preference', topic: '展柜标签', subject: '展馆',
    usage: 'proactive', action, user_quote: action, when: '标注展柜标签', exceptions: '外借时除外' }
  const [ref] = memory.propose(agent, { items: [draft] }).entries
  assert.ok(ref)
  const read = () => memory.view(agent).rules.find(row => row.id === ref.id)!
  assert.equal(read().canChangeUsage, true)
  assert.equal(read().indexed, true)
  assert.equal(read().delivered, false)
  memory.store.recordDelivery(memory.personal.id, agent.id, [ref])
  assert.equal(read().delivered, true)
  const source = memory.store.read(memory.personal.id, ref.id)!.source
  await memory.manage(agent, 'usage', { ...ref, usage: 'on_demand' })
  const edited = read()
  assert.deepEqual([edited.rev, edited.indexed, edited.delivered, edited.usageOverride], [2, false, false, true])
  const current = memory.store.read(memory.personal.id, ref.id)!
  assert.deepEqual(current.source, source)
  assert.equal(current.user_quote, action)
  assert.ok(!memory.index(agent, d).text.includes(action))
  await assert.rejects(memory.manage(agent, 'usage', { ...ref, usage: 'proactive' }), { code: 'conflict' })
  await memory.manage(agent, 'forget', { id: ref.id, rev: edited.rev })
  assert.equal(read(), undefined)
  assert.equal((await memory.read(agent, ref.id, undefined, true)).status, 'not_found')
})

test('sensitive model proposals remain on demand through manager and pin operations', async t => {
  const { memory, agent, say, d } = fixture(t)
  const action = '我的纪念日是五月十六日'
  await say(action)
  const [ref] = memory.propose(agent, { items: [{ scope: 'global', kind: 'fact', topic: '纪念日',
    user_quote: action, action, usage: 'proactive', sensitive: true }] }).entries
  assert.equal(memory.view(agent).rules[0].usage, 'on_demand')
  assert.ok(!memory.index(agent, d).text.includes('纪念日'))
  await assert.rejects(memory.manage(agent, 'usage', { ...ref, usage: 'proactive' }), { code: 'sensitive_on_demand' })
  await assert.rejects(memory.manage(agent, 'pin', ref), { code: 'on_demand' })
  await memory.manage(agent, 'undo', ref)
  assert.deepEqual(memory.view(agent).saved, [])
})

test('manager usage signals count sessions for the current revision and never change a head', async t => {
  const { memory, agent, say } = fixture(t)
  const domain = memory.personal.id
  const action = '展柜布置使用潮汐刻度'
  await say(action)
  const [ref] = memory.propose(agent, { items: [{ scope: 'global', kind: 'preference', topic: '布置',
    usage: 'on_demand', action, user_quote: action }] }).entries
  const read = async (op: string) => {
    const result = await memory.manage(agent, op, { scope: 'profile', query: ref.id, mode: 'keyword' })
    assert.ok('rules' in result)
    return result.rules.find(row => row.id === ref.id)!.usageSignals!
  }
  const empty = { delivered: 0, opened: 0, lastDelivery: null }
  assert.deepEqual(await read('list'), empty)
  const savedAt = memory.store.read(domain, ref.id)!.confirmedAt
  for (let i = 0; i < 2; i++) memory.store.recordDelivery(domain, 'first', [ref])
  const indexed = await read('list')
  assert.deepEqual([indexed.delivered, indexed.opened], [1, 0])
  assert.ok(indexed.lastDelivery !== null && indexed.lastDelivery >= savedAt)
  for (let i = 0; i < 2; i++) memory.store.recordDelivery(domain, 'first', [{ ...ref, viaLookup: true }])
  memory.store.recordDelivery(domain, 'second', [ref])
  const seen = await read('search')
  assert.ok(seen.lastDelivery !== null && seen.lastDelivery >= indexed.lastDelivery)
  assert.deepEqual([seen.delivered, seen.opened], [2, 1])
  await memory.manage(agent, 'usage', { ...ref, usage: 'proactive' })
  assert.deepEqual(await read('list'), empty, 'a new head has independent receipts')
  assert.equal(memory.store.read(domain, ref.id)!.rev, ref.rev + 1)
  assert.equal(memory.store.usageSignals('another-project').length, 0)
})
