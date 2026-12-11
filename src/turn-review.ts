import { isDeepStrictEqual } from 'node:util'
import { turnReviewPrompt } from './prompt-copy.ts'
import { refusesAutomaticMemory, skipsAutomaticMemory, skipsUserMemory } from './automatic.ts'
import { digest, type AccessDomain } from './domain.ts'
import { foregroundEvidence, foregroundTurnKey } from './foreground-attempts.ts'
import { messageText, type Agent, type HostEvent, type Session } from './host.ts'
import { reviewText, type ReviewSdk } from './model-review.ts'
import { reviewedContext, reviewedRetention } from './retention.ts'
import { prepareProjectGuidance } from './proposal-review.ts'
import { isSemanticSlot, normalizeLabel, reviewedSubject } from './personal.ts'
import type { UserSource } from './policy.ts'
import { questionForm, resolveSelectedDirective, type SelectionEvidence, type SubmittedOption } from './question-answers.ts'
import { reviewedQualifiers, reviewedStatement, parseCandidates as validateCandidates, type SemanticCandidate } from './semantic.ts'
import { knownWriteReason, type ProjectMemory } from './service.ts'
import { sources } from './sources.ts'
import type { Ref, Rule } from './store.ts'

interface Route { provider: string; model: string }
type Excerpt = { turn: string; text: string; question?: string; assistantContext?: UserSource['assistantContext']; submittedOptions?: SubmittedOption[] }
type Job = { session: Session; domain: string; store: string; generation: number; route: Route; turns: Map<string, Set<number>>; ready: boolean; timer?: NodeJS.Timeout }
type Candidate = { turn: string; assistantContext?: UserSource['assistantContext']; item: SemanticCandidate; selection?: SelectionEvidence; submittedOptions?: SubmittedOption[] }
type Topic = Ref & { scope: SemanticCandidate['scope']; subject?: string; topic: string; kind?: Rule['kind'];
  action: string; usage: Rule['usage']; when?: string; exceptions?: string; paths?: string[] }
const sentences = new Intl.Segmenter(undefined, { granularity: 'sentence' })
const maxExcerpts = 24, maxInputChars = 12000
const questionChars = (entry: Excerpt) => (entry.question?.length ?? 0) + (entry.assistantContext?.text.length ?? 0) +
  (entry.submittedOptions ?? []).reduce((sum, choice) => sum + choice.question.length + choice.label.length, 0)

function availableText(block: UserSource, handled: [number, number][]): string[] {
  if (!handled.length) return /[\p{L}\p{N}]/u.test(block.text) ? [block.text] : []
  const offset = block.offset ?? 0
  // Removing a handled clause can turn a qualified statement into an apparently
  // unconditional one. Offer only complete, contiguous, previously unhandled sentences.
  const segments: string[] = []
  let part = ''
  for (const { index, segment } of sentences.segment(block.text)) {
    const start = index + offset
    if (handled.some(([left, right]) => left < start + segment.length && right > start)) {
      if (part) segments.push(part)
      part = ''
    } else part += segment
  }
  if (part) segments.push(part)
  return segments.filter((text) => /[\p{L}\p{N}]/u.test(text))
}

function eligible(memory: ProjectMemory, root: Agent, domain: AccessDomain, turn: string, allowed: Set<number>, generation: number): Excerpt[] {
  const store = memory.storeId(root.session)
  const blocks = sources(root.session, domain, store, turn)
  if (blocks.some(block => block.refused)) return []
  const accepted = blocks.filter((block) => allowed.has(block.seq) && block.memoryGeneration === generation)
  const seqs = new Set(accepted.map((block) => block.seq))
  const records = root.session.snapshotEvents().filter((event) => seqs.has(event.seq))
  // Eligibility is checked against the entire original message, including content outside a quote.
  if (records.some((event) => refusesAutomaticMemory(messageText(event.data)))) return []
  const excluded = new Set(records.filter((event) => skipsUserMemory(messageText(event.data))).map((event) => event.seq))
  const ledger = memory.store.turnReviews
  const handled = ledger.handledRanges(memory.scopes(root, domain).map((d) => d.id), root.id, turn, store)
  const turnKey = accepted.length && ledger.hasExhaustedForeground() ? foregroundTurnKey(store, root.id, turn, domain.id, generation) : undefined
  return accepted.flatMap(block => {
    if (excluded.has(block.seq) || skipsAutomaticMemory(block.text)) return []
    const ranges = [...(handled.get(block.seq) ?? [])]
    if (turnKey) {
      const clauses = foregroundEvidence(block, turnKey)
      const stopped = ledger.exhaustedForegroundKeys(clauses.map(clause => clause.key))
      const offset = block.offset ?? 0
      for (const clause of clauses) if (stopped.has(clause.key)) ranges.push([offset + clause.start, offset + clause.end])
    }
    return availableText(block, ranges).map((text): Excerpt => ({
      turn, text, ...(block.question && {question: block.question}), ...(block.assistantContext && {assistantContext: block.assistantContext}),
      ...(block.formSelections && {submittedOptions: block.formSelections}),
    }))
  })
}

// A period before more text may end either an abbreviation or the sentence.
// In that case ask the reviewer to quote the operative text, including its qualifiers.
function requiresVerbatimAction(text: string) {
  const quote = text.trim()
  return /\.[\p{Pe}\p{Pf}"']*\s+\S/u.test(quote) || sentences.segment(quote).containing(0)?.segment !== quote
}

function parseCandidates(text: string, excerpts: Excerpt[], { topics, byQuery }: Awaited<ReturnType<typeof relevantTopics>>) {
  // Some providers wrap valid JSON in a Markdown fence. No recovery of partially streamed output.
  const response = JSON.parse(text.trim().replace(/^\x60\x60\x60(?:json)?\s*\n([\s\S]*)\n\x60\x60\x60$/iu, '$1'))
  if (!Array.isArray(response?.items) || response.items.length > 12) throw new Error('invalid_model_result')
  const filtered = new Map<string, number>()
  function reject(reason: string): Candidate[] {
    filtered.set(reason, (filtered.get(reason) ?? 0) + 1)
    return []
  }
  const rows: Candidate[] = response.items.flatMap((row: unknown): Candidate[] => {
    if (!row || typeof row !== 'object') return reject('invalid_input')
    const { turn, owner, equivalentQualifiers, selectedOption, retention, statement, ...fields } = row as Record<string, unknown>
    if (typeof turn !== 'string') return reject('invalid_turn')
    try {
      // An explicit whole-excerpt selection lets the service copy a preference once.
      // This shortcut copies only the user's words. A form label needs its own verified index.
      const wholeAction = fields.action === true
      if (wholeAction) {
        if ((fields.kind !== 'preference' && fields.kind !== 'rule') || typeof fields.user_quote !== 'string')
          return reject('invalid_quoted_action')
        fields.action = fields.user_quote
      }
      const [item] = validateCandidates({ items: [fields] })
      const target = topics.find(topic => topic.id === item.replaces?.id && topic.rev === item.replaces.rev && topic.scope === item.scope)
      if (item.replaces && (!target || target.kind !== item.kind || normalizeLabel(target.topic) !== normalizeLabel(item.topic)))
        return reject('target_mismatch')
      const evidence = excerpts.filter(e => e.turn === turn && e.text.includes(item.user_quote))
      if (wholeAction && !evidence.some(e => e.text.trim() === item.user_quote.trim() && !requiresVerbatimAction(e.text) &&
        (selectedOption == null || e.submittedOptions?.length)))
        return reject('invalid_quoted_action')
      if (evidence.length !== 1) return reject('invalid_source')
      const excerpt = evidence[0]
      if (target && !byQuery.get(excerptQuery(excerpt))?.some(t => t.id === target.id && t.rev === target.rev && t.scope === target.scope))
        return reject('target_mismatch')
      const selected = resolveSelectedDirective(item.action, selectedOption, excerpt.submittedOptions, item.kind !== 'fact')
      if (!selected || (selected.selection && !item.user_quote.includes(selected.selection.directive))) return reject('invalid_selection')
      const lasting = reviewedRetention(retention, item, excerpt.text, excerpt.assistantContext)
      if (!lasting) return reject('insufficient_evidence')
      const identity = reviewedSubject(owner, item.subject, target, Boolean(item.replaces), {
        subject:item.subject, source:[excerpt.text, excerpt.question ?? ''], answerContext:lasting[reviewedContext]?.text,
      })
      if ('reason' in identity) return reject(identity.reason)
      return [{ turn, assistantContext: excerpt.assistantContext, selection: selected.selection, submittedOptions: excerpt.submittedOptions, item: { ...item, ...lasting, action: selected.action,
        ...(typeof statement === 'string' && { [reviewedStatement]: statement }),
        subject: identity.subject, ...reviewedQualifiers({ ...item, when: lasting.when }, target, equivalentQualifiers) } }]
    } catch {
      return reject('invalid_input')
    }
  })
  return { rows, modelCandidates: response.items.length as number, filtered: Object.fromEntries(filtered) }
}

const excerptQuery = (entry: Excerpt) => [entry.question, entry.assistantContext?.text, entry.text].filter(Boolean).join(' ')
const topicsPerExcerpt = 6
const topicsPerBatch = 12

async function relevantTopics(memory: ProjectMemory, owners: AccessDomain[], excerpts: Excerpt[], signal: AbortSignal) {
  const domains = owners.map(owner => owner.id)
  const byQuery = new Map<string, Topic[]>()
  for (const excerpt of excerpts) {
    signal.throwIfAborted()
    const query = excerptQuery(excerpt)
    if (byQuery.has(query)) continue
    const keywords = memory.store.keywordMatches(domains, query, '', 'review_topics')
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    // Retrieve evidence before the reviewer interprets whether the user is restating,
    // replacing or creating a fact. A paraphrase may share no words with the old entry.
    const semantic = await memory.retrieval.vectors.reviewTopics(domains, query).catch(() => [])
    signal.throwIfAborted()
    const shortlist: Topic[] = []
    const seen = new Set<string>()
    for (let rank = 0; rank < Math.max(keywords.length, semantic.length) && shortlist.length < topicsPerExcerpt; rank++) {
      for (const hit of [keywords[rank], semantic[rank]]) {
        if (!hit || seen.has(hit.id) || shortlist.length === topicsPerExcerpt) continue
        seen.add(hit.id)
        const owner = owners.find(d => d.id === hit.domain)!
        const rule = memory.current(owner, hit.id, hit.rev)
        if (!rule || rule.sensitive || !isSemanticSlot(rule.slot) || !rule.semanticTopic) continue
        // Show the complete current claim and its qualifiers, never the old source
        // quote. Omit oversized candidates instead of dropping a limiting condition.
        if (rule.paths.join(' ').length > 1024 || skipsAutomaticMemory(
          [rule.subject, rule.semanticTopic, rule.action, rule.when, rule.exceptions, ...rule.paths].join(' '))) continue
        shortlist.push({ scope: owner.id === memory.personal.id ? 'global' : 'project', subject: rule.subject,
          topic: rule.semanticTopic, kind: rule.kind, id: rule.id, rev: rule.rev, action: rule.action,
          usage: rule.usage ?? 'on_demand', ...(rule.when && { when: rule.when }),
          ...(rule.exceptions && { exceptions: rule.exceptions }), ...(rule.paths.length && {paths: rule.paths}) })
      }
    }
    byQuery.set(query, shortlist)
  }
  // Give each excerpt a chance to offer its best match before filling the batch.
  const shown = new Map<string, Topic>()
  for (let rank = 0; rank < topicsPerExcerpt; rank++) {
    for (const list of byQuery.values()) {
      const topic = list[rank]
      if (topic && !shown.has(topic.id)) shown.set(topic.id, topic)
      if (shown.size === topicsPerBatch) return { byQuery, topics: [...shown.values()] }
    }
  }
  return { byQuery, topics: [...shown.values()] }
}

export function registerTurnReview(memory: ProjectMemory, sdk: ReviewSdk, delayMs = 1200) {
  const host = memory.ctx
  const budget = memory.config.turnReviewBudget ?? 20
  if (!Number.isSafeInteger(budget) || budget <= 0) return () => {}
  const pending = new Map<Session, Job>()
  const captured = new WeakMap<Session, { seqs: Set<number>; refused: boolean }>()
  let active: { session: Session; controller: AbortController } | undefined
  let closed = false

  function report(job: Job, data: object) {
    try {
      if (!closed && memory.store.enabledGeneration() === job.generation)
        memory.append(job.session, 'plugin:project-memory/turn-review', { turns: [...job.turns.keys()], ...data })
    } catch { host.logger.warn('无法记录记忆轮末补查结果。') }
  }

  async function review(job: Job, signal: AbortSignal) {
    const root = host.agents.get(job.session.id)
    if (!root || root.session !== job.session) return
    const domain = memory.rootDomain(root, true)
    if (memory.store.enabledGeneration() !== job.generation) return
    const route = root.model?.current()
    if (domain.id !== job.domain || job.store !== memory.storeId(job.session) ||
        route?.provider !== job.route.provider || route.model !== job.route.model) return
    const turns = new Map<string, string>()
    const excerpts: Excerpt[] = []
    let size = 0
    for (const [turn, seqs] of job.turns) {
      const blocks = eligible(memory, root, domain, turn, seqs, job.generation)
      for (const entry of blocks) {
        // Keep whole lines or sentences in their original order. Leave an
        // unbroken over-limit sentence out; cuts could detach its qualifiers.
        const overhead = questionChars(entry)
        const limit = 6000 - overhead
        const fragments: string[] = []
        let part = ''
        for (const { segment: line } of sentences.segment(entry.text)) {
          if (part.length + line.length > limit) {
            if (part) fragments.push(part)
            part = ''
          }
          if (line.length <= limit) part += line
        }
        if (part) fragments.push(part)
        for (const text of fragments) {
          const length = text.length + overhead
          if (size + length > maxInputChars || excerpts.length >= maxExcerpts) continue
          excerpts.push({ ...entry, text })
          size += length
          turns.set(turn, digest(JSON.stringify([job.store, root.id, job.domain, turn])))
        }
      }
    }
    if (!excerpts.length) return
    const claimed = memory.store.turnReviews.reserve([...turns.values()], budget)
    let input = excerpts.filter((e) => claimed.has(turns.get(e.turn)!))
    if (!input.length) return
    const owners = memory.scopes(root, domain)
    const epochs = new Map(owners.map(owner => [owner.id, memory.store.epoch(owner.id)]))
    const offered = await relevantTopics(memory, owners, input, signal)
    const { topics } = offered
    // Small extraction responses should spend their output allowance on complete
    // JSON. Respect the current provider when it does not advertise an off setting.
    const llm = host.get('llm')
    const prepared = await llm.prepareCall?.({ ...job.route, maxTokens: 1200 }, signal,
      (controls: object, info: { reasoning?: { efforts: {id: string}[] } }) =>
        info.reasoning?.efforts.some(e => e.id === 'off') ? { ...controls, reasoningEffort: 'off' } : controls)
    signal.throwIfAborted()
    const currentDomain = memory.rootDomain(root, true)
    const currentRoute = root.model?.current()
    if (currentDomain.id !== job.domain || currentDomain.cwd !== domain.cwd || memory.storeId(job.session) !== job.store ||
      currentRoute?.provider !== job.route.provider || currentRoute.model !== job.route.model ||
      memory.store.enabledGeneration() !== job.generation || owners.some(owner => memory.store.epoch(owner.id) !== epochs.get(owner.id))) return
    if (topics.some(topic => !memory.current(topic.scope === 'global' ? memory.personal : currentDomain, topic.id, topic.rev))) return
    // Preparation and retrieval can suspend while another foreground attempt exhausts a
    // clause or the native form changes. Only send text and options that remain eligible.
    if (input.some(e => e.submittedOptions || e.assistantContext) || memory.store.turnReviews.hasExhaustedForeground()) {
      const current = new Map<string, Excerpt[]>()
      let chars = 0, count = 0
      input = input.flatMap(entry => {
        let remaining = current.get(entry.turn)
        if (!remaining) {
          remaining = eligible(memory, root, domain, entry.turn, job.turns.get(entry.turn)!, job.generation)
          current.set(entry.turn, remaining)
        }
        const matching = remaining.filter(e => e.question === entry.question && isDeepStrictEqual(e.assistantContext, entry.assistantContext))
        if (matching.some(e => e.text.includes(entry.text) && isDeepStrictEqual(e.submittedOptions, entry.submittedOptions))) return [entry]
        // A newly stopped sentence can divide a previously selected passage. Other complete
        // sentences still qualify, but the old passage's ranking cannot authorize replacing a target.
        return matching.filter(e => entry.text.includes(e.text) && isDeepStrictEqual(e.submittedOptions, entry.submittedOptions))
      }).filter(entry => {
        const length = questionChars(entry) + entry.text.length
        if (chars + length > maxInputChars || count >= maxExcerpts) return false
        chars += length
        count++
        return true
      })
      if (!input.length) return
    }
    // The reviewer selects by array index. Native event coordinates stay local.
    const projected = input.map(({submittedOptions, assistantContext, ...entry}) => ({
      ...entry, ...(assistantContext && {assistantContext:assistantContext.text}), actionFormat: requiresVerbatimAction(entry.text) ? 'verbatim' : 'whole_or_verbatim',
      ...(submittedOptions && {submittedOptions: submittedOptions.map(({question,label}) => ({question,label}))}),
    }))
    const system = turnReviewPrompt(memory.promptLanguage(root), input.some(e => e.submittedOptions?.length), topics.length > 0, input.some(e => e.assistantContext))
    const { rows, modelCandidates, filtered } = parseCandidates(await reviewText(prepared ?? llm, sdk, {
      ...job.route, maxTokens: 1200, ...prepared?.config, system, signal,
      messages: [sdk.createUserMessage({ content: [{ type: 'text', text: JSON.stringify({ existingTopics: topics, excerpts: projected }) }],
        source: { kind: 'project-memory-review' } })],
    }), input, offered)
    let saved = 0, duplicates = 0
    const writeFailures = new Map<string, number>()
    const stillCurrent = () => {
      if (memory.store.enabledGeneration() !== job.generation) return false
      const activeDomain = memory.rootDomain(root, true)
      const activeRoute = root.model?.current()
      return activeDomain.id === job.domain && activeDomain.cwd === domain.cwd && memory.storeId(job.session) === job.store &&
        activeRoute?.provider === job.route.provider && activeRoute.model === job.route.model
    }
    for (const [turn, seqs] of job.turns) {
      signal.throwIfAborted()
      if (!stillCurrent()) return
      const candidates = rows.filter(row => row.turn === turn)
      if (!candidates.length) continue
      // A foreground write may have handled an excerpt while the model was running.
      const allowed = ({item, submittedOptions, assistantContext}: Candidate, remaining: Excerpt[]) => {
        if (!remaining.some(e => isDeepStrictEqual(e.assistantContext, assistantContext) && e.text.includes(item.user_quote) && (item.kind === 'fact' ||
            isDeepStrictEqual(e.submittedOptions, submittedOptions)))) return false
        const owner = item.scope === 'global' ? memory.personal : domain
        if (memory.store.epoch(owner.id) !== epochs.get(owner.id)) return false
        const ref = item.replaces
        if (!ref) return true
        return !!memory.current(owner, ref.id, ref.rev)
      }
      let remaining = eligible(memory, root, domain, turn, seqs, job.generation)
      const items = candidates.filter(row => allowed(row, remaining))
      // Evaluate competing statements about the same topic together, in their original turn.
      if (items.length) {
        await prepareProjectGuidance(memory, root, items.map(row => row.item), sdk, turn, signal, job.generation, () => {
          if (!memory.store.turnReviews.hasExhaustedForeground()) return
          const valid = eligible(memory, root, domain, turn, seqs, job.generation)
          if (items.some(item => !allowed(item, valid))) throw Error('source_unavailable')
        })
        signal.throwIfAborted()
        if (!stillCurrent()) return
        remaining = eligible(memory, root, domain, turn, seqs, job.generation)
        const authorized = items.filter(item => allowed(item, remaining))
        if (!authorized.length) continue
        const { results } = memory.proposeFromTurn(root, turn, { items: authorized.map(row => row.item) }, epochs,
          authorized.map(row => row.selection))
        saved += results.filter(row => row.status === 'saved').length
        duplicates += results.filter(row => row.status === 'duplicate').length
        for (const result of results) if (result.status === 'skipped') {
          const reason = knownWriteReason(result.reason) ? result.reason : 'unspecified'
          writeFailures.set(reason, (writeFailures.get(reason) ?? 0) + 1)
        }
      }
    }
    const skipped = rows.length - saved - duplicates
    const noLongerEligible = skipped - [...writeFailures.values()].reduce((a, b) => a + b, 0)
    if (noLongerEligible) writeFailures.set('no_longer_eligible', noLongerEligible)
    report(job, { status: 'completed', modelCandidates, filtered, proposed: rows.length, saved, duplicates, skipped,
      writeFailures: Object.fromEntries(writeFailures) })
  }

  function dispatch() {
    if (closed || active) return
    const job = [...pending.values()].find((entry) => entry.ready)
    if (!job) return
    pending.delete(job.session)
    const controller = new AbortController()
    active = { session: job.session, controller }
    const timeout = setTimeout(() => { report(job, { status: 'timeout' }); controller.abort() }, 30_000)
    timeout.unref()
    // Release the queue even when an adapter ignores abort and never finishes. review() also
    // checks the signal before committing any late results.
    let onAbort!: () => void
    const aborted = new Promise<void>(resolve => {
      onAbort = resolve
      controller.signal.addEventListener('abort', onAbort, { once: true })
    })
    void Promise.race([aborted, review(job, controller.signal)]).catch(error => {
      if (!controller.signal.aborted && !closed) {
        const reason = error instanceof SyntaxError ? 'invalid_json' :
          error instanceof Error && ['invalid_model_result', 'incomplete_model_result'].includes(error.message)
            ? error.message : 'review_failed'
        report(job, { status: 'incomplete', reason })
        host.logger.warn('记忆轮末补查未完成，本批次已跳过。')
      }
    }).finally(() => {
      clearTimeout(timeout)
      controller.signal.removeEventListener('abort', onAbort)
      active = undefined
      dispatch()
    })
  }

  host.on('session/event', (session: Session, event: HostEvent) => {
    if (closed || session.header.origin === 'subagent' || event.seq < session.inheritedEventCount) return
    if (event.type === 'turn/start') {
      captured.set(session, { seqs: new Set(), refused: false })
      return
    }
    const capture = captured.get(session)
    const form = event.type === 'tool/result' ? questionForm(session, event) : undefined
    const inputs = event.type === 'user/message' && event.data.source?.kind === 'user'
      ? [{ text: messageText(event.data) }]
      : form?.custom ?? []
    if (inputs.length || form?.refusedBy !== undefined) {
      if (form?.refusedBy !== undefined || inputs.some(({ text }) => refusesAutomaticMemory(text))) {
        if (capture) capture.refused = true
        clearTimeout(pending.get(session)?.timer)
        pending.delete(session)
        if (active?.session === session) active.controller.abort()
      } else if (capture && memory.store.memoryEnabled() && inputs.some(({ text }) => !skipsUserMemory(text))) {
        try {
          const author = host.agents.get(session.id)
          if (author && author.session === session) {
            memory.rootDomain(author, true)
            capture.seqs.add(event.seq)
          }
        } catch {
          // Only messages received while the session was writable may be reviewed later.
        }
      }
      return
    }
    if (event.type !== 'turn/end') return
    captured.delete(session)
    // On output exhaustion the foreground model may never have emitted its first
    // proposal. The ordinary one-batch ledger and handled ranges also cover recovery.
    const end = event.data.reason?.kind
    if (!capture?.seqs.size || capture.refused || (end !== 'completed' && end !== 'max-tokens') ||
        !Number.isSafeInteger(event.data.turn)) return
    const root = host.agents.get(session.id)
    const route = root?.model?.current()
    const generation = memory.store.enabledGeneration()
    if (generation === undefined || !root || root.session !== session || !route?.provider || !route.model || !host.get('llm')?.stream) return
    try {
      const domain = memory.rootDomain(root, true).id
      let job = pending.get(session)
      if (job && (job.generation !== generation || job.domain !== domain || job.route.provider !== route.provider || job.route.model !== route.model)) {
        clearTimeout(job.timer)
        pending.delete(session)
        job = undefined
      }
      if (!job) {
        if (pending.size >= 64) return
        job = { session, domain, route, store: memory.storeId(session), generation, turns: new Map(), ready: false }
        pending.set(session, job)
        const queued = job
        job.timer = setTimeout(() => { queued.ready = true; dispatch() }, delayMs)
        job.timer.unref()
      }
      if (job.turns.size < 8) job.turns.set(String(event.data.turn), capture.seqs)
    } catch {
      // Read-only/inaccessible sessions never enter the queue.
    }
  })
  function cancelPending() {
    for (const job of pending.values()) clearTimeout(job.timer)
    pending.clear()
    active?.controller.abort()
  }
  memory.store.onMemoryDisabled = cancelPending
  return () => {
    closed = true
    memory.store.onMemoryDisabled = undefined
    cancelPending()
  }
}
