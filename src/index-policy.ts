import { prompts, type PromptLanguage } from './prompt-copy.ts'
import { isPersonalSlot, isSemanticSlot, normalizeLabel } from './personal.ts'
import { searchWords } from './search-words.ts'
import { memoryStatement } from './memory-statement.ts'

export interface IndexRule {
  id: string
  rev: number
  familyId: string
  slot?: string
  usage?: string
  usageOverride?: boolean
  channel?: string
  provenance?: unknown
  generalAcrossTasks?: boolean
  sensitive?: boolean
  subject?: string
  semanticTopic?: string
  keywords?: string[]
  kind?: string
  confirmedAt: number
  pinned?: boolean
  paths: string[]
  action: string
  statement?: string
  when: string
  exceptions: string
  localException?: { environment: string; scope: string; machine: string }
  guidance?: { path?: string }
  hard?: { branch?: string }
}
export interface IndexLimits {
  maxRows?: number
  maxTokens?: number
  overflowHints?: boolean
}
// UTF-8 byte length upper-bounds byte-BPE token count without a model tokenizer.
export const provisionalLimits = { maxRows: 16, maxTokens: 2048 } as const
const oneline = (s: string): string => s.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim()

// Common task framing (e.g. "run this in the repository") supplies no topic.
const generic = new Set('这个 本仓 本项目 仓库 项目 如何 怎么 什么 哪个 一下 帮我 请问 需要 改动 运行 执行 检查 当前 使用 repo repository project run use this that please should when which changes check'.split(' '))

export function taskTerms(task: string) {
  return [...new Set(searchWords(normalizeLabel(task.slice(0, 2048))))]
    .filter(word => !generic.has(word) && (word.length > 1 || /^\p{Script=Latin}$/u.test(word))).slice(0, 48)
}

// These words describe the request or the presence of a preference. They do
// not identify what the choice concerns. Keep them out of passive pointers.
const hintFraming = new Set((
  'i me my mine our we us you your he she it its on as if all any only before after with from by or ' +
  'will can would could must have has had be am are was were do does did not no without some more very than ' +
  'like likes dislike dislikes love hate prefer prefers preference preferences want wants avoid need recommend recommendations ' +
  'suggest suggestions choose choice choices option options answer answers best good help something ' +
  'this that those these their them into over about through between around out off set one because due ' +
  'always usually mostly just so such rather try trying interested interest looking kind type ' +
  '哪些 希望 想要 喜欢 更喜欢 偏好 选择 选项 推荐 可以 这个 那个 本人'
).split(' '))

// FTS stores complete ICU words. Expand the query instead of requiring a
// migration or letting a prefix like "art" match unrelated words such as "article".
export function hintWordForms(terms: string[]) {
  const forms = new Map<string, string>()
  for (const term of terms) {
    if (hintFraming.has(term) || generic.has(term) || !/\p{L}/u.test(term) ||
        /^[a-z]+['’](?:m|re|d|ll|ve|s|t)$/u.test(term)) continue
    forms.set(term, term)
    if (!/^[a-z]{3,32}$/u.test(term)) continue
    const alternatives: string[] = []
    if (/ies$/u.test(term)) alternatives.push(term.slice(0, -3) + 'y')
    else if (/(?:ches|shes|xes|sses|zes)$/u.test(term)) alternatives.push(term.slice(0, -2))
    else if (/s$/u.test(term) && !/(?:ss|us|is|ics|news|series|species)$/u.test(term)) alternatives.push(term.slice(0, -1))
    else if (/[^aeiou]y$/u.test(term)) alternatives.push(term.slice(0, -1) + 'ies')
    else alternatives.push(term + (/(?:ch|sh|x|s|z)$/u.test(term) ? 'es' : 's'))
    if (term.endsWith('ing') && term.length >= 6) {
      const base = term.slice(0, -3)
      alternatives.push(base, base + 'e')
      if (/([^aeiou])\1$/u.test(base)) alternatives.push(base.slice(0, -1))
    } else if (!term.endsWith('s')) {
      const base = term.endsWith('e') && !term.endsWith('ee') ? term.slice(0, -1) : term
      alternatives.push(base + 'ing')
      if (/^[^aeiou]*[aeiou][b-df-hj-npr-tv-z]$/u.test(term)) alternatives.push(term + term.at(-1) + 'ing')
    }
    for (const form of alternatives) if (!forms.has(form) && !hintFraming.has(form)) forms.set(form, term)
  }
  return forms
}

const writing = new Set('写 拟 拟定 草拟 拟写 撰写 编写 起草 write writing draft drafting'.split(' '))
const negations = new Set('不 不要 没 没有 未 无 非 not non without'.split(' '))

function wordForm(term: string) {
  if (writing.has(term)) return 'write'
  if (/^[a-z]{3,}s$/u.test(term) && !/(?:ss|us|is|ics|news|series|species)$/u.test(term))
    return term.endsWith('ies') ? term.slice(0, -3) + 'y' : term.slice(0, -1)
  return term
}

function contextWords(text: string) {
  const tokens = searchWords(normalizeLabel(text))
  const words: string[] = []
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    // Keep a modifier attached to its object. "non-technical" must never match
    // "technical" just because the segmenter emitted both as separate words.
    if (negations.has(token) && i + 1 < tokens.length) words.push(token + ' ' + wordForm(tokens[++i]))
    else words.push(wordForm(token))
  }
  return words
}

export function taskMatcher(task: string, terms = taskTerms(task)) {
  if (!terms.length) return
  const patterns = terms.sort((a, b) => b.length - a.length).map(word => {
    const literal = word.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
    return /\p{Script=Han}/u.test(word) ? literal : '\\b' + literal + '\\b'
  })
  // Exact segments preserve short qualifiers and compound endings (e.g. 非 and 片)
  // which are too noisy by themselves for ranking or search hints.
  const words = new Set(contextWords(task.slice(0, 2048)).slice(0, 256))
  return { pattern: new RegExp(patterns.join('|'), 'gu'), words, hintForms: hintWordForms(terms) }
}

// Terms that introduce an occasion do not identify its subject matter.
const framing = new Set((
  'i me my our we you your it its on as if all any each every only before after during while with from by ' +
  'will can would must have has be am are was were do does 本 当 为 给 每 仅 本次 这次 每次 所有 任何 ' +
  '以后 之前 之后 时候 我们 你们 可以 面向'
).split(' '))

const occasionTerms = (text: string) => [...new Set(contextWords(text))]
  .filter(term => !generic.has(term) && !framing.has(term))

export function usesAutomaticApplicability(row: Pick<IndexRule, 'channel' | 'provenance' | 'slot'>) {
  // Restoring an automatic version creates a manual receipt. Portable records
  // can have a semantic slot without the original write channel.
  return row.channel === 'automatic' || row.provenance === 'restored_automatic' ||
    (row.channel === undefined && isSemanticSlot(row.slot))
}

function appliesToTask(row: IndexRule, words?: ReadonlySet<string>) {
  if (row.pinned || row.usageOverride) return true
  // Editing a saved semantic rule, or restoring its earlier version, preserves its trigger.
  const editedCondition = row.channel === 'owner_card' && isSemanticSlot(row.slot) && Boolean(row.when.trim())
  if (!usesAutomaticApplicability(row) && !editedCondition) return true
  if (row.when.trim()) {
    if (!words) return false
    const terms = occasionTerms(row.when)
    // A shared audience establishes only one part of "briefings for new hires".
    // Leave the body searchable until the task supports the whole occasion.
    return terms.length > 0 && terms.every(term => words.has(term))
  }
  if (row.generalAcrossTasks === true || !isSemanticSlot(row.slot) || !row.slot.startsWith('project.') ||
      (row.kind !== 'rule' && row.kind !== 'preference')) return true
  // Older project rows did not distinguish standing instructions from a single
  // deliverable. Offer a body on a specific topical match without editing its source.
  if (!words || !row.semanticTopic) return false
  const topic = occasionTerms(row.semanticTopic)
  const hits = topic.filter(term => words.has(term)).length
  if (!hits) return false
  if (hits === topic.length || (hits >= 2 && hits > topic.length / 2)) return true
  return (row.keywords ?? []).some(alias => {
    const terms = occasionTerms(alias)
    return terms.length >= 2 && terms.every(term => words.has(term))
  })
}

function taskHints<T extends IndexRule>(candidates: T[], task: ReturnType<typeof taskMatcher>, keepUnmatched: boolean) {
  const matchesIn = (text: string) => [...new Set(searchWords(normalizeLabel(text))
    .map(word => task?.hintForms.get(word)).filter((term): term is string => term !== undefined))]
  return candidates.map(row => {
    const lazy = row.usage !== 'proactive'
    const labels = [row.semanticTopic, ...(row.keywords ?? []), ...(lazy ? [] : [row.when])]
    const text = normalizeLabel(labels.filter(Boolean).join(' '))
    let matches = lazy ? matchesIn(text) : [...new Set(task ? text.match(task.pattern) : [])]
    let score = matches.length
    // A broad topic may omit concrete alternatives mentioned in a saved taste.
    // Only use the speaker's unrestricted personal preference for this fallback.
    // Facts, named people's preferences and owner-overridden rows use labels only.
    if (lazy && !score && row.kind === 'preference' && isPersonalSlot(row.slot) &&
        (!row.subject || row.subject === 'self') && !row.usageOverride && !row.when && task) {
      const actionMatches = matchesIn(row.action).filter(term => term.length > 1)
      // Two inflections of the same word are one piece of evidence.
      const independent = new Set<string>()
      matches = actionMatches.filter(term => {
        if (independent.has(term)) return false
        for (const other of hintWordForms([term]).keys()) independent.add(other)
        return true
      })
      score = matches.length < 2 ? 0 : 0.6 + Math.min(matches.length, 4) * 0.08
    }
    // Even a body-assisted pointer emits only the user's *current* words, and
    // never the stored choice, its polarity, the full topic or the saved wording.
    const trigger = lazy ? matches.join(' ') : oneline([row.subject, row.when].filter(Boolean).join(' '))
    return { row, score, trigger }
  }).filter(({ row, score, trigger }) => trigger && (score || (keepUnmatched && row.usage === 'proactive')))
}

function render(row: IndexRule, language: PromptLanguage): string {
  const copy = prompts[language]
  const scopes = [...row.paths, ...(row.hard?.branch ? [copy.branch + row.hard.branch] : [])]
  const topic = oneline(row.semanticTopic ?? '')
  const applicability = oneline(row.when)
  const when = [
    scopes.map(oneline).join(copy.separator),
    oneline(row.subject ?? ''),
    topic && !normalizeLabel(applicability).includes(normalizeLabel(topic)) ? topic : '',
    applicability,
  ]
    .filter(Boolean)
    .join(' ')
  const exception = row.localException
  const path = oneline(row.guidance?.path ?? copy.repo)
  const local = !exception ? '' : language === 'zh'
    ? `；本机覆盖 ${path} 的默认项（${oneline(exception.environment)}；${oneline(exception.scope)}）`
    : ` · local override of ${path} (${oneline(exception.environment)}, ${oneline(exception.scope)})`
  return (
    (when || copy.standing) +
    ' → ' +
    oneline(row.statement ? memoryStatement(row, language, true) : row.action) +
    (row.exceptions ? copy.except + oneline(row.exceptions) : '') +
    local +
    ' [' +
    row.id +
    '@' +
    row.rev +
    ']'
  )
}

export function indexLimits(limits: IndexLimits = {}) {
  const maxRows = limits.maxRows ?? provisionalLimits.maxRows
  const maxTokens = limits.maxTokens ?? provisionalLimits.maxTokens
  // Even the smallest configuration must fit the bounded historical invalidation and the overflow entry.
  if (
    !Number.isSafeInteger(maxRows) ||
    maxRows < 2 ||
    !Number.isSafeInteger(maxTokens) ||
    maxTokens < Math.max(...Object.values(prompts).map(copy => Buffer.byteLength(copy.invalid + '\n' + copy.lookup)))
  )
    throw new Error('invalid_index_budget')
  if (limits.overflowHints !== undefined && typeof limits.overflowHints !== 'boolean')
    throw new Error('invalid_index_budget')
  return { maxRows, maxTokens, overflowHints: limits.overflowHints }
}

export function buildIndex<T extends IndexRule>(
  rows: readonly T[],
  revokedIds: readonly string[],
  limits: IndexLimits = {},
  currentTask?: () => ReturnType<typeof taskMatcher>,
  language: PromptLanguage = 'zh',
  // Rows whose eligibility can change this prompt when other rows are omitted.
  recheck?: Set<T>,
) {
  const copy = prompts[language]
  const searchHint = copy.lookup
  const { maxRows, maxTokens, overflowHints } = indexLimits(limits)
  const fits = (lines: string[]): boolean =>
    lines.length <= maxRows && Buffer.byteLength(lines.join('\n')) <= maxTokens
  const included: T[] = [],
    overflow: T[] = []
  const onDemand = rows.filter(row => row.usage !== 'proactive' || row.sensitive)
  const lazy = new Set(onDemand)
  overflow.push(...onDemand)
  let lines = [...new Set(revokedIds)].sort().map((id) => '[' + id + '] ' + copy.withdrawn)
  if (!fits(lines)) lines = [copy.invalid]
  const groups = new Map<string, T[]>()
  for (const row of rows) {
    if (lazy.has(row)) continue
    const group = groups.get(row.familyId)
    if (group) {
      // Removing a variant can change its family's priority or make it fit.
      recheck?.add(group[0])
      recheck?.add(row)
      group.push(row)
    }
    else groups.set(row.familyId, [row])
  }
  const task = currentTask?.()
  const matcher = task?.pattern
  let proactiveCount = 0
  const ordered = [...groups]
    .filter(([, group]) => {
      if (currentTask && !group.some(row => appliesToTask(row, task?.words))) {
        overflow.push(...group)
        return false
      }
      for (const row of group) {
        if (++proactiveCount <= maxRows + 1) recheck?.add(row)
      }
      return true
    })
    .map(([family, group]) => ({
      family,
      group: group.sort((a, b) => a.id.localeCompare(b.id)),
      pinned: group.some((rule) => rule.pinned),
      confirmed: group.reduce((latest, rule) => Math.max(latest, rule.confirmedAt), 0),
      relevance: 0,
    }))
    .sort(
      (a, b) =>
        Number(b.pinned) - Number(a.pinned) ||
        b.confirmed - a.confirmed ||
        a.family.localeCompare(b.family),
    )
  const hints = overflowHints === false || !task ? [] : taskHints(
    onDemand.filter(row => !row.sensitive && !row.localException && row.semanticTopic), task, false)
  // Unrelated records remain searchable without taking a row away from matching agreements or withdrawals.
  if (!hints.length && lines.length + proactiveCount <= maxRows) {
    const all = ordered.flatMap(entry => entry.group)
    const complete = [...lines, ...all.map(row => render(row, language))]
    if (fits(complete)) return { text: complete.join('\n'), included: all, overflow }
  }
  if (!fits([...lines, searchHint])) lines = [copy.invalid]
  // When all full agreements fit, keep the stable prompt order across requests.
  // Under pressure, reserve the remaining room for the current task before recency.
  if (matcher && (lines.length + proactiveCount + 1 > maxRows ||
    !fits([...lines, ...ordered.flatMap(({group}) => group.map(row => render(row, language))), searchHint]))) {
    for (const entry of ordered) {
      for (const row of entry.group) {
        const labels = [row.subject, row.semanticTopic, ...(row.keywords ?? []), row.when, ...row.paths]
        const matched = new Set(normalizeLabel(labels.filter(Boolean).join(' ')).match(matcher) ?? [])
        entry.relevance = Math.max(entry.relevance, matched.size)
      }
    }
    ordered.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.relevance - a.relevance ||
      b.confirmed - a.confirmed || a.family.localeCompare(b.family))
  }
  let budgetOverflow = false
  const budgetHints: T[] = []
  for (const { group } of ordered) {
    const candidates = lines.length + group.length + 1 <= maxRows ? group.map(row => render(row, language)) : undefined
    if (candidates && fits([...lines, ...candidates, searchHint])) {
      included.push(...group)
      lines.push(...candidates)
    } else {
      overflow.push(...group)
      budgetOverflow = true
      if (overflowHints !== false && group.length === 1 && group[0].when && !group[0].localException)
        budgetHints.push(group[0])
    }
  }
  if (budgetOverflow || hints.length) {
    const ranked = hints.concat(taskHints(budgetHints, task, overflowHints === true))
      .sort((a, b) => b.score - a.score || a.row.id.localeCompare(b.row.id))
    const threshold = (ranked[0]?.score ?? 0) * 0.6
    const pointers: string[] = []
    let lookup = searchHint
    for (const { row, score, trigger } of ranked) {
      if (row.usage !== 'proactive' && score < threshold) continue
      // Even a skipped, oversized hint may set the relevance cutoff for later hints.
      recheck?.add(row)
      // A user-authored trigger can itself quote a revision. Reserve bracketed
      // references on this line for the pointers actually selected by Bond.
      const hint = trigger.replace(/\[(?=mem-[\da-f-]+@\d+\])/giu, '［') + ' [' + row.id + '@' + row.rev + ']'
      const withHint = copy.lookupPrefix + [...pointers, hint].join(copy.separator) + copy.lookupEnd + searchHint
      if (!fits([...lines, withHint])) continue
      pointers.push(hint)
      lookup = withHint
      if (pointers.length === 2) break
    }
    lines.push(lookup)
  }
  return { text: lines.join('\n'), included, overflow }
}

/** Recognize only Bond's own localized lookup line in an admitted runtime context. */
export function indexHintRefs(line: string) {
  // Persisted turns can contain a pointer produced by the earlier lookup wording.
  const recognized = (['en', 'zh'] as const).some(language => {
    const copy = prompts[language]
    const previous = language === 'en' ? 'For missing details use project_memory_search.' : '所需细节未列出时先查 project_memory_search。'
    return line.startsWith(copy.lookupPrefix) && [copy.lookup, previous].some(suffix => line.endsWith(copy.lookupEnd + suffix))
  })
  if (!recognized) return []
  return Array.from(line.matchAll(/\[(mem-[\da-f-]+)@(\d+)\]/giu), m => ({ id: m[1], rev: Number(m[2]) }))
}
