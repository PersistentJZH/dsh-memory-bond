// Rank only the heads that have already passed the caller's scope and validity checks.
import { normalizeLabel } from './personal.ts'
import type { KeywordHit } from './search-index.ts'
import { encoderId, queryLanguages, type Encoder } from './encoder.ts'
import type { MemoryStore, Rule } from './store.ts'
import { document, language, newSearchTrace, VectorIndex, type SearchRow, type SearchTrace } from './vector-index.ts'
export { newSearchTrace, type SearchTrace } from './vector-index.ts'

export type SearchMode = 'hybrid' | 'keyword' | 'semantic'
export interface SearchOptions { subject?: string; topic?: string; scope?: 'project' | 'profile'; alternateQuery?: string }

// Rank each distinct wording in its own language and retain the strongest
// match per revision. This also admits paraphrases in a single language.
function queryVariants(query: string, options: SearchOptions) {
  const primary = normalizeLabel(query || options.topic || '')
  const alternate = normalizeLabel(options.alternateQuery ?? '')
  return primary && alternate && primary !== alternate ? [primary, alternate] : [primary]
}
export function matchingTopics(rows: SearchRow[], options: SearchOptions) {
  const subject = normalizeLabel(options.subject ?? '')
  const topic = normalizeLabel(options.topic ?? '')
  if (!topic) return []
  return rows.filter(({ rule }) =>
    (!subject || normalizeLabel(rule.subject ?? '') === subject) &&
    [rule.semanticTopic, ...(rule.keywords ?? [])].some(key => key && normalizeLabel(key) === topic))
}

export type RankedRow = SearchRow & { score: number }

function nearOrSameTopic(ranked: RankedRow[]): SearchRow[] {
  if (ranked.length < 2) return ranked
  const lead = ranked[0]
  const subject = normalizeLabel(lead.rule.subject ?? '')
  const topic = normalizeLabel(lead.rule.semanticTopic ?? '')
  const closeScore = lead.score * 0.9
  const candidates = [lead]
  for (let i = 1; i < ranked.length; i++) {
    const candidate = ranked[i]
    if (candidate.score < closeScore && (!subject || !topic)) break
    const otherSubject = normalizeLabel(candidate.rule.subject ?? '')
    if (subject && otherSubject && subject !== otherSubject) continue
    // A shared explicit identity can connect alternatives even if only one wording scored highly.
    if (candidate.score >= closeScore ||
        (subject === otherSubject && topic === normalizeLabel(candidate.rule.semanticTopic ?? ''))) candidates.push(candidate)
  }
  return candidates
}

// The caller has narrowed these rows to competing scores or an explicit topic/alias.
export function structuredConditionCandidates(rows: SearchRow[]): SearchTrace['conditionCandidates'] {
  if (rows.length < 2) return
  const lead = rows[0].rule
  const pathKey = (paths: string[]) => JSON.stringify([...new Set(paths)].sort())
  const leadPaths = pathKey(lead.paths)
  let differentAction = false
  let differentConditions = false
  for (let i = 1; i < rows.length; i++) {
    const { rule } = rows[i]
    differentAction ||= rule.action.trim() !== lead.action.trim()
    differentConditions ||= rule.when.trim() !== lead.when.trim() || rule.exceptions.trim() !== lead.exceptions.trim() ||
      pathKey(rule.paths) !== leadPaths
    // Different peers may supply each distinction. Keep the entire comparison group
    // so a caller can still choose a general rule or a same-action alternative.
    if (differentAction && differentConditions) return rows.map(({ domain, rule }) => ({ domain, id: rule.id, rev: rule.rev }))
  }
}

export function recordConditionCandidates(trace: SearchTrace, ranked: RankedRow[]) {
  const candidates = structuredConditionCandidates(trace.match === 'ambiguous' ? ranked : nearOrSameTopic(ranked))
  if (candidates) trace.conditionCandidates = candidates
}

export class Retrieval {
  private readonly store: MemoryStore
  readonly vectors: VectorIndex
  constructor(store: MemoryStore, encoder?: Encoder) {
    this.store = store
    this.vectors = new VectorIndex(store, encoder)
  }
  close() {
    this.vectors.close()
  }

  keywordHits(domains: string[], query: string, options: SearchOptions) {
    const primary = this.store.keywordMatches(domains, query, options.topic)
    const [, alternate] = queryVariants(query, options)
    if (!alternate) return primary
    const hits = new Map<string, KeywordHit>()
    for (const hit of [...primary, ...this.store.keywordMatches(domains, alternate)]) {
      const key = JSON.stringify([hit.domain, hit.id, hit.rev])
      if (hit.score > (hits.get(key)?.score ?? -Infinity)) hits.set(key, hit)
    }
    return [...hits.values()]
  }

  // A foreground save only consumes matched candidates, not corpus coverage statistics.
  // A revision with neither a lexical hit nor any passage of a requested model cannot
  // score. Include every indexed passage, even when it shares no words with the proposal.
  reviewRefs(domains: string[], query: string, options: SearchOptions, lexical: KeywordHit[]) {
    const langs = new Set(queryVariants(query, options).flatMap(queryLanguages))
    const models = this.vectors.languages.filter(lang => langs.has(lang)).flatMap(lang =>
      Array.from({length: 8}, (_, i) => encoderId(lang) + '/passage-' + i))
    const refs = domains.flatMap(domain => this.store.vectorRefs(domain, models))
    return [...new Map([...refs, ...lexical].map(row => [JSON.stringify([row.domain,row.id,row.rev]), row])).values()]
  }

  async search(
    rows: SearchRow[], query: string, mode?: SearchMode,
    options: SearchOptions = {}, trace: SearchTrace = newSearchTrace(), keywordHits?: KeywordHit[],
    afterRanking?: (rows: RankedRow[]) => void,
  ): Promise<Rule[] & { degraded?: boolean }> {
    delete trace.conditionCandidates
    const q = normalizeLabel(query)
    const subject = normalizeLabel(options.subject ?? '')
    const topic = normalizeLabel(options.topic ?? '')
    if (subject) rows = rows.filter(({ rule }) => !rule.subject || normalizeLabel(rule.subject) === subject)
    if (/^mem-[\da-f-]+(?:@\d+)?$/iu.test(q)) {
      trace.match = 'exact_id'
      return rows.filter(({rule}) => rule.id === q || rule.id + '@' + rule.rev === q).map(d => d.rule)
    }
    if (topic && !mode) {
      const exact = matchingTopics(rows, options)
      if (subject && exact.length === 1) {
        trace.match = 'exact_topic'
        return [exact[0].rule]
      }
      if (exact.length > 1) {
        trace.match = 'ambiguous'
        rows = exact
      }
    }
    if (!rows.length || (!q && !topic)) return rows.map(d => d.rule)
    const started = performance.now()
    const hits = mode === 'semantic' ? [] : keywordHits ?? this.keywordHits(
      [...new Set(rows.map(row => row.domain))], q, options,
    )
    const key = (domain: string, id: string, rev: number) => JSON.stringify([domain, id, rev])
    const lexical = new Map(hits.map(hit => [key(hit.domain, hit.id, hit.rev), hit.score]))
    trace.sqliteMs += performance.now() - started
    const semantic = new Map<string, number>()
    if (mode !== 'keyword') {
      const languages = this.vectors.languages
      const docs = languages.length ? rows.map(row => ({ ...row, text: document(row.rule) })) : []
      const coverage = new Set<SearchTrace['coverage']>()
      const queries = queryVariants(q, options).flatMap(wording => queryLanguages(wording).map(lang => ({ wording, lang })))
      if (!queries.length) coverage.add('unavailable')
      for (const { wording, lang } of queries) {
        if (!languages.includes(lang)) {
          coverage.add('unavailable')
          continue
        }
        if (!docs.some(doc => language(doc.text) === lang)) continue
        try {
          const scores = await this.vectors.scores(wording, docs, trace, lang)
          for (const [id, score] of scores) semantic.set(id, Math.max(score, semantic.get(id) ?? -Infinity))
          coverage.add(trace.coverage)
        } catch {
          coverage.add('unavailable')
        }
      }
      trace.coverage = coverage.size > 1 ? 'partial' : coverage.values().next().value ?? 'complete'
      if (coverage.has('unavailable') && !semantic.size) {
        trace.coverage = 'unavailable'
        if (mode === 'semantic') throw Error('embedding_unavailable')
      }
    }
    const ranked = rows.map(d => {
      const keywordScore = lexical.get(key(d.domain, d.rule.id, d.rule.rev)) ?? 0
      const cos = semantic.get(d.rule.id) ?? 0
      const semanticScore = cos >= 0.45 ? cos : 0
      const score = mode === 'semantic' ? semanticScore : keywordScore + 0.9 * semanticScore
      return { domain: d.domain, rule: d.rule, score }
    }).filter(d => d.score > 0 || trace.match === 'ambiguous')
      .sort((a, b) => b.score - a.score || a.rule.id.localeCompare(b.rule.id))
    if (afterRanking) afterRanking(ranked)
    else recordConditionCandidates(trace, ranked)
    const result = ranked.map(d => d.rule)
    return trace.coverage && trace.coverage !== 'complete' ? Object.assign(result, { degraded: true }) : result
  }
}
