import { skipsAutomaticMemory } from './automatic.ts'
import { isDeepStrictEqual } from 'node:util'
import { normalizeLabel, semanticSlot, validLabel } from './personal.ts'
import { searchWords } from './search-words.ts'
import type { ProposalFields, UserSource } from './policy.ts'
import { reviewedContext, reviewedGeneral } from './retention.ts'
import { StoreError, type DraftItem, type Ref, type Rule } from './store.ts'

// Like the retention verdict, this field can only be supplied by an internal
// reviewer. A chat model cannot smuggle a display sentence into a JSON proposal.
export const reviewedStatement = Symbol('reviewedStatement')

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
  [reviewedStatement]?: string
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
    ...(reviewedStatement in row && typeof row[reviewedStatement] === 'string' && { [reviewedStatement]: row[reviewedStatement] }),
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

// These cues catch clear reversals without requiring a paraphrase to repeat every word.
const negativePreference = /不(?!少|错)|没|无|(?<!特)别|勿|拒绝|禁止|讨厌|反感|厌恶|避免|\b(?:not|never|without|avoids?|dislikes?|hates?)\b|n['’]t\b/iu
const preferenceQualifiers = [
  negativePreference,
  /少一点|少一些|减少|轻一点|淡一点|\b(?:less|fewer|lighter)\b/iu,
  /总是|每次|每回|一律|始终|必须|永远|绝不|从不|从未|\b(?:always|every|never|must)\b/iu,
  /一般|通常|平时|往往|经常|常常|多数时候|大多数|\b(?:usually|generally|normally|often|typically)\b/iu,
  /偶尔|有时|有时候|很少|\b(?:sometimes|occasionally|rarely)\b/iu,
  /仅|只(?:在|要|想|用|有|吃|喝|选|限)|\bonly\b/iu,
  /最喜欢|特别喜欢|非常|强烈|\b(?:strongly|very|favo[u]?rite)\b/iu,
  /最多|至多|不超过|\b(?:at most|no more than|up to)\b/iu,
  /最少|至少|不少于|\b(?:at least|no fewer than)\b/iu,
]
const preferenceFraming = new Set(('用户 本人 偏好 喜好 喜欢 希望 一点 一些 少 就 行 一般 通常 偶尔 ' +
  'i me my mine we us our ours you your yours he him his she her hers they them their theirs it its ' +
  'user users prefer prefers like likes usually less').split(' '))
const auxiliary = new Set('do does did have has had be am is are was were will would can could should may might must'.split(' '))
// Coordinating conjunctions split choices so "like coffee and dislike tea" cannot
// be validated as one negative phrase. A fragment without its own predicate
// inherits the previous choice's polarity, except across a contrast: "dislikes
// coffee but tea is great" must not inherit "dislikes".
const choiceDelimiter = /([，。；,;!?！？、]|\b(?:and|but|or|nor|yet)\b|以及|和|但|但是|而|却|不过|\.(?=\s|$))/u
const contrastDelimiter = /^(?:but|yet|但|但是|却|不过|而)$/u
const wholeDelimiter = new RegExp('^(?:' + choiceDelimiter.source + ')$', 'u')
// Whole tokens only: "gloves" must stay an object rather than matching "love".
const predicateWord = /^(?:喜爱|热爱|偏好|偏爱|喜欢|讨厌|反感|厌恶|拒绝|希望|想要|爱|恨|prefers?|preferred|likes?|liked|loves?|loved|enjoys?|enjoyed|wants?|wanted|hates?|hated|dislikes?|disliked|avoids?|avoided|adores?|adored|favou?rs?|favou?red)$/iu
// Whole tokens only: an object such as 不锈钢 must stay a choice anchor.
const negationWord = /^(?:not|never|without|no|n['’]t|don['’]?t|doesn['’]?t|didn['’]?t|isn['’]?t|aren['’]?t|wasn['’]?t|weren['’]?t|won['’]?t|wouldn['’]?t|can['’]?t|cannot|couldn['’]?t|shouldn['’]?t|不|没|没有|无|别|勿|非|未|从不|从未|(?:我|你|他|她|它|我们|你们|他们|她们|都|也|还|并)(?:不|没))$/iu
// Only the chosen object is a choice anchor. Predicates, pronouns, negations and
// auxiliaries otherwise hide a swapped object by matching themselves.
const isAnchor = (word: string) => !preferenceFraming.has(word) && !predicateWord.test(word) &&
  !negationWord.test(word) && !auxiliary.has(word)
// Limited to plural/comparative suffixes: "port" must not cover "portals".
function phraseCovers(words: Set<string>, token: string) {
  if (words.has(token)) return true
  if (!/^[a-z]+$/u.test(token)) return false
  for (const word of words) {
    if (!/^[a-z]+$/u.test(word) || word.length <= token.length) continue
    if (!word.startsWith(token)) continue
    const suffix = word.slice(token.length)
    if (suffix === 's' || suffix === 'es' || suffix === 'er' || suffix === 'est') return true
    if (token.endsWith('e') && (word === token.slice(0, -1) + 'er' || word === token.slice(0, -1) + 'est')) return true
    if (token.endsWith('y') && (word === token.slice(0, -1) + 'ier' || word === token.slice(0, -1) + 'iest')) return true
  }
  return false
}
function choicePhrases(text: string) {
  let inherited = false
  let contrast = false
  const phrases: { words: Set<string>; anchors: string[]; negative: boolean }[] = []
  for (const part of text.toLowerCase().split(choiceDelimiter)) {
    if (!part) continue
    if (wholeDelimiter.test(part)) {
      if (contrastDelimiter.test(part)) contrast = true
      continue
    }
    const words = searchWords(part)
    const local = negativePreference.test(part)
    const independent = local || words.some(word => predicateWord.test(word))
    const negative: boolean = independent ? local : contrast ? false : inherited
    if (independent || contrast) inherited = negative
    contrast = false
    phrases.push({
      words:new Set(words),
      anchors:words.filter(isAnchor),
      negative,
    })
  }
  return phrases
}
function supportedPreference(row: SemanticCandidate, text: string) {
  // “不要 X 太重” specifies a degree. It can be faithfully restated as “少一点 X”.
  const degrees = (value: string) => value.replace(/(?:不要|别)([^，。！？,.!?]{0,24}?)太(?:重|浓|强|多)/gu, '少一点$1')
  const original = degrees([row.action, row.when, row.exceptions].join(' '))
  const summary = degrees(text)
  if (preferenceQualifiers.some(cue => cue.test(original) !== cue.test(summary))) return false
  const phrases = choicePhrases(summary)
  // A choice keeps its own polarity: reversing which object is liked and which is
  // disliked must not become a valid paraphrase. Every chosen object must appear
  // in one matching phrase, and at least one exactly: suffixes cover plurals and
  // comparatives without letting port become porter.
  return choicePhrases(degrees(row.action)).every(({ anchors, negative }) =>
    !anchors.length || phrases.some(phrase =>
      phrase.negative === negative && anchors.every(word => phraseCovers(phrase.words, word)) &&
      anchors.some(word => phrase.words.has(word))))
}

function supportedStatement(row: SemanticCandidate) {
  const text = row[reviewedStatement]?.trim()
  if (!text || text.length > 480 || /[\p{Cc}\p{Cf}]/u.test(text) || skipsAutomaticMemory(text)) return
  // Values for identity attributes already have an exact subject and topic.
  // Free wording could silently turn a chosen name into a legal name.
  if (/称呼|昵称|名字|姓名|生日|出生|身份证|证件号|\b(?:name|nickname|birthday|birth|identification|id number)\b/iu
    .test(row.topic.replace(/[_-]/gu, ' '))) return
  if (row.kind === 'preference' && !supportedPreference(row, text)) return
  // Keep the exact value, instruction, selected form label and applicability
  // visible. For ordinary prose preferences the reviewer can paraphrase freely.
  const exactAction = row.kind !== 'preference' || !row.user_quote.includes(row.action) ||
    /[`/\\]|(?:^|\s)--[\w-]+/u.test(row.action)
  const required = [row.when, row.exceptions, ...row.paths, exactAction && row.action,
    row.subject !== 'self' && row.subject !== 'project' && row.subject]
  if (required.some(value => value && !text.includes(value))) return
  // Keep the unit with its number. Compare fields individually so a neighbouring
  // field cannot supply a unit for a bare number at the end of the action.
  const quantities = (value: string): string[] => Array.from(value.matchAll(/(\d+(?:[.:/-]\d+)*)(?:[ \t]*(°[CF]|[%‰°℃℉]|\p{L}+))?/gu),
    ([, number, unit = '']) => number + (/\p{Script=Han}/u.test(unit) ? searchWords(unit)[0] ?? unit : unit))
  const evidence = [row.action, row.when, row.exceptions, ...row.paths, row.subject ?? '', row.topic].flatMap(quantities)
  const stated = quantities(text)
  if (quantities(row.action).some(n => !stated.includes(n)) || stated.some(n => !evidence.includes(n))) return
  return text
}

export function semanticDraft(row: SemanticCandidate, draft: DraftItem, previous?: Rule): DraftItem {
  const sensitive = row.sensitive || previous?.sensitive === true
  const statement = !sensitive && supportedStatement(row)
  return {
    ...draft, kind: row.kind, semanticTopic: previous?.semanticTopic ?? row.topic,
    ...(statement && { statement }),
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
      delete item.statement
    }
  }
  return { item, previous }
}
