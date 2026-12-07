import { skipsAutomaticMemory } from './automatic.ts'
import { digest, type AccessDomain } from './domain.ts'
import { ForegroundAttempts, foregroundTurnKey } from './foreground-attempts.ts'
import { guidanceComparisonPrompt, reviewRepositoryGuidance } from './guidance.ts'
import { messageText, type Agent } from './host.ts'
import { normalizeLabel, reviewedSubject, semanticSlot, validLabel, type MemorySlot } from './personal.ts'
import { reviewText, type ReviewSdk } from './model-review.ts'
import { reviewedRetention } from './retention.ts'
import { resolveSelectedDirective, type SelectionEvidence } from './question-answers.ts'
import { prompts, proposalReviewPrompt } from './prompt-copy.ts'
import { candidateRows, parseCandidate, reviewedQualifiers, semanticDraft, skipsCandidate, targetMismatch, type SemanticCandidate } from './semantic.ts'
import { prepareItems } from './policy.ts'
import { latestTurn, ruleFields, type ProjectMemory } from './service.ts'
import { previousScopeAgreement, projectAgreement } from './scope-narrowing.ts'
import { loadedGuidance } from './sources.ts'
import { StoreError, type Ref, type Rule } from './store.ts'

type Committed = { status: 'saved' | 'duplicate' } & Ref
type Outcome = { status: 'skipped'; reason: string; retryScope?: SemanticCandidate['scope'] } |
  (Committed & { stored: ReturnType<typeof storedFields> | null })
type Route = { provider: string; model: string }
const skipped = (reason: string): Outcome => ({ status: 'skipped', reason })
const failures = new Set(['insufficient_evidence', 'one_time_request', 'ambiguous_topic', 'subject_mismatch',
  'topic_mismatch', 'kind_mismatch', 'context_mismatch', 'invalid_scope', 'opted_out'])
function projection(rule: Rule) {
  const { id, rev, subject, semanticTopic: topic, kind, when, exceptions, paths, usage } = rule
  const protectedBody = rule.sensitive === true || skipsAutomaticMemory([rule.action, when, exceptions, ...paths].join(' '))
  return { id, rev, subject, topic, kind, usage, sensitive: protectedBody,
    ...(protectedBody ? {} : {action: rule.action, when, exceptions, paths}) }
}
const words = new Intl.Segmenter(undefined, { granularity: 'word' })
function evidenceTokens(quote: string): [number, string][] {
  return Array.from(words.segment(quote), ({ segment }, index) => [index, segment])
}
const maxCandidates = 5
const maxBatchItems = 6
const maxBatchBytes = 96_000
type ProposalSources = ReturnType<ProjectMemory['proposalSources']>
type UserBlock = ProposalSources['events'][number]

function utterance(block: UserBlock, state: ProposalSources) {
  if (state.records.get(block.seq)?.type !== 'user/message') return block.text
  return state.events.filter(part => part.seq === block.seq).map(part => part.text).join('\n')
}

function groundedProposal(value: unknown, state: ProposalSources, bind: (event: UserBlock, quote: string) => void,
  resolveLabels?: (value: unknown) => unknown) {
  // A single short user block has an unambiguous host citation. Other inputs require an excerpt.
  const needsQuote = value && typeof value === 'object' && !Array.isArray(value) && !('user_quote' in value)
  if (needsQuote && (state.events.length !== 1 || !state.events[0].text.trim() || state.events[0].text.length > 480))
    throw new StoreError('source_quote_required')
  const fields = needsQuote ? { ...value as object, user_quote: state.events[0].text } : value
  const quote = (fields as { user_quote?: unknown } | null)?.user_quote
  if (typeof quote !== 'string' || !quote.trim() || quote.length > 480) throw new StoreError('invalid_input')
  const matches = state.events.filter(event => event.text.includes(quote))
  const event = matches[0]
  const unique = matches.length === 1 && event.text.indexOf(quote) === event.text.lastIndexOf(quote)
  if (unique) bind(event, quote)
  const row = parseCandidate(resolveLabels ? resolveLabels(fields) : fields)
  if (skipsCandidate(row)) throw new StoreError('ineligible')
  if (!unique) throw new StoreError('invalid_source')
  return { row, event, source: utterance(event, state) }
}

function withTargetLabels(value: unknown, memory: ProjectMemory, domain: AccessDomain, canReadProfile: boolean) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const row = value as Record<string, unknown>
  if ((row.kind !== undefined && row.topic !== undefined) || !row.replaces || typeof row.replaces !== 'object') return row
  const ref = row.replaces as Record<string, unknown>
  if (typeof ref.id !== 'string' || !Number.isSafeInteger(ref.rev) || Number(ref.rev) < 1) throw new StoreError('invalid_input')
  if (row.scope !== 'project' && row.scope !== 'global') throw new StoreError('invalid_scope')
  if ((row.scope === 'global' && !canReadProfile) || (row.scope === 'project' && domain.id === memory.personal.id))
    throw new StoreError('invalid_scope')
  const current = memory.current(row.scope === 'global' ? memory.personal : domain, ref.id)
  if (!current) throw new StoreError('target_not_found')
  return { ...row, kind: row.kind ?? current.kind, topic: row.topic ?? current.semanticTopic }
}

type BoundSource = Pick<UserBlock, 'seq' | 'block' | 'text' | 'question' | 'formSelections'> & { source: string }
function sourceIsCurrent(original: BoundSource | undefined, state: ProposalSources) {
  return !!original && !state.reason && state.events.some(event => event.seq === original.seq &&
    event.block === original.block && event.text === original.text && event.question === original.question &&
    JSON.stringify(event.formSelections) === JSON.stringify(original.formSelections) && utterance(event, state) === original.source)
}

interface Comparison {
  index: number
  source: string
  question?: string
  proposal: SemanticCandidate
  evidenceTokens?: [number, string][]
  submittedOptions?: NonNullable<UserBlock['formSelections']>
  candidates: ReturnType<typeof projection>[]
}
type Approved = { row: SemanticCandidate; selection?: SelectionEvidence }
type Decision = Approved | { reason: string; retryScope?: SemanticCandidate['scope'] }
interface ReviewedTurn {
  turn: string
  rows: Map<string, Decision>
  committed: Map<string, Approved>
  scopeRetries: Map<string, SemanticCandidate['scope']>
  scopeChanges: Map<string, boolean>
}
const remembered = new WeakMap<Agent, ReviewedTurn>()
function remember<T>(entries: Map<string, T>, key: string, value: T) {
  if (entries.size >= 64) entries.delete(entries.keys().next().value!)
  entries.set(key, value)
}

// Keep an adapter that ignores abort from holding a foreground tool or committing a late reply.
async function compare(memory: ProjectMemory, sdk: ReviewSdk | undefined, route: Route | undefined,
  kind: string, system: string, input: unknown, caller: AbortSignal, maxTokens: number, authorized: () => void,
  onRequest?: () => void) {
  const signal = AbortSignal.any([caller, AbortSignal.timeout(30_000)])
  const llm = memory.ctx.get('llm')
  if (!sdk || !route || !llm?.stream) throw new StoreError('model_review_unavailable')
  signal.throwIfAborted()
  let stop!: () => void
  const cancelled = new Promise<never>((_, reject) => {
    stop = () => reject(new StoreError('model_review_unavailable'))
    signal.addEventListener('abort', stop, { once: true })
  })
  const run = async () => {
    const prepared = await llm.prepareCall?.({ ...route, maxTokens }, signal,
      (controls: object, info: { reasoning?: { efforts: { id: string }[] } }) =>
        info.reasoning?.efforts.some(e => e.id === 'off') ? { ...controls, reasoningEffort: 'off' } : controls)
    signal.throwIfAborted()
    authorized()
    onRequest?.()
    return reviewText(prepared ?? llm, sdk, { ...route, maxTokens, ...prepared?.config, system, signal,
      messages: [sdk.createUserMessage({ source: { kind }, content: [{ type: 'text', text: JSON.stringify(input) }] })] })
  }
  try { return await Promise.race([run(), cancelled]) }
  finally { signal.removeEventListener('abort', stop) }
}

export async function prepareProjectGuidance(memory: ProjectMemory, root: Agent, items: SemanticCandidate[],
  sdk: ReviewSdk | undefined, sourceTurn: string, signal: AbortSignal, generation: number, authorize?: () => void, onRequest?: () => void) {
  const scope = memory.rootDomain(root, true)
  const eligible = (item: SemanticCandidate) => {
    if (item.scope !== 'project' || item.sensitive || skipsCandidate(item)) return false
    const target = item.replaces && memory.current(scope, item.replaces.id, item.replaces.rev)
    return !item.replaces || (!!target && !projection(target).sensitive)
  }
  const projectItems = items.filter(eligible)
  if (scope.id === memory.personal.id || !projectItems.length) return
  const route = root.model?.current()
  const hostTurn = latestTurn(root.session)
  const original = memory.proposalSources(root, root, scope, sourceTurn, generation)
  function sourceSnapshot(state: typeof original) {
    return projectItems.map(item => state.events.filter(e => e.text.includes(item.user_quote)).map(e =>
      [e.seq, e.block, e.question, e.text, e.formSelections, messageText(state.records.get(e.seq)?.data)]))
  }
  const initial = sourceSnapshot(original)
  if (original.reason || initial.some(e => e.length !== 1)) return
  const live = () => {
    authorize?.()
    signal.throwIfAborted()
    const current = memory.rootDomain(root, true)
    const currentRoute = root.model?.current()
    const currentSources = memory.proposalSources(root, root, current, sourceTurn, generation)
    if (!projectItems.every(eligible) || memory.assistantGeneration() !== generation || latestTurn(root.session) !== hostTurn ||
        currentSources.reason || JSON.stringify(initial) !== JSON.stringify(sourceSnapshot(currentSources)) ||
        currentRoute?.provider !== route?.provider || currentRoute?.model !== route?.model ||
        current.id !== scope.id || current.cwd !== scope.cwd) throw new StoreError('source_unavailable')
  }
  await reviewRepositoryGuidance(scope, projectItems, loadedGuidance(root.session, scope, memory.ctx), async (payload, filesCurrent) => {
    const authorized = () => {
      live()
      if (!filesCurrent()) throw new StoreError('stale_guidance')
    }
    const answer = await compare(memory, sdk, route, 'project-memory-guidance', guidanceComparisonPrompt, payload, signal, 4096, authorized, onRequest)
    live()
    return answer
  })
}

function interpret(proposal: Comparison, response: Record<string, unknown>): Decision {
  if (response.decision === 'skip')
    return { reason: failures.has(String(response.reason)) ? String(response.reason) : 'insufficient_evidence' }
  const row = proposal.proposal
  const kind = response.kind
  if ((kind !== 'fact' && kind !== 'preference' && kind !== 'rule') || !validLabel(response.topic))
    return { reason: 'invalid_model_result' }
  const { scope, usage } = response
  if ((scope !== 'global' && scope !== 'project') || (usage !== 'proactive' && usage !== 'on_demand'))
    return { reason: 'invalid_model_result' }
  // The candidates and their revisions belong to the scope already authorized and
  // searched. A different scope requires a fresh proposal and its own candidate pool.
  if (scope !== row.scope)
    return { reason: 'invalid_scope', ...(!row.replaces && !row.paths.length && {retryScope: scope}) }
  const topic = response.topic.trim()
  let target = proposal.candidates.find(ref => ref.id === response.target)
  const same = response.decision === 'restate'
  if (same || response.decision === 'replace') {
    if (!target?.topic || (row.replaces && row.replaces.id !== target.id))
      return { reason: 'ambiguous_topic' }
    const distinctTopic = normalizeLabel(topic) !== normalizeLabel(target.topic)
    if (distinctTopic || kind !== target.kind) {
      // Search can offer related facts and preferences. An independently identified
      // attribute with a grounded current value can stand on its own. An explicitly
      // addressed write must report the conflict to its caller.
      if (row.replaces || same || !distinctTopic)
        return { reason: kind !== target.kind ? 'kind_mismatch' : 'topic_mismatch' }
      target = undefined
    }
  } else {
    if (response.decision !== 'create' || response.target != null) return { reason: 'ambiguous_topic' }
    if (row.replaces) {
      const requested = proposal.candidates.find(ref => ref.id === row.replaces!.id)
      return { reason: requested && requested.kind !== kind ? 'kind_mismatch' : 'topic_mismatch' }
    }
  }
  const identity = reviewedSubject(response.owner, row.subject, target, Boolean(row.replaces), {
    subject: response.subject, source: [proposal.source, proposal.question ?? ''], aliasQuote: response.aliasQuote,
  })
  if ('reason' in identity) return identity
  const span = response.span
  const restatesOption = same && kind !== 'fact' && response.selectedOption != null
  let action: unknown = same ? target!.action : response.action
  if ((!same || restatesOption) && kind !== 'fact') {
    // The model chooses the whole quote only after confirming it expresses one
    // durable instruction. For a mixed utterance it must isolate the operative clause.
    action = response.directive === true || (restatesOption && response.directive === undefined) ? row.user_quote : response.directive
  } else if (!same && span !== undefined) {
    if (!proposal.evidenceTokens || !Array.isArray(span) || span.length !== 2 || !span.every(Number.isInteger) || span[0] < 0 ||
        span[1] < span[0] || span[1] >= proposal.evidenceTokens.length) return { reason: 'insufficient_evidence' }
    action = proposal.evidenceTokens.slice(span[0], span[1] + 1).map(([, token]) => token).join('').trim()
  }
  if (typeof action !== 'string' || !action.trim() || action.length > 480 || ((!same || restatesOption) && !row.user_quote.includes(action)))
    return { reason: 'insufficient_evidence' }
  const selected = resolveSelectedDirective(action, response.selectedOption, proposal.submittedOptions, kind !== 'fact')
  if (!selected || (same && selected.action !== target!.action)) return { reason: 'insufficient_evidence' }
  const lasting = reviewedRetention(response.retention, { ...row, kind, usage }, proposal.source)
  if (!lasting) return { reason: 'insufficient_evidence' }
  const { action: selectedDirective, selection } = selected
  if (!target) return { selection, row: { ...row, ...lasting, kind, topic, action: selectedDirective, subject: identity.subject,
    usage: row.sensitive ? 'on_demand' : usage } }
  return { selection, row: { ...row, ...lasting, kind, action: selectedDirective, topic: target.topic!, subject: target.subject, usage: target.usage ?? row.usage,
    sensitive: row.sensitive || target.sensitive,
    ...reviewedQualifiers({ ...row, when: lasting.when }, target, response.equivalentQualifiers),
    replaces: { id: target.id, rev: target.rev } } }
}

interface ReviewCounts { interpretation: number; repositoryGuidance: number }
function storedFields(rule: Rule, scope: SemanticCandidate['scope']) {
  const { subject, semanticTopic: topic, kind, usage, action, when, exceptions, paths } = rule
  if (rule.sensitive || skipsAutomaticMemory([subject, topic, action, when, exceptions, ...paths].join(' ')))
    return { scope, protected: true as const }
  return { scope, kind, subject, topic, usage, action, when, exceptions, paths }
}

// Read the exact committed head. A concurrent replacement or withdrawal can leave a
// genuine write receipt whose contents are no longer current.
function storedOutcome(memory: ProjectMemory, owner: AccessDomain, outcome: Committed): Outcome {
  try {
    const rule = memory.current(owner, outcome.id, outcome.rev)
    if (rule) return { ...outcome, stored: storedFields(rule, owner.id === memory.personal.id ? 'global' : 'project') }
  } catch (error) {
    memory.ctx.logger.warn('记忆已提交，暂时无法核对该版本的回执正文：' + String(error))
  }
  return { ...outcome, stored: null }
}

function result(outcomes: Outcome[], reviewRequests: ReviewCounts) {
  const entries = new Map<string, Ref>()
  for (const item of outcomes) if (item.status !== 'skipped') entries.set(item.id, { id: item.id, rev: item.rev })
  const status = !entries.size ? 'skipped' : outcomes.some(r => r.status === 'skipped') ? 'partial'
    : outcomes.some(r => r.status === 'saved') ? 'saved' : 'duplicate'
  const confirmedIndices = outcomes.flatMap((item, index) => item.status !== 'skipped' && item.stored ? [index] : [])
  return { status, confirmedIndices, reviewRequests, entries: [...entries.values()], results: outcomes.map((r, index) => ({ index, ...r })) }
}

/** Normal foreground write entry. The chat proposes claims; one tool-free comparison binds each
 * claim to its actual utterance and offered revisions. Only the synchronous store path commits. */
export async function reviewProposals(memory: ProjectMemory, agent: Agent, input: unknown, sdk?: ReviewSdk, callerSignal?: AbortSignal) {
  const raw = candidateRows(input)
  const { root, domain, turnId } = memory.proposalContext(agent)
  const generation = memory.assistantGeneration()
  const sources = memory.proposalSources(root, agent, domain, turnId, generation)
  const reviewRequests = { interpretation: 0, repositoryGuidance: 0 }
  const allSkipped = (why: string) => result(raw.map(() => skipped(why)), reviewRequests)
  const unavailable = () => ({ ...result([], reviewRequests), status: 'unavailable' })
  if (sources.reason || generation === undefined) return allSkipped(sources.reason ?? 'memory_disabled')
  const route = root.model?.current()
  const signal = callerSignal ?? new AbortController().signal
  const store = memory.storeId(root.session)
  const scopes = memory.scopes(agent, domain)
  const epochs = new Map(scopes.map(scope => [scope.id, memory.store.epoch(scope.id)]))
  const live = () => {
    signal.throwIfAborted()
    const now = memory.proposalContext(agent)
    const currentRoute = root.model?.current()
    if (now.root !== root || now.domain.id !== domain.id || now.domain.root !== domain.root || now.domain.cwd !== domain.cwd ||
        now.turnId !== turnId || memory.storeId(root.session) !== store || memory.assistantGeneration() !== generation ||
        route?.provider !== currentRoute?.provider || route?.model !== currentRoute?.model)
      throw new StoreError('source_unavailable')
  }
  let cache = remembered.get(agent)
  if (cache?.turn !== turnId) {
    cache = { turn: turnId, rows: new Map(), committed: new Map(), scopeRetries: new Map(), scopeChanges: new Map() }
    remembered.set(agent, cache)
  }
  const originals = new Map<number, BoundSource>()
  const exclusions = new Map<number, { domain: string; seq: number; start: number; end: number }>()
  const operations = new Map<number, string>()
  const retryKeys = new Map<number, string>()
  const inputSlots = new Map<number, MemorySlot>()
  const prepared = new Map<number, SemanticCandidate>()
  const selectionEvidence = new Map<number, SelectionEvidence>()
  const outcomes: Outcome[] = new Array(raw.length)
  const receipts = new Map<number, { owner: AccessDomain; receipt: Committed }>()
  const successful = new Set<number>()
  const attempts = new ForegroundAttempts(memory.store.turnReviews, foregroundTurnKey(store, root.id, turnId, domain.id, generation))
  const localChecks = attempts.batch()
  const charged = new Set<number>()
  function reserve(index: number, batch = localChecks) {
    if (!attempts.admit(index, batch)) throw new StoreError('retry_limit_reached')
    charged.add(index)
  }
  function failItem(index: number, error: unknown, fallback: string) {
    let reason = error instanceof StoreError ? error.code : fallback
    if (!charged.has(index) && reason !== 'retry_limit_reached' && !attempts.admit(index, localChecks))
      reason = 'retry_limit_reached'
    outcomes[index] = skipped(reason)
  }
  function finish(disclose = true) {
    try {
      const exhausted = attempts.finish(index => successful.has(index) || receipts.has(index))
      for (const index of exhausted) {
        const outcome = outcomes[index]
        // Explicit non-retention decisions keep their meaning for both the receipt and turn review.
        if (outcome?.status === 'skipped' && outcome.reason !== 'opted_out' && outcome.reason !== 'one_time_request')
          outcomes[index] = skipped('retry_limit_reached')
      }
    } catch {
      // A failed refund conservatively leaves the reservation in place. It cannot undo a durable write.
      memory.ctx.logger.warn('未能更新本轮记忆保存的重试次数。')
    }
    if (!disclose) return unavailable()
    if (receipts.size) {
      try { live() } catch { return unavailable() }
      const visible = memory.scopes(agent, domain)
      for (const [index, {owner, receipt}] of receipts) {
        if (!visible.some(scope => scope.id === owner.id)) return unavailable()
        outcomes[index] = storedOutcome(memory, owner, receipt)
      }
    }
    return result(outcomes, reviewRequests)
  }
  const narrow = async (index: number, ref: Ref, row: SemanticCandidate, event: UserBlock, source: string): Promise<Committed> => {
    live()
    if (event.question || sources.records.get(event.seq)?.type !== 'user/message')
      throw new StoreError('invalid_source')
    const occurrence = { storeId: store, sessionId: root.id, turnId, seq: event.seq }
    const replay = memory.store.narrowedProjectRef(domain.id, ref, occurrence, row.user_quote)
    if (replay && memory.current(domain, replay.id, replay.rev)) return { status: 'duplicate', ...replay }
    reserve(index, attempts.batch())
    const old = previousScopeAgreement(memory, root, domain, ref, generation, turnId)
    const candidate = projectAgreement(old)
    const authorize = () => {
      live()
      const current = memory.proposalSources(root, agent, domain, turnId, generation)
      if (!sourceIsCurrent({ ...event, source }, current)) throw new StoreError('source_unavailable')
      if (scopes.some(scope => memory.store.epoch(scope.id) !== epochs.get(scope.id)))
        throw new StoreError('candidate_set_changed')
      previousScopeAgreement(memory, root, domain, ref, generation, turnId)
    }
    const key = digest(JSON.stringify([generation, route, domain.id, domain.cwd, store, ref, event.seq, source, row.user_quote]))
    let accepted = cache.scopeChanges.get(key)
    if (accepted === undefined) {
      const input = { previous: { id: old.id, topic: candidate.topic, action: old.action, when: old.when, exceptions: old.exceptions },
        source, excerpt: row.user_quote }
      const text = await compare(memory, sdk, route, 'project-memory-scope', prompts[memory.promptLanguage(root)].narrow, input, signal, 512,
        authorize, () => reviewRequests.interpretation++)
      authorize()
      let decision
      try { decision = JSON.parse(text.trim().replace(/^```(?:json)?\s*\n([\s\S]*)\n```$/iu, '$1')) }
      catch { throw new StoreError('invalid_model_result') }
      accepted = decision?.decision === 'narrow' && decision.target === ref.id && typeof decision.quote === 'string' &&
        Boolean(decision.quote.trim()) && row.user_quote.includes(decision.quote)
      remember(cache.scopeChanges, key, accepted)
    }
    if (!accepted) throw new StoreError('insufficient_evidence')
    await prepareProjectGuidance(memory, root, [candidate], sdk, old.source.turnId, signal, generation, authorize,
      () => reviewRequests.repositoryGuidance++)
    authorize()
    const moved = memory.narrowToProject(root, ref, row.user_quote, generation, epochs, candidate)
    return { status: moved.status, ...moved.entries[0] }
  }
  const pending: { comparison: Comparison; key: string; size: number }[] = []
  const accept = (index: number, decision: Decision) => {
    if ('row' in decision) {
      prepared.set(index, decision.row)
      if (decision.selection) selectionEvidence.set(index, decision.selection)
    }
    else {
      const retry = decision.retryScope
      const available = retry === 'global' ? agent === root && epochs.has(memory.personal.id) :
        retry === 'project' && domain.id !== memory.personal.id && epochs.has(domain.id)
      const key = retryKeys.get(index)
      const mayRetry = retry && available && key && !cache.scopeRetries.has(key)
      if (mayRetry) remember(cache.scopeRetries, key, retry)
      outcomes[index] = { status:'skipped', reason:decision.reason, ...(mayRetry && {retryScope:retry}) }
    }
  }
  // Complete scope corrections before searching for the other items. A move changes
  // the visible candidates in both scopes, including for earlier items in this batch.
  for (const [index, value] of raw.entries()) {
    const item = value as Partial<SemanticCandidate> | null
    if (root !== agent || domain.id === memory.personal.id || item?.scope !== 'project' ||
        typeof item.replaces?.id !== 'string' || memory.store.read(domain.id, item.replaces.id)) continue
    try {
      const { row, event, source } = groundedProposal({ ...item, kind: item.kind ?? 'rule', topic: item.topic ?? 'scope' }, sources,
        (event, quote) => attempts.bind(index, event, quote))
      receipts.set(index, {owner: domain, receipt: await narrow(index, row.replaces!, row, event, source)})
    } catch (error) {
      failItem(index, error, 'model_review_unavailable')
    }
  }
  if (receipts.size) for (const scope of scopes) epochs.set(scope.id, memory.store.epoch(scope.id))
  for (const [index, value] of raw.entries()) {
    if (receipts.has(index) || outcomes[index]) continue
    try {
      const { row, event, source } = groundedProposal(value, sources, (event, quote) => attempts.bind(index, event, quote),
        fields => withTargetLabels(fields, memory, domain, root === agent && epochs.has(memory.personal.id)))
      retryKeys.set(index, digest(JSON.stringify([generation, store, route, event.seq, event.block, row.user_quote, row.topic])))
      inputSlots.set(index, semanticSlot(row.scope, row.topic, row.subject)!)
      const owner = row.scope === 'global' ? memory.personal : domain
      if (!epochs.has(owner.id) || (row.scope === 'global' && (agent !== root || row.paths.length)) ||
          (row.scope === 'project' && owner.id === memory.personal.id)) throw new StoreError('invalid_scope')
      const start = (event.offset ?? 0) + event.text.indexOf(row.user_quote)
      exclusions.set(index, {domain:owner.id, seq:event.seq, start, end:start + row.user_quote.length})
      originals.set(index, { ...event, source })
      const operation = digest(JSON.stringify([store, generation, owner.id, route, event.seq, event.block, event.question, event.formSelections, source, row]))
      operations.set(index, operation)
      const replay = cache.committed.get(operation)
      if (replay) {
        accept(index, replay)
        continue
      }
      let heads: Rule[]
      if (row.replaces) {
        const target = memory.current(owner, row.replaces.id)
        if (!target) throw new StoreError('target_not_found')
        // The metadata proposed by the chat model can use the old name for the
        // speaker. Resolve who is speaking from the utterance before comparing roles.
        const mismatch = targetMismatch({ ...row, subject: target.subject }, target)
        if (mismatch) throw new StoreError(mismatch)
        if (target.rev !== row.replaces.rev) {
          // A restart can lose the in-memory decision. Only exact SQLite evidence may
          // replay an already committed replacement, even when later retries exhausted the budget.
          live()
          const current = memory.proposalSources(root, agent, domain, turnId, generation)
          if (!sourceIsCurrent({ ...event, source }, current)) throw new StoreError('source_unavailable')
          const [draft] = prepareItems(domain, { items: [ruleFields(row)] }, current.events,
            row.scope === 'project' ? loadedGuidance(root.session, domain, memory.ctx) : [])
          const ref = memory.store.replayedReplacement(owner.id, row.replaces,
            {storeId: store, sessionId: root.id, turnId, origin: 'user', seq: event.seq},
            semanticDraft({...row, subject: target.subject}, draft, target))
          if (!ref) throw new StoreError('stale_revision')
          receipts.set(index, {owner, receipt: {status: 'duplicate', ...ref}})
          continue
        }
        heads = [target]
      } else {
        if (attempts.exhausted(index)) throw new StoreError('retry_limit_reached')
        // Subject labels are proposed in open vocabulary. Use them as search text;
        // filtering by a generated spelling here can hide the correct incident target.
        heads = await memory.search(agent, [row.subject, row.topic, row.user_quote].filter(Boolean).join(' '), undefined, {
          scope: row.scope === 'global' ? 'profile' : 'project', topic: row.topic,
        }, undefined, {
          limit: maxCandidates,
          // Only an exact submitted subject and topic may identify a protected fact.
          accept: head => !!head.semanticTopic && (!head.sensitive || (!!row.subject &&
            normalizeLabel(row.subject) === normalizeLabel(head.subject ?? '') &&
            normalizeLabel(row.topic) === normalizeLabel(head.semanticTopic))),
        })
      }
      const submittedOptions = event.formSelections
      const comparison = { index, source, question: event.question, proposal: row,
        ...(row.kind === 'fact' && { evidenceTokens: evidenceTokens(row.user_quote) }),
        ...(submittedOptions && { submittedOptions }),
        candidates: heads.filter(r => !skipsAutomaticMemory([r.subject, r.semanticTopic].join(' '))).map(projection) }
      const key = digest(JSON.stringify([operation, comparison.candidates]))
      const previous = cache.rows.get(key)
      if (previous) {
        reserve(index)
        accept(index, previous)
      }
      else {
        const size = Buffer.byteLength(JSON.stringify(comparison))
        if (size + 12 > maxBatchBytes) throw new StoreError('review_input_too_large')
        else pending.push({ comparison, key, size })
      }
    } catch (error) {
      failItem(index, error, 'source_unavailable')
    }
  }
  // Bound both the number of proposed changes and their prompts. Never truncate the evidence
  // or drop a trailing qualifier to fit an individual decision into the request.
  while (pending.length) {
    const batch = [pending.shift()!]
    let bytes = 12 + batch[0].size
    while (pending.length && batch.length < maxBatchItems && bytes + pending[0].size + 1 <= maxBatchBytes) {
      bytes += pending[0].size + 1
      batch.push(pending.shift()!)
    }
    try {
      const allowance = attempts.batch()
      const admitted = batch.filter(({comparison: {index}}) => {
        try { reserve(index, allowance); return true }
        catch (error) { failItem(index, error, 'source_unavailable'); return false }
      })
      if (!admitted.length) continue
      const items = admitted.map(entry => entry.comparison)
      const changed = ({ index, proposal, candidates }: Comparison, sources: ProposalSources) => {
        if (!sourceIsCurrent(originals.get(index), sources)) return sources.reason ?? 'source_unavailable'
        const owner = proposal.scope === 'global' ? memory.personal : domain
        for (const candidate of candidates) {
          if (memory.current(owner, candidate.id, candidate.rev)) continue
          if (proposal.replaces?.id === candidate.id)
            return memory.current(owner, candidate.id) ? 'stale_revision' : 'target_not_found'
          return 'candidate_set_changed'
        }
      }
      const authorized = () => {
        live()
        const sources = memory.proposalSources(root, agent, domain, turnId, generation)
        for (const item of items) {
          const reason = changed(item, sources)
          if (reason) throw new StoreError(reason)
        }
      }
      const claims = items.map(({proposal, submittedOptions, ...item}) => {
        const { action, keywords, ...fields } = proposal
        // Only offer a suggested value when the source actually contains it. A paraphrase
        // or composite from the first model can otherwise anchor the second model's answer.
        return { ...item, ...(submittedOptions && {submittedOptions: submittedOptions.map(({question, label}) => ({question, label}))}),
          proposal: { ...fields, ...(proposal.user_quote.includes(action) && { action }) } }
      })
      const system = proposalReviewPrompt(items.some(item => item.candidates.length > 0), items.some(item => item.submittedOptions?.length))
      const text = await compare(memory, sdk, route, 'project-memory-interpret', system,
        { items: claims }, signal, 2048, authorized, () => reviewRequests.interpretation++)
      live()
      const current = memory.proposalSources(root, agent, domain, turnId, generation)
      const response = JSON.parse(text.trim().replace(/^```(?:json)?\s*\n([\s\S]*)\n```$/iu, '$1'))
      if (!Array.isArray(response?.items)) throw new StoreError('invalid_model_result')
      for (const { comparison, key } of admitted) {
        const why = changed(comparison, current)
        if (why) { outcomes[comparison.index] = skipped(why); continue }
        const rows = response.items.filter((r: Record<string, unknown> | null) => r?.index === comparison.index)
        if (rows.length !== 1) { outcomes[comparison.index] = skipped('invalid_model_result'); continue }
        const decision = interpret(comparison, rows[0])
        remember(cache.rows, key, decision)
        accept(comparison.index, decision)
      }
    } catch (error) {
      const code = error instanceof StoreError ? error.code : error instanceof SyntaxError ? 'invalid_model_result' : 'model_review_unavailable'
      for (const item of batch) outcomes[item.comparison.index] ??= skipped(code)
    }
  }
  // A later end-of-turn pass must respect a verdict that the user declined
  // retention or gave a one-off instruction. Store offsets only, never the quote.
  const excluded = [...exclusions].filter(([index]) => {
    const outcome = outcomes[index]
    return outcome?.status === 'skipped' && (outcome.reason === 'opted_out' || outcome.reason === 'one_time_request')
  })
  if (excluded.length && memory.assistantGeneration() === generation && !signal.aborted) {
    const current = memory.proposalSources(root, agent, domain, turnId, generation)
    for (const [index, {domain: owner, ...span}] of excluded) if (sourceIsCurrent(originals.get(index), current)) {
      memory.store.turnReviews.noteHandled(owner, { storeId:store, sessionId:root.id, turnId, seq:span.seq }, [span])
    }
  }
  if (!prepared.size) return finish()
  const ordered = [...prepared].sort(([a], [b]) => a - b)
  try {
    live()
    // Committed replays still revalidate against the current store. They never need another model request.
    await prepareProjectGuidance(memory, root, ordered.filter(([index]) => charged.has(index)).map(([, row]) => row), sdk, turnId, signal, generation, live,
      () => reviewRequests.repositoryGuidance++)
    live()
  } catch (error) {
    for (const [index] of ordered) outcomes[index] = skipped(error instanceof StoreError ? error.code : 'source_unavailable')
    return finish()
  }
  const currentSources = memory.proposalSources(root, agent, domain, turnId, generation)
  const stable = ordered.filter(([index, row]) => {
    if (!sourceIsCurrent(originals.get(index), currentSources)) {
      outcomes[index] = skipped(currentSources.reason ?? 'source_unavailable')
      return false
    }
    const owner: AccessDomain = row.scope === 'global' ? memory.personal : domain
    if (epochs.get(owner.id) === memory.store.epoch(owner.id)) return true
    // Let the commit path report a genuinely changed target (or the receipt for this very
    // operation). New records must be reconsidered if the candidate pool changed.
    if (row.replaces && memory.store.read(owner.id, row.replaces.id)?.rev !== row.replaces.rev) return true
    outcomes[index] = skipped('candidate_set_changed')
    return false
  })
  if (stable.length) {
    const committed = memory.propose(agent, { items: stable.map(([, row]) => row) }, stable.map(([index]) => inputSlots.get(index)!),
      stable.map(([index]) => selectionEvidence.get(index)))
    for (const outcome of committed.results) if (outcome.status !== 'skipped') successful.add(stable[outcome.index][0])
    try { live() } catch { return finish(false) }
    const visible = new Set(memory.scopes(agent, domain).map(scope => scope.id))
    for (const { index, ...outcome } of committed.results) {
      const [original, row] = stable[index]
      if (outcome.status === 'skipped') {
        outcomes[original] = outcome
        continue
      }
      const owner = row.scope === 'global' ? memory.personal : domain
      if (!visible.has(owner.id)) return finish(false)
      outcomes[original] = storedOutcome(memory, owner, outcome)
      remember(cache.committed, operations.get(original)!, {row, selection: selectionEvidence.get(original)})
    }
  }
  return finish()
}
