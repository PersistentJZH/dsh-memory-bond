import { prompts } from './prompt-copy.ts'
import type { ConsolidationOutcome, ConsolidationPair } from './consolidation-store.ts'
import type { HostEvent, Session } from './host.ts'
import { reviewText, type ReviewSdk } from './model-review.ts'
import type { ProjectMemory } from './service.ts'

interface Job {
  sessionId: string
  session: WeakRef<Session>
  domain: string
  cwd: string
  route: { provider: string; model: string }
  idle: boolean
  nextAt: number
}

const maxOutput = 64
const hour = 60 * 60 * 1000

function describe({ topic, subject, kind, usage, action, when, exceptions, paths }: ConsolidationPair['left']) {
  return { topic, subject, kind, usage, action, when, exceptions, paths }
}

const modelInput = (pair: ConsolidationPair) => JSON.stringify({ left: describe(pair.left), right: describe(pair.right) })

function decision(text: string): 'duplicate' | 'distinct' {
  const clean = text.trim().replace(/^\x60\x60\x60(?:json)?\s*\n([\s\S]*)\n\x60\x60\x60$/iu, '$1')
  const answer = JSON.parse(clean)
  if (answer && Object.keys(answer).length === 1 && ['duplicate', 'distinct'].includes(answer.decision))
    return answer.decision
  throw new Error('invalid_consolidation_result')
}

/** Keep only a bounded set of completed root sessions. Their live project and route authorize each call. */
export function registerConsolidation(memory: ProjectMemory, sdk: ReviewSdk,
  { idleMs = 1500, intervalMs = hour, timeoutMs = 30_000, checkMs = 1000 } = {}) {
  const host = memory.ctx
  const store = memory.store.consolidation
  const projects = new Map<string, Job>()
  let timer: NodeJS.Timeout | undefined
  let active: { job: Job; controller: AbortController; done: Promise<void> } | undefined
  let closed = false

  function live(job: Job) {
    const agent = host.agents.get(job.sessionId)
    if (!agent || !job.idle || agent.session !== job.session.deref()) return
    const route = agent.model?.current()
    if (route?.provider !== job.route.provider || route.model !== job.route.model) return
    const domain = memory.rootDomain(agent, true)
    return domain.id === job.domain && domain.cwd === job.cwd ? domain : undefined
  }

  async function run(job: Job, controller: AbortController) {
    if (closed || controller.signal.aborted) return
    const domain = live(job)
    if (!domain) {
      if (projects.get(job.domain) === job) projects.delete(job.domain)
      return
    }
    const llm = host.get('llm')
    if (!memory.store.memoryEnabled() || !store.status().enabled || !llm?.stream) return
    const pair = store.next(job.domain, ref => !!memory.current(domain, ref.id, ref.rev))
    host.emit('project-memory/consolidation-updated')
    if (!pair) return
    const request = {
      ...job.route, system: prompts[memory.promptLanguage(host.agents.get(job.sessionId))].consolidate, maxTokens: maxOutput,
      signal: controller.signal, messages: [sdk.createUserMessage({
        source: { kind: 'project-memory-consolidation' }, content: [{ type: 'text', text: modelInput(pair) }],
      })],
    }
    const lease = store.reserve(job.domain, pair)
    if (!lease) return
    let outcome: ConsolidationOutcome = 'failed'
    let timeout: NodeJS.Timeout | undefined
    let guard: NodeJS.Timeout | undefined
    let timedOut = false
    let onAbort: (() => void) | undefined
    const eligible = () => {
      const now = live(job)
      return now && store.current(lease) && memory.current(now, pair.left.id, pair.left.rev) &&
        memory.current(now, pair.right.id, pair.right.rev)
    }
    try {
      host.emit('project-memory/consolidation-updated')
      if (controller.signal.aborted || !eligible()) {
        outcome = 'stale'
        return
      }
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(new Error('cancelled'))
        controller.signal.addEventListener('abort', onAbort, { once: true })
      })
      timeout = setTimeout(() => { timedOut = true; controller.abort() }, timeoutMs)
      timeout.unref()
      // Other DSH processes may change settings/revisions without notifying this host.
      guard = setInterval(() => {
        try { if (eligible()) return } catch { /* access may have been revoked */ }
        controller.abort()
      }, checkMs)
      guard.unref()
      const classify = async () => {
        // DSH rejects reasoningEffort even as "off" on models which do not advertise it.
        // Preparation checks controls without sending memory to the provider.
        const prepared = await llm.prepareCall?.({ ...job.route, maxTokens: maxOutput }, controller.signal,
          (controls: object, info: { reasoning?: { efforts: {id: string}[] } }) =>
            info.reasoning?.efforts.some(e => e.id === 'off') ? { ...controls, reasoningEffort: 'off' } : controls)
        controller.signal.throwIfAborted()
        if (!eligible()) { controller.abort(); throw new Error('cancelled') }
        return reviewText(prepared ?? llm, sdk, { ...request, ...prepared?.config })
      }
      const reply = await Promise.race([aborted, classify()])
      outcome = !controller.signal.aborted && eligible() ? decision(reply) : 'stale'
    } catch {
      outcome = controller.signal.aborted && !timedOut ? 'stale' : 'failed'
    } finally {
      clearInterval(guard)
      clearTimeout(timeout)
      if (onAbort) controller.signal.removeEventListener('abort', onAbort)
      store.finish(lease, outcome)
      host.emit('project-memory/consolidation-updated')
    }
  }

  function schedule() {
    clearTimeout(timer)
    if (closed || active) return
    const next = [...projects.values()].filter(job => job.idle).sort((a, b) => a.nextAt - b.nextAt)[0]
    if (!next) return
    timer = setTimeout(() => {
      next.nextAt = Date.now() + intervalMs
      const controller = new AbortController()
      const done = Promise.resolve().then(() => run(next, controller)).catch(() => {
        if (!controller.signal.aborted) host.logger.warn('跨会话记忆整理暂缓，待下次空闲检查。')
      }).finally(() => { active = undefined; schedule() })
      active = { job: next, controller, done }
    }, Math.max(0, next.nextAt - Date.now()))
    timer.unref()
  }

  host.on('session/event', (session: Session, event: HostEvent) => {
    if (closed || session.header.origin === 'subagent' || event.seq < session.inheritedEventCount) return
    if (event.type === 'turn/start') {
      for (const job of projects.values()) if (job.session.deref() === session) job.idle = false
      if (active?.job.session.deref() === session) active.controller.abort()
      schedule()
      return
    }
    if (event.type !== 'turn/end' || event.data.reason?.kind !== 'completed') return
    try {
      const agent = host.agents.get(session.id)
      const route = agent?.model?.current()
      if (!agent || agent.session !== session || !route?.provider || !route.model) return
      const d = memory.rootDomain(agent, true)
      if (d.id === memory.personal.id) return
      const previous = projects.get(d.id)
      const nextAt = Math.max(previous?.nextAt ?? 0, Date.now() + idleMs)
      if (!previous && projects.size >= 64) projects.delete(projects.keys().next().value!)
      projects.set(d.id, { sessionId: session.id, session: new WeakRef(session), domain: d.id,
        cwd: d.cwd, route: { provider: route.provider, model: route.model }, idle: true, nextAt })
      schedule()
    } catch { /* a read-only or inaccessible project cannot authorize a background call */ }
  })
  host.on('project-memory/consolidation-settings-changed', () => {
    if (closed) return
    active?.controller.abort()
    for (const job of projects.values()) job.nextAt = Date.now() + idleMs
    schedule()
  })
  return async () => {
    closed = true
    clearTimeout(timer)
    projects.clear()
    active?.controller.abort()
    await active?.done
  }
}
