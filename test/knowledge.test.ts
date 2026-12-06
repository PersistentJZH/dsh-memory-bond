import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { actionInDomain } from '../src/command-scope.ts'
import { resolveDomain } from '../src/domain.ts'
import { ProjectMemory } from '../src/service.ts'
import { MemoryStore } from '../src/store.ts'
import {
  knowledgeCommand,
  knowledgeValid,
  readTicket,
  registerKnowledge,
  reviseKnowledge,
} from '../src/knowledge.ts'
import type { Agent, Host, HostEvent, Session } from '../src/host.ts'

function fixture(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'memory-knowledge-')),
    a = join(base, 'a'),
    b = join(base, 'b')
  mkdirSync(a)
  mkdirSync(b)
  const cwd = { value: a }
  const events: HostEvent[] = [{ seq: 0, type: 'turn/start', data: { turn: 1 } }]
  const session: Session = {
    id: 'root',
    header: { cwd: a, createdAt: 1 },
    inheritedEventCount: 0,
    snapshotEvents: () => events,
  }
  const agent: Agent = { id: session.id, session }
  const hooks = new Map<string, (...args: any[]) => any>()
  const warnings: string[] = []
  let guard: (exec: any) => string | undefined
  const host = {
    agents: { get: () => agent },
    workingDirectory: { get: () => cwd.value },
    get: () => undefined,
    emit: () => {},
    on: (name: string, fn: any) => hooks.set(name, fn),
    tools: {
      guard: (fn: any) => {
        guard = fn
      },
      register: () => {},
    },
    logger: { warn: (message: string) => warnings.push(message) },
  } as unknown as Host
  const memory = new ProjectMemory(host, base, { nonGitRoots: [a, b] }, () => 0)
  registerKnowledge(host, memory)
  t.after(() => {
    memory.store.close()
    rmSync(base, { force: true, recursive: true })
  })
  function create(kind: string, data: unknown) {
    const seq = events.length,
      commandId = 'cmd-' + seq
    events.push({
      seq,
      type: 'command/run',
      data: { name: 'project-memory', commandId, source: { kind: 'user' } } as HostEvent['data'],
    })
    const receipt = knowledgeCommand(memory, agent, kind, JSON.stringify(data), commandId)
    return receipt.entries[0]
  }
  const d = memory.domain(agent)!
  const bash = (command: string, callId: string, workdir?: string) => ({
    name: 'bash',
    agent,
    arguments: { command, workdir },
    callId,
  })
  const result = (code: number) => ({
    isError: false,
    value: { cwd: d.cwd, exitCode: code, signal: null, timedOut: false, aborted: false },
  })
  return {
    a,
    b,
    events,
    d,
    agent,
    memory,
    create,
    cwd,
    hooks,
    bash,
    guard: (exec: any) => guard(exec),
    result,
    warnings,
  }
}

function experience(t: TestContext, command = 'make verify', callId = 'bash-1') {
  const f = fixture(t)
  const { events, agent, memory, d } = f
  const generation = memory.assistantGeneration()!
  const append = (type: string, data: HostEvent['data'], extra: Partial<HostEvent> = {}) =>
    events.push({ seq: events.length, type, data, ...extra })
  append('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Check this project.' }] })
  append('plugin:project-memory/source', { sourceSeq: 1, storeId: memory.storeId(agent.session),
    domainId: d.id, turnId: '1', memoryGeneration: generation })
  const callSeq = events.length
  const exec = f.bash(command, callId)
  append('tool/call', { turn: 1, step: 0, callId, name: 'bash', arguments: JSON.stringify(exec.arguments) })
  async function finish(rawExit = 0, exitCode = rawExit, decision = { kind: 'accept' }) {
    f.guard(exec)
    await f.hooks.get('tools/post-execute')!(exec, f.result(rawExit), async () => decision)
    f.hooks.get('tools/result')!(exec, f.result(exitCode))
    append('tool/result', { turn: 1, step: 0, message: { role: 'tool', toolCallId: callId,
      source: { kind: 'tool', callId }, content: [{ type: 'text', text: 'private synthetic output' }] } },
    { surfaceOp: 'append', sourceEventSeqs: [callSeq] })
  }
  const propose = (extra = {}) => memory.proposeExperience(agent, {
    callId, topic: 'Build diagnostics', action: 'The build validation completed.', ...extra,
  }, generation)
  return { ...f, generation, append, finish, propose }
}

test('an experience proposal requires an original turn-local native Bash receipt and current write authority', async t => {
  for (const mode of ['self-report', 'substituted-status', 'edited-result', 'wrong-event', 'duplicate-result',
    'inherited', 'read-only', 'other-session', 'new-project', 'changed-cwd', 'ended-turn', 'disabled', 'user-veto', 'credential']) {
    await t.test(mode, async t => {
      const f = experience(t, mode === 'credential' ? 'echo github_pat_1234567890abcdefghij' : 'make verify')
      if (mode !== 'self-report') await f.finish(0, mode === 'substituted-status' ? 1 : 0,
        mode === 'edited-result' ? { kind: 'deny' } : { kind: 'accept' })
      if (mode === 'wrong-event') f.events.at(-1)!.sourceEventSeqs = [1]
      if (mode === 'duplicate-result') f.events.push({ ...f.events.at(-1)!, seq: f.events.length })
      if (mode === 'inherited') f.agent.session.inheritedEventCount = 1
      if (mode === 'read-only') f.memory.ctx.get = key => key === 'sandboxPolicy' ? { resolve: () => ({ mode: 'read-only' }) } : undefined
      if (mode === 'other-session') { assert.equal(f.memory.experienceSource({ ...f.agent, id: 'other' }, f.generation), undefined); return }
      if (mode === 'new-project') f.cwd.value = f.b
      if (mode === 'changed-cwd') f.append('working-directory/change', { cwd: f.a })
      if (mode === 'ended-turn') f.append('turn/end', { turn: 1 })
      if (mode === 'disabled') { f.memory.store.setMemoryEnabled(false); f.memory.store.setMemoryEnabled(true) }
      if (mode === 'user-veto') f.events[1].data.content![0].text = 'Do not retain this.'
      assert.throws(() => f.propose(), { code: mode === 'read-only' ? 'read_only' : 'invalid_source' })
      assert.deepEqual(f.memory.store.cards(f.d.id, f.agent.id), [])
    })
  }
})

test('a handoff-only user turn authorizes a fresh bash observation without supplying an authored quote', async t => {
  const f = experience(t)
  const input = '# Task handoff\n\nGoal: Verify packaging.\n\n<!-- dsh-memory-bond:handoff 84b71243-5920-491d-a557-b977b212a992 -->'
  f.events[1].data.content![0].text = input
  assert.deepEqual(f.memory.proposalSources(f.agent,f.agent,f.d,'1',f.generation).events, [])
  await f.finish()
  f.events[2].data.memoryGeneration = null
  assert.throws(() => f.propose(), {code:'invalid_source'})
  f.events[2].data.memoryGeneration = f.generation
  const {proposalId} = f.propose()
  const card = f.memory.store.proposal(f.d.id,f.agent.id,proposalId)!
  assert.equal(card.source.origin,'tool')
  assert.equal(card.source.toolResult?.command,'make verify')
})

test('a verified form refusal after a transferred prompt vetoes command experience without exposing the form as a quote', async t => {
  const f = experience(t)
  f.events[1].data.content![0].text = '# Task handoff\n\nGoal: Reduce the token budget.\n\n<!-- dsh-memory-bond:handoff 84b71243-5920-491d-a557-b977b212a992 -->'
  await f.finish()
  const callId = 'consent', label = 'Do not store this.', question = {id:'privacy',question:'Keep these results?',options:[{label}]}
  const call = f.events.length
  f.append('tool/call',{turn:1,step:1,callId,name:'ask_user_question',arguments:JSON.stringify({questions:[question]})})
  const seq = f.events.length
  f.append('tool/result',{turn:1,step:1,message:{role:'tool',toolCallId:callId,source:{kind:'tool',callId},
    content:[{type:'text',text:JSON.stringify({answers:[{id:'privacy',selected:[label]}]})}]}},
    {surfaceOp:'append',sourceEventSeqs:[call]})
  f.append('plugin:project-memory/source',{sourceSeq:seq,turnId:'1',storeId:f.memory.storeId(f.agent.session),
    domainId:f.d.id,memoryGeneration:f.generation})
  assert.throws(() => f.propose(),{code:'invalid_source'})
  assert.deepEqual(f.memory.store.cards(f.d.id,f.agent.id),[])
})

test('assistant experience cannot provide evidence fields, copy secrets or reopen a rejected receipt', async t => {
  const f = experience(t)
  await f.finish(2)
  for (const extra of [{ exitCode: 0 }, { action: 'The password is sample' }, { topic: 'private key' }])
    assert.throws(() => f.propose(extra), { code: 'invalid_input' })
  const { proposalId } = f.propose()
  const card = f.memory.store.proposal(f.d.id, f.agent.id, proposalId)!
  f.memory.review(f.agent, { id: proposalId, digest: card.digest, revision: card.revision, selections: [] })
  assert.deepEqual(f.propose({ action: 'Other wording.' }), { status: 'rejected', proposalId })
  assert.equal(f.memory.store.cards(f.d.id, f.agent.id)[0].source.toolResult, undefined)
  assert.deepEqual(f.memory.store.list(f.d.id), [])
})

test('clearing tool evidence erases command details from revisions, backup copies and completed cards', async t => {
  const f = experience(t)
  await f.finish()
  const { proposalId } = f.propose()
  const card = f.memory.store.proposal(f.d.id, f.agent.id, proposalId)!
  const [ref] = f.memory.review(f.agent, { id: proposalId, digest: card.digest, revision: card.revision,
    selections: [{ index: 0 }] }).entries
  const rule = f.memory.store.read(f.d.id, ref.id)!
  assert.equal(rule.source.toolResult?.command, 'make verify')
  assert.equal(f.memory.store.cards(f.d.id, f.agent.id)[0].source.toolResult, undefined)
  assert.ok(!JSON.stringify(rule).includes('private synthetic output'))
  const backup = f.memory.store.maintenance.backup(f.d.id)
  assert.ok(f.memory.store.maintenance.hasRetainedQuote(f.d.id, ref.id))
  f.memory.store.clearQuote(f.d.id, ref.id, ref.rev, f.agent.id)
  assert.ok(!f.memory.store.maintenance.hasRetainedQuote(f.d.id, ref.id))
  assert.equal(f.memory.store.read(f.d.id, ref.id)?.source.toolResult, undefined)
  const archive = new DatabaseSync(join(f.memory.store.directory, 'backups', 'projects.sqlite'), { readOnly: true })
  try {
    const entry = archive.prepare('SELECT rule FROM entries WHERE domain=? AND backup=? AND id=?').get(f.d.id, backup.id, ref.id)
    assert.deepEqual(JSON.parse(String(entry!.rule)).source, {})
  } finally { archive.close() }
})

test('facts and pointers stay scoped and recheck every file, symbol and digest; episodes stay explicit', async (t) => {
  const { a, b, d, memory, create, agent } = fixture(t)
  writeFileSync(join(a, 'sdk.ts'), 'export const routeName = "api"')
  writeFileSync(join(a, 'route.ts'), 'export const endpoint = "api"')
  const spec = {
    action: 'SDK 和路由共用 api',
    anchors: [
      { path: 'sdk.ts', symbol: 'routeName' },
      { path: 'route.ts', symbol: 'endpoint' },
    ],
  }
  const fact = create('fact', spec)
  assert.throws(
    () => create('fact', { ...spec, anchors: [{ path: 'sdk.ts', symbol: 'route' }] }),
    /symbol_missing/,
  )
  assert.throws(() => create('fact', { action: '缺资料' }), /invalid_anchors/)
  symlinkSync(b, join(a, 'link'))
  assert.throws(
    () => create('fact', { action: '跨界', anchors: [{ path: 'link/foreign.ts' }] }),
    /anchor_unavailable/,
  )
  const episode = create('episode', { action: '上次测试出现瞬态抖动' })
  const ref = create('reference', { action: '路由说明', source: 'route.ts' })
  assert.throws(
    () => create('reference', { action: '错误协议', source: 'file:///etc/passwd' }),
    /invalid_reference/,
  )
  assert.throws(
    () => create('episode', { action: '发生过', trigger: { text: '测试抖动' } }),
    /invalid_knowledge/,
  )
  assert.equal(memory.index(agent, d).included.length, 0)
  assert.equal((await memory.read(agent, episode.id, 1, false)).knowledge?.verification, 'unverified')
  assert.ok(memory.current(d, fact.id))
  writeFileSync(join(a, 'route.ts'), 'export const endpoint = "changed"')
  const old = memory.store.read(d.id, fact.id)!
  assert.equal(knowledgeValid(d, old).reason, 'anchor_changed')
  assert.equal(memory.current(d, fact.id), undefined)
  assert.throws(() => reviseKnowledge(d, old, '新标题'), /anchor_changed/)
  rmSync(join(a, 'route.ts'))
  assert.equal(memory.current(d, ref.id), undefined)
  writeFileSync(join(a, 'route.ts'), 'export const endpoint = "changed"')
  assert.equal(create('fact', { ...spec, replace: fact.id + '@1' }).rev, 2)
  assert.throws(() => create('fact', { ...spec, replace: fact.id + '@1' }), /conflict/)
})

test('search rechecks shared file anchors after ranking suspends', async t => {
  const { a, memory, create, agent } = fixture(t)
  const file = join(a, 'shared.ts')
  writeFileSync(file, 'export const alpha = 1, beta = 2')
  for (const symbol of ['alpha', 'beta'])
    create('fact', { action: '定义 ' + symbol, anchors: [{ path: 'shared.ts', symbol }] })
  const hits = await memory.search(agent, '定义', 'keyword')
  assert.equal(hits.length, 2)
  const inFlight = memory.search(agent, '定义', 'keyword')
  writeFileSync(file, 'export const alpha = 3, beta = 4')
  assert.deepEqual(await inFlight, [])
})

test('only a human root command creates an exact machine-checkable guard', (t) => {
  const { a, d, create, memory, agent, guard, bash } = fixture(t)
  mkdirSync(join(a, 'sub'))
  const rule = { action: '禁用旧测试入口', match: { tool: 'bash', command: 'make old', workdir: '.' } }
  assert.throws(
    () => knowledgeCommand(memory, agent, 'guard', JSON.stringify({ ...rule, confirm: true }), 'absent'),
    /invalid_source/,
  )
  assert.throws(() => knowledgeCommand(memory, { ...agent, id: 'child' }, 'guard', '{}', 'id'), /unavailable/)
  assert.throws(() => create('guard', rule), /explicit_guard_confirmation_required/)
  assert.throws(
    () => create('guard', { ...rule, confirm: true, when: '除非夜间' }),
    /explicit_guard_confirmation_required/,
  )
  assert.throws(
    () => create('guard', { ...rule, confirm: true, match: { command: 'make old && echo other' } }),
    /invalid_match/,
  )
  const ref = create('guard', { ...rule, confirm: true })
  assert.match(guard(bash('make old', 'a'))!, new RegExp(ref.id + '@1'))
  for (const act of ['make older', 'make old 2', 'make old && true'])
    assert.equal(guard(bash(act, act)), undefined)
  // Whitespace is not a different command: a one-token restatement of the exact
  // same invocation must still be recognized, not silently skip the whole hook.
  for (const act of ['make  old', 'make old ', ' make old'])
    assert.match(guard(bash(act, act))!, new RegExp(ref.id + '@1'))
  assert.equal(guard(bash('make old', 'nested', 'sub')), undefined)
  symlinkSync(join(a, 'sub'), join(a, 'alias'))
  const local = create('guard', {
    ...rule,
    match: { command: 'make local', workdir: 'alias' },
    confirm: true,
  })
  assert.ok(guard(bash('make local', 'same-target', 'sub'))?.includes(local.id))
  const audit = t.mock.method(memory.store, 'audit', () => { throw Error('audit write failed') })
  assert.ok(guard(bash('make old', 'failed-receipt'))?.includes(ref.id), 'a receipt failure cannot bypass a matched guard')
  audit.mock.restore()
  memory.store.revoke(d.id, ref.id, 1)
  assert.equal(guard(bash('make old', 'after')), undefined)
})

test('a guard, runbook step or episode created away from the project root anchors to that cwd, not the root', (t) => {
  const { a, d, agent, create, memory, guard, bash, cwd } = fixture(t)
  const sub = join(a, 'sub')
  mkdirSync(sub)
  writeFileSync(join(sub, 'Makefile'), 'check:\n\t@true\n')
  cwd.value = sub
  const ref = create('guard', {
    action: '禁止在当前目录重复执行该破坏性命令',
    match: { command: 'rm -rf build' },
    confirm: true,
  })
  const stored = memory.store.read(d.id, ref.id, ref.rev)!
  assert.equal(stored.knowledge.match.workdir, 'sub')
  // The exact action the guard was confirmed for: same command, same (still current) directory.
  assert.match(guard(bash('rm -rf build', 'fires-in-sub'))!, new RegExp(ref.id + '@1'))
  // A runbook's steps.workdir anchors the same way.
  const runbook = create('runbook', {
    action: '处理子包缓存故障',
    anchors: [{ path: 'sub/Makefile' }],
    steps: { diagnose: '检查缓存键', repair: '修正缓存键生成', verify: 'make check', basis: '缓存抖动已消失' },
  })
  assert.equal(memory.store.read(d.id, runbook.id, runbook.rev)!.knowledge.steps.workdir, 'sub')
  // The same command at the project root -- never confirmed there -- stays unblocked.
  cwd.value = a
  assert.equal(guard(bash('rm -rf build', 'quiet-at-root')), undefined)
  // Re-validating these rows from this unrelated cwd must not itself invalidate
  // them: only the *default* base for a fresh draft changes, not how an
  // already-stored, already-root-relative workdir is re-checked.
  const domainAtRoot = memory.domain(agent)!
  assert.equal(knowledgeValid(domainAtRoot, stored).ok, true)
  assert.equal(knowledgeValid(domainAtRoot, memory.store.read(d.id, runbook.id, runbook.rev)!).ok, true)
})

test('a confirmed guard recognizes whitespace-only restatements of the exact banned command', (t) => {
  const { a, create, guard, bash } = fixture(t)
  writeFileSync(join(a, 'secret.txt'), 'top secret')
  const banned = 'rm -rf secret.txt'
  const ref = create('guard', { action: '永远不要删除 secret.txt', match: { command: banned }, confirm: true })
  assert.match(guard(bash(banned, 'exact-repeat'))!, new RegExp(ref.id + '@1'))
  for (const variant of ['rm  -rf secret.txt', 'rm -rf secret.txt ', ' rm -rf secret.txt'])
    assert.match(guard(bash(variant, variant))!, new RegExp(ref.id + '@1'))
  // Known, documented gap: operand path spelling is not normalized, so this
  // behaviourally identical variant is still not recognized as the same command.
  assert.equal(guard(bash('rm -rf ./secret.txt', 'dot-slash-operand')), undefined)
})

test('guard, post-execute and pre-step fail safe instead of crashing the host pipeline when a stored row cannot be read', async (t) => {
  const { d, memory, agent, create, guard, bash, hooks, result, warnings } = fixture(t)
  const episode = create('episode', { action: '验证命令失败', failure: { command: 'make check' } })
  const reference = create('reference', { action: '查阅手册', source: 'https://example.com/build',
    trigger: { command: 'make check', text: '构建问题' } })
  // Corrupt matching evidence the same way a disk fault, a future
  // migration bug or manual tampering could -- never through the store's own API.
  const raw = new DatabaseSync(join(memory.profile, 'memory-bond', 'memory.sqlite'))
  // Bypass the session projection index, which normally rejects malformed source JSON.
  raw.exec('DROP INDEX IF EXISTS evidence_session')
  raw.prepare('UPDATE evidence SET source=? WHERE domain=? AND id IN (?,?)')
    .run('not json {{{', d.id, episode.id, reference.id)
  raw.close()
  assert.throws(() => memory.store.list(d.id), SyntaxError)

  // tools.guard(): the contract has no "inconclusive" answer, only allow or
  // deny, so a read failure fails OPEN (never silently denies a good call by
  // crashing into the host's own "any thrown guard error denies the call" path)
  // but is not silent either: it is logged.
  const exec = bash('make check', 'call-1')
  assert.equal(guard(bash('make fmt', 'unrelated-command')), undefined)
  assert.equal(warnings.length, 0, 'an unrelated damaged rule is never loaded')
  assert.equal(guard(exec), undefined)
  assert.equal(warnings.length, 1)

  // 'tools/post-execute': a read failure must not replace the pipeline's own,
  // already-computed decision with an unrelated error.
  guard(exec) // re-populate `attempts` for sameInvocation(); also logs again
  const post = hooks.get('tools/post-execute')!
  const base = { kind: 'accept' }
  assert.equal(await post(exec, result(1), async () => base), base)
  assert.equal(warnings.length, 3)

  // 'agent/pre-step': a read failure must not fail the whole turn over a hint
  // it could not compute.
  const pre = hooks.get('agent/pre-step')!
  const enter = {
    kind: 'enter',
    messages: [{ source: { kind: 'user' }, content: [{ type: 'text', text: '构建问题' }] }],
  }
  assert.equal(await pre({ agent, turn: 1, step: 1 }, async () => enter), enter)
  assert.equal(warnings.length, 4)
})

test('failure tickets preserve downstream decisions and resolve only the bound agent, checkout, current head', async (t) => {
  const { a, b, d, agent, memory, create, cwd, guard, bash, hooks, result } = fixture(t)
  const target = create('reference', {
    action: '详见构建手册',
    source: 'https://example.com/build',
    trigger: { command: 'make check', text: '构建问题' },
  })
  const exec = bash('make check', 'call-1')
  guard(exec)
  const post = hooks.get('tools/post-execute')!,
    pre = hooks.get('agent/pre-step')!
  const base = { kind: 'accept', additionalContexts: [{ unchanged: true }] }
  const blocked = { kind: 'block', feedback: ['external'] }
  assert.equal(await post(exec, result(1), async () => blocked), blocked)
  assert.equal(await post(exec, result(0), async () => base), base)
  assert.equal(
    await post(exec, { isError: false, value: { ...result(1).value, cwd: b } }, async () => base),
    base,
  )
  const withHint = await post(exec, result(1), async () => base)
  assert.equal(withHint.additionalContexts[0], base.additionalContexts[0])
  const text = withHint.additionalContexts[1].content[0].text
  assert.ok(!text.includes(target.id) && !text.includes('详见'))
  const key = text.match(/k-[a-f0-9-]{36}/u)![0]
  assert.equal(await post(exec, result(1), async () => base), base)
  assert.deepEqual((await readTicket(memory, { ...agent, id: 'other' }, key)).items, [])
  cwd.value = b
  assert.deepEqual((await readTicket(memory, agent, key)).items, [])
  cwd.value = a
  assert.equal((await readTicket(memory, agent, key)).items[0].id, target.id)
  const reject = { kind: 'reject' }
  assert.equal(await pre({ agent, turn: 1, step: 1 }, async () => reject), reject)
  const enter = {
    kind: 'enter',
    messages: [{ source: { kind: 'user' }, content: [{ type: 'text', text: '请看构建问题' }] }],
  }
  assert.equal((await pre({ agent, turn: 1, step: 1 }, async () => enter)).messages.length, 2)
  assert.equal(await pre({ agent, turn: 1, step: 1 }, async () => enter), enter)
  create('reference', { action: '新版手册', source: 'https://example.com/build', replace: target.id + '@1' })
  assert.deepEqual((await readTicket(memory, agent, key)).items, [])
  assert.ok(memory.store.read(d.id, target.id, 2))
})

test('existing project triggers remain literal, scoped and current after rebuilding the hook indexes', t => {
  const { memory, d, create } = fixture(t)
  const trigger = { text: '🧪A', command: 'make check' }
  const item = create('reference', { action: '发布手册', source: 'https://example.com/build', trigger })
  const previous = new DatabaseSync(join(memory.profile, 'memory-bond', 'memory.sqlite'))
  try {
    for (const name of ['knowledge_guard_command', 'knowledge_runbook_command', 'knowledge_episode_command',
      'knowledge_trigger_command', 'knowledge_text_trigger']) previous.exec('DROP INDEX ' + name)
  } finally { previous.close() }
  const peer = new MemoryStore(memory.profile)
  try {
    const matches = (messages: string[]) => peer.messageCandidates(d.id, messages).map(r => r.id)
    assert.deepEqual(matches(['🧪', 'A']), [], 'a trigger cannot span two user messages')
    assert.deepEqual(matches(['xx🧪a']), [], 'case is significant')
    assert.deepEqual(matches(['xx🧪A']), [item.id])
    assert.deepEqual(matches(['x'.repeat(9000) + '🧪A']), [item.id])
    assert.deepEqual(peer.commandCandidates('other-domain', trigger.command, '.', 'failure'), [])
    assert.deepEqual(peer.commandCandidates(d.id, trigger.command, 'other-dir', 'failure'), [])
    assert.deepEqual(peer.commandCandidates(d.id, trigger.command, '.', 'failure').map(r => r.id), [item.id])
    create('reference', { action: '新版手册', source: 'https://example.com/next', replace: item.id + '@1',
      trigger: { text: '新手册', command: 'make lint' } })
    assert.deepEqual(matches(['xx🧪A']), [])
    assert.deepEqual(matches(['查阅新手册']), [item.id])
    assert.deepEqual(peer.commandCandidates(d.id, trigger.command, '.', 'failure'), [])
    assert.deepEqual(peer.commandCandidates(d.id, 'make lint', '.', 'failure').map(r => r.rev), [2])
  } finally { peer.close() }
})

test('pausing memory suspends project knowledge hooks and invalidates outstanding tickets and commands', async t => {
  const { agent, memory, create, guard, bash, hooks, result } = fixture(t)
  const reference = create('reference', {
    action: '查阅构建手册', source: 'https://example.com/build', trigger: { text: '构建问题', command: 'make check' },
  })
  create('guard', { action: '请使用新的构建流程', match: { command: 'make old' }, confirm: true })
  const enter = { kind: 'enter', messages: [{ source: { kind: 'user' }, content: [{ type: 'text', text: '构建问题' }] }] }
  const pre = (step: number) => hooks.get('agent/pre-step')!({ agent, turn: 1, step }, async () => enter)
  const firstHint = (await pre(1)).messages[1].content[0].text
  const ticket = firstHint.match(/k-[\da-f-]{36}/u)[0]
  assert.equal(readTicket(memory, agent, ticket).items[0].id, reference.id)
  const ongoing = bash('make check', 'before-pause')
  guard(ongoing)
  memory.store.setMemoryEnabled(false)
  assert.deepEqual(readTicket(memory, agent, ticket).items, [])
  assert.equal(await pre(2), enter)
  assert.equal(guard(bash('make old', 'paused')), undefined)
  memory.store.setMemoryEnabled(true)
  assert.deepEqual(readTicket(memory, agent, ticket).items, [])
  const accepted = { kind: 'accept' }
  assert.equal(await hooks.get('tools/post-execute')!(ongoing, result(1), async () => accepted), accepted)
  assert.equal((await pre(3)).messages.length, 2)
  assert.match(guard(bash('make old', 'resumed'))!, /新的构建流程/)
})

test('verified runbook requires successful native values and unchanged predeclared stages and anchors', async (t) => {
  const { a, agent, d, memory, guard, bash, hooks, create, result } = fixture(t)
  writeFileSync(join(a, 'Makefile'), 'check:\n\t@true\n')
  const runbook = {
    action: '处理缓存故障',
    anchors: [{ path: 'Makefile' }],
    steps: {
      locate: '定位缓存目录',
      diagnose: '检查键',
      repair: '修复键',
      verify: 'make check',
      basis: '回归测试覆盖缓存命中',
    },
  }
  const first = create('runbook', runbook)
  const spec = { ...runbook, replace: first.id + '@1', verificationCallId: 'test' }
  assert.throws(() => create('runbook', spec), /verification_missing/)
  const exec = bash('make check', 'test'),
    post = hooks.get('tools/post-execute')!,
    final = hooks.get('tools/result')!
  guard(exec)
  await post(exec, result(1), async () => ({ kind: 'accept' }))
  final(exec, result(0))
  assert.throws(() => create('runbook', spec), /verification_missing/)
  guard(exec)
  await post(exec, result(0), async () => ({ kind: 'accept' }))
  final(exec, result(0))
  assert.throws(
    () => create('runbook', { ...spec, steps: { ...spec.steps, repair: '另一个操作' } }),
    /verification_missing/,
  )
  const saved = create('runbook', spec)
  assert.equal(saved.rev, 2)
  const old = memory.store.read(d.id, first.id, 2)!
  assert.equal(old.knowledge.verification, 'observed_success')
  assert.equal(old.knowledge.proof.verifiedRevision.id, saved.id)
  assert.equal(reviseKnowledge(d, old, '新用途').knowledge.verification, 'user_reported')
  writeFileSync(join(a, 'Makefile'), 'check:\n\t@false\n')
  assert.equal(knowledgeValid(d, old).reason, 'anchor_changed')
})

test('a verify command shared by two runbooks credits neither from one real run, in either order', async (t) => {
  const { a, agent, guard, bash, hooks, create, result } = fixture(t)
  writeFileSync(join(a, 'Makefile'), 'check:\n\t@true\n')
  const specX = {
    action: '修复缓存抖动问题',
    anchors: [{ path: 'Makefile' }],
    steps: { diagnose: '检查缓存键', repair: '修正缓存键生成', verify: 'make check', basis: '缓存抖动已消失' },
  }
  const specY = {
    action: '修复启动超时问题',
    anchors: [{ path: 'Makefile' }],
    steps: { diagnose: '检查启动日志', repair: '延迟非关键初始化', verify: 'make check', basis: '启动时间恢复正常' },
  }
  const x = create('runbook', specX)
  const y = create('runbook', specY)
  const exec = bash('make check', 'shared-call'),
    post = hooks.get('tools/post-execute')!,
    final = hooks.get('tools/result')!
  guard(exec)
  await post(exec, result(0), async () => ({ kind: 'accept' }))
  final(exec, result(0))
  // The one real run of `make check` cannot say which of the two it was "for":
  // neither X nor Y may cash it in as observed_success, in either order.
  assert.throws(
    () => create('runbook', { ...specX, replace: x.id + '@1', verificationCallId: 'shared-call' }),
    /verification_missing/,
  )
  assert.throws(
    () => create('runbook', { ...specY, replace: y.id + '@1', verificationCallId: 'shared-call' }),
    /verification_missing/,
  )
})

test('episode recurrence requires a completed, matching failure, deduplicates a root and outlives only the body', async (t) => {
  const f = fixture(t)
  const now = Date.now(),
    day = 86_400_000
  let clock = now
  t.mock.method(Date, 'now', () => clock)
  const marker = 'unique-episode-body'
  const ref = f.create('episode', { action: marker, failure: { command: 'make check' } })
  const sig = JSON.stringify(['bash', 'make check', '.', 1])
  async function attempt(id: string, raw: number, final: number) {
    const exec = f.bash('make check', id)
    f.guard(exec)
    await f.hooks.get('tools/post-execute')!(exec, f.result(raw), async () => ({ kind: 'accept' }))
    f.hooks.get('tools/result')!(exec, f.result(final))
  }
  const stats = () => f.memory.store.episodeStats(f.d.id, ref.id).count
  await attempt('altered', 0, 1)
  await attempt('success', 0, 0)
  assert.equal(stats(), 0)
  await attempt('first', 1, 1)
  await attempt('retry', 1, 1)
  assert.equal(stats(), 1)
  assert.equal(f.memory.store.read(f.d.id, ref.id)?.knowledge.verification, 'unverified')
  f.memory.store.recurEpisodes(f.d.id, sig, 'another-root')
  assert.equal(stats(), 2)
  clock += 15 * day
  assert.equal(f.memory.current(f.d, ref.id), undefined)
  assert.equal(f.memory.store.read(f.d.id, ref.id), undefined)
  assert.equal(stats(), 2)
  f.memory.store.recurEpisodes(f.d.id, sig, 'third-root')
  assert.equal(stats(), 3)
  clock += 91 * day
  assert.equal(stats(), 0)
})

test('actionInDomain checks containment behind an unrecognized-but-real executable name, not just the allowlisted ones', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'memory-command-scope-'))
  const a = join(base, 'a')
  mkdirSync(a, { recursive: true })
  mkdirSync(join(base, 'other-project'), { recursive: true })
  mkdirSync(join(a, 'sibling'))
  t.after(() => rmSync(base, { force: true, recursive: true }))
  const domain = resolveDomain(base, a, [a])!
  // Same `../`-escape shape as the recognized-executable case below, but behind
  // names command-scope.ts's shellExecutable allowlist does not special-case.
  for (const action of [
    '运行 docker-compose -f ../other-project/docker-compose.yml up',
    '运行 kubectl --kubeconfig ../other-project/kubeconfig.yaml apply -f deploy.yaml',
    '执行 terraform -chdir=../other-project apply',
  ])
    assert.equal(actionInDomain(domain, action), false, action)
  // The identical escape behind a recognized name was already rejected before this fix.
  assert.equal(actionInDomain(domain, '运行 docker -f ../other-project/docker-compose.yml up'), false)
  // An unrecognized name that stays in-domain is still accepted (no new false block).
  assert.equal(actionInDomain(domain, '运行 docker-compose -f sibling/docker-compose.yml up'), true)
})

test('memory validation also rejects an unrecognized-executable path escape', async (t) => {
  const { manualItem } = await import('../src/policy.ts')
  const base = mkdtempSync(join(tmpdir(), 'memory-automatic-scope-'))
  const a = join(base, 'a')
  mkdirSync(a, { recursive: true })
  mkdirSync(join(base, 'other-project'), { recursive: true })
  t.after(() => rmSync(base, { force: true, recursive: true }))
  const domain = resolveDomain(base, a, [a])!
  assert.throws(() => manualItem(domain, { action: '运行 docker-compose -f ../other-project/docker-compose.yml up',
    user_quote: '', when: '', exceptions: '', paths: [], conflicts_with_repo_guidance: false }), /outside_command_scope/)
})
