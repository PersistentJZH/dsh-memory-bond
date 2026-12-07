import { createHash } from 'node:crypto'
import { resolve, sep } from 'node:path'
import { answerCitations, citationOutcome, validCitationTarget, versionRefs } from './answer-sources.ts'
import { bashScope, literalActionCommand } from './command-scope.ts'
import type { AccessDomain } from './domain.ts'
import { indexHintRefs } from './index-policy.ts'
import { indexName, latestTurn, ProjectMemory } from './service.ts'
import {
  messageText,
  type Agent,
  type Execution,
  type HostEvent,
  type Message,
  type Session,
} from './host.ts'
import type { AuditMeta, Ref } from './store.ts'

type RequestRef = Ref & { hintOnly?: boolean; viaLookup?: boolean; actionable?: boolean }
type Exposure = RequestRef & { domain: string }
interface Step {
  turn: string
  step: number
  attempts: number
  exposed: Exposure[]
  requestedSources: (Ref & { domain:string; call:string; citationTarget?:string | null })[]
  generation?: number
}
interface ReadResult {
  domain: string
  refs: (Ref & { bodyDigest: string; denial?: true; requestedSource?: {domain:string; turn:string} })[]
  searchContext?: string
}
export function searchContext(agent: Agent, domain: AccessDomain, generation: number) {
  const turn = latestTurn(agent.session)
  return turn && JSON.stringify([turn, domain.id, domain.cwd, generation])
}
// Pinning can change the public result without creating a new revision.
export const searchRowDigest = (row: object | string) => createHash('sha256').update(JSON.stringify(row)).digest('hex')
const bodyDigest = (row: Ref & { action: string }) => searchRowDigest([row.id, row.rev, row.action])
function writeReceiptBodies(results: unknown): (Ref & { bodyDigest: string })[] {
  if (!Array.isArray(results)) return []
  return results.flatMap(row =>
    (row?.status === 'saved' || row?.status === 'duplicate') && typeof row.id === 'string' &&
    Number.isSafeInteger(row.rev) && typeof row.stored?.action === 'string' && row.stored.action
      ? [{ id: row.id, rev: row.rev, bodyDigest: searchRowDigest([row.id, row.rev, row.stored]) }] : [])
}

export function registerAudit(memory: ProjectMemory, isAgentLoopRequest: (req: unknown) => boolean) {
  const ctx = memory.ctx
  const steps = new WeakMap<Session, Step>()
  const lookups = new WeakMap<Session, Map<string, ReadResult>>()
  const visibleSearches = new WeakMap<Agent, { context: string; rows: Map<string, string> }>()
  const commands = new WeakMap<Session, Map<string, {
    generation: number; domain: string; refs: Exposure[]; command: string; cwd: string; request: AuditMeta
  }>>()
  const requestMeta = (agent: Agent, step?: Step): AuditMeta => ({
    agent: agent.id,
    store: memory.storeId(agent.session),
    turn: step?.turn,
    step: step?.step,
    retry: step && step.attempts - 1,
  })
  function lookupTable(session: Session) {
    let table = lookups.get(session)
    if (!table) {
      table = new Map()
      for (const e of session.snapshotEvents()) {
        const { callId, domainId, refs } = e.data
        if (e.type === 'plugin:project-memory/lookup' && callId && domainId && Array.isArray(refs))
          table.set(callId, { domain: domainId, refs })
      }
      lookups.set(session, table)
    }
    return table
  }
  const rememberLookup = (agent: Agent, call: string, read: ReadResult) => {
    lookupTable(agent.session).set(call, read)
    if (read.refs.length)
      memory.append(agent.session, 'plugin:project-memory/lookup', { callId: call, domainId: read.domain, refs: read.refs })
  }
  const lookUp = (agent: Agent, d: AccessDomain, call: string, rows: (Ref & { action: string })[], searchContext?: string) => {
    const refs = rows.map(row => ({ id: row.id, rev: row.rev, bodyDigest: bodyDigest(row) }))
    rememberLookup(agent, call, { domain: d.id, refs, searchContext })
  }
  function auditRequest(req: { sessionId?: string; messages: (Message & { toolCallId?: string; isError?: boolean })[] }) {
    // A failure in the host classifier or memory store must not interrupt the model stream.
    try {
      if (!isAgentLoopRequest(req)) return
      const generation = memory.assistantGeneration()
      if (generation === undefined) return
      const agent = req.sessionId ? ctx.agents.get(req.sessionId) : undefined
      if (agent) visibleSearches.delete(agent)
      const d = memory.domain(agent)
      if (!agent || !d) return
      const step = steps.get(agent.session)
      if (step) {
        step.exposed = []
        step.requestedSources = []
        step.generation = generation
        step.attempts++
      }
      const messages = req.messages
      const snapshots = messages.filter(m => m.source?.kind === 'runtime-context')
      const latest = snapshots.at(-1)
      const refs: RequestRef[] = []
      for (const snapshot of snapshots) {
        const value = snapshot.source?.sections?.find(s => s.name === indexName)?.text
        // DSH can retain earlier reminders in the physical request. A superseded body
        // counts as visible, while only a current body can credit a later command.
        if (!value || !messageText(snapshot).includes(value)) continue
        for (const line of value.split('\n')) {
          const trailing = line.match(/\[(mem-[\da-f-]+)@(\d+)\]$/i)
          if (trailing) refs.push({ id: trailing[1], rev: Number(trailing[2]), actionable: snapshot === latest })
          else for (const ref of indexHintRefs(line)) refs.push({ ...ref, hintOnly: true })
        }
      }
      let context: string | undefined
      let shown: Map<string, string> | undefined
      for (const message of messages) {
        if (message.role !== 'tool' || !message.toolCallId) continue
        const read = lookupTable(agent.session).get(message.toolCallId)
        if (read?.domain !== d.id) continue
        if (message.isError) {
          const denial = read.refs.find(ref => ref.denial)
          if (denial && denial.bodyDigest === searchRowDigest(messageText(message)))
            refs.push({ id: denial.id, rev: denial.rev })
          continue
        }
        let result
        try { result = JSON.parse(messageText(message)) } catch { continue }
        const source = read.refs.find(r => r.requestedSource)
        if (source?.requestedSource) {
          const { domain, turn } = source.requestedSource
          if (step?.turn === turn && memory.scopes(agent, d).some(scope => scope.id === domain) &&
              source.bodyDigest === searchRowDigest(result))
            step.requestedSources.push({ id:source.id, rev:source.rev, domain, call:message.toolCallId,
              ...('citation_target' in result && {citationTarget:validCitationTarget(result.citation_target) ? result.citation_target : null}) })
          continue
        }
        const trusted = new Map(read.refs.map(ref => [ref.id, ref.bodyDigest]))
        if (Array.isArray(result?.results)) {
          for (const row of writeReceiptBodies(result.results))
            if (trusted.get(row.id) === row.bodyDigest) refs.push({ id: row.id, rev: row.rev, actionable: true })
          continue
        }
        const rows = Array.isArray(result?.rules) ? result.rules : Array.isArray(result?.items) ? result.items : [result]
        const currentSearch = read.searchContext && Array.isArray(result?.rules) &&
          read.searchContext === (context ??= searchContext(agent, d, generation))
        if (currentSearch) shown ??= new Map()
        for (const row of rows) {
          // Compaction, a bare pointer and an alreadyShown row can all retain an ID without the body.
          if (typeof row?.action !== 'string' || !row.action || trusted.get(row.id) !== bodyDigest(row)) continue
          refs.push({ id: row.id, rev: row.rev, viaLookup: true, actionable: true })
          if (currentSearch) shown!.set(row.id, searchRowDigest(row))
        }
      }
      if (context && shown) visibleSearches.set(agent, { context, rows: shown })
      // A lookup body takes precedence over a pointer or proactive copy of the same revision.
      const exposures = new Map<string, typeof refs[number]>()
      for (const ref of refs) {
        const key = ref.id + '@' + ref.rev
        const previous = exposures.get(key)
        if (!previous) exposures.set(key, ref)
        else {
          previous.hintOnly = previous.hintOnly && ref.hintOnly
          previous.actionable ||= ref.actionable
          previous.viaLookup ||= ref.viaLookup
        }
      }
      // The request can already contain a revision another session has just withdrawn.
      // recordDelivery checks historical membership inside its transaction.
      if (exposures.size) {
        const unique = [...exposures.values()]
        const meta = requestMeta(agent, step)
        for (const scope of memory.scopes(agent, d)) {
          const recorded = memory.store.recordDelivery(scope.id, agent.id, unique, meta)
          if (step) step.exposed.push(...recorded.map(ref => ({ ...ref, domain: scope.id })))
        }
      }
    } catch (error) {
      ctx.logger.warn('项目记忆无法记录本步引用：' + (error instanceof Error ? error.message : String(error)))
    }
  }
  ctx.on('llm/stream', (req, next) => {
    auditRequest(req)
    return next()
  })
  function auditEvent(session: Session, event: HostEvent) {
    if (event.seq < session.inheritedEventCount) return
    if (event.type === 'step/start') {
      steps.set(session, { turn: String(event.data.turn), step: event.data.step!, attempts: 0, exposed: [], requestedSources:[] })
      return
    }
    if (event.type === 'turn/start' || event.type === 'turn/end' || event.type === 'step/end') {
      steps.delete(session)
      return
    }
    if (!['tool/call', 'tool/result', 'assistant/message'].includes(event.type)) return
    const completed = event.type === 'tool/result' ? event.data.message?.toolCallId : undefined
    const record = completed ? commands.get(session)?.get(completed) : undefined
    if (completed) commands.get(session)?.delete(completed)
    const generation = memory.assistantGeneration()
    if (generation === undefined) return
    const agent = ctx.agents.get(session.id)
    const d = memory.domain(agent)
    if (!agent || agent.session !== session || !d) return
    const step = steps.get(session)
    const refs = step?.generation === generation ? step.exposed : []
    if (event.type === 'assistant/message') {
      if (!step || event.data.turn !== Number(step.turn) || event.data.step !== step.step) return
      if (step.generation === generation && step.requestedSources.length &&
          event.data.message?.role === 'assistant' && messageText(event.data.message).trim()) {
        const markup = answerCitations(messageText(event.data.message))
        for (const ref of step.requestedSources) {
          const outcome = citationOutcome(ref.citationTarget, markup)
          if (outcome === false) continue
          if (memory.scopes(agent,d).some(scope => scope.id === ref.domain))
            memory.store.audit(ref.domain, agent.id, 'answer_source', {...requestMeta(agent,step), ...ref, outcome, seq:event.seq})
        }
      }
      for (const ref of versionRefs(messageText(event.data.message))) {
        const observed = refs.find(r => r.id === ref.id && r.rev === ref.rev)
        if (observed && memory.scopes(agent, d).some(scope => scope.id === observed.domain))
          memory.store.audit(observed.domain, agent.id, 'cite', { ...requestMeta(agent, step), ...ref, seq: event.seq })
      }
    } else if (event.type === 'tool/call' && event.data.name === 'bash') {
      let args: { command?: string; workdir?: string }
      try {
        args = JSON.parse(event.data.arguments!)
      } catch {
        return
      }
      const scope = args.command && bashScope(d, args.command, args.workdir)
      if (!scope) return
      const { command, cwd, directory } = scope
      const scopes = memory.scopes(agent, { ...d, cwd })
      const matching = refs.filter((r) => {
        const owner = r.actionable && scopes.find(scope => scope.id === r.domain)
        const row = owner && memory.current(owner, r.id, r.rev)
        return (
          row &&
          literalActionCommand(row.action) === command &&
          (!row.paths.length ||
            row.paths.some((p) => {
              const path = resolve(d.root, p)
              return directory === path || directory.startsWith(path + sep)
            }))
        )
      })
      if (!matching.length) return
      let byCall = commands.get(session)
      if (!byCall) commands.set(session, (byCall = new Map()))
      const request = requestMeta(agent, step)
      byCall.set(event.data.callId!, { generation, domain: d.id, refs: matching, cwd, command, request })
      for (const ref of matching)
        memory.store.audit(
          ref.domain,
          agent.id,
          'attempt',
          { ...request, ...ref, call: event.data.callId, seq: event.seq },
        )
    } else if (record?.generation === generation && record.domain === d.id) {
      for (const ref of record.refs)
        memory.store.audit(
          ref.domain,
          agent.id,
          'tool_result',
          {
            ...record.request, ...ref,
            call: completed,
            seq: event.seq,
            outcome: event.data.message?.isError ? 'error' : 'recorded',
          },
        )
    }
  }
  ctx.on('session/event', (session: Session, event: HostEvent) => {
    try { auditEvent(session, event) } catch (error) {
      ctx.logger.warn('项目记忆无法记录本次会话回执：' + String(error))
    }
  })
  return {
    expanded: lookUp,
    requestedSource(agent: Agent, domain: AccessDomain, owner: AccessDomain, call: string, ref: Ref, value: object) {
      rememberLookup(agent, call, {domain:domain.id, refs:[{ id:ref.id, rev:ref.rev, bodyDigest:searchRowDigest(value),
        requestedSource:{domain:owner.id, turn:latestTurn(agent.session)} }]})
    },
    wrote(agent: Agent, domain: AccessDomain, call: string, results: unknown) {
      const refs = writeReceiptBodies(results)
      if (refs.length) rememberLookup(agent, call, { domain: domain.id, refs })
    },
    blocked(agent: Agent, domain: AccessDomain, call: string, ref: Ref, reason: string) {
      const digest = searchRowDigest('Error: ' + reason)
      rememberLookup(agent, call, { domain: domain.id, refs: [{ ...ref, bodyDigest: digest, denial: true }] })
    },
    executed(exec: Execution, command: string, cwd: string, exitCode: number) {
      if (!exec.agent) return
      const record = commands.get(exec.agent.session)?.get(exec.callId)
      if (!record || record.generation !== memory.assistantGeneration() || record.domain !== memory.domain(exec.agent)?.id ||
          record.command !== command || record.cwd !== cwd) return
      for (const ref of record.refs)
        memory.store.audit(ref.domain, exec.agent.id, 'bash_result',
          { ...record.request, ...ref, call: exec.callId, outcome: exitCode })
    },
    shownSearchRows(agent: Agent, context: string) {
      const seen = visibleSearches.get(agent)
      return seen?.context === context ? seen.rows : undefined
    },
  }
}
