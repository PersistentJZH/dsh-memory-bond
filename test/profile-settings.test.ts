import assert from 'node:assert/strict'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { Host } from '../src/host.ts'
import type { ProjectMemory } from '../src/service.ts'
import { MemoryStore } from '../src/store.ts'
import { registerUI } from '../src/ui.ts'

test('memory setting follows the local profile across sessions and process restarts', t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-memory-settings-'))
  const profile = join(root, 'a')
  const first = new MemoryStore(profile)
  const second = new MemoryStore(profile)
  const other = new MemoryStore(join(root, 'b'))
  t.after(() => { second.close(); other.close(); rmSync(root, { recursive: true, force: true }) })
  try {
    assert.equal(first.memoryEnabled(), true)
    const initial = first.enabledGeneration()
    first.setMemoryEnabled(false)
    assert.equal(second.memoryEnabled(), false)
    assert.equal(second.enabledGeneration(), undefined)
    assert.equal(other.memoryEnabled(), true)
    second.setMemoryEnabled(true)
    const resumed = first.enabledGeneration()
    assert.notEqual(resumed, initial)
    first.setMemoryEnabled(true)
    assert.equal(second.enabledGeneration(), resumed)
    first.setMemoryEnabled(false)
  } finally { first.close() }
  const reopened = new MemoryStore(profile)
  try {
    assert.equal(reopened.memoryEnabled(), false)
    second.setMemoryEnabled(true)
    assert.equal(reopened.memoryEnabled(), true)
  } finally { reopened.close() }
})

function browserFixture(api: object) {
  type Route = { path: string; fetch(request: Request): Promise<Response> }
  const routes = new Map<string, Route>()
  const agent = { id: 'root', session: { id: 'root', header: { origin: 'user' } } }
  const owner = { id: 'browser', principal: { kind: 'owner' } }
  const access = { peer: owner, allowed: true, sessionAllowed: true, mode: 'write', sessionMode: 'write' }
  const hooks = new Map<string, (() => void)[]>()
  const backend = {
    agents: { get: (id: string) => id === agent.id ? agent : undefined },
    workingDirectory: { get: () => '/example' },
    get: (name: string) => name === 'remoteAccess' ? { allows: (scope: {kind: string}) => access.allowed && (scope.kind !== 'session' || access.sessionAllowed) }
      : name === 'sandboxPolicy' ? { resolve: (scope: { session?: unknown }) => ({ mode: scope.session ? access.sessionMode : access.mode }) } : undefined,
    on(name: string, fn: () => void) { hooks.set(name, [...(hooks.get(name) ?? []), fn]) },
    emit(name: string) { for (const fn of hooks.get(name) ?? []) fn() },
    connection: {
      browserPeer: owner, admit: () => ({ peer: access.peer }),
      fetch: { register: (route: Route) => routes.set(route.path, route) },
    },
  }
  const ctx = { inject: (_: string[], setup: (host: typeof backend) => void) => setup(backend) } as unknown as Host
  registerUI(ctx, api as ProjectMemory)
  const post = (methodName: string, args: Record<string, unknown> = { sessionId: agent.id }) => {
    const method = 'project-memory-ui/' + methodName
    const route = routes.get('/api/' + method)!
    return route.fetch(new Request('http://localhost' + route.path, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', method, rpcId: 'one', payload: args }),
    }))
  }
  return { agent, owner, access, post }
}

test('schedule changes refresh settings independently of snapshot history, including writes by another host', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-plan-catalog-'))
  const store = new MemoryStore(root)
  const sibling = new MemoryStore(root)
  t.after(() => { sibling.close(); store.close(); rmSync(root, {recursive:true,force:true}) })
  const { post, access } = browserFixture({ store })
  const target = {projectKey:'profile:personal', root:'', sessionId:''}
  const rpc = async (method: string, payload: object) => (await (await post(method, payload)).json()).result
  const initial = (await rpc('get-settings', {})).value
  const waiting = rpc('get-settings', {version:initial.version})
  assert.equal((await rpc('backup-schedule-set', {target, frequency:'daily', expected:{frequency:'off'}})).ok, true)
  const changed = (await waiting).value
  assert.equal(changed.scheduleVersion, initial.scheduleVersion + 1)
  assert.equal(changed.snapshotVersion, initial.snapshotVersion)
  sibling.maintenance.setBackupSchedule(target, 'off')
  assert.equal((await rpc('get-settings', {})).value.scheduleVersion, changed.scheduleVersion + 1)
  assert.deepEqual((await rpc('backup-schedule-list', {targets:[target]})).value.schedules, [])
  access.peer = {id:'external', principal:{kind:'owner'}}
  assert.equal((await post('backup-schedule-list', {targets:[], includeSaved:true})).status, 403)
})

test('answer receipts require browser-owner and session access, and allow read-only viewing', async () => {
  const { post, access } = browserFixture({ turnReceipts: (_agent: unknown, seq: number) => ({ requests: [seq] }) })
  const read = async (seq: unknown) => (await (await post('turn-receipts', {sessionId:'root', answerSeq:seq})).json()).result
  access.sessionMode = 'read-only'
  assert.deepEqual(await read(4), {ok:true, value:{requests:[4]}})
  for (const seq of [undefined, '4', 1.5, -1]) assert.equal((await read(seq)).error.code, 'invalid_input')
  access.sessionAllowed = false
  assert.equal((await read(4)).error.code, 'unavailable')
  access.sessionAllowed = true
  access.allowed = false
  assert.equal((await read(4)).error.code, 'unavailable')
  access.allowed = true
  access.peer = { id:'external', principal:{kind:'owner'} }
  assert.equal((await post('turn-receipts', {sessionId:'root', answerSeq:4})).status, 403)
})

test('the browser owner can control memory without a workspace, subject to profile policy', async () => {
  let enabled = true
  const store = { memoryEnabled: () => enabled, setMemoryEnabled: (next: boolean) => { enabled = next },
    consolidation: { status: () => ({ enabled: false }) } }
  const { access, owner, post } = browserFixture({ store })
  const settings = async (version?: string) => (await (await post('get-settings', { version })).json()).result
  const update = (enabled: unknown) => post('set-memory-enabled', { enabled })
  const result = async (value: unknown) => (await (await update(value)).json()).result
  const initial = (await settings()).value
  assert.equal(initial.memoryEnabled, true)
  access.mode = 'read-only'
  assert.equal((await settings()).value.readOnly, true)
  assert.equal((await result(false)).error.code, 'read_only')
  access.mode = 'write'
  access.allowed = false
  assert.equal((await settings()).error.code, 'unavailable')
  assert.equal((await result(false)).error.code, 'unavailable')
  access.allowed = true
  access.peer = { id: 'api', principal: { kind: 'owner' } }
  assert.equal((await update(false)).status, 403)
  access.peer = owner
  assert.equal((await result('false')).error.code, 'invalid_input')
  assert.equal(enabled, true)
  access.sessionMode = 'read-only'
  const next = settings(initial.version)
  const updated = (await result(false)).value
  assert.equal(updated.memoryEnabled, false)
  assert.equal(enabled, false)
  assert.notEqual(updated.version, initial.version)
  assert.deepEqual((await next).value, updated)
})

test('only the browser owner can change the profile consolidation switch', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-consolidation-ui-'))
  const store = new MemoryStore(root)
  t.after(() => { store.close(); rmSync(root, {recursive:true,force:true}) })
  const { access, owner, post } = browserFixture({ store })
  const rpc = async (method: string, payload: Record<string,unknown>) => (await (await post(method, payload)).json()).result
  const get = () => rpc('get-settings', {})
  const set = (patch: Record<string,unknown>) => rpc('set-consolidation', patch)
  const first = (await get()).value
  assert.deepEqual(first.consolidation, {enabled:false, lastScanAt:null, lastRun:null})
  access.peer = { id: 'api', principal: {kind:'owner'} }
  assert.equal((await post('set-consolidation', {enabled:true})).status, 403)
  access.peer = owner
  access.allowed = false
  assert.equal((await get()).error.code, 'unavailable')
  assert.equal((await set({enabled:true})).error.code, 'unavailable')
  access.allowed = true
  access.mode = 'read-only'
  assert.equal((await set({enabled:true})).error.code, 'read_only')
  access.mode = 'write'
  for (const patch of [{}, {enabled:'true'}, {enabled:true, scope:'project'}, {enabled:true, dailyTokenBudget:7000}])
    assert.equal((await set(patch)).error.code, 'invalid_input')
  assert.equal((await set({sessionId:'root', enabled:true})).error.code, 'unavailable')
  const changed = rpc('get-settings', {version:first.version})
  const on = (await set({enabled:true})).value
  assert.deepEqual((await changed).value, on)
  assert.equal(on.consolidation.enabled, true)
  assert.equal((await set({enabled:true})).value.version, on.version)
  for (const preference of [true, false]) {
    assert.equal((await set({enabled:preference})).value.consolidation.enabled, preference)
    const paused = (await rpc('set-memory-enabled', {enabled:false})).value
    assert.equal(paused.memoryEnabled, false)
    assert.equal(paused.consolidation.enabled, preference)
    for (const enabled of [true, false])
      assert.equal((await set({enabled})).error.code, 'memory_disabled')
    assert.deepEqual((await get()).value, paused)
    assert.equal((await rpc('set-memory-enabled', {enabled:true})).value.consolidation.enabled, preference)
  }
})

test('consolidation suggestions and decisions are bound to the selected project and session policy', async () => {
  const pair = { left:{id:'one',rev:2}, right:{id:'two',rev:3} }
  let root = '/project'
  const decisions: unknown[][] = []
  const calls: unknown[] = []
  const {agent, access, post} = browserFixture({
    domainOf: () => ({root,cwd:root}), listConsolidation: (actor: unknown) => { calls.push(actor); return [pair] },
    decideConsolidation: (...args: unknown[]) => { decisions.push(args) },
  })
  const payload = {scope:'project',root,sessionId:agent.id}
  const rpc = async (method: string, extra: Record<string,unknown> = {}) => (await (await post(method, {...payload,...extra})).json()).result
  assert.deepEqual((await rpc('consolidation-suggestions')).value.suggestions, [pair])
  assert.equal((await rpc('consolidation-suggestions', {scope:'profile'})).error.code, 'unavailable')
  access.sessionAllowed = false
  assert.equal((await rpc('consolidation-suggestions')).error.code, 'unavailable')
  access.sessionAllowed = true
  root = '/another-project'
  assert.equal((await rpc('consolidation-suggestions')).error.code, 'unavailable')
  assert.equal((await rpc('decide-consolidation', {...pair,keep:pair.right})).error.code, 'unavailable')
  root = payload.root
  access.sessionMode = 'read-only'
  assert.equal((await rpc('decide-consolidation', {...pair,keep:null})).error.code, 'read_only')
  access.sessionMode = 'write'
  assert.equal((await rpc('decide-consolidation', {...pair,keep:{id:'x'}})).error.code, 'invalid_input')
  assert.deepEqual(calls, [agent])
  assert.deepEqual(decisions, [])
  assert.equal((await rpc('decide-consolidation', {...pair,keep:null})).ok, true)
  assert.equal((await rpc('decide-consolidation', {...pair,keep:pair.left})).ok, true)
  assert.deepEqual(decisions, [[agent,pair.left,pair.right,null],[agent,pair.left,pair.right,pair.left]])
})

test('chat receipts expose only topics from the originating session, manager requests are scoped', async () => {
  const rule = { id: 'mine', rev: 3, scope: 'profile', usage: 'on_demand', topic: 'birth_date', action: '1982-08-07' }
  const other = { id: 'other', rev: 1, scope: 'profile', usage: 'on_demand', topic: 'home_address', action: 'another private value' }
  const project = { id: 'rule', rev: 1, scope: 'project', action: 'verify before release' }
  const rules = [rule, other, project]
  const notices = [{ ...rule, turnId: '8', previous: '1982-08-01', keywords: ['inferred keyword'] }]
  const result = { rules, needs_review: [], corrections: [], saved: notices }
  const conversationCards = [
    { id: 'suggestion', turnId: '9', state: 'pending', count: 2, entries: [] },
    { id: 'answered', turnId: '8', state: 'confirmed', count: 0, entries: [{ id: 'mine', rev: 3 }] },
  ]
  const { post } = browserFixture({
    store: { memoryEnabled: () => true }, domainOf: () => ({ root: '/example', cwd: '/example' }),
    view: () => ({ ...result, conversationCards, proposals: [{ items: [{ related: [other] }] }] }),
    manage: () => result,
  })
  const chat = (await (await post('view')).json()).result.value
  assert.ok(!/1982|inferred keyword|another private value/.test(JSON.stringify(chat)))
  assert.deepEqual(chat.proposals, conversationCards)
  assert.deepEqual(chat.rules, [{ id: 'mine', rev: 3, topic: 'birth_date', scope: 'profile', usage: 'on_demand' }, project])
  assert.deepEqual(chat.saved, [{ id: 'mine', rev: 3, scope: 'profile', usage: 'on_demand', topic: 'birth_date', turnId: '8', hasPrevious: true }])
  for (const scope of ['profile', 'project']) {
    for (const op of ['list', 'search']) {
      const managed = (await (await post('manage', { sessionId: 'root', op, scope, args: { query: '' } })).json()).result.value.result
      assert.deepEqual(managed, { rules: scope === 'profile' ? [rule, other] : [project], needs_review: [] })
    }
  }
})

test('scoped pages renew without rebuilding, reauthorize every request and invalidate on external updates', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'memory-pages-'))
  const store = new MemoryStore(dir), other = new MemoryStore(dir)
  t.after(() => { other.close(); store.close(); rmSync(dir, { recursive: true, force: true }) })
  const rules = Array.from({ length: 55 }, (_, id) => ({ id: String(id), rev: 1, scope: 'project' }))
  let calls = 0, canReuse = true
  const { post, access } = browserFixture({
    store, domainOf: () => ({root:'/repo',cwd:'/repo',id:'p'}),
    listConsolidation: () => [],
    manage: (_agent: unknown, _op: string, _args: unknown, check: {reusable:boolean}) => {
      calls++; check.reusable = canReuse
      return { rules, proposals: [], needs_review: [] }
    },
  })
  const req = async (offset: number, limit: number, lease?: string) => (await (await post('manage', {
    sessionId:'root', scope:'project', op:'list', details:true, args:{locale:'en'}, lease, page:{offset,limit},
  })).json()).result
  const page = (await req(50, 5)).value
  assert.deepEqual(page.result.rules, rules.slice(50))
  assert.equal(page.total, 55)
  assert.ok(page.lease)
  assert.equal((await req(50, 5, page.lease)).value.unchanged, true)
  assert.equal(calls, 1)
  const write = (db: MemoryStore, domain: string, seq: number) => db.commitManual(domain, 'writer',
    {origin:'manual', sessionId:'writer', storeId:'store', seq, turnId:String(seq)},
    { action:'save '+seq, when:'', exceptions:'', paths:[], user_quote:'', conflicts_with_repo_guidance:false })
  write(store,'elsewhere',1)
  assert.equal((await req(50, 5, page.lease)).value.unchanged, true)
  access.sessionAllowed = false
  assert.equal((await req(50, 5, page.lease)).error.code,'unavailable')
  access.sessionAllowed = true
  write(store, 'p', 2)
  const changed = (await req(50, 5, page.lease)).value
  assert.notEqual(changed.lease, page.lease)
  write(other, 'p', 3)
  const external = (await req(50, 5, changed.lease)).value
  assert.notEqual(external.lease, changed.lease)
  assert.deepEqual((await req(0, 2, external.lease)).value.result.rules, rules.slice(0, 2))
  assert.equal((await req(0, 51)).error.code, 'invalid_input')
  canReuse = false
  assert.equal((await req(0, 1)).value.lease, undefined)
})

test('the scoped manager returns one list projection and only the review choices and suggestions the scope can use', async () => {
  const project = { root: '/repo', cwd: '/repo/app', id: 'shared-project-key' }
  const globalRule = { id: 'home', rev: 2, scope: 'profile', action: 'global private value' }
  const localRule = { id: 'build', rev: 4, scope: 'project', action: 'build before release' }
  const fact = { id: 'fact', rev: 1, scope: 'project', knowledge: {} }
  const localInvalid = { id: 'invalid', rev: 3, scope: 'project' }
  const globalInvalid = { id: 'personal', rev: 2, scope: 'profile' }
  const pending = { id: 'proposal', state: 'pending', source: {}, items: [] }
  const snapshot = { rules: [globalRule, localRule, fact], needs_review: [globalInvalid, localInvalid],
    proposals: [pending, { ...pending, state: 'confirmed' }] }
  let viewCalls = 0
  let suggestionCalls = 0
  let hasPending = true
  const { post } = browserFixture({
    domainOf: () => project,
    store: { memoryEnabled: () => false, inbox: (key: string, session: string) => {
      assert.deepEqual([key, session], [project.id, 'root'])
      return hasPending ? [pending] : []
    } },
    manage: (_agent: unknown, op: string) => op === 'list' ? snapshot : { rules: [fact], needs_review: [] },
    view: () => { viewCalls++; return snapshot },
    listConsolidation: () => { suggestionCalls++; return ['pair'] },
  })
  const expectedContext = { root: project.root, cwd: project.cwd, projectKey: project.id }
  const request = async (op: string, scope?: string) => (await (await post('manage', {
    sessionId: 'root', op, scope, args: { query: 'fact' }, details: true, expectedContext,
  })).json()).result
  assert.deepEqual((await (await post('context')).json()).result.value, { ...expectedContext, readOnly: false })
  const directoryEntry = async () => (await (await post('context', { sessionId: 'root', includePending: true })).json()).result.value
  assert.deepEqual(await directoryEntry(), { ...expectedContext, readOnly: false, hasPending: true })
  const list = (await request('list', 'project')).value
  assert.deepEqual(list, { readOnly: false, result: { rules: [localRule, fact], needs_review: [localInvalid] },
    proposals: [pending], reviewRules: [localRule], suggestions: ['pair'], memoryEnabled: false,
    context: { ...expectedContext, readOnly: false } })
  assert.equal(viewCalls, 0)
  const global = (await request('list', 'profile')).value
  assert.deepEqual(global.result, { rules: [globalRule], needs_review: [globalInvalid] })
  for (const field of ['reviewRules', 'proposals', 'suggestions']) assert.deepEqual(global[field], [])
  const search = (await request('search', 'project')).value
  assert.deepEqual(search.result.rules, [fact])
  assert.deepEqual(search.reviewRules, [localRule])
  assert.deepEqual(search.proposals, [pending])
  assert.deepEqual(search.suggestions, [])
  hasPending = false
  assert.equal((await directoryEntry()).hasPending, false)
  const noReview = (await request('search', 'project')).value
  assert.deepEqual(noReview.proposals, [])
  assert.deepEqual(noReview.reviewRules, [])
  await request('search', 'profile')
  assert.equal(viewCalls, 1)
  assert.equal(suggestionCalls, 1)
  assert.equal((await request('list')).error.code, 'invalid_input')
  assert.equal((await request('forget', 'project')).error.code, 'invalid_input')
})

test('settings requires an explicit current writable project for a global scope edit', async () => {
  let project: { root: string; cwd: string; id: string } | undefined = { root: '/repo', cwd: '/repo/src', id: 'project-A' }
  let writes = 0
  const { post, access } = browserFixture({
    domainOf: () => project,
    manage: () => { writes++; return { status: 'saved' } },
  })
  const expectedContext = { root: project.root, cwd: project.cwd, projectKey: project.id }
  const payload = { sessionId: 'root', op: 'limit-to-project', scope: 'profile', expectedContext,
    args: { id: 'global-ref', rev: 1, projectKey: project.id } }
  const submit = async (extra = {}) => (await (await post('manage', { ...payload, ...extra })).json()).result
  for (const extra of [{ scope: 'project' }, { expectedContext: undefined }, { args: { ...payload.args, projectKey: 'another' } }])
    assert.equal((await submit(extra)).error.code, 'unavailable')
  access.sessionMode = 'read-only'
  assert.equal((await submit()).error.code, 'read_only')
  access.sessionMode = 'write'
  assert.equal((await submit()).ok, true)
  project = undefined
  assert.equal((await submit()).error.code, 'unavailable')
  assert.equal(writes, 1)
})

test('manager reads and actions stay bound to their session directory, domain and current permissions', async () => {
  let project: { root: string; cwd: string; id: string } | undefined =
    { root: '/repo', cwd: '/repo/app', id: 'project-key' }
  let entered = Promise.withResolvers<void>()
  let finish = Promise.withResolvers<void>()
  let actions = 0
  const { post, access } = browserFixture({
    domainOf: () => project,
    manage: async () => { actions++; entered.resolve(); await finish.promise; return { action: 'row contents' } },
    review: () => { actions++ }, decideConsolidation: () => { actions++ },
  })
  const expectedContext = { root: project.root, cwd: project.cwd, projectKey: project.id }
  const rpc = async (method: string, extra: Record<string, unknown> = {}) => (await (await post(method, {
    sessionId: 'root', scope: 'project', root: '/repo', args: {}, expectedContext, ...extra,
  })).json()).result
  project.cwd = '/repo/other'
  for (const op of ['source', 'revise', 'forget'])
    assert.equal((await rpc('manage', { op })).error.code, 'unavailable')
  assert.equal((await rpc('review')).error.code, 'unavailable')
  assert.equal((await rpc('decide-consolidation')).error.code, 'unavailable')
  assert.equal(actions, 0)
  project.cwd = expectedContext.cwd
  for (const change of ['worktree', 'key', 'access', 'readOnly']) {
    entered = Promise.withResolvers<void>()
    finish = Promise.withResolvers<void>()
    const result = rpc('manage', { op: 'source' })
    await entered.promise
    if (change === 'worktree') project.root = '/linked-worktree'
    if (change === 'key') project.id = 'another-key'
    if (change === 'access') access.sessionAllowed = false
    if (change === 'readOnly') access.sessionMode = 'read-only'
    finish.resolve()
    if (change === 'readOnly')
      assert.deepEqual(await result, { ok: true, value: { result: { action: 'row contents' }, readOnly: true } })
    else assert.equal((await result).error.code, 'unavailable')
    project.root = expectedContext.root
    project.id = expectedContext.projectKey
    access.sessionAllowed = true
  }
  project = undefined
  assert.deepEqual((await (await post('context')).json()).result.value,
    { root: null, cwd: '/example', projectKey: null, readOnly: true })
})

test('current consent and disabled intervals survive both an older primary image and total primary loss', t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-consent-restore-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'memory-bond', 'memory.sqlite')
  const old = join(root, 'older.sqlite')
  const original = new MemoryStore(root)
  const snapshot = original.maintenance.backup('project')
  original.close()
  copyFileSync(file, old)

  const live = new MemoryStore(root)
  const child = `
    import { MemoryStore } from ${JSON.stringify(new URL('../src/store.ts', import.meta.url).href)}
    const store = new MemoryStore(process.argv[1])
    store.setMemoryEnabled(false)
    console.log(Date.now())
    store.close()
  `
  const disabledAt = Number(execFileSync(process.execPath, ['--input-type=module', '-e', child, root], { encoding: 'utf8' }).trim())
  assert.equal(live.memoryEnabled(), false, 'a live reader observes another process opting out')
  live.close()

  copyFileSync(old, file)
  const rolledBack = new MemoryStore(root)
  try {
    assert.equal(rolledBack.memoryEnabled(), false)
    rolledBack.maintenance.restore('project', snapshot.id, 'owner')
    assert.equal(rolledBack.memoryEnabled(), false)
    assert.equal(rolledBack.memoryEnabledAt(disabledAt), false)
    rolledBack.setMemoryEnabled(true)
    assert.equal(rolledBack.enabledGeneration(), 2)
  } finally { rolledBack.close() }
  rmSync(file)
  const rebuilt = new MemoryStore(root)
  try {
    assert.equal(rebuilt.enabledGeneration(), 2)
    assert.equal(rebuilt.memoryEnabledAt(disabledAt), false)
    rebuilt.setMemoryEnabled(false)
  } finally { rebuilt.close() }
  rmSync(file)
  const disabled = new MemoryStore(root)
  try { assert.equal(disabled.memoryEnabled(), false) } finally { disabled.close() }
})

test('rolling back only the archive retains a later primary opt-out; a fork closes the disputed interval', t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-archive-rollback-'))
  t.after(() => rmSync(root, {recursive:true,force:true}))
  const file = join(root, 'memory-bond', 'backups', 'projects.sqlite')
  const saved = join(root, 'older-archive.sqlite')
  const initial = new MemoryStore(root)
  initial.close()
  copyFileSync(file,saved)
  const first = new MemoryStore(root)
  first.setMemoryEnabled(false)
  first.close()
  copyFileSync(saved,file)
  const recovered = new MemoryStore(root)
  try { assert.equal(recovered.memoryEnabled(),false) } finally { recovered.close() }

  const fork = new DatabaseSync(file)
  const conflictingAt = Number(fork.prepare('SELECT changed_at FROM consent_events WHERE generation=1').get()!.changed_at) - 1
  fork.prepare('UPDATE consent_events SET changed_at=? WHERE generation=1').run(conflictingAt)
  fork.prepare('INSERT INTO consent_events(generation,enabled,changed_at) VALUES(2,1,?)').run(conflictingAt + 1)
  fork.close()
  const reconciled = new MemoryStore(root)
  try {
    assert.equal(reconciled.memoryEnabled(),false)
    assert.equal(reconciled.memoryEnabledAt(conflictingAt),false)
    reconciled.setMemoryEnabled(true)
    assert.equal(reconciled.enabledGeneration(),4)
  } finally { reconciled.close() }
})

test('an enable rejected by either database at commit cannot grant capture', t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-consent-commit-failure-'))
  t.after(() => rmSync(root, { recursive:true, force:true }))
  const exec = DatabaseSync.prototype.exec
  let failingPath = ''
  t.mock.method(DatabaseSync.prototype,'exec',function (this: DatabaseSync, sql: string) {
    if (failingPath && sql === 'COMMIT' && this.location()?.endsWith(failingPath)) {
      failingPath = ''
      throw Error('simulated commit failure')
    }
    return exec.call(this,sql)
  })
  for (const file of ['projects.sqlite','memory.sqlite']) {
    const profile = join(root, file)
    const writer = new MemoryStore(profile)
    const reader = new MemoryStore(profile)
    try {
      writer.setMemoryEnabled(false)
      failingPath = file
      assert.throws(() => writer.setMemoryEnabled(true), /simulated commit failure/)
      assert.equal(reader.memoryEnabled(), false)
      assert.equal(writer.memoryEnabled(), false)
    } finally { writer.close(); reader.close() }
    const reopened = new MemoryStore(profile)
    try {
      assert.equal(reopened.memoryEnabled(),false)
      reopened.setMemoryEnabled(true)
      assert.equal(reopened.memoryEnabled(),true)
    } finally { reopened.close() }
  }
})

test('settings report installed semantic models and pending index work without exposing memory text', async () => {
  const store = {
    memoryEnabled: () => true,
    setMemoryEnabled: () => {},
    consolidation: { status: () => ({ enabled: false }) },
    vectorProgress: (languages: readonly string[]) => ({ pending: languages.includes('zh') ? 3 : 0, total: 5 }),
  }
  const { post } = browserFixture({ store, retrieval: { vectors: { languages: ['zh'] } } })
  const result = (await (await post('get-settings', {})).json()).result
  assert.deepEqual(result.value.semantic, { languages: ['zh'], pending: 3, total: 5 })
  assert.equal(result.value.semantic.languages.length, 1)
  assert.equal('action' in result.value, false)
})

test('settings keep keyword search available when semantic models are absent', async () => {
  const store = {
    memoryEnabled: () => true,
    setMemoryEnabled: () => {},
    consolidation: { status: () => ({ enabled: false }) },
  }
  const { post } = browserFixture({ store })
  const result = (await (await post('get-settings', {})).json()).result
  assert.deepEqual(result.value.semantic, { languages: [], pending: 0, total: 0 })
})
