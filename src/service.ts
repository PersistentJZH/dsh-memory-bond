import { reviewedContext } from './retention.ts'
import { type PromptLanguage, prompts } from './prompt-copy.ts'
import { indexLimits, taskMatcher, taskTerms } from './index-policy.ts'
import { Retrieval, newSearchTrace, recordConditionCandidates, structuredConditionCandidates, type RankedRow, type SearchMode, type SearchOptions, type SearchTrace } from './retrieval.ts'
import { isKnowledge, knowledgeValid, knowledgeDetails, reviseKnowledge, type AnchorCache } from './knowledge.ts'
import { isPersonalSlot, isSemanticSlot, normalizeLabel, semanticSlot, validLabel, type MemorySlot } from './personal.ts'
import { candidateRows, parseCandidate, planSemantic, semanticDraft, targetMismatch, sameSemanticContent, separateContexts, skipsCandidate, type SemanticCandidate } from './semantic.ts'
import { isDeepStrictEqual } from 'node:util'
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { refusesAutomaticMemory, skipsAutomaticMemory, skipsUserMemory, submittedHandoffCards } from './automatic.ts'
import { resolveDomainCached, type AccessDomain } from './domain.ts'
import {
  MemoryStore,
  canLimitToProject,
  canMarkOneTime,
  inputClaimKey,
  StoreError,
  type DraftItem,
  type Proposal,
  type Ref,
  type Rule,
  type Source,
} from './store.ts'
import {
  type ProposalFields,
  type UserSource,
  buildIndex,
  manualItem,
  needsHumanReview,
  prepareItems,
  relatedRules,
  reviewItem,
  sameRule,
  validateRule,
} from './policy.ts'
import { bindSource, boundSourceDomain, boundTurnSources, loadedGuidance, sources, sourceStore } from './sources.ts'
import { questionForm, selectedAction, type SelectionEvidence } from './question-answers.ts'
import { proposalReceipts } from './proposal-receipts.ts'
import { answerCitations, answerWindow, citationOutcome, sourceLookups } from './answer-sources.ts'
import { ToolExperienceEvidence } from './tool-experience.ts'
import {
  messageText,
  type Agent,
  type Host,
  type HostEvent,
  type Message,
  type PluginConfig,
  type Session,
  type RecordEvent,
} from './host.ts'
import { currentImport, scanImport, type FileSelection } from './file-import.ts'
import { notifyUI } from './ui.ts'
import { actionInDomain } from './command-scope.ts'
import { previousScopeAgreement } from './scope-narrowing.ts'
import { currentGuidance, guidanceComparisonPrompt, reviewRepositoryGuidance } from './guidance.ts'
import { compareWithModel, type ReviewSdk } from './model-review.ts'

export const indexName = 'project-memory:index'
// Set by a complete scoped projection only when its rows depend exclusively on SQLite and
// the re-authorized session directory. Ambiguous commands require live filesystem checks.
export interface ProjectionCheck { reusable: boolean }
function isDatabaseOnly(domain: AccessDomain, rule: Rule) {
  return rule.usage === 'on_demand' && !isKnowledge(rule) && !rule.paths.length &&
    !rule.hard && !rule.guidance && !rule.localException && actionInDomain(domain, rule.action, () => undefined)
}
export const ruleFields = (r: ProposalFields) => ({
  action: r.action,
  when: r.when,
  exceptions: r.exceptions,
  paths: r.paths,
  user_quote: r.user_quote,
  conflicts_with_repo_guidance: r.conflicts_with_repo_guidance,
})
export const publicRule = (r: Rule) => ({
  id: r.id,
  rev: r.rev,
  action: r.action,
  ...(!isKnowledge(r) && r.statement && { statement: r.statement }),
  when: r.when,
  exceptions: r.exceptions,
  paths: r.paths,
  kind: r.kind ?? 'preference',
  pinned: r.pinned,
  usage: r.usage ?? 'on_demand',
  usageOverride: r.usageOverride === true,
  sensitive: r.sensitive === true,
  subject: r.subject,
  channel: r.channel,
  ...knowledgeDetails(r),
  ...(isSemanticSlot(r.slot) ? { topic: r.semanticTopic, keywords: r.keywords } : {}),
  scope: r.domainId === 'profile:personal' ? 'profile' : 'project',
  localException: r.localException,
})
function managerRule(rule: Rule, indexed: boolean, delivered: boolean) {
  const canChangeUsage = !rule.sensitive && rule.kind !== 'fact' && !isKnowledge(rule)
  return { ...publicRule(rule), canChangeUsage, canLimitToProject: canLimitToProject(rule), indexed, delivered }
}
const exactMemoryId = /^(mem-[\da-f-]+)(?:@(\d+))?$/u

function semanticMetadata(row: DraftItem, action = row.action) {
  if (!isSemanticSlot(row.slot)) return { usage: row.usage ?? 'on_demand', usageOverride: row.usageOverride }
  return {
    subject: row.subject, usage: row.usage, usageOverride: row.usageOverride,
    slot: row.slot, kind: row.kind, semanticTopic: row.semanticTopic, sensitive: row.sensitive,
    keywords: row.keywords?.filter(word => !row.action.includes(word) || action.includes(word)),
  }
}

interface ReviewEntry extends Ref {
  kind: string
  reason: string
  scope: 'profile' | 'project'
  action?: string
  previous?: string
}
const requireUI = createRequire(import.meta.url)
const uiMessages = {
  en: requireUI('../locale/en.json').ui,
  zh: requireUI('../locale/zh.json').ui,
} as Record<'en' | 'zh', Record<string, string>>
export const knownWriteReason = (code: string) => Object.hasOwn(uiMessages.en, 'turnReceipts.reason.' + code)
function containsWords(query: string, fields: (string | undefined)[]) {
  const text = fields.join(' ').normalize('NFKC').toLocaleLowerCase()
  const words = query.normalize('NFKC').trim().toLocaleLowerCase().split(/\s+/u)
  return words.every((word) => text.includes(word))
}
export function latestTurn(session: Session): string {
  const turn = session.snapshotEvents().findLast((e) => e.type === 'turn/start')?.data.turn
  return turn === undefined ? '' : String(turn)
}
export function matches(rule: Rule, query: string) {
  const haystack = [
    rule.id,
    rule.action,
    rule.statement,
    rule.when,
    rule.exceptions,
    rule.slot,
    ...(Array.isArray(rule.keywords) ? rule.keywords : []),
    rule.semanticTopic, rule.subject,
    ...rule.paths,
  ]
    .join(' ')
    .toLocaleLowerCase()
  return query
    .trim()
    .toLocaleLowerCase()
    .split(/\s+/)
    .every((word) => haystack.includes(word))
}
interface ReviewSelection {
  index: number
  changes?: Partial<ReturnType<typeof ruleFields>>
  exception?: { environment: string; scope: string; commands?: { present: string[]; absent: string[] } }
  replace?: Ref
  coexist?: boolean
  guidanceReviewed?: boolean
  branch?: string | null
}
interface ReviewInput extends Pick<Proposal, 'id' | 'revision' | 'digest'> {
  selections: ReviewSelection[]
}

type ProposalOutcome =
  | { status: 'saved' | 'duplicate'; id: string; rev: number }
  | { status: 'skipped'; reason: string }

interface SourcedCandidate {
  index: number
  row: SemanticCandidate
  prepared: DraftItem
  source: Source
  family: MemorySlot
  inputSlot: MemorySlot
  observed?: Ref
}

export class ProjectMemory {
  readonly bashEvidence = new ToolExperienceEvidence()

  experienceSource(agent: Agent, generation: number, callId?: string) {
    if (!this.bashEvidence.hasObservations(agent) || this.assistantGeneration() !== generation) return
    const domain = this.rootDomain(agent, true)
    if (domain.id === this.personal.id) return
    const source = this.bashEvidence.source(agent, domain, generation, this.storeId(agent.session), callId)
    if (!source) return
    const {blocks, userGenerations} = boundTurnSources(agent.session, domain, source.storeId, source.turnId)
    if (!userGenerations.has(generation) ||
        blocks.some(b => b.refused || refusesAutomaticMemory(b.text))) return
    return { domain, source }
  }

  proposeExperience(agent: Agent, args: Record<string, unknown>, generation: number) {
    if (Object.keys(args).some(k => !['callId', 'topic', 'action'].includes(k)) ||
        typeof args.callId !== 'string' || !args.callId || !validLabel(args.topic) ||
        typeof args.action !== 'string' || !args.action.trim() || args.action.length > 512 || /[\p{Cc}\p{Cf}]/u.test(args.action) ||
        skipsAutomaticMemory(args.topic + '\n' + args.action)) throw new StoreError('invalid_input')
    const evidence = this.experienceSource(agent, generation, args.callId)
    if (!evidence) throw new StoreError('invalid_source')
    const { domain, source } = evidence
    const topic = args.topic.trim()
    const draft = manualItem(domain, { action: args.action, when: '', exceptions: '', paths: [], user_quote: '',
      conflicts_with_repo_guidance: false }, loadedGuidance(agent.session, domain, this.ctx))
    const item: DraftItem = { ...draft, kind: 'fact', usage: 'on_demand', slot: semanticSlot('project', topic), semanticTopic: topic }
    const proposal = this.pending(agent, domain, source, [item])
    return { status: proposal.state, proposalId: proposal.id }
  }
  private readonly sessionLanguages = new WeakMap<Session, PromptLanguage>()
  private readonly defaultLanguage: PromptLanguage = Intl.DateTimeFormat().resolvedOptions().locale.startsWith('zh') ? 'zh' : 'en'
  promptLanguage(agent?: Agent): PromptLanguage {
    const configured = this.config.promptLanguage
    if (configured === 'en' || configured === 'zh') return configured
    return (agent && this.sessionLanguages.get(agent.session)) ?? this.defaultLanguage
  }

  // DSH assembles the first request before appending the user message. Cache only bounded terms.
  private readonly claimedTasks = new WeakMap<Agent, { turn: number; terms: string[]; matcher?: ReturnType<typeof taskMatcher>; domain: string; cwd: string; generation: number }>()
  captureTask(agent: Agent, message: Message, turn: number) {
    if (message.source?.kind !== 'user') return
    const text = messageText(message).slice(0, 2048)
    if (/\p{Script=Han}/u.test(text)) this.sessionLanguages.set(agent.session, 'zh')
    else if (/[a-z]{2}/iu.test(text)) this.sessionLanguages.set(agent.session, 'en')
    const generation = this.assistantGeneration()
    const domain = generation === undefined ? undefined : this.domain(agent)
    if (domain && generation !== undefined) {
      const terms = taskTerms(text)
      this.claimedTasks.set(agent, { turn, terms, matcher: taskMatcher(text, terms), domain: domain.id, cwd: domain.cwd, generation })
    }
  }

  readonly personal: AccessDomain
  readonly store: MemoryStore
  readonly retrieval: Retrieval
  readonly ctx: Host
  readonly profile: string
  readonly config: PluginConfig
  readonly append: RecordEvent
  private readonly reviewSdk?: ReviewSdk
  constructor(ctx: Host, profile: string, config: PluginConfig, append: RecordEvent, reviewSdk?: ReviewSdk) {
    this.reviewSdk = reviewSdk
    this.append = append
    this.store = new MemoryStore(profile, config.historyDays)
    this.retrieval = new Retrieval(this.store)
    const dir = realpathSync(profile)
    this.personal = { id: 'profile:personal', root: dir, cwd: dir, profileDir: dir, git: false, machine: '' }
    this.ctx = ctx
    this.profile = profile
    this.config = config
  }
  private allows(session: Session) {
    const access = this.ctx.get('remoteAccess')
    return (
      access?.allows({ kind: 'global' }) !== false &&
      access?.allows({ kind: 'session', id: session.id }) !== false
    )
  }
  // A settings read failure must not abort a host step or expose stored memory.
  assistantGeneration() {
    try {
      return this.store.enabledGeneration()
    } catch (error) {
      this.ctx.logger.warn('无法读取记忆开关，本步暂停使用记忆：' + String(error))
      return undefined
    }
  }
  domain(agent?: Agent) {
    if (!agent || !this.allows(agent.session)) return
    return this.domainOf(agent.session) ?? (this.isOwner(agent) ? this.personal : undefined)
  }
  private isOwner(agent: Agent) {
    return agent.session.header.origin !== 'subagent' && this.ctx.agents.get(agent.id) === agent
  }
  scopes(agent: Agent, d: AccessDomain) {
    return d.id !== this.personal.id && this.isOwner(agent) ? [d, this.personal] : [d]
  }
  owner(agent: Agent, d: AccessDomain, id: string) {
    return this.scopes(agent, d).find((s) => this.store.read(s.id, id) || this.store.history(s.id, id).length)
  }
  visible(agent: Agent, d: AccessDomain) {
    return this.scopes(agent, d).flatMap((s) => this.eligible(s))
  }
  domainOf(session: Session) {
    return resolveDomainCached(this.profile, this.ctx.workingDirectory.get(session), this.config.nonGitRoots)
  }
  rootDomain(agent: Agent, write = false) {
    if (!agent || this.ctx.agents.get(agent.id) !== agent || agent.session.header.origin === 'subagent')
      throw new StoreError('unavailable')
    if (write && this.ctx.get('sandboxPolicy')?.resolve({ session: agent.session }).mode === 'read-only')
      throw new StoreError('read_only')
    const domain = this.domain(agent)
    if (!domain) throw new StoreError('unavailable')
    return domain
  }
  storeId(session: Session) {
    return sourceStore(this.ctx, this.profile, session.header.createdAt)
  }
  capture(session: Session, event: HostEvent) {
    if (session.header.origin === 'subagent' || event.seq < session.inheritedEventCount) return
    const chat = event.type === 'user/message' && event.data.source?.kind === 'user'
    if (!chat) {
      const form = event.type === 'tool/result' && questionForm(session, event)
      if (!form || (!form.custom.length && !form.selected.length && form.refusedBy === undefined)) return
    }
    const owner = this.ctx.agents.get(session.id)
    if (owner?.session !== session || this.ctx.get('sandboxPolicy')?.resolve({ session }).mode === 'read-only') return
    let cwd: string | undefined = this.ctx.workingDirectory.get(session)
    if (session.currentBatchPublication) {
      // During batch publication the host projection already reflects the last
      // member. A later cwd change must never authorize an earlier message.
      const all = session.snapshotEvents()
      const changes = all.slice(session.inheritedEventCount)
      if (changes.some((e) => e.seq > event.seq && e.type === 'working-directory/change'))
        cwd =
          changes.findLast((e) => e.seq <= event.seq && e.type === 'working-directory/change')?.data.cwd ??
          // An ordinary fork's header.cwd is the ancestor's ORIGINAL directory, which can be
          // stale by a change the ancestor made before the fork boundary. Replay the inherited
          // prefix for the directory actually in effect there before falling back further.
          all.slice(0, session.inheritedEventCount).findLast((e) => e.type === 'working-directory/change')?.data
            .cwd ??
          session.header.cwd ??
          this.ctx.workingDirectory.defaultDirectory
    }
    if (!this.allows(session)) return
    const d = (cwd && resolveDomainCached(this.profile, cwd, this.config.nonGitRoots)) || this.personal
    const storeId = this.storeId(session)
    bindSource(
      session,
      event.seq,
      d,
      storeId,
      this.store.enabledGeneration(),
      this.append,
      () => this.ctx.logger.warn('项目记忆无法保存当前消息的来源或记忆。'),
    )
  }
  sources(agent: Agent, turnId: number) {
    const d = this.rootDomain(agent)
    const generation = this.store.enabledGeneration()
    if (generation === undefined) return []
    return sources(agent.session, d, this.storeId(agent.session), String(turnId)).filter(block => block.memoryGeneration === generation).map(({ text }) => ({
      text,
    }))
  }
  validity(d: AccessDomain, rule: Rule, anchors?: AnchorCache): { ok: boolean; reason?: string } {
    if (isKnowledge(rule)) return knowledgeValid(d, rule, anchors)
    return validateRule(d, rule)
  }
  eligible(d: AccessDomain) {
    return this.store.list(d.id).filter((rule) => this.validity(d, rule).ok)
  }
  current(d: AccessDomain, id: string, rev?: number) {
    const row = this.store.read(d.id, id, rev)
    return row && this.validity(d, row).ok ? row : undefined
  }
  turnReceipts(agent: Agent, answerSeq: number) {
    const domain = this.rootDomain(agent)
    const scopes = this.scopes(agent, domain)
    const session = agent.session
    const { events, turn, step, start } = answerWindow(session, answerSeq)
    const labels = new Map<string, string | undefined>()
    const store = this.storeId(session)
    const writes = proposalReceipts(events.slice(start + 1, answerSeq), turn, domain.id, store,
      cwd => (resolveDomainCached(this.profile, cwd, this.config.nonGitRoots) ?? this.personal).id === domain.id,
      knownWriteReason)
    // Preparing a composer draft is not delivery. Match the block in this answer's actual user input.
    let handoff
    for (let i = start + 1; i < answerSeq; i++) {
      const e = events[i]
      for (const card of submittedHandoffCards(e)) {
        const used = this.store.handoffs.received(domain.id, session.id, store, e.seq, card)
        if (!used || this.ctx.get('remoteAccess')?.allows({kind:'session', id:used.source}) === false) continue
        const agreements = used.agreements.map(ref => {
          const rule = this.current(domain, ref.id, ref.rev)
          return { ...ref, topic: rule && !rule.sensitive ? rule.semanticTopic : undefined }
        })
        handoff = { id: used.id, goal: used.goal, agreements }
      }
    }
    return { ...(handoff && { handoff }), ...(writes && { writes }), requests: this.store.turnReceipts(scopes.map(scope => scope.id), session.id,
      store, String(turn), step, (domainId, ref) => {
        const key = JSON.stringify([domainId, ref.id, ref.rev])
        if (!labels.has(key)) {
          const scope = scopes.find(scope => scope.id === domainId)
          const rule = scope && this.current(scope, ref.id, ref.rev)
          labels.set(key, rule && !rule.sensitive ? rule.semanticTopic : undefined)
        }
        return labels.get(key)
      }) }
  }
  async answerSources(agent: Agent, answerSeq: number) {
    const domain = this.rootDomain(agent)
    const generation = this.assistantGeneration()
    if (generation === undefined) return { sources: [] }
    const session = agent.session
    const store = this.storeId(session)
    const evidence = () => {
      const live = this.rootDomain(agent)
      if (live.id !== domain.id || live.cwd !== domain.cwd || generation !== this.assistantGeneration() ||
          this.storeId(session) !== store) return []
      const { events, answer, start, turn, step } = answerWindow(session, answerSeq)
      const text = messageText(answer.data.message)
      const lookups = sourceLookups(events, start, answerSeq, turn)
      if (!lookups.length) return []
      const markup = answerCitations(text)
      const latest = lookups.filter(item => item.lastExchange)
      const selected = new Set<string>()
      return lookups.flatMap(ref => {
        const target = ref.citationTarget
        const outcome = citationOutcome(target, markup)
        if (outcome === false) return []
        const fallback = !!target && outcome !== target
        const key = ref.scope + '/' + ref.id + '@' + ref.rev + '/' + (fallback ? 'fallback' : String(target))
        if (selected.has(key)) return []
        const owner = this.scopes(agent, live).find(d => (d.id === this.personal.id ? 'profile' : 'project') === ref.scope)
        const row = owner && this.current(owner, ref.id, ref.rev)
        if (!owner || !row) return []
        const proof = this.store.answerSourceProof(owner.id, session.id, store, turn, step, answerSeq, ref, ref.call, outcome)
        if (!proof || (proof === 'legacy' && (!ref.lastExchange || latest.length !== 1 || !ref.quote.trim() ||
            row.user_quote !== ref.quote || !text.includes(ref.quote)))) return []
        selected.add(key)
        return [{owner, row, call:ref.call, target, fallback}]
      })
    }
    const checked = await Promise.all(evidence().map(async item =>
      ({...item, origin:item.target !== null && await this.verifyQuote(item.owner, item.row, true)})))
    if (!checked.length) return { sources: [] }
    const current = evidence()
    const sources = current.flatMap(({owner, row, call, target, fallback}) => {
      const original = checked.find(item => item.call === call && item.owner.id === owner.id &&
        item.target === target && item.row.id === row.id && item.row.rev === row.rev)
      if (!original) return []
      const verified = original.origin && this.mayReadSourceSession(row) && this.sameQuoteSource(row, original.row)
      if (target !== undefined && !verified && (!row.user_quote.trim() ||
          (row.quoteType !== 'user_quote' && row.quoteType !== 'confirmed_wording'))) return []
      const result = this.sourceEvidence(owner, row, Boolean(verified))
      return [{id:row.id, rev:row.rev, scope:result.scope, evidence:result.evidence, quote:result.quote,
        ...(target && verified && (fallback ? {citationFallback:true} : {citationTarget:target})),
        ...(verified && result.source && {source:{ ...result.source, ...original.origin }})}]
    })
    const key = (row: typeof sources[number]) => row.scope + '/' + row.id + '@' + row.rev
    const navigable = new Set(sources.filter(row => row.source).map(key))
    const excerpts = new Set<string>()
    return { sources:sources.filter(row => {
      if (row.source) return true
      const id = key(row)
      if (navigable.has(id) || excerpts.has(id)) return false
      excerpts.add(id)
      return true
    }) }
  }
  listConsolidation(agent: Agent) {
    const project = this.rootDomain(agent)
    if (project.id === this.personal.id) return []
    return this.store.consolidation.suggestions(project.id).flatMap(pair => {
      const left = this.current(project, pair.left.id, pair.left.rev)
      const right = this.current(project, pair.right.id, pair.right.rev)
      return left && right ? [{ left: publicRule(left), right: publicRule(right) }] : []
    })
  }
  decideConsolidation(agent: Agent, left: Ref, right: Ref, keep: Ref | null) {
    const project = this.rootDomain(agent, true)
    if (project.id === this.personal.id ||
      !this.current(project, left.id, left.rev) || !this.current(project, right.id, right.rev))
      throw new StoreError('conflict')
    this.store.consolidation.decide(project.id, left, right, keep, agent.id)
    notifyUI(this.ctx, agent.id)
  }
  async search(agent: Agent, query: string, mode?: SearchMode, options: SearchOptions = {}, trace: SearchTrace = newSearchTrace(),
    review?: { accept(rule: Rule): boolean; limit: number }) {
    delete trace.conditionCandidates
    if (typeof query !== 'string' || query.length > 2048 ||
      (mode !== undefined && !['hybrid', 'keyword', 'semantic'].includes(mode)) ||
      (options.scope !== undefined && !['project', 'profile'].includes(options.scope)) ||
      (options.subject !== undefined && !validLabel(options.subject)) ||
      (options.topic !== undefined && !validLabel(options.topic)) ||
      (options.alternateQuery !== undefined && (typeof options.alternateQuery !== 'string' || options.alternateQuery.length > 2048)))
      throw new StoreError('invalid_input')
    const d = this.domain(agent)
    if (!d) return []
    const scopes = this.scopes(agent, d).filter(s => !options.scope ||
      (s.id === this.personal.id ? 'profile' : 'project') === options.scope)
    type Candidate = { domain: string; id: string; rev?: number }
    const collect = (visibleScopes: AccessDomain[], candidates: readonly Candidate[] | undefined, projection: 'ranking' | 'review' | 'source' = 'ranking') => {
      const anchors: AnchorCache = new Map()
      return visibleScopes.flatMap(scope => {
        const refs = candidates?.filter(ref => ref.domain === scope.id)
        const start = performance.now()
        const rows = projection === 'source' ? this.store.readMany(scope.id, refs!) :
          this.store.searchHeads(scope.id, refs, projection === 'review')
        trace.sqliteMs += performance.now() - start
        return rows.filter(rule => this.validity(scope, rule, anchors).ok).map(rule => ({ rule, domain: scope.id }))
      })
    }
    const q = normalizeLabel(query)
    const exact = exactMemoryId.exec(q)
    const domains = scopes.map(scope => scope.id)
    const topicRefs = (visible: AccessDomain[]) =>
      visible.flatMap(scope => this.store.topicRefs(scope.id, options.topic!, options.subject))
    const identities = !exact && !mode && options.topic ? collect(scopes, topicRefs(scopes)) : []
    const structured = identities.length > 1 || (identities.length === 1 && !!options.subject)
    const lexicalOnly = mode !== 'semantic' && !this.retrieval.vectors.languages.length
    const keywordStart = performance.now()
    const keywordHits = !exact && !structured && (mode === 'keyword' || lexicalOnly || review) && (q || options.topic)
      ? this.retrieval.keywordHits(domains, query, options)
      : undefined
    if (keywordHits) trace.sqliteMs += performance.now() - keywordStart
    const candidates = exact
      ? domains.map(domain => ({ domain, id: exact[1], rev: exact[2] ? Number(exact[2]) : undefined }))
      : review && keywordHits ? this.retrieval.reviewRefs(domains, query, options, keywordHits) : keywordHits
    let initial = structured ? identities : collect(scopes, candidates, review ? 'review' : 'ranking')
    // With no embedding models, only FTS matches can score. A negative lookup must
    // still distinguish an empty eligible scope from a scope with unrelated records.
    const subject = normalizeLabel(options.subject ?? '')
    const checkScope = !review && !exact && !structured && mode !== 'keyword' && lexicalOnly && keywordHits &&
      !initial.some(({rule}) => !subject || !rule.subject || normalizeLabel(rule.subject) === subject)
    if (checkScope) initial = collect(scopes, undefined)
    if (scopes.length && (candidates === undefined || checkScope) && !initial.length) {
      trace.match = 'empty_scope'
      return []
    }
    // Preserve the ambiguity decision across all identities before narrowing foreground
    // review candidates. A keyword alias can belong to a different subject or protected fact.
    const inputs = review && !structured ? initial.filter(({rule}) => review.accept(rule)) : initial
    let ranking: RankedRow[] = []
    const ranked = await this.retrieval.search(inputs, query, mode, options, trace, keywordHits, rows => {
      if (!review) ranking = rows
    })
    const active = this.domain(agent)
    if (!active || this.ctx.agents.get(agent.id) !== agent || active.id !== d.id ||
        active.root !== d.root || active.cwd !== d.cwd) return []
    // Re-read returned revisions, permissions and their filesystem evidence after ranking.
    // A unique exact-topic hit also needs to notice a concurrent insertion.
    const visibleIds = new Set(this.scopes(agent, active).map(s => s.id))
    const visible = scopes.filter(scope => visibleIds.has(scope.id))
    if (trace.match === 'exact_topic') {
      const current = collect(visible, topicRefs(visible), 'source')
      const exact = current.map(row => row.rule)
      if (exact.length > 1) {
        trace.match = 'ambiguous'
        if (!review) trace.conditionCandidates = structuredConditionCandidates(current)
        return review ? exact.filter(review.accept).slice(0, review.limit) : exact
      }
      return exact.filter(row => row.id === ranked[0]?.id && row.rev === ranked[0]?.rev && (!review || review.accept(row)))
    }
    const result: Rule[] = []
    const checked: RankedRow[] = []
    const accepted = review ? ranked.filter(review.accept) : ranked
    const batchSize = review ? review.limit : Math.max(1, accepted.length)
    const revisionKey = (rule: Rule) => JSON.stringify([rule.domainId, rule.id, rule.rev])
    for (let i = 0; i < accepted.length; i += batchSize) {
      const batch = accepted.slice(i, i + batchSize)
      const refs = batch.map(rule => ({ domain: rule.domainId!, id: rule.id, rev: rule.rev }))
      const current = new Map(collect(visible, refs, 'source').map(({rule}) => [revisionKey(rule), rule]))
      for (const [index, hit] of batch.entries()) {
        const row = current.get(revisionKey(hit))
        if (!row) continue
        result.push(row)
        if (ranking.length) checked.push({ domain: row.domainId!, rule: row, score: ranking[i + index].score })
        if (review && result.length === review.limit) return result
      }
    }
    // A withdrawal or lost scope may have changed the leader or its nearest peers
    // during ranking. Compare only surviving revisions, using their original scores.
    if (checked.length) recordConditionCandidates(trace, checked)
    return ranked.degraded ? Object.assign(result, { degraded: true }) : result
  }
  async manage(
    agent: Agent,
    op: string,
    args: { id?: unknown; rev?: unknown; sourceRev?: unknown; query?: unknown; action?: unknown; when?: unknown; exceptions?: unknown; mode?: unknown; usage?: unknown; reason?: unknown; projectKey?: unknown; scope?: 'project' | 'profile'; locale?: 'en' | 'zh' },
    check?: ProjectionCheck,
    page?: {offset: number; limit: number},
    signal?: AbortSignal,
  ) {
    const write = ['revise', 'usage', 'forget', 'undo', 'pin', 'unpin', 'clear-quote', 'limit-to-project'].includes(op)
    const d = this.rootDomain(agent, write)
    if (op === 'list') {
      const view = this.view(agent, args.scope, check)
      const total = view.rules.length + view.needs_review.length
      const rules = page ? view.rules.slice(page.offset, page.offset + page.limit) : view.rules
      const invalid = page ? view.needs_review.slice(Math.max(0, page.offset - view.rules.length),
        Math.max(0, page.offset + page.limit - view.rules.length)) : view.needs_review
      const annotate = this.managerUsage(this.scopes(agent, d).filter(scope => !args.scope ||
        (scope.id === this.personal.id ? 'profile' : 'project') === args.scope), page ? [...rules, ...invalid] : undefined)
      return { ...view, rules: rules.map(annotate),
        ...(page && { total, choices: view.proposals.some(card => card.state === 'pending' && !card.source.fileImport) ? view.rules : [] }),
        needs_review: this.managerStatus(invalid, '', args.locale).needs_review.map(annotate) }
    }
    if (op === 'search') return this.searchManagedRules(agent, d, args.query as string, args.mode as SearchMode, args.scope, args.locale)
    const { owner, ref } = this.resolveManagedRef(agent, d, args)
    if (args.sourceRev !== undefined) {
      if (op !== 'source' || !Number.isSafeInteger(args.sourceRev) || Number(args.sourceRev) < 1)
        throw new StoreError('invalid_item')
      if (Number(args.sourceRev) >= ref.rev) return { status: 'not_found' }
    }
    if (op === 'source') return this.managerSource(agent, owner, ref, args.sourceRev as number | undefined)
    if (op === 'read') return this.readManagedRule(agent, owner, ref)
    if (!write) throw new StoreError('invalid_command')
    const old = this.store.read(owner.id, ref.id, ref.rev)
    if (op === 'limit-to-project' && !old && owner.id === this.personal.id && args.scope === 'profile' &&
      d.id !== this.personal.id && args.projectKey === d.id) {
      const replay = this.store.projectLimitReplay(d.id, ref)
      if (replay) {
        const moved = this.store.read(d.id, replay.id, replay.rev)
        if (moved) return { status: this.validity(d, moved).ok ? 'duplicate' : 'review_required', entries: [replay] }
      }
    }
    if (!old) throw new StoreError('conflict')
    switch (op) {
      case 'limit-to-project': {
        if (args.scope !== 'profile' || owner.id !== this.personal.id || d.id === this.personal.id ||
          args.projectKey !== d.id || !canLimitToProject(old)) throw new StoreError('invalid_scope')
        const result = await this.limitManagedToProject(agent, d, old, signal ?? new AbortController().signal)
        notifyUI(this.ctx, agent.id)
        return result
      }
      case 'revise':
        return this.reviseManagedRule(agent, owner, old, args.action, args.when, args.exceptions)
      case 'undo': {
        if (args.reason !== undefined && args.reason !== 'one_time') throw new StoreError('invalid_item')
        const result = this.undoAutomaticSave(agent, owner, old, args.reason === 'one_time')
        notifyUI(this.ctx, agent.id)
        return result
      }
      case 'usage': {
        if (args.usage !== 'proactive' && args.usage !== 'on_demand') throw new StoreError('invalid_item')
        if (isKnowledge(old)) throw new StoreError('invalid_command')
        const updated = this.store.setUsage(owner.id, agent.id, ref, args.usage)
        notifyUI(this.ctx, agent.id)
        return { status: 'saved', entries: [updated] }
      }
      case 'forget':
        this.store.revoke(owner.id, ref.id, ref.rev, agent.id)
        break
      case 'clear-quote':
        this.store.clearQuote(owner.id, ref.id, ref.rev, agent.id)
        break
      case 'pin':
      case 'unpin':
        if (op === 'pin' && old.usage !== 'proactive') throw new StoreError('on_demand')
        this.store.pin(owner.id, ref.id, ref.rev, op === 'pin', agent.id)
        break
    }
    notifyUI(this.ctx, agent.id)
    return { status: op === 'forget' ? 'revoked' : op, ...ref }
  }
  private resolveManagedRef(agent: Agent, domain: AccessDomain, args: { id?: unknown; rev?: unknown; scope?: 'profile' | 'project' }) {
    if (typeof args.id !== 'string' || !Number.isSafeInteger(args.rev) || Number(args.rev) < 1)
      throw new StoreError('expected_revision')
    const ref = { id: args.id, rev: Number(args.rev) }
    const owner = this.owner(agent, domain, ref.id)
    if (!owner || (args.scope && args.scope !== (owner.id === this.personal.id ? 'profile' : 'project')))
      throw new StoreError('not_found')
    return { owner, ref }
  }
  private async limitManagedToProject(agent: Agent, project: AccessDomain, old: Rule, signal: AbortSignal) {
    const generation = this.store.enabledGeneration()
    const route = agent.model?.current()
    const loaded = loadedGuidance(agent.session, project, this.ctx)
    const fields = ruleFields(old)
    const draft = manualItem(project, fields, loaded)
    const check = () => {
      signal.throwIfAborted()
      const current = this.rootDomain(agent, true)
      const activeRoute = agent.model?.current()
      if (current.id !== project.id || current.root !== project.root || current.cwd !== project.cwd ||
          this.store.enabledGeneration() !== generation || activeRoute?.model !== route?.model ||
          activeRoute?.provider !== route?.provider) throw new StoreError('unavailable')
      if (!isDeepStrictEqual(this.store.read(this.personal.id, old.id, old.rev), old)) throw new StoreError('conflict')
      if (draft.guidance.status !== 'unavailable' && !currentGuidance(project, old.paths, draft.guidance))
        throw new StoreError('stale_guidance')
    }
    if (draft.guidance.status === 'review_required' && generation !== undefined && this.reviewSdk && route && !old.sensitive &&
      !skipsAutomaticMemory([old.action, old.when, old.exceptions, old.user_quote, old.subject, old.semanticTopic,
        ...old.paths, ...(old.keywords ?? [])].join('\n'))) {
      await reviewRepositoryGuidance(project, [fields], loaded, async (payload, filesCurrent) => {
        const checkRequest = () => {
          check()
          if (!filesCurrent()) throw new StoreError('stale_guidance')
        }
        const reply = await compareWithModel(this, this.reviewSdk, route, 'project-memory-guidance',
          guidanceComparisonPrompt, payload, signal, 4096, checkRequest)
        checkRequest()
        return reply
      })
    }
    check()
    return this.store.limitToProject(project.id, old, this.recordEdit(agent, old), () => {
      check()
      const item = manualItem(project, fields, loadedGuidance(agent.session, project, this.ctx))
      const valid = validateRule(project, item)
      const needsReview = !valid.ok && (item.guidance.status === 'unavailable' ||
        ['repo_guidance_review_required', 'needs_clarification'].includes(valid.reason ?? ''))
      if (!valid.ok && !needsReview) throw new StoreError(valid.reason ?? 'needs_review')
      if (this.projectConflict(project.id, item)) throw new StoreError('scope_move_conflict')
      return { guidance: item.guidance, hard: item.hard, needsReview }
    })
  }
  private async searchManagedRules(
    agent: Agent, d: AccessDomain, query: string, mode?: SearchMode, filter?: SearchOptions['scope'], locale?: 'en' | 'zh',
  ) {
    const rules = await this.search(agent, query, mode, { scope: filter })
    const live = this.rootDomain(agent)
    if (d.id !== live.id || d.root !== live.root || d.cwd !== live.cwd) throw new StoreError('unavailable')
    const scopes = this.scopes(agent, live).filter(scope => !filter ||
      (scope.id === this.personal.id ? 'profile' : 'project') === filter)
    const exact = exactMemoryId.exec(normalizeLabel(query))
    const matches = new Map(rules.map(row => [row.id, row.rev]))
    const current = new Map<string, Rule>()
    const withheld: ReviewEntry[] = []
    const anchors: AnchorCache = new Map()
    for (const scope of scopes) {
      // The manager can also find an invalid head by its public ID or reason.
      const records = exact ? this.store.readMany(scope.id, [{
        id: exact[1], rev: exact[2] ? Number(exact[2]) : undefined,
      }]) : this.store.list(scope.id)
      for (const rule of records) {
        const status = this.validity(scope, rule, anchors)
        if (!status.ok) withheld.push(this.reviewEntry(scope, rule, status.reason))
        else if (matches.get(rule.id) === rule.rev) current.set(rule.id, rule)
      }
    }
    const indexed = [...current.values()].some(row => row.usage === 'proactive' && !isKnowledge(row))
      ? this.index(agent, live, true).included : []
    const delivered = current.size ? scopes.flatMap(scope => this.store.delivered(scope.id, agent.id)) : []
    const annotate = this.managerUsage(scopes)
    return { rules: rules.flatMap(hit => {
      const rule = current.get(hit.id)
      return rule ? [managerRule(rule, indexed.some(ref => ref.id === rule.id && ref.rev === rule.rev),
        delivered.some(ref => ref.id === rule.id && ref.rev === rule.rev))] : []
    }).map(annotate), needs_review: this.managerStatus(withheld, query, locale).needs_review.map(annotate) }
  }
  private managerUsage(scopes: AccessDomain[], page?: Ref[]) {
    const refs = page?.map(({ id, rev }) => ({ id, rev }))
    const usage = new Map(scopes.flatMap(scope => this.store.usageSignals(scope.id, refs).map(({ id, rev, ...counts }) =>
      [(scope.id === this.personal.id ? 'profile/' : 'project/') + id + '@' + rev, counts] as const)))
    return <T extends Ref & { scope: string }>(row: T) =>
      ({ ...row, usageSignals: usage.get(`${row.scope}/${row.id}@${row.rev}`) })
  }
  private async readManagedRule(agent: Agent, owner: AccessDomain, { id, rev }: Ref) {
    const result = await this.read(agent, id, rev)
    if (!('id' in result)) return result
    const scope = this.scopes(agent, this.rootDomain(agent)).find(d => d.id === owner.id)
    return scope && this.current(scope, id, rev) ? result : { status: 'not_found' }
  }
  private *sourceHistory(scope: AccessDomain, head: Ref): IterableIterator<Rule> {
    for (const version of this.store.previousVersions(scope.id, head.id, head.rev)) {
      if (version.quoteType === 'user_quote' && version.user_quote && this.validity(scope, version).ok)
        yield version
    }
  }
  private async managerSource(agent: Agent, owner: AccessDomain, head: Ref, sourceRev?: number) {
    const select = () => {
      const scope = this.scopes(agent, this.rootDomain(agent)).find(d => d.id === owner.id)
      if (!scope) return
      const current = this.current(scope, head.id, head.rev)
      if (!current) return
      if (sourceRev === undefined) return { scope, rule: current }
      for (const version of this.sourceHistory(scope, head)) {
        if (version.rev === sourceRev) return { scope, rule: version }
        if (version.rev < sourceRev) break
      }
    }
    const record = select()
    if (!record) return { status: 'not_found' }
    const verified = await this.verifyQuote(record.scope, record.rule)
    // The chat read can outlive a clear-quote, a revision, access loss or history expiry.
    const live = select()
    if (!live) return { status: 'not_found' }
    const result = this.sourceEvidence(live.scope, live.rule, verified && this.sameQuoteSource(record.rule, live.rule))
    if (sourceRev !== undefined) return result
    const rule = live.rule
    return { ...result, hasRetainedQuote: this.store.maintenance.hasRetainedQuote(live.scope.id, head.id),
      ...(rule.rev > 1 && rule.quoteType === 'receipt' && rule.source.origin === 'manual' &&
        (rule.channel === 'owner_card' || rule.channel === 'user_command') && { manualEdit: true }),
      sourceRevisions: Array.from(this.sourceHistory(live.scope, head), version => version.rev),
    }
  }
  private recordEdit(agent: Agent, { id, rev }: Ref): Source {
    const seq = this.append(agent.session, 'plugin:project-memory/edit', { id, rev })
    return {
      storeId: this.storeId(agent.session),
      sessionId: agent.id,
      turnId: latestTurn(agent.session) || '0',
      seq,
      origin: 'manual',
    }
  }
  private reviseManagedRule(agent: Agent, owner: AccessDomain, old: Rule, input: unknown,
    whenInput?: unknown, exceptionsInput?: unknown) {
    if (typeof input !== 'string' || !input.trim() || input.length > 4096)
      throw new StoreError('invalid_item')
    const action = input.trim()
    const ref = { id: old.id, rev: old.rev }
    if (isKnowledge(old)) {
      if (action === old.action) return { status: 'duplicate', entries: [ref] }
      const source = this.recordEdit(agent, ref)
      const receipt = this.store.commitManual(owner.id, agent.id, source, reviseKnowledge(owner, old, action), ref, 'owner_card')
      notifyUI(this.ctx, agent.id)
      return { status: 'saved', entries: receipt.entries }
    }
    const condition = (value: unknown, current: string) => {
      if (value === undefined) return current
      if (typeof value !== 'string' || value.length > 4096 || value.includes('\0')) throw new StoreError('invalid_item')
      return value.trim()
    }
    const when = condition(whenInput, old.when)
    const exceptions = condition(exceptionsInput, old.exceptions)
    // The command line was the editable body before reviewed statements existed.
    const previous = old.statement ?? old.action
    if (action === previous && when === old.when && exceptions === old.exceptions)
      return { status: 'duplicate', entries: [ref] }
    // Wording that the old condition used may not survive as a different saved
    // condition: the visible sentence and the recall trigger must agree.
    const contains = (text: string, value: string) => text.normalize('NFKC').toLowerCase()
      .includes(value.normalize('NFKC').toLowerCase())
    for (const [next, before] of [[when, old.when], [exceptions, old.exceptions]] as const)
      if (before.trim() && next !== before && contains(action, before) && !(next && contains(action, next)))
        throw new StoreError('invalid_condition')
    const source = this.recordEdit(agent, ref)
    let item: DraftItem
    if (owner.id === this.personal.id)
      item = { ...ruleFields(old), when, exceptions, slot: old.slot, kind: 'preference',
        ...semanticMetadata(old, action), action, statement: action, user_quote: '' }
    else {
      item = manualItem(
        owner,
        { ...ruleFields(old), when, exceptions, action, user_quote: '' },
        loadedGuidance(agent.session, owner, this.ctx),
      )
      item = { ...item, ...semanticMetadata(old, item.action), statement: item.action, replace: ref }
      const branch = (old.hard as { branch?: string } | undefined)?.branch
      if (branch) item.hard = { ...(item.hard as object), branch }
      if (!validateRule(owner, item).ok) {
        const p = this.pending(agent, owner, source, [item], 'settings')
        return { status: 'pending', proposal_id: p.id }
      }
    }
    const receipt = this.store.commitManual(owner.id, agent.id, source, item, ref, 'owner_card')
    notifyUI(this.ctx, agent.id)
    return { status: 'saved', entries: receipt.entries }
  }
  private undoAutomaticSave(agent: Agent, owner: AccessDomain, rule: Rule, oneTime: boolean) {
    const oneTimeStore = oneTime ? this.storeId(agent.session) : undefined
    if (oneTimeStore !== undefined && !canMarkOneTime(rule, agent.id, oneTimeStore)) throw new StoreError('invalid_source')
    if (rule.channel !== 'automatic') throw new StoreError('invalid_command')
    const ref = { id: rule.id, rev: rule.rev }
    const previous = isKnowledge(rule) ? undefined : this.restorable(owner, rule)
    return this.store.undoAutomatic(owner.id, agent.id, ref, oneTimeStore, previous && {
      previousRev: previous.rev, source: this.recordEdit(agent, ref),
    })
  }
  private withdrawn(agent: Agent, d: AccessDomain) {
    const withdrawn = new Set(this.store.withdrawn(d.id, agent.id))
    const parent = agent.session.header.parentSession
    if (parent && agent.session.inheritedEventCount) {
      // Only notify a fork about parent exposures present in its inherited prefix.
      const old = this.store.withdrawn(d.id, parent)
      if (old.length) {
        const inherited = agent.session.snapshotEvents().slice(0, agent.session.inheritedEventCount)
        const sections = inherited
          .filter((e) => e.type === 'user/message' && e.data.source?.kind === 'runtime-context')
          .flatMap((e) => e.data.source?.sections ?? [])
          .filter((section) => section.name === indexName)
        // A lookup records the request domain. Profile entries can be read from any
        // project, and the parent's delivery record already establishes their owner.
        const lookups = inherited.filter(e => e.type === 'plugin:project-memory/lookup' &&
          e.data.domainId && (d.id === this.personal.id || e.data.domainId === d.id))
        const results = new Map(
          inherited
            .filter((e) => e.type === 'tool/result' && !e.data.message?.isError)
            .map((e) => [e.data.message?.toolCallId, messageText(e.data.message)]),
        )
        for (const id of old) {
          const expanded = lookups.some(
            (e) => e.data.refs?.some((r) => r.id === id) && results.get(e.data.callId)?.includes(id),
          )
          if (
            expanded ||
            sections.some(
              (section) => section.text.includes(id + '@') || [prompts.en, prompts.zh].some(copy => section.text.includes('[' + id + '] ' + copy.withdrawn)),
            )
          )
            withdrawn.add(id)
        }
      }
    }
    return [...withdrawn].sort()
  }
  // A single recent plan bounds retention across projects. Only prompt callers
  // can use it: callers requesting the entire overflow need every eligibility check.
  private recentPrompt?: { key: string; recheck: Rule[]; result: { text: string; included: Rule[] } }
  private activeTask(agent: Agent, d: AccessDomain, generation: number | undefined) {
    const claimed = this.claimedTasks.get(agent)
    if (claimed && claimed.domain === d.id && claimed.cwd === d.cwd && claimed.generation === generation) {
      const boundary = agent.session.snapshotEvents().findLast(event =>
        event.type === 'turn/start' || event.type === 'turn/end' || event.type === 'working-directory/change')
      if (boundary?.type === 'turn/start' && claimed.turn === boundary.data.turn) return claimed
    }
  }
  index(agent: Agent, d: AccessDomain, promptOnly: true, cache?: boolean): { text: string; included: Rule[] }
  index(agent: Agent, d: AccessDomain, promptOnly?: false): ReturnType<typeof buildIndex<Rule>>
  index(agent: Agent, d: AccessDomain, promptOnly = false, cache = true) {
    const generation = this.assistantGeneration()
    if (generation === undefined) {
      this.recentPrompt = undefined
      return buildIndex<Rule>([], [])
    }
    if (!promptOnly) {
      const { text, included } = this.index(agent, d, true)
      const shown = new Set(included.map(row => row.id))
      const overflow = this.scopes(agent, d).flatMap(scope =>
        [...this.store.indexHeads(scope.id), ...this.store.onDemandHeads(scope.id)]
          .filter(row => !shown.has(row.id) && this.validity(scope, row).ok))
      return { text, included, overflow }
    }
    const scopes = this.scopes(agent, d)
    const task = this.activeTask(agent, d, generation)
    const eligible = (rule: Rule) => this.validity(rule.domainId === this.personal.id ? this.personal : d, rule).ok
    // An unrelated on-demand head has no prompt role. Only inspect the bounded, task-matched shortlist.
    const onDemand = task?.terms.length && this.config.overflowHints !== false
      ? scopes.flatMap(scope => this.store.onDemandCandidates(scope.id, task.terms)).filter(eligible) : []
    const withdrawn = scopes.flatMap(scope => this.withdrawn(agent, scope))
    const language = this.promptLanguage(agent)
    const build = (active: Rule[], recheck?: Set<Rule>) =>
      buildIndex([...active, ...onDemand], withdrawn, this.config, () => task?.matcher, language, recheck)
    const limits = indexLimits(this.config)
    const key = cache && JSON.stringify([generation, language, limits, task?.terms, task?.matcher && [...task.matcher.words], withdrawn,
      scopes.map(scope => [scope.id, scope.root, scope.cwd, scope.machine, this.store.epoch(scope.id)]),
      onDemand.map(row => [row.id, row.rev])])
    const cached = this.recentPrompt
    if (cached && cached.key === key && cached.recheck.every(eligible)) return cached.result
    if (cache) this.recentPrompt = undefined
    const active = scopes.flatMap(scope => this.store.indexHeads(scope.id))
    if (key && active.length > limits.maxRows) {
      const recheck = new Set<Rule>()
      const { text, included } = build(active, recheck)
      for (const row of included) recheck.add(row)
      // Omitted singletons cannot displace a selected group. buildIndex also
      // identifies variants, budget witnesses and hints that can affect ranking.
      // Always check their *current* filesystem, branch and environment scope.
      const required = [...recheck]
      if (required.every(eligible)) {
        const result = { text, included }
        this.recentPrompt = { key, recheck: required, result }
        return result
      }
    }
    return build(active.filter(eligible))
  }
  /** The nearest earlier version of an automatic save that may be put back. */
  private restorable(d: AccessDomain, rule: Rule) {
    return this.store.previous(d.id, rule.id, rule.rev)
  }
  private announce(agent: Agent, event: 'proposal' | 'receipt', fields: object) {
    // SQLite is the authority. A disconnected renderer or a just-closed session
    // must not turn a durable commit into an apparent failed write.
    try {
      this.append(agent.session, 'plugin:project-memory/' + event, fields)
    } catch {
      this.ctx.logger.warn('项目记忆回执已保存在收件箱，会话日志未能追加通知。')
    }
    try {
      notifyUI(this.ctx, agent.id)
    } catch {
      this.ctx.logger.warn('项目记忆界面需要重新读取收件箱。')
    }
  }
  private pending(root: Agent, d: AccessDomain, source: Source, items: DraftItem[], turnId?: string) {
    const novel = items.filter(item => !this.store.comparisonHeads(d.id, 'action', item.action).some(rule => sameRule(item, rule)))
    if (!novel.length) throw new StoreError('duplicate')
    const p = this.store.propose(d.id, root.id, source, novel, turnId)
    // A log-only identifier wakes headless observers. Body and approval digest stay in the store.
    this.announce(root, 'proposal', {
      proposalId: p.id,
      revision: p.revision,
      state: p.state,
      turnId: turnId ?? p.turnId,
    })
    return p
  }
  private projectConflict(domain: string, item: DraftItem) {
    // A conflict requires the same condition. For an empty condition it also requires the same slot.
    const candidates = item.when ? this.store.comparisonHeads(domain, 'condition', item.when)
      : item.slot ? this.store.comparisonHeads(domain, 'slot', item.slot) : []
    const current = candidates.filter(rule => !isKnowledge(rule))
    return relatedRules(item, current).some(rule => !sameRule(item, rule) &&
      rule.when === item.when && JSON.stringify(rule.paths) === JSON.stringify(item.paths) &&
      ((rule.slot && rule.slot === item.slot) || Boolean(item.when)))
  }
  private saveOrReview(
    root: Agent,
    d: AccessDomain,
    source: Source,
    items: DraftItem[],
    retry = true,
  ): { status: string; entries: Ref[]; proposal_id?: string } {
    const epoch = this.store.epoch(d.id)
    const pending: DraftItem[] = [],
      ready: DraftItem[] = []
    for (const item of items) {
      const conflict = this.projectConflict(d.id, item)
      if (conflict || item.conflicts_with_repo_guidance || needsHumanReview(item) || !validateRule(d, item).ok)
        pending.push(item)
      else ready.push(item)
    }
    let saved
    try {
      saved = ready.length ? this.store.saveAutomatic(d.id, root.id, source, ready, epoch) : undefined
    } catch (e) {
      if (retry && e instanceof StoreError && e.code === 'conflict')
        return this.saveOrReview(root, d, source, items, false)
      throw e
    }
    if (pending.length && source.origin === 'manual') {
      const p = this.pending(root, d, source, pending, source.turnId)
      return { status: p.state, proposal_id: p.id, entries: saved?.entries ?? [] }
    }
    return { status: saved?.state ?? 'skipped', entries: saved?.entries ?? [] }
  }
  proposalContext(agent: Agent) {
    const d = this.domain(agent)
    if (!d) throw new StoreError('unavailable')
    let root = agent
    if (agent.session.header.origin === 'subagent') {
      root = this.ctx.get('subagents')?.rootOf(agent)
      if (!root || this.rootDomain(root).id !== d.id) throw new StoreError('unavailable')
      const last = root.session
        .snapshotEvents()
        .findLast((e) => e.type === 'turn/start' || e.type === 'turn/end')
      if (last?.type !== 'turn/start') throw new StoreError('invalid_source')
    }
    this.rootDomain(root, true)
    // A subagent's own sandbox mode is fixed at delegation and never widens from
    // inside its session, even after the root is later elevated. rootDomain(root)
    // above only reads the root's current mode, so the caller's own (possibly
    // still read-only) mode needs its own check.
    if (
      agent !== root &&
      this.ctx.get('sandboxPolicy')?.resolve({ session: agent.session }).mode === 'read-only'
    )
      throw new StoreError('read_only')
    return { root, domain: d, turnId: latestTurn(root.session) }
  }
  propose(agent: Agent, input: unknown, inputSlots?: readonly MemorySlot[], selections?: readonly (SelectionEvidence | undefined)[]) {
    const { root, domain, turnId } = this.proposalContext(agent)
    return this.applyProposals(root, agent, domain, turnId, input, { inputSlots, selections })
  }
  narrowToProject(agent: Agent, ref: Ref, clarification: string, generation: number,
    epochs: ReadonlyMap<string, number>, candidate: SemanticCandidate) {
    const project = this.rootDomain(agent, true)
    if (project.id === this.personal.id || candidate.scope !== 'project') throw new StoreError('invalid_scope')
    if (this.store.enabledGeneration() !== generation) throw new StoreError('memory_disabled')
    const turnId = latestTurn(agent.session)
    const current = this.proposalSources(agent, agent, project, turnId, generation)
    if (current.reason) throw new StoreError(current.reason)
    if (typeof clarification !== 'string' || !clarification.trim() || clarification.length > 480 ||
        skipsAutomaticMemory(clarification)) throw new StoreError('invalid_source')
    const excerpts = current.events.filter(block => !block.question && block.text.includes(clarification))
    const block = excerpts[0]
    if (excerpts.length !== 1 || block.text.indexOf(clarification) !== block.text.lastIndexOf(clarification))
      throw new StoreError('invalid_source')
    const start = (block.offset ?? 0) + block.text.indexOf(clarification)
    const span = { seq: block.seq, start, end: start + clarification.length }
    const source: Source = { storeId: block.storeId, sessionId: agent.id, turnId, seq: block.seq,
      time: current.records.get(block.seq)?.time, origin: 'user' }
    const result = this.store.narrowToProject(project.id, ref, source, clarification, span, generation, epochs, old => {
      previousScopeAgreement(this, agent, project, ref, generation, turnId)
      // A scope correction cannot edit the original claim or implicitly enable proactive delivery.
      if (candidate.kind !== old.kind || candidate.subject !== old.subject || candidate.topic !== old.semanticTopic ||
          candidate.usage !== old.usage || candidate.sensitive || candidate.replaces || skipsCandidate(candidate) ||
          !isDeepStrictEqual(ruleFields(candidate), ruleFields(old))) throw new StoreError('target_mismatch')
      const item = manualItem(project, ruleFields(old), loadedGuidance(agent.session, project, this.ctx))
      const validity = validateRule(project, item)
      if (!validity.ok || needsHumanReview(item)) throw new StoreError(validity.reason ?? 'needs_review')
      const existing = this.store.comparisonHeads(project.id, 'action', item.action)
      if (existing.some(rule => !isKnowledge(rule) && sameRule(item, rule)) || this.projectConflict(project.id, item)) throw new StoreError('conflict')
      return { guidance: item.guidance, hard: item.hard }
    })
    if (result.status === 'duplicate' && !this.current(project, result.entries[0].id, result.entries[0].rev))
      throw new StoreError('source_unavailable')
    if (result.status === 'saved') notifyUI(this.ctx, agent.id)
    return result
  }
  /** A background decision is bound to the original turn, even if a new one has started. */
  proposeFromTurn(root: Agent, turnId: string, input: unknown, reviewEpochs?: Map<string, number>,
    selections?: readonly (SelectionEvidence | undefined)[]) {
    const domain = this.rootDomain(root, true)
    return this.applyProposals(root, root, domain, turnId, input, { background: true, reviewEpochs, selections })
  }
  proposalSources(root: Agent, agent: Agent, domain: AccessDomain, turnId: string, generation: number | undefined):
    { events: UserSource[]; records: Map<number, HostEvent>; reason?: string } {
    const records = new Map(root.session.snapshotEvents().map(event => [event.seq, event]))
    if (generation === undefined) return { events: [], records, reason: 'memory_disabled' }
    const blocks = sources(root.session, domain, this.storeId(root.session), turnId)
    if (blocks.some(block => block.refused || refusesAutomaticMemory(block.text) ||
      refusesAutomaticMemory(messageText(records.get(block.seq)?.data)))) return { events: [], records, reason: 'opted_out' }
    const authorized = blocks.filter(block => block.memoryGeneration === generation)
    if (blocks.length && !authorized.length) return { events: [], records, reason: 'source_unavailable' }
    const events = authorized.filter(block => (root === agent || !block.question) && !skipsAutomaticMemory(block.text) &&
      !skipsUserMemory(messageText(records.get(block.seq)?.data)))
    return { events: agent === root ? events : events.map(({formSelections, assistantContext, ...block}) => block), records }
  }
  private applyProposals(root: Agent, agent: Agent, d: AccessDomain, turnId: string, input: unknown,
    options: { background?: boolean; reviewEpochs?: Map<string, number>; inputSlots?: readonly MemorySlot[]; selections?: readonly (SelectionEvidence | undefined)[] }) {
    const { background = false, reviewEpochs, inputSlots, selections } = options
    const rows = candidateRows(input)
    if (inputSlots && (inputSlots.length !== rows.length || !inputSlots.every(isSemanticSlot))) throw new StoreError('invalid_input')
    const skipAll = (reason: string) => ({
      status: 'skipped', entries: [] as Ref[], results: rows.map((_, index) => ({ index, status: 'skipped' as const, reason })),
    })
    const generation = this.store.enabledGeneration()
    const { events, records, reason } = this.proposalSources(root, agent, d, turnId, generation)
    if (reason || generation === undefined) return skipAll(reason ?? 'memory_disabled')
    const storeId = this.storeId(root.session)
    const groups = new Map<MemorySlot, SourcedCandidate[]>()
    const claimSlots = new Map<string, MemorySlot>()
    const ambiguousSlots = new Set<MemorySlot>()
    const outcomes: ProposalOutcome[] = []
    const guidance = loadedGuidance(root.session, d, this.ctx)
    for (const [index, raw] of rows.entries()) {
      try {
        const row = parseCandidate(raw)
        // The reviewer can resolve a submitted label to a different canonical label.
        // Bind the original claim as well, for source replay protection after withdrawal.
        const inputSlot = inputSlots?.[index] ?? semanticSlot(row.scope, row.topic, row.subject)!
        if ((row.scope === 'global') !== isPersonalSlot(inputSlot)) throw new StoreError('invalid_scope')
        if ((row.scope === 'project' && d.id === this.personal.id) ||
            (row.scope === 'global' && (root !== agent || row.paths.length))) {
          outcomes[index] = { status: 'skipped', reason: 'invalid_scope' }
          continue
        }
        if (skipsCandidate(row)) {
          outcomes[index] = { status: 'skipped', reason: 'ineligible' }
          continue
        }
        const [prepared] = prepareItems(d, { items: [ruleFields(row)] }, events, row.scope === 'project' ? guidance : [])
        const seq = prepared.evidence!.seq
        const assistantContext = row[reviewedContext]
        if (assistantContext) {
          if (!events.some(e => e.seq === seq && e.block === prepared.source?.block &&
              isDeepStrictEqual(e.assistantContext, assistantContext))) throw new StoreError('invalid_source')
          prepared.source = { ...prepared.source!, assistantContextSeq:assistantContext.seq }
        }
        const selection = selections?.[index]
        if (selection) {
          const eligible = root === agent && row.kind !== 'fact' &&
            !!selection.directive.trim() && row.user_quote.includes(selection.directive) &&
            selectedAction(selection.directive, selection.option.label) === row.action &&
            events.some(e => e.seq === seq && e.block === prepared.source?.block &&
              e.formSelections?.some(option => isDeepStrictEqual(option, selection.option)))
          if (!eligible) throw new StoreError('invalid_source')
          prepared.source = { ...prepared.source!, formSelection: selection.option }
        }
        const source: Source = { storeId, sessionId: root.id, turnId, seq, time: records.get(seq)?.time, origin: 'user' }
        const owner = row.scope === 'global' ? this.personal : d
        const referenced = row.replaces ? this.store.read(owner.id, row.replaces.id) : undefined
        if (row.replaces) {
          if (!referenced) {
            outcomes[index] = { status: 'skipped', reason: 'target_not_found' }
            continue
          }
          const mismatch = targetMismatch(row, referenced)
          if (mismatch) {
            outcomes[index] = { status: 'skipped', reason: mismatch }
            continue
          }
          row.subject ??= referenced.subject
          if (referenced.rev !== row.replaces.rev) {
            const receipt = this.store.replayedReplacement(owner.id, row.replaces, source, semanticDraft(row, prepared, referenced))
            outcomes[index] = receipt ? { status: 'duplicate', ...receipt } : { status: 'skipped', reason: 'stale_revision' }
            continue
          }
        }
        const canonical = referenced?.semanticTopic ?? row.topic
        const matches = this.store.canonicalTopicHeads(owner.id, row.scope, canonical, row.subject)
        const family = semanticSlot(row.scope, canonical, row.subject)!
        const context = matches.find(head => head.when === prepared.when && isDeepStrictEqual(head.paths, prepared.paths))
        const observed = referenced || context
        const slot = observed && isSemanticSlot(observed.slot) ? observed.slot : semanticSlot(row.scope, canonical, row.subject, prepared)!
        const claim = inputClaimKey(source, inputSlot, { ...prepared, kind: row.kind })!
        const assigned = claimSlots.get(claim)
        if (assigned && assigned !== slot) {
          ambiguousSlots.add(assigned)
          ambiguousSlots.add(slot)
        }
        claimSlots.set(claim, slot)
        const group = groups.get(slot) ?? []
        group.push({ index, row, prepared, source, family, inputSlot, observed })
        groups.set(slot, group)
      } catch (error) {
        // Preserve the established error response for a single invalid tool argument.
        if (!background && rows.length === 1) throw error
        const code = error instanceof Error ? error.message : ''
        outcomes[index] = { status: 'skipped', reason: /^[a-z_]+$/.test(code) ? code : 'invalid_input' }
      }
    }
    for (const [slot, group] of groups) {
      const owner = group[0].row.scope === 'global' ? this.personal : d
      let result: ProposalOutcome
      try {
        const overlaps = [...groups].some(([otherSlot, others]) => otherSlot !== slot &&
          others[0].family === group[0].family && !separateContexts(group[0].prepared, others[0].prepared))
        result = overlaps || ambiguousSlots.has(slot) ? { status: 'skipped', reason: 'ambiguous_topic' } :
          this.applySemantic(root, owner, slot, group, generation, background, reviewEpochs)
      } catch (error) {
        if (rows.length === 1) throw error
        result = { status: 'skipped', reason: error instanceof StoreError ? error.code : 'write_failed' }
      }
      for (const [position, candidate] of group.entries()) {
        outcomes[candidate.index] = position > 0 && result.status === 'saved'
          ? { ...result, status: 'duplicate' } : result
      }
    }
    if (outcomes.some(item => item.status === 'saved')) notifyUI(this.ctx, root.id)
    const unique = new Map<string, Ref>()
    for (const result of outcomes) {
      if (result.status !== 'skipped') unique.set(result.id, { id: result.id, rev: result.rev })
    }
    const entries = [...unique.values()]
    const status = !entries.length ? 'skipped' : outcomes.some(item => item.status === 'skipped') ? 'partial'
      : outcomes.some(item => item.status === 'saved') ? 'saved' : 'duplicate'
    return { status, entries, results: outcomes.map((result, index) => ({ index, ...result })) }
  }

  private applySemantic(root: Agent, owner: AccessDomain, slot: MemorySlot, group: SourcedCandidate[],
    generation: number, background: boolean, reviewEpochs?: Map<string, number>): ProposalOutcome {
    const epoch = this.store.epoch(owner.id)
    if (reviewEpochs && reviewEpochs.get(owner.id) !== epoch) return { status: 'skipped', reason: 'stale_revision' }
    const items: DraftItem[] = []
    const current = this.store.currentSlot(owner.id, slot)
    for (const { row, prepared, source, observed } of group) {
      const target = row.replaces ? this.store.read(owner.id, row.replaces.id) : undefined
      if (row.replaces && (!target || target.rev !== row.replaces.rev))
        return { status: 'skipped', reason: 'stale_revision' }
      const matches = this.store.canonicalTopicHeads(owner.id, row.scope, target?.semanticTopic ?? row.topic, row.subject)
      const plan = planSemantic(row, prepared, matches, target, background, Boolean((prepared.source as Source | undefined)?.formSelection))
      if ('reason' in plan) return { status: 'skipped', reason: plan.reason }
      if (observed?.id !== plan.previous?.id || observed?.rev !== plan.previous?.rev)
        return { status: 'skipped', reason: 'stale_revision' }
      // An explicit edit may have changed the conditions while retaining the original slot.
      // Never let the store's slot replacement turn a planned insert into a revision.
      if (current?.id !== plan.previous?.id || current?.rev !== plan.previous?.rev)
        return { status: 'skipped', reason: 'conflict' }
      const item = plan.item
      if (item.slot !== slot || (items.length && !sameSemanticContent(items[0], item)))
        return { status: 'skipped', reason: 'ambiguous_topic' }
      if (item.conflicts_with_repo_guidance || needsHumanReview(item)) return { status: 'skipped', reason: 'needs_review' }
      const validity = validateRule(owner, item)
      if (!validity.ok) return { status: 'skipped', reason: validity.reason ?? 'ineligible' }
      items.push({ ...item, source: { ...item.source as object, time: source.time } })
    }
    try {
      const inputSlots = group.map(candidate => candidate.inputSlot)
      const result = this.store.saveAutomatic(owner.id, root.id, group[0].source, items, epoch, generation, inputSlots)
      if (result.state === 'stale') return { status: 'skipped', reason: 'stale_source' }
      // Each successful automatic batch advances this domain exactly once. Keep the original
      // snapshot for other domains and never absorb a concurrent writer's epoch.
      if (result.state === 'saved') reviewEpochs?.set(owner.id, epoch + 1)
      return { status: result.state, ...result.entries[0] }
    } catch (error) {
      if (error instanceof StoreError && error.code === 'conflict') return { status: 'skipped', reason: 'conflict' }
      throw error
    }
  }

  fileImport(agent: Agent, query: string, commandId: string) {
    const d = this.rootDomain(agent, query !== 'list')
    if (d.id === this.personal.id) throw new StoreError('project_required')
    if (query === 'list') return this.store.fileImports.list(d.id)
    const undo = /^undo (import-[a-f0-9-]+)$/u.exec(query)
    if (undo) {
      const result = this.store.fileImports.undo(d.id, agent.id, undo[1])
      notifyUI(this.ctx, agent.id)
      return result
    }
    const page = /^(all|agents|claude|claude-memory)(?: (\d{1,8}):([1-9]\d{0,7}))?$/u.exec(query || 'all')
    if (!page) throw new StoreError('invalid_command')
    const selection = page[1] as FileSelection
    if (!this.store.memoryEnabled()) throw new StoreError('memory_disabled')
    const event = agent.session.snapshotEvents().findLast(e => e.type === 'command/run' &&
      (e.data as { commandId?: string }).commandId === commandId)
    if (!event || !commandId) throw new StoreError('invalid_source')
    const source: Source = { storeId: this.storeId(agent.session), sessionId: agent.id,
      turnId: latestTurn(agent.session) || '0', seq: event.seq, origin: 'manual' }
    const scanned = scanImport(d.root, selection, Number(page[2] ?? 0), Number(page[3] ?? 1))
    const guidance = loadedGuidance(agent.session, d, this.ctx)
    const drafts = scanned.entries.flatMap(({ action, context, file }) => {
      try {
        const item = manualItem(d, { action, user_quote: action, when: context, exceptions: '', paths: [],
          conflicts_with_repo_guidance: false }, guidance, file)
        return [{ file, item: { ...item, usage: 'on_demand' as const } }]
      } catch {
        scanned.skipped++
        return []
      }
    })
    const next = scanned.next && '/project-memory import ' + selection + ' ' + scanned.next
    const staleImports = new Set(this.store.list(d.id)
      .filter(rule => rule.source.fileImport && this.validity(d, rule).reason === 'stale_guidance')
      .map(rule => rule.id + '@' + rule.rev))
    const result = this.store.fileImports.stage(d.id, source, page[0], scanned.files, scanned.skipped, drafts, next, staleImports)
    const announced = new Set(agent.session.snapshotEvents().filter(e => e.type === 'plugin:project-memory/proposal')
      .map(e => (e.data as { proposalId?: string }).proposalId))
    for (const id of result.proposals) {
      if (!announced.has(id) && this.store.proposal(d.id, agent.id, id)?.state === 'pending')
        this.announce(agent, 'proposal', { proposalId: id, state: 'pending', turnId: source.turnId })
    }
    return result
  }

  manual(
    agent: Agent,
    input: { turnId: number; items: DraftItem[]; userAuthored?: boolean },
    commandId?: string,
    replace?: Ref,
  ) {
    const d = this.rootDomain(agent, true)
    if (d.id === this.personal.id) throw new StoreError('project_required')
    if (!replace && !this.store.memoryEnabled()) throw new StoreError('memory_disabled')
    const turnId = String(input.turnId),
      storeId = this.storeId(agent.session)
    const generation = this.store.enabledGeneration()
    const events = sources(agent.session, d, storeId, turnId).filter(block =>
      generation !== undefined && block.memoryGeneration === generation && !block.question && !block.refused)
    if (!commandId && !events.length) throw new StoreError('invalid_source')
    const guidance = loadedGuidance(agent.session, d, this.ctx)
    if (!Array.isArray(input.items) || !input.items.length || input.items.length > 32)
      throw new StoreError('invalid_item')
    const items: DraftItem[] = input.userAuthored
      ? input.items.map((row) => manualItem(d, row, guidance))
      : prepareItems(d, { items: input.items }, events, guidance)
    const seq = input.userAuthored
      ? agent.session
          .snapshotEvents()
          .findLast((e) =>
            commandId
              ? e.type === 'command/run' && (e.data as { commandId?: string }).commandId === commandId
              : e.seq === events[0]?.seq,
          )?.seq
      : items[0]?.evidence?.seq
    if (seq === undefined) throw new StoreError('invalid_source')
    if (replace) {
      const old = this.store.read(d.id, replace.id, replace.rev)
      if (!old) throw new StoreError('conflict')
      items[0] = { ...items[0], ...semanticMetadata(old, items[0].action), replace }
      const branch = (old.hard as { branch?: string } | undefined)?.branch
      if (branch) items[0].hard = { ...(items[0].hard as object), branch }
    }
    const source: Source = {
      storeId,
      sessionId: agent.id,
      turnId,
      seq,
      origin: input.userAuthored ? 'manual' : 'user',
    }
    if (replace || !commandId) return this.pending(agent, d, source, items)
    return this.saveOrReview(agent, d, source, items)
  }
  private reviewEntry(scope: AccessDomain, rule: Rule, reason?: string): ReviewEntry {
    return { id: rule.id, rev: rule.rev, kind: rule.kind ?? 'preference', reason: reason ?? 'unavailable',
      scope: scope.id === this.personal.id ? 'profile' : 'project' }
  }
  // Only the human-facing manager searches these summaries. A project entry outside its
  // valid scope contributes its public reason and id, never its body or retained wording.
  private managerStatus(withheld: ReviewEntry[], query: string, locale?: 'en' | 'zh') {
    const labels = locale === 'en' ? uiMessages.en : uiMessages.zh
    const needs_review = withheld.map((row) => {
      const reasonText = labels['reason.' + row.reason] ?? labels['reason.unavailable']
      const rule = row.scope === 'profile' ? this.store.read(this.personal.id, row.id, row.rev) : undefined
      const quote = rule?.quoteType === 'user_quote' && rule.user_quote
      const statusKey = ['outside_branch', 'outside_path', 'outside_environment'].includes(row.reason)
        ? 'section.inapplicable' : 'section.inactive'
      return { ...row, reasonText, statusKey, statusLabel: labels[statusKey], ...(quote ? { quote } : {}) }
    }).filter((row) => containsWords(query, [
      row.id + '@' + row.rev, row.action, row.previous, row.quote, row.reason, row.reasonText, row.kind,
      labels[row.scope === 'profile' ? 'scope.global' : 'scope.project'],
      row.statusLabel,
    ]))
    return { needs_review }
  }
  view(agent: Agent, projection?: 'project' | 'profile' | 'chat', check?: ProjectionCheck) {
    const d = this.rootDomain(agent)
    const chat = projection === 'chat'
    const scopes = this.scopes(agent, d).filter(scope => !projection || chat ||
      (scope.id === this.personal.id ? 'profile' : 'project') === projection)
    const project = d.id !== this.personal.id
    const cards = project && !chat && projection !== 'profile' ? this.store.cards(d.id, agent.id) : []
    const conversationCards = project && chat ? this.store.conversationCards(d.id, agent.id) : []
    const pending = cards.some(card => card.state === 'pending')
    if (check) check.reusable = !pending && !conversationCards.some(card => card.state === 'pending')
    const receipts = conversationCards.flatMap(card => card.entries)
    const delivered = new Set<string>()
    const eligible: Rule[] = []
    const needs_review: ReviewEntry[] = []
    // Saved in this session without a card. The turn that said it shows the line and its undo.
    const saved: {
      id: string
      rev: number
      turnId: string
      scope: 'profile' | 'project'
      slot?: string
      topic?: string
      usage: 'proactive' | 'on_demand'
      when: string
      action: string
      exceptions: string
      previous?: string
      canMarkOneTime?: true
    }[] = []
    const receiptStore = this.storeId(agent.session)
    for (const scope of scopes) {
      const profile = scope.id === this.personal.id
      for (const ref of this.store.delivered(scope.id, agent.id)) delivered.add(ref.id + '@' + ref.rev)
      const rows = chat ? this.store.chatHeads(scope.id, agent.id, profile ? [] : receipts) : this.store.list(scope.id)
      for (const rule of rows) {
        if (check?.reusable && !isDatabaseOnly(scope, rule)) check.reusable = false
        const status = this.validity(scope, rule)
        const automatic = rule.channel === 'automatic'
        const mine = automatic && rule.source?.sessionId === agent.id
        if (mine && status.ok && (chat || !projection)) {
          // A previous version can age out even when there has been no database write.
          if (check && rule.rev > 1) check.reusable = false
          const before = !isKnowledge(rule) ? this.restorable(scope, rule)?.action : undefined
          saved.push({
            id: rule.id,
            rev: rule.rev,
            turnId: rule.source.scopeClarification?.turnId ?? rule.source.turnId,
            usage: rule.usage ?? 'on_demand',
            scope: profile ? 'profile' : 'project',
            ...(rule.slot ? { slot: rule.slot } : {}),
            ...(isSemanticSlot(rule.slot) ? { topic: rule.semanticTopic } : {}),
            when: rule.when,
            action: rule.action,
            exceptions: rule.exceptions,
            ...(before ? { previous: before } : {}),
            ...(canMarkOneTime(rule, agent.id, receiptStore) && { canMarkOneTime: true as const }),
          })
        }
        if (status.ok) eligible.push(rule)
        else if (!chat) needs_review.push(this.reviewEntry(scope, rule, status.reason))
      }
    }
    const indexedHeads = new Set(eligible.some(row => row.usage === 'proactive')
      ? this.index(agent, d, true).included.map(row => row.id + '@' + row.rev) : [])
    const indexed = (r: Ref) => indexedHeads.has(r.id + '@' + r.rev)
    const available = new Set(eligible.map(row => row.id + '@' + row.rev))
    const guidance = pending ? loadedGuidance(agent.session, d, this.ctx) : []
    const related = pending ? eligible.filter(r => !isPersonalSlot(r.slot) && !isKnowledge(r)) : []
    const importValidity = new Map<string, boolean>()
    const proposals = cards.map((card) => {
      let p = card
      if (card.state === 'pending') {
        const items = card.items.map((item) => {
          let current
          try {
            const file = card.source.fileImport
            if (file) {
              const key = file.path + ':' + file.sha256
              if (!importValidity.has(key)) importValidity.set(key, currentImport(d.root, file))
              if (!importValidity.get(key)) throw new StoreError('stale_import')
            }
            current = manualItem(d, ruleFields(item), guidance, file, item.guidance as Parameters<typeof manualItem>[4])
          } catch {
            // A changed symlink or repo boundary can invalidate an old candidate.
            // Keep the row rejectable and continue rendering the other cards.
            return { ...item, guidance: { files: [], origin: '.', status: 'unavailable' } }
          }
          const old = item.hard as { branch?: string } | undefined
          return {
            ...item,
            guidance: current.guidance,
            hard: { ...current.hard, ...(old?.branch ? { branch: old.branch } : {}) },
          }
        })
        if (card.epoch !== this.store.epoch(d.id) || JSON.stringify(items) !== JSON.stringify(card.items))
          p = this.store.refresh(d.id, agent.id, card.id, { items, digest: card.digest })!
      }
      return {
        ...p,
        items: p.items.map((item) => ({
          ...item,
          related: relatedRules(item, related).map(publicRule),
        })),
        receipt: p.receipt && {
          ...p.receipt,
          entries: p.receipt.entries.map((r) => ({
            ...r,
            indexed: r.indexed ?? indexed(r),
            currentlyIndexed: indexed(r),
            available: available.has(r.id + '@' + r.rev),
          })),
        },
      }
    })
    return {
      proposals,
      ...(chat && { conversationCards }),
      needs_review,
      saved: saved.sort((a, b) => Number(a.turnId) - Number(b.turnId)),
      rules: eligible.map(r => managerRule(r, indexed(r), delivered.has(r.id + '@' + r.rev))),
    }
  }
  proposalOf(agent: Agent, id: string) {
    const owner = this.rootDomain(agent)
    if (owner.id === this.personal.id) return
    const p = this.store.proposal(owner.id, agent.id, id)
    if (p) return { p, owner }
  }
  review(
    agent: Agent,
    input: ReviewInput,
    commandChoice?: 'all' | 'reject',
    channel: 'owner_card' | 'user_command' | 'in_process' = 'in_process',
  ) {
    const d = this.rootDomain(agent, true)
    const found = this.proposalOf(agent, input.id)
    if (!found) throw new StoreError('not_found')
    const { p, owner } = found
    if (p.revision !== input.revision || p.digest !== input.digest) throw new StoreError('conflict')
    const decision = commandChoice ?? input.selections
    if (p.receipt)
      return this.store.review(owner.id, agent.id, p.id, input.revision, input.digest, [], { decision })
    if (p.state !== 'pending') throw new StoreError('conflict')
    if (!Array.isArray(input.selections) || input.selections.length > p.items.length)
      throw new StoreError('invalid_selection')
    const guidance = loadedGuidance(agent.session, d, this.ctx)
    const heads = this.eligible(d).filter((r) => !isKnowledge(r))
    const selections = input.selections.map((s) => {
      const original = p.items[s.index]
      if (!Number.isInteger(s.index) || !original) throw new StoreError('invalid_selection')
      const file = p.source.fileImport
      if (file && !currentImport(d.root, file)) throw new StoreError('stale_import')
      const validated = reviewItem(d, original, s.changes, s.exception, guidance, s.branch, file, s.guidanceReviewed)
      if (p.source.origin === 'tool' && (validated.user_quote || validated.action.length > 512 ||
          skipsAutomaticMemory([validated.action, validated.when, validated.exceptions, ...validated.paths].join('\n'))))
        throw new StoreError('invalid_input')
      if (file) {
        if (validated.action.length > 480 || skipsAutomaticMemory([validated.action, validated.when, validated.exceptions, ...validated.paths].join(' ')))
          throw new StoreError('invalid_item')
        validated.user_quote = validated.action
      }
      const item: DraftItem = { ...validated, ...semanticMetadata(original, validated.action), ...(file ? {kind:'rule' as const} : {}) }
      if (original.statement && isDeepStrictEqual(ruleFields({ ...original, action: validated.action }), ruleFields(validated))) {
        if (original.action === validated.action) item.statement = original.statement
        else if (p.source.origin === 'manual' && original.statement === original.action) item.statement = validated.action
      }
      if (s.coexist && s.replace) throw new StoreError('invalid_selection')
      const replace = s.coexist ? undefined : (s.replace ?? (original.replace as Ref | undefined))
      if (replace && isKnowledge(this.store.read(d.id, replace.id, replace.rev) ?? original))
        throw new StoreError('invalid_selection')
      if (!file && !replace && !s.coexist && relatedRules(item, heads).length)
        throw new StoreError('needs_resolution', '已有相关规则，请选择替代条目，或明确按不同条件并存。')
      return { index: s.index, item, replace }
    })
    const before = this.index(agent, d, true)
    const receipt = this.store.review(d.id, agent.id, p.id, input.revision, input.digest, selections, {
      decision,
      channel,
      placement: (entries) => {
        // Heads are already installed here, but the transaction has not advanced their epoch yet.
        const view = this.index(agent, d, true, false)
        const included = new Set(view.included.map(r => r.id))
        return {
          entries: entries.map((r) => ({ ...r, indexed: included.has(r.id) })),
          displaced: before.included.filter((r) => !included.has(r.id)).map((r) => r.id),
        }
      },
    })
    this.announce(agent, 'receipt', { proposalId: p.id, state: receipt.state, entries: receipt.entries })
    return receipt
  }
  private mayReadSourceSession(rule: Rule) {
    return !!rule.source.sessionId && this.ctx.get('remoteAccess')?.allows({ kind: 'session', id: rule.source.sessionId }) !== false
  }
  private readableToolSource(rule: Rule) {
    return rule.quoteType === 'tool_result' && rule.source.toolResult &&
      this.mayReadSourceSession(rule)
  }
  canPublishEvidence(rule: Rule, result: object) {
    if (!('quote' in result)) return true
    if (rule.user_quote !== result.quote || ('toolResult' in result && !this.readableToolSource(rule))) return false
    return !('source' in result || 'time' in result || ('evidence' in result && result.evidence === 'verified_user_quote') ||
      'formSelection' in result || 'scopeClarification' in result) || this.mayReadSourceSession(rule)
  }
  private sameQuoteSource(a: Rule, b: Rule) {
    return a.quoteType === b.quoteType && a.user_quote === b.user_quote &&
      isDeepStrictEqual(a.evidence, b.evidence) && isDeepStrictEqual(a.source, b.source)
  }
  private sourceEvidence(d: AccessDomain, r: Rule, verified = false) {
    return {
      id: r.id, rev: r.rev, scope: d.id === this.personal.id ? 'profile' : 'project',
      evidence: r.quoteType === 'user_quote' ? 'retained_quote' : r.quoteType, quote: r.user_quote,
      ...(this.readableToolSource(r)
        ? { toolResult: r.source.toolResult, source: { session_id: r.source.sessionId, turn: r.source.turnId, seq: r.source.seq } } : {}),
      ...(r.source.fileImport ? { fileImport: r.source.fileImport } : {}),
      ...(r.source.scopeClarification && this.mayReadSourceSession(r) &&
        { scopeClarification: r.source.scopeClarification }),
      ...(r.source.formSelection && this.mayReadSourceSession(r) && { formSelection: r.source.formSelection }),
      ...(verified && r.evidence && this.mayReadSourceSession(r) && {
        evidence: 'verified_user_quote',
        source: { session_id: r.source.sessionId, turn: r.source.turnId, ...r.evidence,
          ...(r.source.assistantContextSeq !== undefined && {assistant_context_seq: r.source.assistantContextSeq}) },
      }),
    }
  }
  private async verifyQuote(d: AccessDomain, rule: Rule, includeTitle = false): Promise<false | {time?:number; title?:string}> {
    if (rule.quoteType !== 'user_quote' || !rule.user_quote || !rule.evidence || !this.mayReadSourceSession(rule)) return false
    const { seq, start, end } = rule.evidence
    if (!Number.isSafeInteger(seq) || seq < 0 || seq !== rule.source.seq ||
        !Number.isSafeInteger(start) || start < 0 || end !== start + rule.user_quote.length) return false
    try {
      const window = await this.ctx.get('sessionQuery')?.readEvent({ sessionId: rule.source.sessionId, seq, before: 0, after: 0 })
      if (!window || window.session.id !== rule.source.sessionId || window.target?.seq !== seq ||
          seq < window.inheritedEventCount || !this.mayReadSourceSession(rule) ||
          sourceStore(this.ctx, this.profile, window.session.createdAt) !== rule.source.storeId) return false
      const target = window.target as HostEvent
      if (target.data.turn !== undefined && String(target.data.turn) !== rule.source.turnId) return false
      const verified = async () => {
        const time = typeof target.time === 'number' && Number.isSafeInteger(target.time) && Number.isFinite(new Date(target.time).valueOf())
          ? target.time : undefined
        let title
        if (includeTitle && this.mayReadSourceSession(rule)) {
          try {
            const observation = await this.ctx.get('sessionQuery')?.readTitleSnapshot?.(rule.source.sessionId)
            if (observation?.session?.id === window.session.id && observation.session.createdAt === window.session.createdAt &&
                typeof observation.title?.title === 'string') title = observation.title.title.trim().slice(0, 256)
          } catch { /* A missing title does not invalidate a verified user quote. */ }
        }
        return this.mayReadSourceSession(rule) && { ...(time !== undefined && {time}), ...(title && {title}) }
      }
      if (target.type === 'user/message')
        return target.data.source?.kind === 'user' && messageText(target.data).slice(start, end) === rule.user_quote && verified()
      if (target.type !== 'tool/result') return false
      let origin = this.ctx.agents.get(rule.source.sessionId)?.session
      if (!origin && d.id === this.personal.id) {
        const loaded = await this.ctx.get('sessionController')?.resolveAgent(rule.source.sessionId)
        if (!loaded?.agent || loaded.agent !== this.ctx.agents.get(rule.source.sessionId)) return false
        origin = loaded.agent.session
      }
      if (!origin || origin.id !== rule.source.sessionId || origin.header.createdAt !== window.session.createdAt || !this.allows(origin))
        return false
      const live = origin.snapshotEvents()[seq]
      if (live?.type !== target.type || !isDeepStrictEqual(live.data, target.data)) return false
      // A global fact can come from a form submitted in a project; use that event's captured binding.
      const binding = d.id === this.personal.id ? boundSourceDomain(origin, rule.source.storeId, rule.source.turnId, seq) : d
      return !!binding && sources(origin, binding, rule.source.storeId, rule.source.turnId).some(block => {
        const offset = block.offset ?? 0
        return block.seq === seq && block.question && start >= offset && end <= offset + block.text.length &&
          block.text.slice(start - offset, end - offset) === rule.user_quote
      }) && verified()
    } catch {
      return false
    }
  }
  async read(agent: Agent, id: string, rev?: number, expand = false, requestedSource = false) {
    const active = this.domain(agent)
    const d = active && this.owner(agent, active, id)
    const rule = d && this.current(d, id, rev)
    if (!d || !rule) return { status: 'not_found' }
    if (!expand) return publicRule(rule)
    const evidence = (current: Rule, verified = false) => {
      const row = this.sourceEvidence(d, current, verified)
      // The owner interface can navigate across projects. A model answering
      // about a global fact receives the quote and time, without that location.
      if (d.id === this.personal.id && requestedSource) {
        const {id, rev, scope, quote, evidence} = row
        return {id, rev, scope, quote, evidence}
      }
      return row
    }
    const retained = evidence(rule)
    if ((d.id === this.personal.id && !requestedSource) || !rule.evidence || rule.quoteType !== 'user_quote')
      return retained
    const verified = await this.verifyQuote(d, rule)
    const now = this.domain(agent)
    const head = now?.id === active?.id && now && this.scopes(agent,now).some(scope => scope.id === d.id) && this.current(d, id, rule.rev)
    if (!head) return { status: 'not_found' }
    if (!this.sameQuoteSource(rule, head)) return evidence(head)
    if (!this.canPublishEvidence(head, retained)) return { status: 'not_found' }
    if (!verified || !this.mayReadSourceSession(head)) return evidence(head)
    const time = requestedSource && verified.time !== undefined ? {
      time: verified.time,
      local_time: new Intl.DateTimeFormat('sv-SE', { year:'numeric', month:'2-digit', day:'2-digit',
        hour:'2-digit', minute:'2-digit', second:'2-digit', timeZoneName:'shortOffset' }).format(verified.time),
    } : {}
    return {...evidence(head, true), ...time,
      ...(requestedSource && {original_conversation_navigation:'available_via_inline_citation'})}
  }
}
