import { createRequire } from 'node:module'
import { newCitationTarget } from './answer-sources.ts'
import { isAbsolute } from 'node:path'
import { ProjectMemory, indexName, publicRule } from './service.ts'
import { indexLimits } from './policy.ts'
import { prompts, type PromptLanguage } from './prompt-copy.ts'
import { memoryStatement } from './memory-statement.ts'
import { proposalContract, proposalReply } from './propose-contract.ts'
import { reviewProposals } from './proposal-review.ts'
import { registerMaintenance } from './maintenance.ts'
import { registerBackupSchedules } from './backup-schedule.ts'
import { registerKnowledge } from './knowledge.ts'
import { newSearchTrace, type SearchMode, type SearchOptions, type SearchTrace } from './retrieval.ts'
import { registerAudit, searchContext, searchRowDigest } from './audit.ts'
import { registerTurnReview } from './turn-review.ts'
import { registerConsolidation } from './consolidation.ts'
import { registerCommands, parseRef } from './commands.ts'
import { registerUI } from './ui.ts'
import { handoffDispatcher } from './handoff.ts'
import { StoreError } from './store.ts'
import { registerConditionalTool } from './host.ts'
import type { Agent, Execution, Host, HostEvent, PluginConfig, RecordEvent, Session } from './host.ts'

export const name = 'dsh-memory-bond'
export const inject = ['agents', 'workingDirectory', 'tools', 'systemPrompt', 'llm']
const output = {
  schema: { type: 'string' },
  render: (_args: unknown, value: string) => [{ type: 'text', text: value }],
}
const parameters = (properties: object, required: string[]) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})
const string = { type: 'string' }
type Input = Record<string, unknown>
// The assistant uses the same scope names to search, read and write a memory.
function modelRule<T extends { scope: string; action?: string }>(row: T, language: PromptLanguage) {
  const statement = memoryStatement(row, language, true)
  return { ...row, scope: row.scope === 'profile' ? 'global' : row.scope,
    ...(statement && statement !== row.action ? { statement } : {}) }
}
/**
 * Map a tool execution failure to the short status code sent back to the model. Never send
 * filesystem paths or driver diagnostics in a model result. StoreError's own `.code` is the clean
 * short code; its `.message` is often a separate, human-readable (and sometimes Chinese)
 * explanation, so check it first -- matching ui.ts's dispatch(), which reads the same error type
 * the same way. A plain Error's `.message` is used as-is only when it already looks like a code.
 */
export function toolErrorStatus(error: unknown): string {
  const code = error instanceof StoreError ? error.code : error instanceof Error ? error.message : ''
  return /^[a-z_]+$/.test(code) ? code : 'storage_or_validation_error'
}

export function apply(ctx: Host, config: PluginConfig = {}) {
  function unavailable(missing: string) {
    ctx.logger.warn('Memory Bond needs ' + missing + '. See /project-memory status.')
    ctx.inject(['commands'], (c: Host) => c.commands!.register({
      name: 'project-memory', description: 'Report host compatibility', recordInput: false, input: { hint: 'status' },
      async handler({ rawInput }) {
        return { kind: rawInput.trim() === 'status' ? 'success' : 'error',
          text: JSON.stringify({ status: 'incompatible_host', missing }) }
      },
    }))
  }
  const profileContext = ctx.get('profileContext')
  const profile = profileContext?.dir
  if (typeof profile !== 'string' || !isAbsolute(profile)) {
    return unavailable('absolute profileContext.dir')
  }
  let isAgentLoopRequest: (req: unknown) => boolean
  let reviewSdk: Parameters<typeof registerTurnReview>[1] | undefined
  let appendPluginRecord: RecordEvent | undefined
  // installAnchor is the one guarantee that hostRequire() resolves the SAME loaded copy of these
  // host packages the running agent loop/session code uses (module-private state like
  // isAgentLoopRequest's WeakSet only works against that exact instance). Falling back to this
  // plugin's own file when it is absent can silently resolve a different, wrong copy instead of
  // failing loudly - worse than disabling the plugin, so this composition is declined outright.
  if (!profileContext?.installAnchor) {
    return unavailable('profileContext.installAnchor')
  }
  if (typeof ctx.agents.get !== 'function') return unavailable('agents.get')
  if (typeof ctx.workingDirectory.get !== 'function') return unavailable('workingDirectory.get')
  if (typeof ctx.tools.register !== 'function' || typeof ctx.tools.guard !== 'function')
    return unavailable('tools.register and tools.guard')
  if (typeof ctx.systemPrompt.section !== 'function' || typeof ctx.systemPrompt.context !== 'function')
    return unavailable('systemPrompt.section and systemPrompt.context')
  let hostRequire: NodeJS.Require
  try {
    hostRequire = createRequire(profileContext.installAnchor)
    const llm = hostRequire('@deepseek-ai/dsh-llm')
    if (typeof llm?.isAgentLoopRequest !== 'function') return unavailable('@deepseek-ai/dsh-llm.isAgentLoopRequest')
    isAgentLoopRequest = llm.isAgentLoopRequest
    if (typeof llm.createUserMessage === 'function' && typeof llm.BlockAssembler === 'function' &&
      typeof llm.BlockAssembler.prototype?.push === 'function' && typeof llm.BlockAssembler.prototype?.blocks === 'function')
      reviewSdk = llm
  } catch {
    return unavailable('@deepseek-ai/dsh-llm at profileContext.installAnchor')
  }
  // Each host layout can expose the writer without making the other package loadable.
  for (const name of ['@deepseek-ai/dsh-session', '@deepseek-ai/dsh-session-store']) {
    try {
      const writer = hostRequire(name)?.appendPluginRecord
      if (typeof writer === 'function') {
        appendPluginRecord = writer
        break
      }
    } catch { /* Try the next package at the same host anchor. */ }
  }
  if (typeof appendPluginRecord !== 'function')
    return unavailable('@deepseek-ai/dsh-session or @deepseek-ai/dsh-session-store.appendPluginRecord')
  const hostIssues = reviewSdk ? [] : ['model_review_sdk_unavailable']
  if (hostIssues.length) ctx.logger.warn('Memory Bond automatic writes and background review need the host model SDK. See /project-memory status.')
  const memory = new ProjectMemory(ctx, profile, { ...config, ...indexLimits(config) }, appendPluginRecord, reviewSdk)
  ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
    try { memory.captureTask(agent, message, turn) } catch { /* A failed scope read leaves the ordinary search hint available. */ }
  })
  memory.retrieval.vectors.start()
  const stopReview = reviewSdk && registerTurnReview(memory, reviewSdk)
  const stopConsolidation = reviewSdk && registerConsolidation(memory, reviewSdk)
  const stopMaintenance = registerMaintenance(ctx, memory)
  const stopBackupSchedules = registerBackupSchedules(ctx, memory)
  ctx.effect(() => async () => {
    stopBackupSchedules()
    stopReview?.()
    await stopConsolidation?.()
    await stopMaintenance()
    memory.retrieval.close()
    memory.store.close()
  })
  type Timing = { called?: number; start?: number; returned?: number; trace?: SearchTrace }
  // DSH may expose distinct Session proxies for tool execution and emitted events.
  const timings = new Map<string, Map<string, Timing>>()
  function timingFor(session: Session, call: string) {
    let calls = timings.get(session.id)
    if (!calls) timings.set(session.id, calls = new Map())
    let timing = calls.get(call)
    if (!timing) calls.set(call, timing = {})
    return timing
  }
  ctx.on('session/event', (session: Session, event: HostEvent) => {
    if (event.type === 'tool/call' && event.data.name === 'project_memory_search' && event.data.callId)
      timingFor(session, event.data.callId).called = performance.now()
    const callId = event.type === 'tool/result' && event.data.message?.toolCallId
    const timing = callId && timings.get(session.id)?.get(callId)
    if (callId && timing) {
      const calls = timings.get(session.id)!
      calls.delete(callId)
      if (!calls.size) timings.delete(session.id)
      if (timing.start !== undefined && timing.returned !== undefined) {
        const data = {
          callId, ...timing.trace, executeMs: timing.returned - timing.start,
          hostToExecuteMs: timing.called === undefined ? null : Math.max(0, timing.start - timing.called),
          returnToHostMs: Math.max(0, performance.now() - timing.returned),
        }
        // Publish after the host has finished delivering the tool result to its listeners.
        queueMicrotask(() => {
          try { memory.append(session, 'plugin:project-memory/search-timing', data) }
          catch { ctx.logger.warn('本次记忆查询的耗时记录未能追加。') }
        })
      }
    }
    if (event.type === 'turn/end') timings.delete(session.id)
    memory.capture(session, event)
  })
  ctx.systemPrompt.section({
    name: 'project-memory:instructions',
    order: 20,
    interpolate: false,
    text: ({ agent }: { agent?: Agent } = {}) => {
      const copy = prompts[memory.promptLanguage(agent)]
      return memory.assistantGeneration() === undefined ? copy.disabled : copy.system
    },
  })
  ctx.systemPrompt.context({
    name: indexName,
    order: 20,
    interpolate: false,
    text: ({ agent }: { agent?: Agent }) => {
      // The host does not wrap a context provider's text() in a try/catch (assemble() calls it
      // directly), so a store failure here must degrade to an empty contribution, not fail the
      // whole prompt assembly for every provider in this step.
      try {
        const d = memory.domain(agent)
        return d && agent ? memory.index(agent, d, true).text : ''
      } catch (error) {
        ctx.logger.warn('项目记忆索引暂不可用：' + (error instanceof Error ? error.message : String(error)))
        return ''
      }
    },
  })
  const { expanded, requestedSource, shownSearchRows, executed, blocked, wrote } = registerAudit(memory, isAgentLoopRequest)
  registerKnowledge(ctx, memory, expanded, { executed, blocked })
  const emptySearches = new WeakMap<Agent, string>()
  function searchAvailable(agent: Agent, generation: number) {
    const previous = emptySearches.get(agent)
    if (!previous) return true
    // DSH asks before every step. Only suppress reformulations while *all* accessible
    // scopes are still empty; another session can add a rule or restore a withdrawal.
    try {
      const domain = memory.domain(agent)
      if (domain && previous === searchContext(agent, domain, generation) &&
        memory.scopes(agent, domain).every(scope => !memory.store.hasCurrent(scope.id))) return false
    } catch {
      // Leave ordinary search/error handling available when the probe cannot establish emptiness.
    }
    emptySearches.delete(agent)
    return true
  }
  function tool(name: string, contract: object, run: (args: Input, agent: Agent, call: string, generation: number, signal?: AbortSignal) => unknown,
    available?: (agent: Agent, generation: number) => boolean, visibleWithoutAgent = true) {
    registerConditionalTool(ctx, {
      name,
      ...contract,
      output,
      async execute(args: Input, exec: Execution) {
        const reply = (value: unknown) => JSON.stringify(name === 'project_memory_propose' && value && typeof value === 'object'
          ? proposalReply(value, memory.promptLanguage(exec.agent)) : value)
        if (!exec.agent) return reply({ status: 'unavailable' })
        try {
          const generation = memory.assistantGeneration()
          if (generation === undefined) return reply({ status: 'memory_disabled' })
          const result = await run(args, exec.agent, exec.callId, generation, exec.signal)
          return reply(memory.assistantGeneration() === generation ? result : { status: 'memory_disabled' })
        } catch (error) {
          return reply({ status: toolErrorStatus(error) })
        }
      },
    }, agent => {
      const generation = memory.assistantGeneration()
      return generation !== undefined && (!available || (agent ? available(agent, generation) : visibleWithoutAgent))
    })
  }
  const toolLanguage = memory.promptLanguage()
  const toolCopy = prompts[toolLanguage]
  tool('project_memory_propose', proposalContract(toolLanguage), async (args, agent, call, generation, signal) => {
    const initial = memory.domain(agent)
    const receipt = await reviewProposals(memory, agent, args, reviewSdk, signal)
    const current = memory.domain(agent)
    if (memory.assistantGeneration() !== generation) return { status: 'memory_disabled' }
    if (!initial || !current || current.id !== initial.id || current.root !== initial.root || current.cwd !== initial.cwd ||
        ctx.agents.get(agent.id) !== agent) return { status: 'unavailable' }
    try { wrote(agent, current, call, receipt.results) }
    catch (error) { ctx.logger.warn('未能记录本次记忆回执的投递凭据：' + String(error)) }
    return receipt
  })
  tool('project_memory_experience', {
    description: toolCopy.experience,
    parameters: parameters({ callId: string, topic: string, action: string }, ['callId', 'topic', 'action']),
  }, (args, agent, _call, generation) => memory.proposeExperience(agent, args, generation),
  (agent, generation) => {
    try { return !!memory.experienceSource(agent, generation) } catch { return false }
  }, false)
  tool(
    'project_memory_search',
    {
      description: toolCopy.search,
      parameters: parameters(
        { query: string, alternateQuery: string, subject: string, topic: string, limit: { type: 'integer', minimum: 1, maximum: 40 },
          scope: { type: 'string', enum: ['global', 'project'] },
          mode: { type: 'string', enum: ['hybrid', 'keyword', 'semantic'] } },
        ['query'],
      ),
    },
    async (args, agent, call, generation) => {
      const timing = timingFor(agent.session, call)
      timing.start = performance.now()
      const trace = timing.trace = newSearchTrace()
      try {
        const d = memory.domain(agent)
        if (!d) return { rules: [] }
        const context = searchContext(agent, d, generation)
        const { subject, topic, scope, limit = 6 } = args
        if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 40)
          throw new StoreError('invalid_input')
        if (scope !== undefined && scope !== 'global' && scope !== 'project') throw new StoreError('invalid_input')
        const rules = await memory.search(agent, args.query as string, args.mode as SearchMode,
          { subject, topic, scope: scope === 'global' ? 'profile' : scope, alternateQuery: args.alternateQuery } as SearchOptions, trace)
        if (memory.assistantGeneration() !== generation || memory.domain(agent)?.id !== d.id) return { rules: [] }
        if (trace.conditionCandidates?.length) {
          // Present the competing group before applying the output limit. An unrelated hit
          // between two qualified alternatives must not hide the condition that distinguishes them.
          const candidates = new Set(trace.conditionCandidates.map(ref => JSON.stringify([ref.domain, ref.id, ref.rev])))
          const alternatives = rules.filter(rule => candidates.has(JSON.stringify([rule.domainId, rule.id, rule.rev])))
          const choices = alternatives.slice(0, limit)
          trace.match = 'ambiguous'
          memory.store.audit(d.id, agent.id, 'search', { call, agent: agent.id, outcome: choices.length })
          return {
            match: trace.match, coverage: trace.coverage, guidance: prompts[memory.promptLanguage(agent)].conditions,
            rules: choices.map(rule => ({
              id: rule.id, rev: rule.rev, scope: rule.domainId === memory.personal.id ? 'global' : 'project',
              subject: rule.subject, topic: rule.semanticTopic, when: rule.when, exceptions: rule.exceptions, paths: rule.paths,
            })),
            ...(alternatives.length > limit && { totalMatches: alternatives.length }),
          }
        }
        const rows = rules.slice(0, limit)
        if (trace.match === 'empty_scope' && context) emptySearches.set(agent, context)
        const seen = shownSearchRows(agent, context)
        let noNewEvidence = Boolean(seen)
        const results = rows.map(rule => {
          const full = modelRule(publicRule(rule), memory.promptLanguage(agent))
          if (!seen?.has(rule.id) || seen.get(rule.id) !== searchRowDigest(full)) {
            noNewEvidence = false
            return full
          }
          return trace.match === 'exact_id' ? full : { id: rule.id, rev: rule.rev, alreadyShown: true }
        })
        expanded(agent, d, call, rows, context)
        memory.store.audit(d.id, agent.id, 'search', { call, agent: agent.id, outcome: rows.length })
        return { rules: results, match: trace.match, coverage: trace.coverage,
          ...(rules.length > limit && { totalMatches: rules.length }),
          ...(trace.match === 'empty_scope' && { guidance: prompts[memory.promptLanguage(agent)].empty }),
          ...(noNewEvidence ? { progress: 'no_new_evidence' } : {}) }
      } finally {
        // Candidate identities are transient and do not belong in the session timing receipt.
        delete trace.conditionCandidates
        timing.returned = performance.now()
      }
    },
    searchAvailable,
  )
  function readTool(name: 'project_memory_read' | 'project_memory_source', description: string) {
    const source = name === 'project_memory_source'
    const contract = { description, parameters: parameters({ id: string, rev: { type: 'integer' },
      ...(source && { intent: {type:'string', enum:['user_requested_provenance']} }) }, ['id']) }
    tool(name, contract, async (args, agent, call, generation) => {
      const ref = typeof args.id === 'string' && parseRef(args.id)
      if (
        !ref ||
        (args.rev !== undefined &&
          (!Number.isSafeInteger(args.rev) ||
            Number(args.rev) < 1 ||
            (ref.rev !== undefined && ref.rev !== args.rev)))
      )
        return { status: 'not_found' }
      const initial = memory.domain(agent)
      if (!initial) return { status: 'not_found' }
      const explicit = source && args.intent === 'user_requested_provenance'
      const row = await memory.read(
        agent,
        ref.id,
        ref.rev ?? (args.rev as number | undefined),
        source, explicit,
      )
      if (memory.assistantGeneration() !== generation) return { status: 'memory_disabled' }
      const d = memory.domain(agent)
      if (!d || d.id !== initial.id) return { status: 'not_found' }
      const result = 'scope' in row ? modelRule(row, memory.promptLanguage(agent)) : row
      if ('id' in row && row.id !== undefined) {
        const owner = memory.owner(agent, d, row.id)
        const current = owner && memory.current(owner, row.id, row.rev)
        if (!current || !memory.canPublishEvidence(current, row)) return { status: 'not_found' }
        if (!source && 'action' in row) expanded(agent, d, call, [row])
        if (explicit && 'quote' in row && 'evidence' in row) {
          const target = row.evidence === 'verified_user_quote' ? newCitationTarget() : null
          const copy = prompts[memory.promptLanguage(agent)]
          Object.assign(result, {citation_target:target, ...(target && {
            citation_template:'[' + copy.citationLabel + '](' + target + ')',
            citation_guidance:copy.citationGuidance,
          })})
          requestedSource(agent, d, owner, call, current, result)
        }
        memory.store.audit(
          owner.id,
          agent.id,
          source ? 'expand' : 'read',
          {
            id: row.id,
            rev: row.rev,
            call,
            agent: agent.id,
            ...(source && {outcome:explicit ? 'user_requested_provenance' : 'lookup'}),
          },
        )
      }
      return result
    })
  }
  readTool('project_memory_read', toolCopy.read)
  readTool('project_memory_source', toolCopy.source)
  ctx.inject(['commands'], (c) => registerCommands(c, memory, hostIssues))
  registerUI(ctx, memory, handoffDispatcher(memory, reviewSdk))
  ctx.provide('projectMemoryReady', true)
}
