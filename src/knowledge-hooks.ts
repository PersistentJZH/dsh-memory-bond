import { prompts } from './prompt-copy.ts'
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { isAbsolute, parse } from 'node:path'
import { bashScope } from './command-scope.ts'
import { originalBashCall } from './tool-experience.ts'
import { projectRelative, type AccessDomain } from './domain.ts'
import { isKnowledge, knowledgeValid, recordSuccess, runbookBasis, type AnchorCache } from './knowledge.ts'
import {
  messageText,
  registerConditionalTool,
  type Agent,
  type Host,
  type Execution,
  type Session,
  type HostEvent,
  type Message,
} from './host.ts'
import type { ProjectMemory } from './service.ts'
import type { Ref, Rule } from './store.ts'

type Lookup = (agent: Agent, domain: AccessDomain, call: string, rows: (Ref & { action: string })[]) => void
interface Ticket {
  generation: number
  scope: string
  root: string
  cwd: string
  position: string
  refs: Ref[]
  until: number
}
const active = new WeakMap<ProjectMemory, WeakMap<Agent, Map<string, Ticket>>>()
const ttl = 5 * 60_000

function table(memory: ProjectMemory, agent: Agent) {
  let agents = active.get(memory)
  if (!agents) active.set(memory, (agents = new WeakMap()))
  let table = agents.get(agent)
  if (!table) agents.set(agent, (table = new Map()))
  for (const [key, t] of table) if (t.until <= Date.now()) table.delete(key)
  return table
}

function issue(memory: ProjectMemory, agent: Agent, d: AccessDomain, position: string, rows: Rule[]) {
  const generation = memory.assistantGeneration()
  if (!rows.length || generation === undefined) return
  const entries = table(memory, agent)
  if (
    [...entries.values()].some(
      (t) => t.generation === generation && t.position === position && t.scope === d.id && t.root === d.root && t.cwd === d.cwd,
    )
  )
    return
  const ticket = 'k-' + randomUUID()
  entries.set(ticket, {
    generation,
    scope: d.id,
    root: d.root,
    cwd: d.cwd,
    position,
    until: Date.now() + ttl,
    refs: rows.slice(0, 8).map(({ id, rev }) => ({ id, rev })),
  })
  if (entries.size > 64) entries.delete(entries.keys().next().value!)
  memory.store.audit(d.id, agent.id, 'ticket_offer', { outcome: Math.min(rows.length, 8) })
  return {
    id: randomUUID(),
    role: 'user',
    source: { kind: 'project-memory-ticket' },
    content: [
      {
        type: 'text',
        text: prompts[memory.promptLanguage(agent)].ticketOffer + ticket,
      },
    ],
  }
}

export function readTicket(
  memory: ProjectMemory,
  agent: Agent,
  key: string,
  call?: string,
  lookup?: Lookup,
) {
  const generation = memory.assistantGeneration()
  if (generation === undefined) return { items: [] }
  const d = memory.domain(agent)
  const grant =
    typeof key === 'string' && /^k-[a-f\d-]{36}$/iu.test(key) ? table(memory, agent).get(key) : undefined
  if (!grant || grant.generation !== generation || !d || d.id !== grant.scope || d.root !== grant.root || d.cwd !== grant.cwd)
    return { items: [] }
  // No await between the final authorization and projection. Another host action may change cwd
  // or withdraw a head while the async tool caller is suspended.
  const rows = grant.refs.flatMap((ref) => {
    const head = memory.store.read(d.id, ref.id, ref.rev)
    if (
      !head ||
      !isKnowledge(head) ||
      head.kind === 'episode' ||
      head.kind === 'guard' ||
      !knowledgeValid(d, head).ok
    )
      return []
    return [
      {
        id: head.id,
        rev: head.rev,
        kind: head.kind,
        action: head.action,
        when: head.when,
        paths: head.paths,
        knowledge: head.knowledge,
      },
    ]
  })
  if (call && lookup)
    lookup(
      agent,
      d,
      call,
      rows,
    )
  memory.store.audit(d.id, agent.id, 'ticket_read', { call, outcome: rows.length })
  return { items: rows }
}

interface Invocation {
  generation: number
  d: AccessDomain
  command: string
  cwd: string
  workdir: string
  revisions: { ref: Ref; basis: string }[]
  rawExit?: number
  evidence?: { callSeq: number; turnStart: number; storeId: string }
  episodes: Ref[]
}
function invocation(memory: ProjectMemory, exec: Execution): Invocation | undefined {
  if (exec.name !== 'bash' || !exec.agent || !exec.callId) return
  const generation = memory.assistantGeneration()
  if (generation === undefined) return
  const d = memory.domain(exec.agent)
  if (!d || d.id === memory.personal.id) return
  const args = exec.arguments as { command?: unknown; workdir?: unknown } | null
  if (typeof args?.command !== 'string' || (args.workdir !== undefined && typeof args.workdir !== 'string'))
    return
  const scope = bashScope(d, args.command, args.workdir)
  // Key the match on bashScope's own canonical command, not the raw call text: a
  // whitespace-only restatement of the exact same invocation (double space, a
  // trailing space, ...) must still reach guard/runbook/episode/trigger matching
  // instead of silently opting the whole hook out of the call.
  if (!scope) return
  return {
    generation,
    d,
    command: scope.command,
    cwd: scope.cwd,
    workdir: projectRelative(d.root, scope.cwd) || '.',
    revisions: [],
    episodes: [],
  }
}

/** The final named result must carry the real execution-local Bash value, including the expected cwd. */
function exitStatus(result: { isError?: boolean; value?: unknown }, invocation: Invocation) {
  const value = result.value as
    | {
        cwd?: unknown
        exitCode?: unknown
        signal?: unknown
        aborted?: unknown
        stopped?: unknown
        timedOut?: unknown
        sandbox?: { denied?: unknown; runnerFailed?: unknown }
      }
    | undefined
  if (
    result.isError !== false ||
    !value ||
    !Number.isSafeInteger(value.exitCode) ||
    value.signal !== null ||
    value.aborted !== false ||
    value.timedOut !== false ||
    value.stopped ||
    value.sandbox?.denied ||
    value.sandbox?.runnerFailed
  )
    return
  if (value.cwd !== invocation.cwd) {
    // Git and the Bash host may use the long and 8.3 names of the same Windows directory.
    if (process.platform !== 'win32' || typeof value.cwd !== 'string' || !isAbsolute(value.cwd) ||
        parse(value.cwd).root.toLowerCase() !== parse(invocation.cwd).root.toLowerCase()) return
    try {
      if (realpathSync.native(value.cwd) !== realpathSync.native(invocation.cwd)) return
    } catch {
      return
    }
  }
  return Number(value.exitCode)
}

function guardMatches(row: Rule, item: Invocation, anchors: AnchorCache) {
  if (
    !isKnowledge(row) ||
    row.kind !== 'guard' ||
    !['user_command', 'owner_card'].includes(String(row.channel))
  )
    return false
  const match = row.knowledge?.match
  return match?.command === item.command && match.workdir === item.workdir && knowledgeValid(item.d, row, anchors).ok
}

export function registerKnowledge(ctx: Host, memory: ProjectMemory, lookup?: Lookup,
  receipts?: {
    executed(exec: Execution, command: string, cwd: string, exitCode: number): void
    blocked(agent: Agent, domain: AccessDomain, call: string, ref: Ref, reason: string): void
  }) {
  // Guard is called only after native ask/cancel/deny resolution. Returning undefined can never allow a denied call.
  const attempts = new WeakMap<Agent, Map<string, Invocation>>()
  ctx.on('session/event', (session: Session, event: HostEvent) => {
    if (event.type === 'turn/end') {
      const agent = ctx.agents.get(session.id)
      if (agent?.session === session) memory.bashEvidence.endTurn(agent)
      return
    }
    if (
      event.type !== 'tool/call' ||
      event.data.name !== 'bash' ||
      !event.data.arguments ||
      !event.data.callId
    )
      return
    const agent = ctx.agents.get(session.id)
    if (!agent) return
    let args: unknown
    try {
      args = JSON.parse(event.data.arguments)
    } catch {
      return
    }
    const item = invocation(memory, { agent, name: 'bash', arguments: args, callId: event.data.callId })
    if (!item) return
    // A downstream ask/cancel/deny may prevent the monotonic guard from ever running.
    const anchors: AnchorCache = new Map()
    for (const row of memory.store.commandCandidates(item.d.id, item.command, item.workdir, 'attempt')) {
      if (guardMatches(row, item, anchors))
        memory.store.audit(item.d.id, agent.id, 'guard_attempt', {
          id: row.id,
          rev: row.rev,
          call: event.data.callId,
          seq: event.seq,
        })
    }
  })
  ctx.tools.guard((exec) => {
    const item = invocation(memory, exec)
    if (!item || !exec.agent) return
    let calls = attempts.get(exec.agent)
    if (!calls) attempts.set(exec.agent, (calls = new Map()))
    calls.set(exec.callId, item)
    if (calls.size > 128) calls.delete(calls.keys().next().value!)
    if (exec.agent.session.header.origin !== 'subagent') {
      try {
        memory.rootDomain(exec.agent, true)
        const call = originalBashCall(exec.agent, exec.callId)
        if (call) item.evidence = { ...call, storeId: memory.storeId(exec.agent.session) }
      } catch { /* A read-only session cannot offer a memory proposal. */ }
    }
    try {
      const runbookMatches: Invocation['revisions'] = []
      const anchors: AnchorCache = new Map()
      for (const row of memory.store.commandCandidates(item.d.id, item.command, item.workdir, 'guard')) {
        if (!isKnowledge(row)) continue
        if (
          row.kind === 'runbook' &&
          row.knowledge?.steps?.verify === item.command &&
          row.knowledge.steps.workdir === item.workdir &&
          knowledgeValid(item.d, row, anchors).ok
        ) {
          runbookMatches.push({ ref: { id: row.id, rev: row.rev }, basis: runbookBasis(row) })
        }
        if (
          row.kind === 'episode' &&
          row.knowledge?.failure?.command === item.command &&
          row.knowledge.failure.workdir === item.workdir &&
          knowledgeValid(item.d, row, anchors).ok
        )
          item.episodes.push({ id: row.id, rev: row.rev })
        if (!guardMatches(row, item, anchors)) continue
        const record = { id: row.id, rev: row.rev, call: exec.callId }
        const reason = prompts[memory.promptLanguage(exec.agent)].guard + ' [' + row.id + '@' + row.rev + '] ' + row.action
        try {
          memory.store.audit(item.d.id, exec.agent.id, 'guard_block', record)
          receipts?.blocked(exec.agent, item.d, exec.callId, { id: row.id, rev: row.rev }, reason)
        } catch (error) {
          // Receipt persistence cannot turn a denial into permission to dispatch.
          ctx.logger.warn('项目记忆无法记录本次守卫回执：' + String(error))
        }
        return reason
      }
      // A (verify, workdir) signature shared by more than one runbook cannot be
      // attributed to either from one real run, so this run credits neither.
      if (runbookMatches.length === 1) item.revisions.push(runbookMatches[0])
    } catch (error) {
      // The guard contract has no "inconclusive" answer, only allow or deny: a
      // thrown error must not read as a denial, but a store failure that would
      // otherwise have blocked this call must not pass through silently either.
      ctx.logger.warn('项目记忆读取失败，本次 Bash 调用未经过项目规则检查：' + String(error))
    }
  })
  function sameInvocation(exec: Execution) {
    const item = exec.agent && attempts.get(exec.agent)?.get(exec.callId)
    if (!item || item.generation !== memory.assistantGeneration()) return
    const now = exec.agent && memory.domain(exec.agent)
    return now?.id === item.d.id && now.root === item.d.root && now.cwd === item.d.cwd
      ? item
      : undefined
  }
  ctx.on(
    'tools/post-execute',
    async (exec: Execution, result, next) => {
      const decision = await next()
      if (
        decision.kind !== 'accept' ||
        !exec.agent ||
        Object.hasOwn(decision, 'value') ||
        Object.hasOwn(decision, 'content')
      )
        return decision
      const item = sameInvocation(exec)
      if (!item) return decision
      const code = exitStatus(result, item)
      item.rawExit = code
      if (code === undefined || code === 0) return decision
      try {
        const anchors: AnchorCache = new Map()
        const rows = memory.store.commandCandidates(item.d.id, item.command, item.workdir, 'failure').filter((row) => {
          if (!isKnowledge(row) || ['episode', 'guard'].includes(row.kind)) return false
          const trigger = row.knowledge?.trigger
          return (
            trigger?.command === item.command &&
            trigger.workdir === item.workdir &&
            knowledgeValid(item.d, row, anchors).ok
          )
        })
        const message = issue(memory, exec.agent, item.d, 'post:' + exec.callId, rows)
        return message
          ? { ...decision, additionalContexts: [...(decision.additionalContexts ?? []), message] }
          : decision
      } catch (error) {
        // This listener only ever adds an informational hint: a store failure
        // must not replace the tool's already-computed, possibly-successful result.
        ctx.logger.warn('项目记忆读取失败，本次工具结果未附加触发提示：' + String(error))
        return decision
      }
    },
    { prepend: true },
  )
  ctx.on('tools/result', (exec: Execution, result) => {
    if (!exec.agent) return
    const item = sameInvocation(exec)
    attempts.get(exec.agent)?.delete(exec.callId)
    const code = item && exitStatus(result, item)
    if (!item || code === undefined || item.rawExit !== code) return
    try {
      receipts?.executed(exec, item.command, item.cwd, code)
    } catch (error) {
      ctx.logger.warn('项目记忆无法记录本次执行回执：' + String(error))
    }
    if (item.evidence) {
      try {
        const domain = memory.rootDomain(exec.agent, true)
        memory.bashEvidence.observe(exec.agent, exec.callId, {
          ...item.evidence, domain, generation: item.generation, command: item.command, cwd: item.cwd, workdir: item.workdir, exitCode: code,
        })
      } catch { /* A read-only session cannot offer a memory proposal. */ }
    }
    if (code !== 0) {
      const delegated = exec.agent.session.header.origin === 'subagent'
      const root: Agent | undefined = delegated ? ctx.get('subagents')?.rootOf(exec.agent) : exec.agent
      if (!root) return
      try {
        if (memory.rootDomain(root, true).id !== item.d.id) return
      } catch {
        return
      }
      const occurrence = JSON.stringify([memory.storeId(root.session), root.id])
      const signature = JSON.stringify(['bash', item.command, item.workdir, code])
      for (const ref of item.episodes) {
        const row = memory.store.read(item.d.id, ref.id, ref.rev)
        if (row && knowledgeValid(item.d, row).ok)
          memory.store.recordEpisodeFailure(item.d.id, ref.id, ref.rev, signature, occurrence)
      }
      memory.store.recurEpisodes(item.d.id, signature, occurrence)
      return
    }
    if (!item.revisions.length) return
    const stable = item.revisions.filter(({ ref, basis }) => {
      const row = memory.store.read(item.d.id, ref.id, ref.rev)
      return row && isKnowledge(row) && runbookBasis(row) === basis && knowledgeValid(item.d, row).ok
    })
    if (!stable.length) return
    recordSuccess(
      exec.agent,
      item.d,
      {
        callId: exec.callId,
        sessionId: exec.agent.id,
        storeId: memory.storeId(exec.agent.session),
        timestamp: Date.now(),
        command: item.command,
        workdir: item.workdir,
        exitCode: 0,
      },
      stable,
    )
  })
  ctx.on(
    'agent/pre-step',
    async ({ agent, turn, step, signal }, next) => {
      const decision = await next()
      if (decision.kind !== 'enter' || signal?.aborted || !agent) return decision
      if (memory.assistantGeneration() === undefined) return decision
      const direct = (decision.messages as Message[]).filter(m => m.source?.kind === 'user').map(messageText)
      if (!direct.length) return decision
      const d = memory.domain(agent)
      if (!d || d.id === memory.personal.id) return decision
      try {
        const anchors: AnchorCache = new Map()
        const rows = memory.store.messageCandidates(d.id, direct).filter((row) => {
          if (!isKnowledge(row) || ['episode', 'guard'].includes(row.kind)) return false
          const trigger = row.knowledge?.trigger?.text
          return (
            !!trigger &&
            direct.some(message => message.includes(trigger)) &&
            knowledgeValid(d, row, anchors).ok
          )
        })
        const hint = issue(memory, agent, d, 'pre:' + turn + '/' + step, rows)
        return hint ? { ...decision, messages: [...decision.messages, hint] } : decision
      } catch (error) {
        // This listener only ever adds an informational hint: a store failure
        // must not fail the whole turn over a hint it could not compute.
        ctx.logger.warn('项目记忆读取失败，本轮未附加触发提示：' + String(error))
        return decision
      }
    },
    { prepend: true },
  )
  registerConditionalTool(ctx, {
    name: 'project_memory_ticket',
    description: prompts[memory.promptLanguage()].ticket,
    parameters: {
      type: 'object',
      properties: { ticket: { type: 'string' } },
      required: ['ticket'],
      additionalProperties: false,
    },
    output: { schema: { type: 'string' }, render: (_a: unknown, v: string) => [{ type: 'text', text: v }] },
    async execute(args: { ticket: string }, exec: Execution) {
      return JSON.stringify(
        exec.agent ? readTicket(memory, exec.agent, args.ticket, exec.callId, lookup) : { items: [] },
      )
    },
  }, () => memory.assistantGeneration() !== undefined)
}
