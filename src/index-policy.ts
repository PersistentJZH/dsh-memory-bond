import { prompts, type PromptLanguage } from './prompt-copy.ts'
import { normalizeLabel } from './personal.ts'
import { searchWords } from './search-words.ts'

export interface IndexRule {
  id: string
  rev: number
  familyId: string
  slot?: string
  usage?: string
  sensitive?: boolean
  subject?: string
  semanticTopic?: string
  keywords?: string[]
  kind?: string
  confirmedAt: number
  pinned?: boolean
  paths: string[]
  action: string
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

export function taskMatcher(task: string | string[]) {
  const terms = typeof task === 'string' ? taskTerms(task) : task
  if (!terms.length) return
  const patterns = terms.sort((a, b) => b.length - a.length).map(word => {
    const literal = word.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
    return /\p{Script=Han}/u.test(word) ? literal : '\\b' + literal + '\\b'
  })
  return new RegExp(patterns.join('|'), 'gu')
}

function taskHints<T extends IndexRule>(candidates: T[], matcher: RegExp | undefined, keepUnmatched: boolean) {
  const ranked = candidates.map(row => {
    const lazy = row.usage !== 'proactive'
    const labels = [row.semanticTopic, ...(row.keywords ?? []), ...(lazy ? [] : [row.when])]
    const text = normalizeLabel(labels.filter(Boolean).join(' '))
    const matches = [...new Set(matcher ? text.match(matcher) : [])]
    // On-demand metadata may itself contain a value. Only echo terms already in the user's message.
    const trigger = lazy ? matches.join(' ') : oneline([row.subject, row.when].filter(Boolean).join(' '))
    return { row, score: matches.length, trigger }
  }).filter(({ row, score, trigger }) => trigger && (score || (keepUnmatched && row.usage === 'proactive')))
    .sort((a, b) => b.score - a.score || a.row.id.localeCompare(b.row.id))
  const threshold = (ranked[0]?.score ?? 0) * 0.6
  return ranked.filter(entry => entry.row.usage === 'proactive' || entry.score >= threshold)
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
    oneline(row.action) +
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
  currentTask?: () => RegExp | undefined,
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
  if (!fits([...lines, ...(rows.length ? [searchHint] : [])]) && lines.length) lines = [copy.invalid]
  if (!fits(lines)) return { text: '', included, overflow: [...rows] }
  const groups = new Map<string, T[]>()
  let proactiveCount = 0
  for (const row of rows) {
    if (lazy.has(row)) continue
    // One more than the row budget proves the complete index cannot fit, even
    // if all remaining unexamined rules have become inapplicable.
    if (++proactiveCount <= maxRows + 1) recheck?.add(row)
    const group = groups.get(row.familyId)
    if (group) {
      // Removing a variant can change its family's priority or make it fit.
      recheck?.add(group[0])
      recheck?.add(row)
      group.push(row)
    }
    else groups.set(row.familyId, [row])
  }
  const ordered = [...groups]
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
  if (!onDemand.length && lines.length + proactiveCount <= maxRows) {
    const all = ordered.flatMap(entry => entry.group)
    const complete = [...lines, ...all.map(row => render(row, language))]
    if (fits(complete)) return { text: complete.join('\n'), included: all, overflow }
  }
  const matcher = currentTask?.()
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
  const hintCandidates = overflowHints === false ? [] :
    onDemand.filter(row => !row.sensitive && !row.localException && row.semanticTopic)
  for (const { group } of ordered) {
    const candidates = lines.length + group.length + 1 <= maxRows ? group.map(row => render(row, language)) : undefined
    if (candidates && fits([...lines, ...candidates, searchHint])) {
      included.push(...group)
      lines.push(...candidates)
    } else {
      overflow.push(...group)
      if (overflowHints !== false && group.length === 1 && group[0].when && !group[0].localException)
        hintCandidates.push(group[0])
    }
  }
  if (overflow.length) {
    // Use spare bytes in the existing lookup line. A pointer never displaces a full
    // agreement or separates a family of variants, and is not a delivery of the rule.
    const hints: string[] = []
    let lookup = searchHint
    const candidates = hintCandidates.length
      ? taskHints(hintCandidates, matcher, overflowHints === true) : []
    for (const { row, trigger } of candidates) {
      // Even a skipped, oversized hint may set the relevance cutoff for later hints.
      recheck?.add(row)
      // A user-authored trigger can itself quote a revision. Reserve bracketed
      // references on this line for the pointers actually selected by Bond.
      const hint = trigger.replace(/\[(?=mem-[\da-f-]+@\d+\])/giu, '［') + ' [' + row.id + '@' + row.rev + ']'
      const withHint = copy.lookupPrefix + [...hints, hint].join(copy.separator) + copy.lookupEnd + searchHint
      if (!fits([...lines, withHint])) continue
      hints.push(hint)
      lookup = withHint
      if (hints.length === 2) break
    }
    lines.push(lookup)
  }
  return { text: lines.join('\n'), included, overflow }
}

/** Recognize only Bond's own localized lookup line in an admitted runtime context. */
export function indexHintRefs(line: string) {
  const copy = Object.values(prompts).find(copy =>
    line.startsWith(copy.lookupPrefix) && line.endsWith(copy.lookupEnd + copy.lookup))
  if (!copy) return []
  return Array.from(line.matchAll(/\[(mem-[\da-f-]+)@(\d+)\]/giu), m => ({ id: m[1], rev: Number(m[2]) }))
}
