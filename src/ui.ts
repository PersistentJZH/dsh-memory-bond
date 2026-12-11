import { randomUUID } from 'node:crypto'
import { backupDispatcher, backupMethods } from './backup-ui.ts'
import { snapshotsChanged } from './backup-schedule.ts'
import { handoffMethods, type handoffDispatcher } from './handoff.ts'
import type { Host } from './host.ts'
import type { ProjectMemory, publicRule } from './service.ts'
import type { Ref } from './store.ts'

type MemoryUI = Pick<ProjectMemory, 'view' | 'review' | 'manage' | 'domainOf' | 'store' | 'retrieval' | 'turnReceipts' | 'answerSources' |
  'listConsolidation' | 'decideConsolidation'>
type ReviewView = Pick<ReturnType<MemoryUI['view']>, 'proposals' | 'rules'>
type ReviewInput = Parameters<MemoryUI['review']>[1]
type Inputs = Partial<ReviewInput> & {
  sessionId?: unknown
  version?: string
  lease?: string
  answerSeq?: unknown
  op?: Parameters<MemoryUI['manage']>[1]
  args?: Parameters<MemoryUI['manage']>[2]
  scope?: 'profile' | 'project'
  details?: unknown
  includePending?: boolean
  page?: { offset: number; limit: number }
  expectedContext?: { root?: unknown; cwd?: unknown; projectKey?: unknown } | null
  enabled?: unknown
  root?: unknown
  left?: unknown
  right?: unknown
  keep?: unknown
}
interface BrowserPeer {
  id: string
  principal: { kind: string }
}
interface UIHost extends Host {
  connection: {
    browserPeer: BrowserPeer
    admit(request: Request): { peer?: BrowserPeer }
    fetch: {
      register(route: {
        path: string
        methods: string[]
        requestBody: 'buffered'
        fetch(request: Request): Promise<Response>
      }): unknown
    }
  }
}

const endpoint = 'project-memory-ui/'
const changed = 'project-memory/ui-changed'
export function notifyUI(ctx: Host, sessionId: string) {
  ctx.emit(changed, sessionId)
}

function failure(code: string, message = code) {
  return { ok: false, error: { code, message, details: {} } }
}
function isRef(value: unknown): value is Ref {
  if (!value || typeof value !== 'object') return false
  const ref = value as Partial<Ref>
  return typeof ref.id === 'string' && ref.id.length > 0 && ref.id.length <= 128 &&
    Number.isSafeInteger(ref.rev) && Number(ref.rev) > 0
}
function chatRule<T extends ReturnType<typeof publicRule>>(rule: T) {
  return rule.usage === 'on_demand' && rule.topic
    ? { id: rule.id, rev: rule.rev, scope: rule.scope, topic: rule.topic, usage: rule.usage }
    : rule
}
// Settings read this snapshot without exposing any memory text: only which models are
// installed and how many heads still wait in the durable vector queue. A profile without
// the optional model packages reports no languages, which the settings page renders as off.
function semanticSettings(api: MemoryUI) {
  const languages = api.retrieval?.vectors.languages ?? []
  if (!languages.length) return { languages: [], pending: 0, total: 0 }
  const progress = api.store.vectorProgress?.(languages) ?? { pending: 0, total: 0 }
  return { languages: [...languages], pending: progress.pending, total: progress.total }
}
function hasReviewCards(value: object): value is ReviewView {
  return 'proposals' in value && Array.isArray(value.proposals) && 'rules' in value
}
interface Watch {
  version: string
  listeners: Set<() => void>
}

function createWatch(): Watch {
  return { version: randomUUID(), listeners: new Set() }
}
function notifyWatch(watch: Watch) {
  watch.version = randomUUID()
  for (const finish of watch.listeners) finish()
}
function watchVersion(watches: Watch[]) {
  return watches.map(watch => watch.version).join('/')
}
function waitForChange(watches: Watch[], version: string | undefined, signal: AbortSignal) {
  if (version !== watchVersion(watches) || signal.aborted) return
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      for (const watch of watches) watch.listeners.delete(finish)
      resolve()
    }
    // Also observe changes originating in other DSH processes using this profile.
    const timer = setTimeout(finish, 12_000)
    for (const watch of watches) watch.listeners.add(finish)
    signal.addEventListener('abort', finish, { once: true })
  })
}

/** The browser receives a newly authorized projection on connect, notification and lease renewal. */
export function registerUI(ctx: Host, api: MemoryUI, handoff?: ReturnType<typeof handoffDispatcher>) {
  ctx.inject(['connection', 'agents'], (host: UIHost) => {
    const watches = new WeakMap<object, Watch>()
    // Receipts contain no rule bodies. Keep at most one per visible projection per session.
    const leases = new WeakMap<object, Map<string, { token: string; stamp: string }>>()
    const settings = createWatch()
    const wake = (sessionId: string) => {
      const session = host.agents.get(sessionId)?.session
      const watch = session && watches.get(session)
      if (watch) notifyWatch(watch)
    }
    function backupChanged(sessionId: string) {
      if (sessionId) wake(sessionId)
      notifyWatch(settings)
    }
    host.on(changed, wake)
    host.on(snapshotsChanged, backupChanged)
    host.on('project-memory/consolidation-updated', () => notifyWatch(settings))
    host.on('session/event', (session: { id: string }, event: { type: string }) => {
      if (event.type === 'working-directory/change' || event.type === 'sandbox/mode') wake(session.id)
    })
    const connection = host.connection
    const backup = backupDispatcher(host, api, target => backupChanged(target.sessionId))
    async function dispatch(method: string, args: Inputs, signal: AbortSignal) {
      if (!args || typeof args !== 'object' || Array.isArray(args)) return failure('invalid_input')
      try {
        const globalAllowed = () => host.get('remoteAccess')?.allows({ kind: 'global' }) !== false
        if (backupMethods.includes(method))
          return { ok: true, value: await backup(method, args, signal) }
        // This preference belongs to the browser owner and the profile, including profiles with no sessions.
        if (['get-settings', 'set-memory-enabled', 'set-consolidation'].includes(method)) {
          if (args.sessionId !== undefined || !globalAllowed()) return failure('unavailable')
          if (method === 'get-settings') await waitForChange([settings], args.version, signal)
          if (signal.aborted || !globalAllowed()) return failure('unavailable')
          const readOnly = host.get('sandboxPolicy')?.resolve({}).mode === 'read-only'
          if (method !== 'get-settings') {
            if (readOnly) return failure('read_only', '当前配置处于只读模式')
            if (typeof args.enabled !== 'boolean') return failure('invalid_input')
            let settingsChanged: boolean
            if (method === 'set-memory-enabled') {
              settingsChanged = api.store.memoryEnabled() !== args.enabled
              api.store.setMemoryEnabled(args.enabled)
            } else {
              if (Object.keys(args).some(key => key !== 'enabled')) return failure('invalid_input')
              const before = api.store.consolidation.status().enabled
              settingsChanged = api.store.consolidation.configure({ enabled: args.enabled }).enabled !== before
            }
            if (settingsChanged) {
              notifyWatch(settings)
              host.emit('project-memory/consolidation-settings-changed')
            }
          }
          return { ok: true, value: { memoryEnabled: api.store.memoryEnabled(), consolidation: api.store.consolidation.status(),
            semantic: semanticSettings(api),
            readOnly, version: settings.version, snapshotVersion: api.store.maintenance?.backupVersion(),
            scheduleVersion: api.store.maintenance?.scheduleVersion() } }
        }
        const sessionId = args.sessionId
        if (typeof sessionId !== 'string' || sessionId.length > 256) return failure('unavailable')
        const allowed = () => globalAllowed() &&
          host.get('remoteAccess')?.allows({ kind: 'session', id: sessionId }) !== false
        if (!allowed()) return failure('unavailable')
        const agent =
          host.agents.get(sessionId) ??
          (await host.get('sessionController')?.resolveAgent(sessionId))?.agent
        if (
          !agent ||
          agent.session.header.origin === 'subagent' ||
          !allowed() ||
          host.agents.get(sessionId) !== agent
        )
          return failure('unavailable')
        const context = () => {
          const project = api.domainOf(agent.session)
          return {
            root: project?.root ?? null,
            cwd: project?.cwd ?? host.workingDirectory.get(agent.session),
            projectKey: project?.id ?? null,
            readOnly: host.get('sandboxPolicy')?.resolve({ session: agent.session }).mode === 'read-only',
          }
        }
        const matchesContext = (expected: Inputs['expectedContext'], live: ReturnType<typeof context>) =>
          expected === undefined || (!!expected && expected.root === live.root &&
            expected.cwd === live.cwd && expected.projectKey === live.projectKey)
        const stillAllowed = () => !signal.aborted && allowed() && host.agents.get(sessionId) === agent
        const stamp = (live: ReturnType<typeof context>, scope?: Inputs['scope']) => {
          if (!api.store.uiChangeStamp) return ''
          const domains = []
          if (scope !== 'project') domains.push('profile:personal')
          if (scope !== 'profile' && live.projectKey) domains.push(live.projectKey)
          return JSON.stringify([api.store.uiChangeStamp(domains), scope ? args.args?.locale :
            watches.get(agent.session)?.version, live, args.page && [args.page.offset, args.page.limit]])
        }
        const unchanged = (key: string, current: string) => {
          const lease = leases.get(agent.session)?.get(key)
          return current && lease && lease.token === args.lease && lease.stamp === current
        }
        const grant = (key: string, current: string) => {
          let entries = leases.get(agent.session)
          if (!entries) leases.set(agent.session, entries = new Map())
          const old = entries.get(key)
          if (old?.stamp === current) return old.token
          const token = randomUUID()
          entries.set(key, { token, stamp: current })
          return token
        }
        const boundContext = args.expectedContext === undefined ? undefined : context()
        if (signal.aborted || (boundContext && !matchesContext(args.expectedContext, boundContext)))
          return failure('unavailable')
        if (handoff && handoffMethods.includes(method)) {
          const before = boundContext ?? context()
          if (!before.projectKey || (!boundContext && method !== 'handoff-list')) return failure('unavailable')
          const value = await handoff(method, agent, args, signal)
          if (!stillAllowed() || !matchesContext(before, context())) return failure('unavailable')
          return { ok: true, value }
        }
        if (method === 'context') {
          const live = boundContext ?? context()
          return { ok: true, value: { ...live, ...(args.includePending && live.projectKey && {
            hasPending: api.store.inbox(live.projectKey, sessionId).length > 0,
          }) } }
        }
        if (method === 'turn-receipts' || method === 'answer-sources') {
          if (typeof args.answerSeq !== 'number' || !Number.isSafeInteger(args.answerSeq) || args.answerSeq < 0)
            return failure('invalid_input')
          if (signal.aborted) return failure('unavailable')
          if (method === 'turn-receipts') return { ok: true, value: api.turnReceipts(agent, args.answerSeq) }
          const before = boundContext ?? context()
          const result = await api.answerSources(agent, args.answerSeq)
          if (!stillAllowed() || !matchesContext(before, context())) return failure('unavailable')
          return {ok:true, value:result}
        }
        if (method === 'consolidation-suggestions' || method === 'decide-consolidation') {
          const project = boundContext ?? context()
          if (args.scope !== 'project' || !project.root || project.root !== args.root)
            return failure('unavailable')
          if (method === 'consolidation-suggestions')
            return { ok: true, value: { suggestions: api.listConsolidation(agent) } }
          if (project.readOnly) return failure('read_only', '当前会话处于只读模式')
          if (!isRef(args.left) || !isRef(args.right) || (args.keep !== null && !isRef(args.keep)))
            return failure('invalid_input')
          api.decideConsolidation(agent, args.left, args.right, args.keep)
          host.emit('project-memory/consolidation-updated')
          return { ok: true, value: {} }
        }
        if (method === 'manage') {
          if (
            !args.op ||
            !['list', 'search', 'read', 'source', 'revise', 'usage', 'forget', 'undo', 'pin', 'unpin', 'clear-quote', 'limit-to-project'].includes(
              args.op,
            ) ||
            !args.args ||
            typeof args.args !== 'object' ||
            Array.isArray(args.args) ||
            (args.scope !== undefined && args.scope !== 'profile' && args.scope !== 'project')
          )
            return failure('invalid_input')
          if (args.details !== undefined && (typeof args.details !== 'boolean' ||
              (args.details && (!args.scope || !['list', 'search'].includes(args.op)))))
            return failure('invalid_input')
          if (args.page !== undefined && (!args.details || !args.page || !Number.isSafeInteger(args.page.offset) ||
            args.page.offset < 0 || !Number.isSafeInteger(args.page.limit) || args.page.limit < 0 || args.page.limit > 50))
            return failure('invalid_input')
          const write = !['list', 'search', 'read', 'source'].includes(args.op)
          const before = boundContext ?? context()
          if (args.op === 'limit-to-project' && (!boundContext?.projectKey || args.scope !== 'profile' ||
              args.args.projectKey !== boundContext.projectKey)) return failure('unavailable')
          if (before.readOnly && write) return failure('read_only', '当前会话处于只读模式')
          const listLease = args.op === 'list' && args.page && args.scope ? 'list:' + args.scope : ''
          const initial = listLease ? stamp(before, args.scope) : ''
          if (unchanged(listLease, initial)) return { ok: true, value: { unchanged: true, lease: args.lease } }
          const check = { reusable: false }
          const result = await api.manage(agent, args.op, { ...args.args, scope: args.scope }, listLease ? check : undefined, args.page, signal)
          if (!stillAllowed()) return failure('unavailable')
          const live = context()
          if (!matchesContext(before, live)) return failure('unavailable')
          const { readOnly } = live
          if (write) wake(agent.id)
          if (args.scope && 'rules' in result) {
            const inScope = (item: { scope: string }) => item.scope === args.scope
            const scoped = {
              rules: result.rules.filter(inScope),
              needs_review: result.needs_review.filter(inScope),
            }
            if (!args.details) return { ok: true, value: { readOnly, result: scoped } }
            // Pending cards belong to this session in the project's store. List already
            // carries the view; search may also need replacement choices outside its hits.
            let review: ReviewView | undefined
            if (args.scope === 'project' && live.projectKey) {
              if (hasReviewCards(result)) review = 'choices' in result && Array.isArray(result.choices)
                ? { proposals: result.proposals, rules: result.choices } : result
              else if (api.store.inbox(live.projectKey, agent.id).length) review = api.view(agent, 'project')
            }
            const proposals = review?.proposals.filter(card => card.state === 'pending' &&
              (!('scope' in card) || card.scope === args.scope)) ?? []
            const reviewRules = review && proposals.some(card => !card.source.fileImport)
              ? review.rules.filter(rule => inScope(rule) && !('knowledge' in rule)).map(rule => {
                const { id, rev, scope, topic, usage, when, action, paths } = rule
                return usage === 'on_demand' && topic ? { id, rev, scope, topic, usage }
                  : { id, rev, scope, topic, usage, when, action, paths }
              }) : []
            const suggestions = args.op === 'list' && args.scope === 'project' && live.projectKey
              ? api.listConsolidation(agent) : []
            const lease = listLease && check.reusable && initial && initial === stamp(live, args.scope) ? grant(listLease, initial) : undefined
            const pagedTotal = 'total' in result && typeof result.total === 'number' ? result.total : undefined
            const total = pagedTotal ?? scoped.rules.length + scoped.needs_review.length
            const { offset, limit } = args.page ?? { offset: 0, limit: total }
            const resultPage = args.page && pagedTotal === undefined ? { rules: scoped.rules.slice(offset, offset + limit),
              needs_review: scoped.needs_review.slice(Math.max(0, offset - scoped.rules.length),
                Math.max(0, offset + limit - scoped.rules.length)) } : scoped
            return { ok: true, value: { lease, readOnly, result: resultPage, ...(args.page && { total }), proposals, reviewRules, suggestions,
              memoryEnabled: api.store.memoryEnabled(), context: live } }
          }
          return { ok: true, value: { result, readOnly } }
        }
        if (method === 'view') {
          let watch = watches.get(agent.session)
          if (!watch) {
            watch = createWatch()
            watches.set(agent.session, watch)
          }
          const observed = [watch, settings]
          await waitForChange(observed, args.version, signal)
          if (!stillAllowed()) return failure('unavailable')
          const live = context()
          if (!matchesContext(args.expectedContext, live)) return failure('unavailable')
          const version = watchVersion(observed)
          const initial = stamp(live)
          if (unchanged('chat', initial)) return { ok: true, value: { unchanged: true, version, lease: args.lease } }
          const check = { reusable: false }
          const { conversationCards = [], rules, saved } = api.view(agent, 'chat', check)
          // Chat polls for receipts every turn. Values of on-demand global memories are
          // returned through an explicit manager read, never through this polling channel.
          const receipts = new Set(conversationCards.flatMap(card => card.entries.map(ref => ref.id + '@' + ref.rev)))
          const visibleRules = rules
            .filter(rule => rule.usage === 'proactive' || !rule.topic || receipts.has(rule.id + '@' + rule.rev))
            .map(chatRule)
          const notices = saved.map(row => ({
            id: row.id, rev: row.rev, scope: row.scope, turnId: row.turnId, topic: row.topic,
            usage: row.usage, hasPrevious: !!row.previous, ...(row.canMarkOneTime && { canMarkOneTime: true }),
          }))
          const lease = check.reusable && initial && initial === stamp(live) ? grant('chat', initial) : undefined
          return { ok: true, value: { proposals: conversationCards, rules: visibleRules, saved: notices, context: live, version, lease,
            memoryEnabled: api.store.memoryEnabled() } }
        }
        if (host.get('sandboxPolicy')?.resolve({ session: agent.session }).mode === 'read-only')
          return failure('read_only', '当前会话处于只读模式')
        if (args.scope !== undefined && args.scope !== 'project') return failure('unavailable')
        if (
          typeof args.id !== 'string' ||
          typeof args.revision !== 'number' ||
          typeof args.digest !== 'string' ||
          !Array.isArray(args.selections)
        )
          return failure('invalid_input')
        const result = api.review(
          agent,
          { id: args.id, revision: args.revision, digest: args.digest, selections: args.selections },
          undefined,
          'owner_card',
        )
        wake(agent.id)
        return { ok: true, value: result }
      } catch (error) {
        const code =
          error && typeof error === 'object' && 'code' in error ? String(error.code) : 'review_failed'
        return failure(code, error instanceof Error ? error.message : code)
      }
    }
    // The panel reads, reviews and manages. Saving a new statement by hand is the /project-memory remember command.
    for (const method of [...backupMethods, ...(handoff ? handoffMethods : []), 'get-settings', 'set-memory-enabled', 'set-consolidation',
      'context', 'view', 'turn-receipts', 'answer-sources', 'review', 'manage', 'consolidation-suggestions', 'decide-consolidation']) {
      connection.fetch.register({
        path: '/api/' + endpoint + method,
        methods: ['POST'],
        requestBody: 'buffered',
        async fetch(request: Request) {
          // The shared /api bridge authenticates the request, checks Origin, and
          // bounds the body before dispatch. Check the exact interactive browser
          // identity as well: authenticated API peers can also have an owner role.
          const admission = connection.admit(request)
          if (
            !admission.peer ||
            admission.peer.id !== connection.browserPeer.id ||
            admission.peer.principal.kind !== 'owner'
          )
            return new Response('unavailable', { status: 403 })
          if (request.headers.get('content-type')?.split(';')[0] !== 'application/json')
            return new Response('expected JSON', { status: 415 })
          const envelope = await request.json().catch(() => null)
          if (
            !envelope ||
            envelope.type !== 'client-request' ||
            envelope.method !== endpoint + method ||
            typeof envelope.rpcId !== 'string'
          )
            return new Response('invalid request', { status: 400 })
          const result = await dispatch(method, envelope.payload, request.signal)
          return Response.json(
            { type: 'server-response', rpcId: envelope.rpcId, result },
            { headers: { 'cache-control': 'no-store' } },
          )
        },
      })
    }
  })
}
