// Run with Node >=22.18. All fixtures, SQLite transactions and queries are local.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { cpus, tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProjectMemory } from '../src/service.ts'
import { registerKnowledge } from '../src/knowledge-hooks.ts'
import { semanticSlot } from '../src/personal.ts'

const repetitions = 7

async function measure(operation) {
  await operation()
  const samples = []
  for (let i = 0; i < repetitions; i++) {
    const start = performance.now()
    await operation()
    samples.push(performance.now() - start)
  }
  samples.sort((a, b) => a - b)
  return Number(samples[Math.floor(samples.length / 2)].toFixed(2))
}

function insert(store, domain, n, usage) {
  const token = 'item' + String(n).padStart(6, '0')
  const action = 'Apply task convention ' + token
  const topic = 'topic' + token
  const source = { sessionId: 'seed', storeId: 'bench', turnId: String(n), seq: n, origin: 'manual' }
  const item = {
    action, user_quote: action, kind: usage === 'proactive' ? 'rule' : 'fact', usage,
    semanticTopic: topic, slot: semanticSlot('project', topic),
    when: usage === 'proactive' ? 'during release' : '', exceptions: '', paths: [], conflicts_with_repo_guidance: false,
  }
  return store.commitManual(domain, source.sessionId, source, item).entries[0]
}

async function run(profile, scenario) {
  const repo = join(profile, 'repo')
  mkdirSync(repo, { recursive: true })
  const events = [{ seq: 0, type: 'turn/start', data: { turn: 1 } }]
  const session = { id: 'bench', header: { cwd: repo, createdAt: 1 }, inheritedEventCount: 0, snapshotEvents: () => events }
  const agent = { id: session.id, session }
  const hooks = new Map()
  const host = {
    agents: { get: () => agent }, workingDirectory: { get: () => repo }, get: () => undefined,
    emit() {}, logger: { warn(message) { throw Error(message) } },
    tools: { register() {}, guard: handler => hooks.set('guard', handler) },
    on: (name, handler) => hooks.set(name, handler),
  }
  const memory = new ProjectMemory(host, profile, { nonGitRoots: [repo] }, () => 1)
  try {
    memory.store.setMemoryEnabled(true)
    const domain = memory.domain(agent)
    assert.ok(domain && domain.id !== memory.personal.id)
    // An open chat observes writes in these two scopes.
    memory.store.uiChangeStamp([domain.id, memory.personal.id])
    registerKnowledge(host, memory)
    const call = { agent, name: 'bash', arguments: { command: 'git status' }, callId: 'git-status' }
    const event = { seq: 1, type: 'tool/call', data: { turn: 1, name: call.name,
      callId: call.callId, arguments: JSON.stringify(call.arguments) } }
    events.push(event)
    const message = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Prepare a changelog for the current release' }] }
    memory.captureTask(agent, message, 1)
    const usage = scenario === 'proactive' ? 'proactive' : 'on_demand'
    let seeded = 0, local = 0, first, taskNumber = 0
    for (const total of scenario === 'distributed' ? [5000] : [100, 1000, 5000]) {
      for (; seeded < total; seeded++) {
        const project = scenario === 'distributed' ? Math.floor(seeded / 100) : 0
        const ref = insert(memory.store, project ? 'other-' + project : domain.id, seeded, usage)
        if (!project) { local++; first ??= ref }
      }
      const result = { scenario, total, local }
      const assemble = () => memory.index(agent, domain, true)
      if (usage === 'proactive') {
        result.newTaskIndex = await measure(() => {
          memory.captureTask(agent, { ...message, content: [{ type: 'text', text: message.content[0].text + ' task' + ++taskNumber }] }, 1)
          assert.ok(assemble().included.length)
        })
      }
      result.index = await measure(assemble)
      result.userStep = await measure(() => hooks.get('agent/pre-step')({ agent, turn: 1, step: 1 },
        async () => ({ kind: 'enter', messages: [message] })))
      result.readById = await measure(async () => assert.equal((await memory.read(agent, first.id, first.rev)).id, first.id))
      result.uniqueKeyword = await measure(async () => assert.equal((await memory.search(agent, 'item000000', 'keyword'))[0]?.id, first.id))
      result.bashChecks = await measure(() => {
        hooks.get('session/event')(session, event)
        assert.equal(hooks.get('guard')(call), undefined)
      })
      result.chatView = await measure(() => memory.view(agent, 'chat'))
      result.exactTopic = await measure(() => assert.equal(memory.store.canonicalTopicHeads(
        domain.id, 'project', 'topicitem000000')[0]?.id, first.id))
      const added = []
      result.commit = await measure(() => added.push(insert(memory.store, domain.id, 1000000 + total * 10 + added.length, usage)))
      result.remember = await measure(() => {
        const seq = events.length
        const commandId = 'remember-' + seq
        events.push({ seq, type: 'command/run', data: { commandId } })
        const action = 'Use changelog convention ' + seq
        const item = { action, user_quote: action, when: '', exceptions: '', paths: [], conflicts_with_repo_guidance: false }
        const receipt = memory.manual(agent, { turnId: 1, userAuthored: true, items: [item] }, commandId)
        assert.equal(receipt.status, 'saved')
        added.push(receipt.entries[0])
      })
      for (const ref of added) memory.store.revoke(domain.id, ref.id, ref.rev, 'seed')
      console.log(JSON.stringify(result))
    }
  } finally {
    memory.retrieval.close()
    memory.store.close()
  }
}

console.log(JSON.stringify({ node: process.version, cpu: cpus()[0]?.model, repetitions, statistic: 'median', unit: 'ms' }))
const base = mkdtempSync(join(tmpdir(), 'dsh-memory-scale-'))
try {
  for (const scenario of ['on_demand', 'proactive', 'distributed']) await run(join(base, scenario), scenario)
} finally {
  rmSync(base, { recursive: true, force: true })
}
