import assert from 'node:assert/strict'
import childProcess, { execFileSync } from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import {
  existsSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tempDirectory } from './temp-directory.ts'
import { dirname, join } from 'node:path'
import { MemoryStore } from '../src/store.ts'
import test, { type TestContext } from 'node:test'
import { manualItem, reviewItem, validateRule } from '../src/policy.ts'
import { semanticSlot } from '../src/personal.ts'
import { resolveDomain, resolveDomainCached, type AccessDomain } from '../src/domain.ts'
import { ProjectMemory, indexName } from '../src/service.ts'
import { apply } from '../src/index.ts'
import { prompts } from '../src/prompt-copy.ts'
import type { Agent, Execution, Host, HostEvent, Session } from '../src/host.ts'

function git(cwd: string, ...args: string[]) {
  execFileSync('git', ['-C', cwd, ...args], {
    stdio: 'ignore',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  })
}
// Keep the real Git binary and record its invocations on every platform.
function observeGit(t: TestContext, failFirst = false) {
  const run = childProcess.execFileSync
  let count = 0
  const spy = t.mock.method(childProcess, 'execFileSync', (file: string, ...args: any[]) => {
    if (file === 'git' && ++count === 1 && failFirst) throw Error('synthetic Git failure')
    return Reflect.apply(run, childProcess, [file, ...args])
  })
  syncBuiltinESMExports()
  t.after(() => { spy.mock.restore(); syncBuiltinESMExports() })
  return () => count
}
function workspace() {
  const dir = tempDirectory('dsh-memory-delivery-')

  const profile = join(dir, 'profile'),
    repo = join(dir, 'repo')
  mkdirSync(profile)
  mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main')
  mkdirSync(join(repo, 'payments'))
  mkdirSync(join(repo, 'frontend'))
  writeFileSync(join(repo, 'payments/AGENTS.md'), '仅供 payments 使用的说明。\n')
  writeFileSync(join(repo, 'frontend/AGENTS.md'), '仅供 frontend 使用、与此规则无关的说明。\n')
  writeFileSync(join(repo, 'payments/Makefile'), 'integration:\n\t@true\ntest-all:\n\t@true\n')
  git(repo, 'add', 'payments/AGENTS.md', 'frontend/AGENTS.md', 'payments/Makefile')
  git(repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'fixture')
  const domain = (cwd: string) => resolveDomain(profile, cwd) as AccessDomain
  return { dir, profile, repo, domain }
}
function reviewedGuidance(domain: AccessDomain, input: Parameters<typeof manualItem>[1]) {
  const draft = manualItem(domain, { ...input, user_quote: '' })
  return reviewItem(domain, draft, {}, undefined, [], undefined, undefined, true).guidance
}
/** Minimal host SDKs resolved via createRequire(installAnchor). */
function stubHostModules(writerPackage: 'dsh-session' | 'dsh-session-store' = 'dsh-session'): string {
  const dir = tempDirectory('dsh-memory-hostmods-')

  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'host-stub', version: '0.0.0' }))
  for (const [name, body] of [
    ['dsh-llm', `exports.isAgentLoopRequest = () => true
      exports.BlockAssembler = class { result = []; push(chunk) { if (chunk.block) this.result.push(chunk.block) } blocks() { return this.result } }
      exports.createUserMessage = value => value`],
    ['dsh-session', ''],
    [writerPackage, `exports.appendPluginRecord = (session, type, data) => {
      const events = session.snapshotEvents()
      const seq = events.length
      events.push({ seq, type, data })
      return seq
    }`],
  ] as const) {
    const pkgDir = join(dir, 'node_modules/@deepseek-ai', name)
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(
      join(pkgDir, 'package.json'),
      JSON.stringify({ name: '@deepseek-ai/' + name, version: '0.0.0', main: 'index.js' }),
    )
    writeFileSync(join(pkgDir, 'index.js'), body)
  }
  return join(dir, 'package.json')
}
/** A Host stub complete enough for apply() to run to completion (or degrade), for direct testing. */
function buildApplyHost(t: TestContext, agent: Agent, cwd: string, get: (name: string) => unknown) {
  const warnings: string[] = []
  const provided: Record<string, unknown> = {}
  const contexts = new Map<string, (ctx: { agent?: Agent }) => string>()
  const sections = new Map<string, () => string>()
  type TestTool = { name: string; execute: (args: object, exec: Execution) => Promise<string> }
  const tools = new Map<string, TestTool & { when: (step?: { agent: Agent }) => boolean }>()
  const listeners = new Map<string, ((...args: unknown[]) => unknown)[]>()
  const commands = new Map<string, Parameters<NonNullable<Host['commands']>['register']>[0]>()
  const host = {
    agents: { get: () => agent },
    workingDirectory: { get: () => cwd },
    systemPrompt: {
      section: (def: { name: string; text: () => string }) => sections.set(def.name, def.text),
      context: (def: { name: string; text: (ctx: { agent?: Agent }) => string }) => {
        contexts.set(def.name, def.text)
      },
    },
    tools: {
      register: (tool: TestTool, options: { when: (step?: { agent: Agent }) => boolean }) => tools.set(tool.name, { ...tool, ...options }),
      guard: () => {},
    },
    emit: () => {},
    on: (name: string, handler: (...args: unknown[]) => unknown) => {
      const existing = listeners.get(name)
      if (existing) existing.push(handler)
      else listeners.set(name, [handler])
    },
    get,
    commands: { register(command: Parameters<NonNullable<Host['commands']>['register']>[0]) { commands.set(command.name, command) } },
    inject: (services: string[], callback: (ctx: Host) => void) => {
      if (services.length === 1 && services[0] === 'commands') callback(host)
    },
    provide: (name: string, value: unknown) => {
      provided[name] = value
    },
    // Actually run the effect so the real memory.store/retrieval get closed after the test.
    effect: (factory: () => () => void) => t.after(factory()),
    logger: { warn: (m: string) => warnings.push(m) },
  } as unknown as Host
  return { host, warnings, provided, contexts, sections, tools, listeners, commands }
}
test('a rule with no path restriction stays valid while the agent works in an unrelated sibling directory', (t) => {
  const { repo, domain } = workspace()
  const atConfirm = domain(join(repo, 'payments'))
  const input = {
    action: 'commit 信息使用中文',
    when: '',
    exceptions: '',
    paths: [],
    conflicts_with_repo_guidance: false,
  }
  const guidance = reviewedGuidance(atConfirm, input)
  assert.equal(guidance.status, 'clear')
  const rule = {
    action: input.action,
    paths: input.paths,
    guidance,
    hard: {},
  }
  assert.ok(validateRule(domain(join(repo, 'payments')), rule).ok)
  // Moving to an unrelated sibling directory must not flip this project-wide rule stale,
  // even though that sibling has its own, unrelated AGENTS.md.
  assert.ok(validateRule(domain(join(repo, 'frontend')), rule).ok)
  // Re-entering the rule's own confirm-time scope still works correctly afterwards.
  assert.ok(validateRule(domain(join(repo, 'payments')), rule).ok)
})

test('a path-less rule confirmed at the project root (the common case) is unaffected by an unrelated subdirectory', (t) => {
  // Root encloses every cwd in the project, so a naive "cwd falls inside the recorded origin"
  // gate would stay permanently open for a root-confirmed rule, same as the original bug.
  const { repo, domain } = workspace()
  const atRoot = domain(repo)
  const input = {
    action: '提交信息使用中文',
    when: '',
    exceptions: '',
    paths: [],
    conflicts_with_repo_guidance: false,
  }
  const guidance = reviewedGuidance(atRoot, input)
  assert.equal(guidance.status, 'clear')
  const rule = { action: input.action, paths: input.paths, guidance, hard: {} }
  assert.ok(validateRule(atRoot, rule).ok)
  assert.ok(validateRule(domain(join(repo, 'frontend')), rule).ok)
  assert.ok(validateRule(atRoot, rule).ok)
})

test('a new AGENTS.md inside a path-scoped rule is caught only while standing in that newly touched subtree', (t) => {
  const { repo, domain } = workspace()
  const atConfirm = domain(repo)
  const input = {
    action: 'make integration',
    when: '',
    exceptions: '',
    paths: ['payments'],
    conflicts_with_repo_guidance: false,
  }
  const guidance = reviewedGuidance(atConfirm, input)
  const rule = { action: input.action, paths: input.paths, guidance, hard: {} }
  assert.ok(validateRule(domain(repo), rule).ok)
  mkdirSync(join(repo, 'payments/v2'))
  writeFileSync(join(repo, 'payments/v2/AGENTS.md'), '新的子目录说明。\n')
  // Standing directly in the newly touched subtree (still inside the rule's own scope) surfaces it.
  assert.equal(validateRule(domain(join(repo, 'payments/v2')), rule).reason, 'stale_guidance')
  // Standing at the rule's existing path root, that same new nested file does not affect it.
  assert.ok(validateRule(domain(join(repo, 'payments')), rule).ok)
})

test('cached domain resolution is reused across repeated calls at the same cwd but notices a real repository change', (t) => {
  const { profile, repo } = workspace()
  const cwd = join(repo, 'payments')
  const first = resolveDomainCached(profile, cwd)
  const second = resolveDomainCached(profile, cwd)
  assert.ok(first)
  assert.equal(second?.id, first?.id, 'an unchanged checkout must resolve to the same domain id')

  // A brand-new nested repository appearing inside the already-cached boundary must be noticed.
  const nested = join(repo, 'payments', 'nested-pkg')
  mkdirSync(nested)
  assert.equal(resolveDomainCached(profile, nested)?.id, first?.id, 'still inside the outer repo so far')
  git(nested, 'init', '-q', '-b', 'main')
  const afterNestedGit = resolveDomainCached(profile, nested)
  assert.notEqual(afterNestedGit?.id, first?.id, 'the new nested repository must get its own domain')
  assert.equal(afterNestedGit?.root, realpathSync.native(nested))

  // Removing that nested repository's .git must also be noticed, falling back to the outer repo.
  rmSync(join(nested, '.git'), { recursive: true, force: true })
  assert.equal(resolveDomainCached(profile, nested)?.id, first?.id, 'reverts to the outer repo once .git is gone')

  // The outer repo itself is unaffected throughout.
  assert.equal(resolveDomainCached(profile, cwd)?.id, first?.id)
})

test('a temporary Git failure in an existing checkout is retried without a filesystem change', (t) => {
  const { profile, repo } = workspace()
  observeGit(t, true)
  assert.equal(resolveDomainCached(profile,repo),undefined)
  assert.equal(resolveDomainCached(profile,repo)?.root,realpathSync.native(repo))
})

test('repeated per-step domain lookups (one per listener, many steps) spawn git only once, not once per lookup', (t) => {
  const { profile, repo } = workspace()
  const count = observeGit(t)
  // index.ts's systemPrompt.context() provider and audit.ts's llm/stream handler each independently
  // call memory.domain(agent) on every proposed step; simulate several steps of that, cwd unchanged.
  const steps = 5,
    listenersPerStep = 2
  let last
  for (let s = 0; s < steps; s++)
    for (let l = 0; l < listenersPerStep; l++) last = resolveDomainCached(profile, repo)
  assert.ok(last)
  // resolveDomain itself needs exactly 2 git spawns (show-toplevel, git-common-dir) for one real
  // resolution; every other one of the steps*listenersPerStep calls above must be a cache hit.
  assert.ok(
    count() <= 2,
    `expected at most 2 real git spawns for ${steps * listenersPerStep} lookups, got ${count()}`,
  )
})

test('a hard.branch rule is checked against the real current checkout, not a branch name cached from an earlier call', (t) => {
  const { repo, domain } = workspace()
  const input = {
    action: '发布分支相关事项使用中文沟通',
    when: '',
    exceptions: '',
    paths: [],
    user_quote: '',
    conflicts_with_repo_guidance: false,
  }
  const draft = manualItem(domain(repo), input)
  const rule = { ...draft, hard: { ...draft.hard, branch: 'main' } }
  assert.ok(validateRule(domain(repo), rule).ok)
  git(repo, 'checkout', '-q', '-b', 'feature')
  assert.equal(validateRule(domain(repo), rule).reason, 'outside_branch')
  git(repo, 'checkout', '-q', 'main')
  assert.ok(validateRule(domain(repo), rule).ok)
})

test('a Makefile target check is cached per file but still notices the target disappearing with no store write', (t) => {
  const { repo, domain } = workspace()
  const draft = reviewItem(domain(join(repo, 'payments')), manualItem(domain(join(repo, 'payments')), {
    action: 'make integration',
    when: '',
    exceptions: '',
    paths: [],
    user_quote: '',
    conflicts_with_repo_guidance: false,
  }), {}, undefined, [], undefined, undefined, true)
  assert.deepEqual(draft.hard.targets, [{ path: 'payments/Makefile', name: 'integration', dialect: 'make' }])
  // Repeated validation against the unchanged Makefile is a cache hit every time, same result.
  assert.ok(validateRule(domain(join(repo, 'payments')), draft).ok)
  assert.ok(validateRule(domain(join(repo, 'payments')), draft).ok)
  // Hand-editing the Makefile to drop the target, with no store write, must still be caught.
  writeFileSync(join(repo, 'payments/Makefile'), 'test-all:\n\t@true\n')
  assert.equal(validateRule(domain(join(repo, 'payments')), draft).reason, 'needs_review')
  // A different rule's target in a second, unrelated Makefile is parsed and cached independently.
  mkdirSync(join(repo, 'billing'))
  writeFileSync(join(repo, 'billing/Makefile'), 'release:\n\t@true\n')
  const other = manualItem(domain(join(repo, 'billing')), {
    action: 'make release',
    when: '',
    exceptions: '',
    paths: [],
    user_quote: '',
    conflicts_with_repo_guidance: false,
  })
  assert.ok(validateRule(domain(join(repo, 'billing')), other).ok)
  // The first Makefile's now-missing target is still correctly reported as missing.
  assert.equal(validateRule(domain(join(repo, 'payments')), draft).reason, 'needs_review')
})

test('a guidance file read is cached per file but a hand-edit with no store write still flips a rule stale', (t) => {
  const { repo, domain } = workspace()
  const input = {
    action: 'make integration',
    when: '',
    exceptions: '',
    paths: ['payments'],
    conflicts_with_repo_guidance: false,
  }
  const guidance = reviewedGuidance(domain(join(repo, 'payments')), input)
  const rule = { action: input.action, paths: input.paths, guidance, hard: {} }
  assert.ok(validateRule(domain(join(repo, 'payments')), rule).ok)
  assert.ok(validateRule(domain(join(repo, 'payments')), rule).ok)
  writeFileSync(join(repo, 'payments/AGENTS.md'), '必须改用其他命令。\n')
  assert.equal(validateRule(domain(join(repo, 'payments')), rule).reason, 'stale_guidance')
})

test('search() resolves the domain multiple times per call (before, internally, after) but spawns git only once across many calls', async (t) => {
  const { profile, repo } = workspace()
  const count = observeGit(t)
  const session: Session = { id: 'root', header: { cwd: repo, createdAt: 1 }, inheritedEventCount: 0, snapshotEvents: () => [] }
  const agent: Agent = { id: session.id, session }
  const host = {
    agents: { get: () => agent },
    workingDirectory: { get: () => repo },
    get: () => undefined,
    emit: () => {},
    logger: { warn: () => {} },
  } as unknown as Host
  const memory = new ProjectMemory(host, profile, {}, () => 0)
  t.after(() => memory.store.close())

  // Mirror project_memory_search's own call pattern: resolve domain before and after search(),
  // which itself resolves it at least twice more internally - all at the same, unchanged cwd.
  for (let i = 0; i < 5; i++) {
    const d = memory.domain(agent)
    assert.ok(d)
    await memory.search(agent, 'anything', 'keyword')
    assert.equal(memory.domain(agent)?.id, d?.id)
  }
  assert.ok(
    count() <= 2,
    `expected at most 2 real git spawns across 5 search() calls (4+ domain() resolutions each), got ${count()}`,
  )
})

test('pausing disables assistant tools and index, including outstanding reads, while settings can still manage records', async t => {
  const { profile, repo } = workspace()
  const anchor = stubHostModules()
  const session: Session = { id: 'root', header: { createdAt: 1 }, inheritedEventCount: 0, snapshotEvents: () => [] }
  const agent = { id: session.id, session }
  const { host, contexts, sections, tools } = buildApplyHost(t, agent, repo, name =>
    name === 'profileContext' ? { dir: profile, installAnchor: anchor } : undefined)
  apply(host)
  const manager = new ProjectMemory(host, profile, {}, () => 0)
  t.after(() => manager.store.close())
  const domain = manager.rootDomain(agent)
  const action = '交接单使用中文'
  const [ref] = manager.store.commitManual(domain.id, agent.id,
    { sessionId: agent.id, storeId: 'store', seq: 1, turnId: '1', origin: 'manual' },
    manualItem(domain, { action, when: '', exceptions: '', paths: [], user_quote: '', conflicts_with_repo_guidance: false })).entries
  const instructions = sections.get('project-memory:instructions')!
  const indexText = () => contexts.get(indexName)!({ agent })
  const invoke = async (name: string, args: object) => JSON.parse(await tools.get(name)!.execute(args, {
    agent, name, arguments: args, callId: name,
  }))
  assert.equal(tools.size, 6)
  for (const [name, tool] of tools) assert.equal(tool.when(), name !== 'project_memory_experience')
  assert.match(instructions(), /project_memory_propose/)
  assert.ok(indexText().includes(action))
  const inFlightSearch = invoke('project_memory_search', { query: action, mode: 'keyword' })
  const inFlightRead = invoke('project_memory_read', { id: ref.id })
  manager.store.setMemoryEnabled(false)
  manager.store.setMemoryEnabled(true)
  for (const result of await Promise.all([inFlightSearch, inFlightRead])) assert.equal(result.status, 'memory_disabled')
  manager.store.setMemoryEnabled(false)
  assert.ok([...tools.values()].every(tool => !tool.when()))
  assert.doesNotMatch(instructions(), /project_memory_/)
  assert.equal(indexText(), '')
  assert.equal((await invoke('project_memory_read', { id: ref.id })).status, 'memory_disabled')
  assert.equal((await invoke('project_memory_source', { id: ref.id })).status, 'memory_disabled')
  assert.equal((await invoke('project_memory_search', { query: action })).status, 'memory_disabled')
  assert.equal((await invoke('project_memory_propose', {})).status, 'memory_disabled')
  const listed = await manager.manage(agent, 'search', { query: action, mode: 'keyword' })
  assert.ok('rules' in listed && listed.rules.some(row => row.id === ref.id && !row.indexed))
  const read = await manager.manage(agent, 'read', ref)
  assert.ok('action' in read && read.action === action)
  manager.store.setMemoryEnabled(true)
  assert.ok(indexText().includes(action))
  assert.equal((await invoke('project_memory_read', { id: ref.id })).action, action)
})

test('the runtime-context index provider degrades to an empty contribution, with a warning, when the store throws', (t) => {
  const anchor = stubHostModules()
  const dir = tempDirectory('dsh-memory-apply-')

  const profileDir = join(dir, 'profile')
  mkdirSync(profileDir)
  const repo = join(dir, 'repo')
  mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main')

  const session: Session = {
    id: 'root',
    header: { cwd: repo, createdAt: 1 },
    inheritedEventCount: 0,
    snapshotEvents: () => [],
  }
  const agent: Agent = { id: session.id, session }
  const { host, warnings, contexts } = buildApplyHost(t, agent, repo, (name) =>
    name === 'profileContext' ? { dir: profileDir, installAnchor: anchor } : undefined,
  )
  apply(host, {})
  const text = contexts.get(indexName)
  assert.ok(text, 'the runtime-context index provider must be registered')
  // Sanity: with nothing corrupted yet, it renders normally (no rules, so empty).
  assert.equal(text!({ agent }), '')

  t.mock.method(MemoryStore.prototype, 'indexHeads', () => { throw Error('index read failed') })

  assert.doesNotThrow(() => text!({ agent }))
  assert.equal(text!({ agent }), '')
  assert.ok(warnings.length, 'a warning must be logged, the error must not be swallowed silently')
})

test('the llm/stream audit hook degrades without aborting the stream, with a warning, when the store throws', (t) => {
  const anchor = stubHostModules()
  const dir = tempDirectory('dsh-memory-apply-')

  const profileDir = join(dir, 'profile')
  mkdirSync(profileDir)
  const repo = join(dir, 'repo')
  mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main')

  const session: Session = {
    id: 'root',
    header: { cwd: repo, createdAt: 1 },
    inheritedEventCount: 0,
    snapshotEvents: () => [],
  }
  const agent: Agent = { id: session.id, session }
  const { host, warnings, listeners } = buildApplyHost(t, agent, repo, (name) =>
    name === 'profileContext' ? { dir: profileDir, installAnchor: anchor } : undefined,
  )
  // audit.ts's llm/stream handler looks the agent up from req.sessionId via ctx.agents.get,
  // independent of the fixed agent the rest of this harness otherwise assumes.
  ;(host.agents as unknown as { get: (id: string) => Agent | undefined }).get = (id) =>
    id === agent.id ? agent : undefined
  apply(host, {})
  const [streamHandler] = listeners.get('llm/stream') ?? []
  assert.ok(streamHandler, 'the llm/stream handler must be registered')

  t.mock.method(MemoryStore.prototype, 'recordDelivery', () => { throw Error('delivery write failed') })

  let nextCalled = 0
  const next = () => {
    nextCalled++
    return 'stream-sentinel'
  }
  const req = {
    sessionId: session.id,
    messages: [
      {
        role: 'user',
        source: {
          kind: 'runtime-context',
          sections: [{ name: indexName, text: '一些规则描述 [mem-deadbeef1@1]' }],
        },
        content: [{ type: 'text', text: '一些规则描述 [mem-deadbeef1@1]' }],
      },
    ],
  }
  let result: unknown
  assert.doesNotThrow(() => {
    result = streamHandler(req, next)
  })
  assert.equal(result, 'stream-sentinel')
  assert.equal(nextCalled, 1, 'next() must still be called so the model stream is not aborted')
  assert.ok(warnings.length, 'a warning must be logged, the error must not be swallowed silently')
})

test('source-session access gates form and scope evidence before and after the tool awaits', async t => {
  const { profile, repo, domain } = workspace()
  const anchor = stubHostModules()
  const agent = { id:'reader', session:{ id:'reader', header:{cwd:repo, createdAt:1}, inheritedEventCount:0, snapshotEvents:() => [] } }
  let allowOrigin = true
  const { host, tools } = buildApplyHost(t, agent, repo, name =>
    name === 'profileContext' ? {dir:profile, installAnchor:anchor} : name === 'remoteAccess' ?
      {allows:(scope: {id?: string}) => scope.id !== 'writer' || allowOrigin} : undefined)
  apply(host)
  const store = new MemoryStore(profile)
  t.after(() => store.close())
  const project = domain(repo).id, quote = 'Always use my chosen format'
  const option = { userSeq:1, callSeq:2, resultSeq:3, questionId:'q', question:'Which private form question?', label:'Violet' }
  const correction = { turnId:'2', seq:4, start:0, end:5, previous:{id:'mem-old', rev:1} }
  const p = store.propose(project, 'writer', { storeId:'s', sessionId:'writer', seq:1, turnId:'1', origin:'user' }, [{
    action:quote+'\nViolet', paths:[], when:'', exceptions:'', user_quote:quote, conflicts_with_repo_guidance:false,
    evidence:{seq:1, start:0, end:quote.length}, source:{formSelection:option, scopeClarification:correction},
  }])
  const [ref] = store.review(project,'writer',p.id,p.revision,p.digest,[{index:0}]).entries
  const read = (name: string) => tools.get(name)!.execute(ref, {name, agent, arguments:ref, callId:'lookup'})
  const evidence = JSON.parse(await read('project_memory_source'))
  assert.deepEqual(evidence.formSelection, option)
  assert.deepEqual(evidence.scopeClarification, correction)
  const inflight = read('project_memory_source')
  queueMicrotask(() => { allowOrigin = false })
  assert.equal(JSON.parse(await inflight).status, 'not_found')
  const retained = JSON.parse(await read('project_memory_source'))
  assert.equal(retained.quote, quote)
  assert.equal('formSelection' in retained, false)
  assert.equal('scopeClarification' in retained, false)
  assert.equal(JSON.parse(await read('project_memory_read')).action, quote+'\nViolet')
})

for (const [writerPackage, legacyModule] of [
  ['dsh-session', 'writer'], ['dsh-session-store', 'empty'], ['dsh-session-store', 'nested'], ['dsh-session-store', 'non-callable'],
] as const)
test(`a verified write through ${writerPackage} (legacy module: ${legacyModule}) counts as a delivery without crediting a lookup`, async t => {
  const { profile, repo } = workspace()
  const anchor = stubHostModules(writerPackage)
  const packages = join(dirname(anchor), 'node_modules', '@deepseek-ai')
  if (legacyModule === 'nested') {
    const dependencies = join(packages, 'dsh-session-store', 'node_modules', '@deepseek-ai')
    mkdirSync(dependencies, {recursive:true})
    renameSync(join(packages, 'dsh-session'), join(dependencies, 'dsh-session'))
  }
  if (legacyModule === 'non-callable')
    writeFileSync(join(packages, 'dsh-session', 'index.js'), 'exports.appendPluginRecord = {}')
  const events: HostEvent[] = []
  const session: Session = { id:'writer', header:{cwd:repo, createdAt:1}, inheritedEventCount:0, snapshotEvents:() => events }
  const agent = { id:session.id, session, model:{current:() => ({provider:'test', model:'review'})} }
  const llm = { async *stream() {
    const items = ['blue', 'violet'].map((action, index) => ({ index, action, topic:['theme','badge'][index],
      decision:'create', kind:'fact', scope:'global', owner:'speaker', usage:'on_demand',
      retention:{basis:'stable_fact', cue:action, applicability:'general'} }))
    yield { type:'block-end', block:{ type:'text', text:JSON.stringify({items}) } }
    yield { type:'finish', reason:{kind:'stop'} }
  } }
  const { host, listeners, tools } = buildApplyHost(t, agent, repo, name =>
    name === 'profileContext' ? {dir:profile, installAnchor:anchor} : name === 'llm' ? llm : undefined)
  apply(host)
  assert.ok(tools.has('project_memory_propose'))
  const store = new MemoryStore(profile)
  t.after(() => store.close())
  events.push({seq:0, type:'turn/start', data:{turn:1}})
  const user = { seq:1, type:'user/message', data:{turn:1, source:{kind:'user'}, content:[{type:'text',text:'My theme is blue. My badge is violet.'}]} }
  events.push(user)
  for (const emit of listeners.get('session/event')!) emit(session, user)
  await Promise.resolve()
  const name = 'project_memory_propose'
  const args = { items:[
    {scope:'global', kind:'fact', topic:'theme', action:'blue', user_quote:'My theme is blue'},
    {scope:'global', kind:'fact', topic:'badge', action:'violet', user_quote:'My badge is violet', sensitive:true},
  ] }
  const call = await tools.get(name)!.execute(args, {name, agent, arguments:args, callId:'wrote'})
  const receipt = JSON.parse(call)
  assert.equal(receipt.status, 'saved')
  const [theme, badge] = receipt.results
  assert.equal(theme.stored.action, 'blue')
  assert.equal(badge.stored.protected, true)
  const deliver = (results: unknown[]) => listeners.get('llm/stream')![0]({ sessionId:agent.id, messages:[
    {role:'tool', toolCallId:'wrote', content:[{type:'text',text:JSON.stringify({...receipt, results})}]},
  ] }, () => {})
  const domain = 'profile:personal'
  deliver([{...theme, stored:{...theme.stored, when:'changed'}}, badge])
  assert.deepEqual(store.delivered(domain, agent.id), [])
  deliver(receipt.results)
  assert.deepEqual(store.delivered(domain, agent.id), [{id:theme.id, rev:theme.rev}])
  assert.equal(store.usageSignals(domain).find(row => row.id === theme.id)?.opened, 0)
})

test('turn receipts bind hints, visible bodies, citations and verified Bash results to their request', async t => {
  const { profile, repo } = workspace()
  const anchor = stubHostModules()
  const events: HostEvent[] = []
  const session: Session = { id: 'viewer', header: { cwd: repo, createdAt: 1 }, inheritedEventCount: 0,
    snapshotEvents: () => events }
  const agent = { id: session.id, session }
  const { host, listeners, tools } = buildApplyHost(t, agent, repo, name =>
    name === 'profileContext' ? { dir: profile, installAnchor: anchor } : undefined)
  let guard!: Parameters<Host['tools']['guard']>[0]
  host.tools.guard = fn => { guard = fn }
  apply(host)
  const manager = new ProjectMemory(host, profile, {}, () => 0)
  t.after(() => manager.store.close())
  const scope = manager.personal.id
  const source = { storeId: 's', seq: 1, turnId: '1', sessionId: 'author', origin: 'manual' as const }
  const [ref] = manager.store.commitManual(scope, 'author', source, {
    action: 'npm test', semanticTopic: 'verification', usage: 'on_demand', paths: [], when: '',
    exceptions: '', user_quote: '', conflicts_with_repo_guidance: false,
  }).entries
  const tag = '[' + ref.id + '@' + ref.rev + ']'
  const event = (type: string, data: HostEvent['data']) => {
    const e = { seq: events.length, type, data }
    events.push(e)
    for (const emit of listeners.get('session/event')!) emit(session, e)
    return e.seq
  }
  const snapshot = (text: string) => ({ role: 'user', source: { kind: 'runtime-context', sections: [{ name: indexName, text }] },
    content: [{ type: 'text', text }] })
  const request = (...messages: unknown[]) => listeners.get('llm/stream')![0]({ sessionId: agent.id, messages }, () => {})
  const say = (turn: number, step: number) => event('assistant/message', { turn, step,
    message: { role: 'assistant', content: [{ type: 'text', text: 'Based on ' + tag + ' and [mem-deadbeef@42].' }] } })
  const records = (seq: number) => manager.turnReceipts(agent, seq).requests
  const run = async (callId: string, rejected: boolean, cwd = realpathSync(repo)) => {
    const args = { command: 'npm test' }
    const exec = { name: 'bash', agent, callId, arguments: args }
    event('tool/call', { name: exec.name, callId, arguments: JSON.stringify(args) })
    assert.equal(guard(exec), undefined)
    const result = { isError: false, value: { cwd, exitCode: 1, signal: null, aborted: false,
      timedOut: false, sandbox: { runnerFailed: rejected } } }
    for (const hook of listeners.get('tools/post-execute')!) await hook(exec, result, async () => ({ kind: 'accept' }))
    for (const hook of listeners.get('tools/result')!) hook(exec, result)
    event('tool/result', { message: { toolCallId: callId, content: [{ type: 'text', text: 'exit: 1' }] } })
  }
  event('turn/start', { turn: 1 })
  event('step/start', { turn: 1, step: 1 })
  const hint = snapshot(prompts.en.lookupPrefix + 'verify ' + tag + prompts.en.lookupEnd + prompts.en.lookup)
  request(hint)
  const first = say(1, 1)
  await run('guessed-command', false)
  const hinted = { ...ref, hint: true, body: false, cited: true, executed: false }
  assert.deepEqual(records(first), [{ step: 1, retry: 0, entries: [hinted] }])
  assert.deepEqual(manager.store.delivered(scope, agent.id), [], 'a hint alone is never counted as body delivery')

  event('step/start', { turn: 1, step: 2 })
  const read = tools.get('project_memory_read')!
  const text = await read.execute(ref, { name: read.name, agent, arguments: ref, callId: 'expand' })
  assert.equal(JSON.parse(text).action, 'npm test')
  request(hint, { role: 'tool', toolCallId: 'expand', content: [{ type: 'text', text }] })
  request(hint, { role: 'tool', toolCallId: 'expand', content: [{ type: 'text', text }] })
  const second = say(1, 2)
  const body = { ...ref, hint: false, body: true, cited: false, executed: false, topic: 'verification' }
  await run('sandbox-denied', true)
  assert.deepEqual(records(second).at(-1)?.entries, [{ ...body, cited: true }])
  await run('different-directory', false, join(repo, 'payments'))
  assert.deepEqual(records(second).at(-1)?.entries, [{ ...body, cited: true }])
  const writeAudit = MemoryStore.prototype.audit
  const failingAudit = t.mock.method(MemoryStore.prototype, 'audit', function (this: MemoryStore, ...args: Parameters<typeof writeAudit>) {
    if (args[2] === 'bash_result') throw Error('injected audit failure')
    return writeAudit.apply(this, args)
  })
  await run('receipt-failed', false)
  failingAudit.mock.restore()
  assert.deepEqual(records(second).at(-1)?.entries, [{ ...body, cited: true }])
  await run('actual-nonzero-exit', false)
  assert.deepEqual(records(second), [
    { step: 1, retry: 0, entries: [hinted] },
    { step: 2, retry: 0, entries: [body] },
    { step: 2, retry: 1, entries: [{ ...body, cited: true, executed: true }] },
  ])
  assert.equal(records(first).length, 1, 'later requests cannot change the earlier answer')

  event('turn/end', { turn: 1 })
  event('turn/start', { turn: 2 })
  event('step/start', { turn: 2, step: 1 })
  request(snapshot('Standing agreement → npm test ' + tag), snapshot(prompts.en.lookup))
  const later = say(2, 1)
  await run('old-context-command', false)
  assert.deepEqual(records(later), [{ step: 1, retry: 0, entries: [{ ...body, cited: true }] }],
    'a retained body was visible, but the superseded index cannot credit the command')
  const storeId = manager.storeId(session)
  for (const [domains, id, store] of [
    [[manager.rootDomain(agent).id], session.id, storeId], [[scope], 'other', storeId], [[scope], session.id, 'other-store'],
  ] as const) assert.deepEqual(manager.store.turnReceipts([...domains], id, store, '1', 2), [])
  manager.store.revoke(scope, ref.id, ref.rev)
  assert.equal(records(second).at(-1)?.entries[0].topic, undefined)
})

test('records a revision actually sent even if another session withdrew it after prompt assembly', t => {
  const { profile, repo } = workspace()
  const anchor = stubHostModules()
  const session: Session = { id: 'viewer', header: { createdAt: 1 }, inheritedEventCount: 0, snapshotEvents: () => [] }
  const agent = { id: session.id, session }
  const { host, listeners, contexts } = buildApplyHost(t, agent, repo, name =>
    name === 'profileContext' ? { dir: profile, installAnchor: anchor } : undefined)
  apply(host, { promptLanguage: 'zh' })
  const manager = new ProjectMemory(host, profile, {}, () => 0)
  t.after(() => manager.store.close())
  const domain = manager.rootDomain(agent)
  const [ref] = manager.store.commitManual(domain.id, 'author',
    { storeId: 's', sessionId: 'author', seq: 1, turnId: '1', origin: 'manual' },
    manualItem(domain, { action: '交接使用中文', when: '', exceptions: '', paths: [], user_quote: '', conflicts_with_repo_guidance: false })).entries
  const index = contexts.get(indexName)!
  const text = index({ agent })
  assert.ok(text.includes(ref.id))
  manager.store.revoke(domain.id, ref.id, ref.rev, 'author')
  listeners.get('llm/stream')![0]({ sessionId: agent.id, messages: [{
    source: { kind: 'runtime-context', sections: [{ name: indexName, text }] }, content: [{ type: 'text', text }],
  }] }, () => {})
  assert.deepEqual(manager.store.delivered(domain.id, agent.id), [ref])
  assert.ok(index({ agent }).includes('[' + ref.id + '] 已撤回'))
})

test('forks receive withdrawals for project and profile tool results actually inherited and delivered', async t => {
  const { dir, profile, repo, domain } = workspace()
  const other = join(dir, 'other')
  mkdirSync(other)
  git(other, 'init', '-q')
  const anchor = stubHostModules()
  const events: HostEvent[] = []
  const parent: Agent = { id: 'parent', session: { id: 'parent', header: { cwd: repo, createdAt: 1 },
    inheritedEventCount: 0, snapshotEvents: () => events } }
  const agents = new Map([[parent.id, parent]])
  const { host, listeners, contexts, tools } = buildApplyHost(t, parent, repo, name =>
    name === 'profileContext' ? { dir: profile, installAnchor: anchor } : undefined)
  host.agents = agents
  host.workingDirectory.get = session => session.header.cwd!
  apply(host, { promptLanguage: 'zh' })
  const store = new MemoryStore(profile)
  t.after(() => store.close())
  const project = domain(repo).id
  const profileDomain = 'profile:personal'
  const save = (scope: string, action: string) => store.commitManual(scope, 'author',
    { storeId: 's', sessionId: 'author', seq: 1, turnId: '1', origin: 'manual' }, {
      action, usage: 'on_demand', when: '', exceptions: '', paths: [], user_quote: '', conflicts_with_repo_guidance: false,
    }).entries[0]
  const read = save(profileDomain, 'Use a blue heading')
  const globalHit = save(profileDomain, 'Use amber in the chart')
  const projectHit = save(project, 'Use amber in the diagram')
  const unseen = save(profileDomain, 'Use lilac in the caption')
  async function result(name: string, args: object, callId: string, delivered: boolean) {
    const text = await tools.get(name)!.execute(args, { agent: parent, name, arguments: args, callId })
    const message = { role: 'tool', toolCallId: callId, content: [{ type: 'text', text }] }
    events.push({ type: 'tool/result', seq: events.length, data: { message } })
    if (delivered) listeners.get('llm/stream')![0]({ sessionId: parent.id, messages: [message] }, () => {})
  }
  await result('project_memory_read', { id: read.id }, 'read', true)
  const afterRead = events.length
  await result('project_memory_search', { query: 'amber', mode: 'keyword' }, 'search', true)
  await result('project_memory_read', { id: unseen.id }, 'unseen', false)
  for (const ref of [read, globalHit, unseen]) store.revoke(profileDomain, ref.id, ref.rev)
  store.revoke(project, projectHit.id, projectHit.rev)
  function forkMarkers(id: string, cwd: string, count: number) {
    const prefix = events.slice(0, count)
    const agent: Agent = { id, session: { id, header: { cwd, parentSession: parent.id, createdAt: 2 },
      inheritedEventCount: count, snapshotEvents: () => prefix } }
    agents.set(id, agent)
    const index = contexts.get(indexName)!({ agent })
    return [read, globalHit, projectHit, unseen].filter(ref => index.includes('[' + ref.id + '] 已撤回'))
  }
  assert.deepEqual(forkMarkers('complete', repo, events.length), [read, globalHit, projectHit])
  assert.deepEqual(forkMarkers('switched', other, events.length), [read, globalHit])
  assert.deepEqual(forkMarkers('early', repo, afterRead), [read])
  assert.deepEqual(forkMarkers('empty', repo, 0), [])
})

test('each host profile opens its own memory database and controls its own assistant tools', (t) => {
  const { dir, profile, repo } = workspace()
  const other = join(dir, 'second-profile')
  mkdirSync(other)
  const anchor = stubHostModules()
  const session: Session = { id: 'root', header: { cwd: repo, createdAt: 1 }, inheritedEventCount: 0, snapshotEvents: () => [] }
  const agent = { id: session.id, session }
  const open = (profileDir: string) => {
    const { host, tools, provided } = buildApplyHost(t, agent, repo, name =>
      name === 'profileContext' ? { dir: profileDir, installAnchor: anchor } : undefined)
    apply(host)
    assert.equal(provided.projectMemoryReady, true)
    assert.ok(existsSync(join(profileDir, 'memory-bond', 'memory.sqlite')))
    return tools.get('project_memory_search')!
  }
  const first = open(profile)
  assert.equal(existsSync(join(other, 'memory-bond')), false)
  const second = open(other)
  const manager = new MemoryStore(profile)
  try {
    manager.setMemoryEnabled(false)
    assert.equal(first.when(), false)
    assert.equal(second.when(), true)
  } finally { manager.close() }
})

test('empty scopes stop repeated searches for this turn and newly saved facts immediately reopen search', async t => {
  const { profile, repo, domain } = workspace()
  const anchor = stubHostModules()
  const events: HostEvent[] = [{ type: 'turn/start', seq: 0, data: { turn: 1 } }]
  const session: Session = { id: 'viewer', header: { cwd: repo, createdAt: 1 },
    inheritedEventCount: 0, snapshotEvents: () => events }
  const agent = { id: session.id, session }
  const { host, tools } = buildApplyHost(t, agent, repo, name =>
    name === 'profileContext' ? { dir: profile, installAnchor: anchor } : undefined)
  apply(host, { promptLanguage: 'en' })
  const search = tools.get('project_memory_search')!
  const lookup = async (args: object) => JSON.parse(await search.execute(args, {
    agent, arguments: args, name: 'project_memory_search', callId: 'call',
  }))
  assert.equal(search.when({ agent }), true)
  const empty = await lookup({ query: 'nothing' })
  assert.equal(empty.match, 'empty_scope')
  assert.equal(empty.guidance, prompts.en.empty)
  assert.equal(search.when({ agent }), false)
  assert.equal(search.when({ agent }), false)
  assert.equal(tools.get('project_memory_propose')!.when({ agent }), true)
  events.push({ type: 'turn/start', seq: 1, data: { turn: 2 } })
  assert.equal(search.when({ agent }), true)
  assert.equal((await lookup({ query: 'again' })).match, 'empty_scope')
  assert.equal(search.when({ agent }), false)

  // A separate process/connection saves a fact between tool-set resolutions.
  const store = new MemoryStore(profile)
  t.after(() => store.close())
  const global = 'profile:personal'
  const save = (scope: string) => store.commitManual(scope, 'author',
    { storeId: 's', sessionId: 'author', seq: 1, turnId: '1', origin: 'manual' },
    { action: 'chartreuse', usage: 'on_demand', when: '', exceptions: '', paths: [], user_quote: '', conflicts_with_repo_guidance: false }).entries[0]
  const ref = save(global)
  assert.equal(search.when({ agent }), true)
  assert.equal((await lookup({ query: 'nothing', scope: 'project' })).match, 'empty_scope')
  assert.equal(search.when({ agent }), true, 'a different readable scope has a live rule')
  const found = await lookup({ query: 'chartreuse', mode: 'keyword' })
  assert.equal(found.rules[0].id, ref.id)
  assert.equal(found.guidance, undefined)
  const missed = await lookup({ query: 'unmatched', mode: 'keyword' })
  assert.deepEqual(missed.rules, [])
  assert.notEqual(missed.match, 'empty_scope')
  assert.equal(missed.guidance, prompts.en.empty)
  assert.equal(search.when({ agent }), true, 'a query miss must leave independent clues available')
  store.revoke(global, ref.id, ref.rev)
  assert.equal((await lookup({ query: 'anything' })).match, 'empty_scope')
  assert.equal(search.when({ agent }), false)
  const project = save(domain(repo).id)
  assert.equal(search.when({ agent }), true)
  assert.equal((await lookup({ query: 'chartreuse', mode: 'keyword' })).rules[0].id, project.id)
})

test('a generic release lookup shows competing conditions and only a chosen revision delivers its action', async t => {
  const { profile, repo, domain } = workspace()
  const anchor = stubHostModules()
  const events: HostEvent[] = [{ type: 'turn/start', seq: 0, data: { turn: 1 } }]
  const session: Session = { id: 'viewer', header: { cwd: repo, createdAt: 1 },
    inheritedEventCount: 0, snapshotEvents: () => events }
  const agent = { id: session.id, session }
  const { host, tools, listeners } = buildApplyHost(t, agent, repo, name =>
    name === 'profileContext' ? { dir: profile, installAnchor: anchor } : undefined)
  apply(host, { promptLanguage: 'en' })
  const store = new MemoryStore(profile)
  t.after(() => store.close())
  const project = domain(repo).id
  const paths = ['payments']
  const save = (action: string, when: string, exceptions: string) => store.commitManual(project, 'author',
    { storeId: 's', sessionId: 'author', seq: 1, turnId: '1', origin: 'manual' },
    { action, when, exceptions, paths, usage: 'on_demand', semanticTopic: 'release',
      slot: semanticSlot('project', 'release', undefined, { when, paths }),
      user_quote: '', conflicts_with_repo_guidance: false }).entries[0]
  const stagingAction = 'Publish the release with a purple label'
  const productionAction = 'Publish the release with a silver label'
  const staging = save(stagingAction, 'Staging builds', 'Skip retired environments')
  const production = save(productionAction, 'Production builds', 'Skip retired environments')

  const call = async (name: string, args: object, callId: string) => {
    const text = await tools.get(name)!.execute(args, { agent, name, arguments: args, callId })
    const message = { role: 'tool', toolCallId: callId, content: [{ type: 'text', text }] }
    for (const listener of listeners.get('llm/stream')!) {
      listener({ sessionId: agent.id, messages: [message] }, () => {})
    }
    return JSON.parse(text)
  }
  const search = (args: object, callId: string) => call('project_memory_search', args, callId)
  const query = { query: 'release', mode: 'keyword' }
  const preview = await search(query, 'generic')
  const limited = await search({ ...query, limit: 1 }, 'limited')
  for (const result of [preview, limited]) {
    assert.equal(result.match, 'ambiguous')
    assert.match(result.guidance, /project_memory_read/u)
    assert.ok(result.rules.every((row: object) => !('action' in row)))
    assert.doesNotMatch(JSON.stringify(result), /purple label|silver label/u)
  }
  assert.equal(preview.rules.length, 2)
  assert.equal(limited.rules.length, 1)
  assert.equal(limited.totalMatches, 2)
  const choices = preview.rules as { id: string; rev: number; when: string; exceptions: string; paths: string[] }[]
  for (const [condition, ref] of [['Staging builds', staging], ['Production builds', production]] as const) {
    const choice = choices.find(row => row.when === condition)
    assert.ok(choice)
    assert.equal(choice.id, ref.id)
    assert.equal(choice.rev, ref.rev)
    assert.equal(choice.exceptions, 'Skip retired environments')
    assert.deepEqual(choice.paths, paths)
  }
  assert.ok(store.usageSignals(project).every(row => row.opened === 0))
  const selected = choices.find(row => row.when === 'Production builds')!
  const full = await call('project_memory_read', { id: selected.id, rev: selected.rev }, 'read-production')
  assert.equal(full.action, productionAction)
  assert.equal(full.statement, 'For Production builds, ' + productionAction + ' (exception: Skip retired environments)')
  assert.equal(full.when, selected.when)
  assert.deepEqual(store.usageSignals(project).filter(row => row.opened).map(row => row.id), [production.id])
  const exact = await search({ query: staging.id + '@' + staging.rev }, 'exact-staging')
  assert.equal(exact.match, 'exact_id')
  assert.equal(exact.rules[0].action, stagingAction)
  assert.equal(exact.rules[0].statement, 'For Staging builds, ' + stagingAction + ' (exception: Skip retired environments)')
})

test('search returns new evidence in full and compacts only current-turn rows visible to the model', async t => {
  const { profile, repo, domain } = workspace()
  const anchor = stubHostModules()
  const events: HostEvent[] = [{ type: 'turn/start', seq: 0, data: { turn: 1 } }]
  const session: Session = { id: 'viewer', header: { cwd: repo, createdAt: 1 },
    inheritedEventCount: 0, snapshotEvents: () => events }
  const agent = { id: session.id, session }
  const { host, tools, listeners } = buildApplyHost(t, agent, repo, name =>
    name === 'profileContext' ? { dir: profile, installAnchor: anchor } : undefined)
  apply(host)
  const store = new MemoryStore(profile)
  t.after(() => store.close())
  const save = (action: string) => store.commitManual(domain(repo).id, 'author',
    { storeId: 's', sessionId: 'author', seq: 1, turnId: '1', origin: 'manual' },
    { action, usage: 'on_demand', when: '', exceptions: '', paths: [], user_quote: '', conflicts_with_repo_guidance: false }).entries[0]
  const blue = save('blue bird')
  const red = save('red bird')
  const lookup = async (query: string, callId: string) => {
    const name = 'project_memory_search'
    const args = { query, mode: 'keyword' }
    const text = await tools.get(name)!.execute(args, { name, agent, arguments: args, callId })
    return { result: JSON.parse(text), message: { role: 'tool', toolCallId: callId, content: [{ type: 'text', text }] } }
  }
  const deliver = (...messages: unknown[]) => {
    for (const listener of listeners.get('llm/stream')!)
      listener({ sessionId: agent.id, messages }, () => {})
  }
  const first = await lookup('blue', 'first')
  assert.equal(first.result.rules[0].action, 'blue bird')
  assert.equal((await lookup('blue', 'sibling')).result.rules[0].action, 'blue bird')
  const signal = () => store.usageSignals(domain(repo).id).find(row => row.id === blue.id)!
  for (const row of [{ ...blue, alreadyShown: true }, { ...blue, action: 'blue…' }, { ...blue, rev: blue.rev + 1, action: 'blue bird' }]) {
    deliver({ ...first.message, content: [{ type: 'text', text: JSON.stringify({ rules: [row] }) }] })
    assert.equal(signal().delivered, 0)
  }
  deliver({ ...first.message, content: [{ type: 'text', text: blue.id + ' (truncated)' }] })
  deliver({ ...first.message, isError: true })
  assert.equal(signal().opened, 0)
  deliver(first.message)
  assert.equal(signal().opened, 1)
  const overlap = await lookup('bird', 'overlap')
  assert.deepEqual(overlap.result.rules.find((r: { id: string }) => r.id === blue.id), { ...blue, alreadyShown: true })
  assert.equal(overlap.result.rules.find((r: { id: string }) => r.id === red.id).action, 'red bird')
  assert.equal(overlap.result.progress, undefined)
  deliver(first.message, overlap.message)
  const repeated = await lookup('bird', 'repeated')
  assert.deepEqual(repeated.result.rules.map((r: { id: string }) => r.id), overlap.result.rules.map((r: { id: string }) => r.id))
  assert.ok(repeated.result.rules.every((r: { alreadyShown?: boolean }) => r.alreadyShown))
  assert.equal(repeated.result.progress, 'no_new_evidence')
  assert.equal((await lookup('unmatched', 'empty')).result.progress, 'no_new_evidence')
  assert.equal((await lookup(red.id, 'exact')).result.rules[0].action, 'red bird')
  store.pin(domain(repo).id, blue.id, blue.rev, true)
  const pinned = await lookup('blue', 'pinned')
  assert.equal(pinned.result.rules[0].pinned, true)
  assert.equal(pinned.result.progress, undefined)
  store.pin(domain(repo).id, blue.id, blue.rev, false)
  // The most recent request contains only compact references (e.g. after compaction).
  deliver(repeated.message)
  assert.equal((await lookup('blue', 'restore')).result.rules[0].action, 'blue bird')
  events.push({ type: 'turn/start', seq: events.length, data: { turn: 2 } })
  deliver(first.message)
  assert.equal((await lookup('blue', 'next-turn')).result.rules[0].action, 'blue bird')
})

for (const [reason, context, expectedWarning] of [
  ['missing profile context', () => undefined, /profileContext\.dir/],
  ['missing host module anchor', (dir: string) => ({ dir }), /installAnchor/],
  ['unresolvable host modules', (dir: string) => ({ dir, installAnchor: join(dir, 'package.json') }), /@deepseek-ai\/dsh-llm/],
] as const) {
  test('plugin initialization reports ' + reason, (t) => {
    const dir = tempDirectory('dsh-memory-apply-')

    const session: Session = { id: 'root', header: { cwd: dir, createdAt: 1 }, inheritedEventCount: 0, snapshotEvents: () => [] }
    const agent = { id: session.id, session }
    const { host, provided, warnings } = buildApplyHost(t, agent, dir, name =>
      name === 'profileContext' ? context(dir) : undefined)
    apply(host)
    assert.match(warnings[0], expectedWarning)
    assert.equal(provided.projectMemoryReady, undefined)
    assert.equal(existsSync(join(dir, 'memory-bond')), false)
  })
}

for (const [module, missing] of [
  ['dsh-llm', 'isAgentLoopRequest'], ['dsh-session', 'appendPluginRecord'],
  ['dsh-llm', 'model_review_sdk_unavailable'],
  ['tools', 'tools.guard'],
] as const) {
  test('status reports missing host capability ' + missing, async t => {
    const { profile, repo } = workspace()
    const anchor = stubHostModules()
    const session: Session = { id:'root', header:{cwd:repo,createdAt:1}, inheritedEventCount:0, snapshotEvents:() => [] }
    const agent = { id:session.id, session }
    const { host, commands, provided, tools } = buildApplyHost(t, agent, repo, name =>
      name === 'profileContext' ? {dir:profile,installAnchor:anchor} : undefined)
    const missingReviewSdk = missing === 'model_review_sdk_unavailable'
    if (module === 'tools') Object.defineProperty(host.tools,'guard',{value:undefined})
    else writeFileSync(join(dirname(anchor),'node_modules','@deepseek-ai',module,'index.js'),
      missingReviewSdk ? 'exports.isAgentLoopRequest = () => true' : '')
    apply(host)
    const result = await commands.get('project-memory')!.handler({agent,rawInput:'status',commandId:'status'})
    assert.equal(result.kind,'success')
    const status = JSON.parse(result.text)
    if (missingReviewSdk) {
      assert.deepEqual(status.hostIssues,[missing])
      assert.equal(provided.projectMemoryReady,true)
      assert.ok(tools.has('project_memory_search'))
    } else {
      assert.equal(status.status,'incompatible_host')
      assert.ok(status.missing.endsWith(missing))
      assert.equal(tools.size,0)
    }
  })
}

test('model-written inline citations bind their chosen words to verified source calls seen by this answer', async t => {
  const { profile, repo } = workspace()
  const anchor = stubHostModules()
  const events: HostEvent[] = []
  const session: Session = { id: 'viewer', header: { cwd: repo, createdAt: 1 }, inheritedEventCount: 0,
    snapshotEvents: () => events }
  const agent = { id: session.id, session }
  const original = { id: 'original-session', createdAt: 1 }
  const quotes = ['下次活动定在周三', '我平时喜欢散步']
  const time = Date.UTC(2025, 1, 8, 12, 11)
  let allowOriginal = true
  let titleReads = 0
  const { host, listeners, tools } = buildApplyHost(t, agent, repo, name => {
    if (name === 'profileContext') return { dir: profile, installAnchor: anchor }
    if (name === 'remoteAccess') return {allows: ({id}: {id: string}) => id !== original.id || allowOriginal}
    if (name === 'sessionQuery') return {
      readEvent: ({sessionId, seq}: {sessionId: string; seq: number}) => sessionId === original.id && ({
        session:original, inheritedEventCount:0, target: { seq, time, type:'user/message',
          data:{turn:1, source:{kind:'user'}, content:[{type:'text', text:quotes[seq]}]} },
      }),
      readTitleSnapshot: () => { titleReads++; return {session:original, title:{title:'线下活动'}} },
    }
  })
  apply(host)
  const manager = new ProjectMemory(host, profile, {}, () => 0)
  t.after(() => manager.store.close())
  const scope = manager.personal.id
  const refs = quotes.map((quote, seq) => {
    const p = manager.store.propose(scope, original.id, {sessionId:original.id, seq, turnId:'1',
      storeId:manager.storeId(session), origin:'user'}, [{ action:quote, user_quote:quote, usage:'on_demand',
      paths:[], when:'', exceptions:'', conflicts_with_repo_guidance:false, evidence:{seq, start:0, end:quote.length} }])
    return manager.store.review(scope, original.id, p.id, p.revision, p.digest, [{index:0}]).entries[0]
  })
  function publish(type: string, data: HostEvent['data'], surface: Partial<HostEvent> = {}) {
    const e = {type, data, seq:events.length, ...surface}
    events.push(e)
    for (const emit of listeners.get('session/event')!) emit(session, e)
    return e.seq
  }
  let turn = 0, step = 0
  const nextTurn = () => {
    if (turn) publish('turn/end', {turn})
    publish('turn/start', {turn:++turn})
    step = 1
    publish('step/start', {turn, step})
  }
  const say = (text: string) => publish('assistant/message', {turn, step,
    message:{role:'assistant', content:[{type:'text', text}]}})
  const request = (...messages: unknown[]) => listeners.get('llm/stream')![0]({sessionId:agent.id, messages}, () => {})
  async function lookup(index: number, intent: boolean) {
    const tool = tools.get('project_memory_source')!
    const args = {...refs[index], ...(intent && {intent:'user_requested_provenance'})}
    const callId = 'source-' + events.length
    const seq = publish('tool/call', {turn, step, callId, name:tool.name, arguments:JSON.stringify(args)})
    const text = await tool.execute(args, {name:tool.name, agent, arguments:args, callId})
    const message = {role:'tool', toolCallId:callId, source:{kind:'tool', callId}, content:[{type:'text', text}]}
    publish('tool/result', {turn, step, message}, {surfaceOp:'append', sourceEventSeqs:[seq]})
    return message
  }
  nextTurn()
  const background = await lookup(0, false)
  assert.equal(JSON.parse(background.content[0].text).citation_target, undefined)
  request(background)
  const ordinary = say(quotes[0] + ' [' + refs[0].id + '@1]')
  assert.deepEqual(await manager.answerSources(agent, ordinary), {sources:[]})
  nextTurn()
  const first = await lookup(0, true)
  const payload = JSON.parse(first.content[0].text)
  const target = payload.citation_target
  assert.match(target, /^about:blank#dsh-memory-source-[0-9a-f]{10}$/)
  const firstLink = '[上次活动讨论](' + target + ')'
  assert.equal(payload.time, time)
  assert.equal(payload.original_conversation_navigation, 'available_via_inline_citation')
  assert.ok(payload.citation_template.endsWith('](' + target + ')'))
  assert.ok(payload.citation_guidance)
  assert.match(payload.local_time, /2025-02-0[89].*GMT|2025-02-0[89].*UTC/)
  assert.equal(payload.source, undefined, 'no cross-project origin coordinates in the model response')
  assert.equal(payload.title, undefined)
  assert.equal(titleReads, 0)
  request({...first, content:[{type:'text', text:JSON.stringify({...payload, quote:'unobserved words'})}]})
  const forged = say(firstLink)
  assert.deepEqual(await manager.answerSources(agent, forged), {sources:[]})
  publish('step/start', {turn, step:++step})
  const second = await lookup(1, true)
  const secondTarget = JSON.parse(second.content[0].text).citation_target
  const repeat = await lookup(0, true)
  const repeatTarget = JSON.parse(repeat.content[0].text).citation_target
  assert.notEqual(repeatTarget, target)
  request(first, second, repeat)
  for (const sentence of [target, '示例：`' + firstLink + '`',
    '```md\n' + firstLink + '\n```', '!' + firstLink, '\\' + firstLink,
    '[别的回复](about:blank#dsh-memory-source-0000000000)']) {
    assert.deepEqual(await manager.answerSources(agent, say(sentence)), {sources:[]})
  }
  const plain = await manager.answerSources(agent, say(quotes[0]))
  assert.equal(plain.sources.length, 2, 'one fallback for each explicitly requested memory')
  for (const row of plain.sources) {
    assert.equal(row.citationFallback, true)
    assert.equal(row.citationTarget, undefined)
    assert.equal(row.source?.session_id, original.id)
  }
  const both = say('这是你在' + firstLink + '和[散步时的聊天](' + secondTarget + ')中提到的。')
  const verified = await manager.answerSources(agent, both)
  assert.deepEqual(verified.sources.map(row => row.quote).sort(), [...quotes].sort())
  assert.deepEqual(verified.sources.map(row => row.citationTarget).sort(), [target, secondTarget].sort())
  const twice = say(firstLink + '、[这段原话](' + repeatTarget + ')')
  assert.deepEqual((await manager.answerSources(agent, twice)).sources.map(row => row.citationTarget).sort(),
    [target, repeatTarget].sort())
  for (const row of verified.sources) {
    assert.equal(row.evidence, 'verified_user_quote')
    assert.equal(row.source?.title, '线下活动')
    assert.equal(row.source?.time, time)
    assert.equal(row.source?.session_id, original.id)
  }
  allowOriginal = false
  const fallback = await manager.answerSources(agent, both)
  assert.deepEqual(fallback.sources.map(row => [row.evidence, row.source, row.citationTarget]), [
    ['retained_quote', undefined, undefined], ['retained_quote', undefined, undefined],
  ])
  const retained = await lookup(0, true)
  const unavailable = JSON.parse(retained.content[0].text)
  assert.equal(unavailable.citation_target, null)
  assert.equal(unavailable.quote, quotes[0])
  assert.equal(unavailable.local_time, undefined)
  assert.equal(unavailable.original_conversation_navigation, undefined)
  request(retained)
  const excerpt = say('能核对的原话是“' + quotes[0] + '”。')
  assert.equal((await manager.answerSources(agent, excerpt)).sources[0].evidence, 'retained_quote')
  nextTurn()
  request(first)
  const incidental = say(firstLink)
  assert.deepEqual(await manager.answerSources(agent, incidental), {sources:[]})
  allowOriginal = true
  const [alwaysExcerpt] = (await manager.answerSources(agent, excerpt)).sources
  assert.equal(alwaysExcerpt.source, undefined)
  assert.equal(alwaysExcerpt.citationTarget, undefined)
  assert.equal(alwaysExcerpt.evidence, 'retained_quote')
  manager.store.revoke(scope, refs[0].id, refs[0].rev)
  assert.deepEqual(await manager.answerSources(agent, excerpt), {sources:[]})
  assert.deepEqual((await manager.answerSources(agent, both)).sources.map(row => row.quote), [quotes[1]])
})
