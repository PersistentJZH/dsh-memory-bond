import { skipsAutomaticMemory } from './automatic.ts'
import { isDeepStrictEqual } from 'node:util'
import { normalizeLabel, semanticSlot, validLabel } from './personal.ts'
import type { ProposalFields, UserSource } from './policy.ts'
import { reviewedContext, reviewedGeneral } from './retention.ts'
import { StoreError, type DraftItem, type Ref, type Rule } from './store.ts'

export interface SemanticCandidate extends ProposalFields {
  scope: 'global' | 'project'
  kind: 'fact' | 'preference' | 'rule'
  topic: string
  subject?: string
  usage: 'proactive' | 'on_demand'
  sensitive: boolean
  keywords: string[]
  replaces?: Ref
  [reviewedGeneral]?: true
  [reviewedContext]?: UserSource['assistantContext']
}

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const semanticFields = new Set([
  'subject', 'usage', 'scope', 'kind', 'topic', 'sensitive', 'correction', 'keywords', 'replaces',
  'action', 'when', 'exceptions', 'paths', 'user_quote', 'conflicts_with_repo_guidance',
])

export function candidateRows(input: unknown): unknown[] {
  if (!object(input) || Object.keys(input).length !== 1 ||
      !Array.isArray(input.items) || !input.items.length || input.items.length > 32)
    throw new StoreError('invalid_input')
  return input.items
}

export function parseCandidate(row: unknown): SemanticCandidate {
  if (!object(row)) throw new StoreError('invalid_input')
  if (Object.keys(row).some(k => !semanticFields.has(k)) ||
      (row.scope !== 'global' && row.scope !== 'project') ||
      (row.kind !== 'fact' && row.kind !== 'preference' && row.kind !== 'rule') ||
      !validLabel(row.topic) || (row.subject !== undefined && !validLabel(row.subject)) ||
      (row.usage !== undefined && row.usage !== 'proactive' && row.usage !== 'on_demand') ||
      typeof row.user_quote !== 'string' || !row.user_quote.trim() || row.user_quote.length > 480 ||
      typeof row.action !== 'string' || !row.action.trim() || row.action.length > 480 ||
      [row.sensitive, row.correction, row.conflicts_with_repo_guidance].some(v => v !== undefined && typeof v !== 'boolean') ||
      [row.when, row.exceptions].some(v => v !== undefined && (typeof v !== 'string' || v.length > 480)) ||
      (row.paths !== undefined && (!Array.isArray(row.paths) || row.paths.length > 64 || row.paths.some(v => typeof v !== 'string' || v.length > 1024))) ||
      (row.keywords !== undefined && (!Array.isArray(row.keywords) || row.keywords.length > 8 ||
        row.keywords.some(v => typeof v !== 'string' || !v.trim() || v.length > 40 || /[\p{Cc}]/u.test(v)))) ||
      (row.replaces !== undefined && (!object(row.replaces) || Object.keys(row.replaces).some(key => key !== 'id' && key !== 'rev') ||
        typeof row.replaces.id !== 'string' || !row.replaces.id.trim() ||
        !Number.isSafeInteger(row.replaces.rev) || Number(row.replaces.rev) < 1)))
    throw new StoreError('invalid_input')
  return {
    ...(row.subject !== undefined && { subject: row.subject.trim() }),
    ...(reviewedContext in row && { [reviewedContext]: row[reviewedContext] as UserSource['assistantContext'] }),
    ...(reviewedGeneral in row && row[reviewedGeneral] === true && { [reviewedGeneral]: true }),
    usage: row.kind !== 'fact' && row.usage === 'proactive' && !row.sensitive ? 'proactive' : 'on_demand',
    scope: row.scope, kind: row.kind, topic: row.topic.trim(), user_quote: row.user_quote, action: row.action.trim(),
    when: (row.when as string | undefined) ?? '', exceptions: (row.exceptions as string | undefined) ?? '',
    paths: (row.paths as string[] | undefined) ?? [],
    // Older models included this flag. Repository decisions come from the verified instruction snapshot.
    conflicts_with_repo_guidance: false,
    sensitive: row.sensitive === true,
    keywords: [...new Set((row.keywords as string[] | undefined)?.map(k => k.trim()) ?? [])],
    ...(row.replaces ? { replaces: { id: row.replaces.id as string, rev: Number(row.replaces.rev) } } : {}),
  }
}

export function parseCandidates(input: unknown) {
  return candidateRows(input).map(parseCandidate)
}

export function skipsCandidate(row: SemanticCandidate) {
  return skipsAutomaticMemory([row.user_quote, row.action, row.when, row.exceptions, row.topic, row.subject, ...row.keywords, ...row.paths].join(' '))
}

export function semanticDraft(row: SemanticCandidate, draft: DraftItem, previous?: Rule): DraftItem {
  const sensitive = row.sensitive || previous?.sensitive === true
  return {
    ...draft, kind: row.kind, semanticTopic: previous?.semanticTopic ?? row.topic,
    ...(row.subject && { subject: previous?.subject ?? row.subject }),
    slot: previous?.slot ?? semanticSlot(row.scope, row.topic, row.subject, draft),
    keywords: row.keywords, sensitive,
    usage: sensitive ? 'on_demand' : previous?.usageOverride ? previous.usage : row.usage,
    ...(previous?.usageOverride && { usageOverride: true }),
    ...(row.scope === 'global' && { hard: undefined, guidance: undefined }),
  }
}

// The model supplies the applicable occasion. Only independent, evidenced scopes may
// coexist under one topic; an omitted qualifier cannot establish a separate context.
export function separateContexts(a: DraftItem, b: DraftItem) {
  const named = (item: DraftItem) => item.when && (item.user_quote.includes(item.when) ||
    (object(item.source) && Number.isSafeInteger(item.source.assistantContextSeq)))
  if (a.when !== b.when && named(a) && named(b)) return true
  return a.paths.length > 0 && b.paths.length > 0 && a.paths.every(p => b.paths.every(q =>
    p !== '.' && q !== '.' && p !== q && !p.startsWith(q + '/') && !q.startsWith(p + '/')))
}

// Normalize semantically equivalent wording only after the reviewer saw both
// sets of qualifiers. Adding or dropping a condition still reaches the store as
// a scope change. Paths keep their filesystem-based validation in prepareItems.
export function reviewedQualifiers(row: Pick<SemanticCandidate, 'when' | 'exceptions'>,
  target: { when?: string; exceptions?: string } | undefined, equivalent: unknown) {
  const { when, exceptions } = row
  if (!target || equivalent !== true) return { when, exceptions }
  return {
    when: when && target.when ? target.when : when,
    exceptions: exceptions && target.exceptions ? target.exceptions : exceptions,
  }
}

const sameContext = (a: DraftItem, b: DraftItem) =>
  a.when === b.when && a.exceptions === b.exceptions && isDeepStrictEqual(a.paths, b.paths)

// A newly assessed action can revise a confirmed action under the same repository authority.
function sameGuidanceForRevision(previous: unknown, next: unknown) {
  if (isDeepStrictEqual(previous, next)) return true
  if (!object(previous) || !object(next) || previous.status !== 'clear' || next.status !== 'clear') return false
  const { assessmentKey: oldActionKey, ...oldAuthority } = previous
  const { assessmentKey: newActionKey, ...newAuthority } = next
  return typeof newActionKey === 'string' && isDeepStrictEqual(oldAuthority, newAuthority)
}

export function sameSemanticContent(a: DraftItem, b: DraftItem) {
  return sameContext(a, b) && a.action === b.action && a.kind === b.kind &&
    (a.usage ?? 'on_demand') === (b.usage ?? 'on_demand') && Boolean(a.sensitive) === Boolean(b.sensitive) &&
    isDeepStrictEqual(a.hard, b.hard) && isDeepStrictEqual(a.guidance, b.guidance) &&
    isDeepStrictEqual(a.localException, b.localException)
}

/** An ID selects an existing entry inside its authorized domain. Supplied labels
 * can confirm its identity but cannot redirect the reference to a different topic. */
export function targetMismatch(row: SemanticCandidate, target: Rule) {
  if (!target.semanticTopic || ![target.semanticTopic, ...(target.keywords ?? [])]
    .some(label => normalizeLabel(label) === normalizeLabel(row.topic))) return 'topic_mismatch'
  if (row.subject !== undefined && normalizeLabel(row.subject) !== normalizeLabel(target.subject ?? '')) return 'subject_mismatch'
  if (target.kind !== row.kind) return 'kind_mismatch'
}

type SemanticPlan = { item: DraftItem; previous?: Rule } | { reason: string }

export function planSemantic(row: SemanticCandidate, prepared: DraftItem, matches: Rule[],
  target: Rule | undefined, background: boolean, hasVerifiedSelection = false): SemanticPlan {
  const applicable = matches.filter(head => sameContext(head, prepared))
  if (target && !sameContext(target, prepared)) return { reason: 'context_mismatch' }
  if (applicable.length > 1) return { reason: 'ambiguous_topic' }
  const previous = target ?? applicable[0]
  if (!previous && matches.some(head => !separateContexts(head, prepared))) return { reason: 'replacement_required' }
  const canonical = previous ?? matches[0]
  const item = semanticDraft(canonical ? { ...row, topic: canonical.semanticTopic!, subject: canonical.subject } : row,
    prepared, previous)

  if (previous && !row.replaces && !item.sensitive) item.usage = previous.usage
  if (row[reviewedGeneral] && row.kind !== 'fact' && item.usage === 'proactive' &&
      !item.sensitive && !item.when) item.generalAcrossTasks = true
  if (previous && sameSemanticContent(previous, item)) {
    // Preserve a trusted prior decision on replay. Promote an unprotected legacy
    // head only when this new reviewed quote can itself support the saved action.
    if (previous.generalAcrossTasks) item.generalAcrossTasks = true
    else if (previous.channel !== 'automatic' || previous.pinned || previous.usageOverride ||
        previous.quoteType !== 'user_quote' || previous.localException ||
        (!row.user_quote.includes(row.action) && !hasVerifiedSelection)) delete item.generalAcrossTasks
    item.keywords = previous.keywords
    return { item, previous }
  }
  if (previous && !target) return { reason: 'replacement_required' }
  // This is source integrity, not an entailment test. The semantic extractor
  // selects the asserted current value, speaker and qualifiers from the full input.
  if (!row.user_quote.includes(row.action) && !hasVerifiedSelection) return { reason: 'insufficient_evidence' }

  if (previous && background && (previous.channel !== 'automatic' || previous.pinned ||
      previous.quoteType !== 'user_quote' || previous.usageOverride || previous.localException ||
      (previous.usage ?? 'on_demand') !== (item.usage ?? 'on_demand') ||
      !sameGuidanceForRevision(previous.guidance, item.guidance) ||
      !isDeepStrictEqual((item.hard as {branch?: string} | undefined)?.branch,
        (previous.hard as {branch?: string} | undefined)?.branch)))
    return { reason: 'protected_revision' }

  if (previous) {
    // Retain the topic's aliases across updates. Avoid indexing the obsolete value.
    item.keywords = [...new Set([...(previous.keywords ?? []).filter(k => !previous.action.includes(k) || item.action.includes(k)),
      ...row.keywords])].slice(0, 8)
  } else if (canonical) {
    item.keywords = [...new Set([...(canonical.keywords ?? []), ...row.keywords])].slice(0, 8)
    if (matches.some(head => head.sensitive)) {
      item.sensitive = true
      item.usage = 'on_demand'
      delete item.generalAcrossTasks
    }
  }
  return { item, previous }
}
