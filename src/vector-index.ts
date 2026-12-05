// Passage embeddings are derived from current SQLite heads. The durable queue tracks changed
// revisions; a restarted worker reuses completed passages from any interrupted revision.
import { document, type KeywordHit } from './search-index.ts'
export { document } from './search-index.ts'
import { createHash } from 'node:crypto'
import { setImmediate as yieldToHost } from 'node:timers/promises'
import { encoderId, language, modelLanguages, queryLanguages, SentenceEncoder, type Encoder, type ModelLanguage } from './encoder.ts'
import type { Ref, Rule, MemoryStore } from './store.ts'

export { language } from './encoder.ts'

export type SearchCoverage = 'complete' | 'partial' | 'missing' | 'unavailable'

export interface SearchTrace {
  match: 'exact_id' | 'exact_topic' | 'ambiguous' | 'ranked' | 'empty_scope'
  coverage?: SearchCoverage
  conditionCandidates?: (Ref & { domain: string })[]
  sqliteMs: number
  queueMs: number
  encoderMs: number
}

export const newSearchTrace = (): SearchTrace => ({ match: 'ranked', sqliteMs: 0, queueMs: 0, encoderMs: 0 })
export type SearchRow = { rule: Rule; domain: string }

export class VectorIndex {
  private readonly store: MemoryStore
  private readonly encoder: Encoder
  private poll?: NodeJS.Timeout
  private reschedule = false
  private indexing = false
  private closed = false
  private inferenceTail = Promise.resolve()

  constructor(store: MemoryStore, encoder: Encoder = new SentenceEncoder()) {
    this.store = store
    this.encoder = encoder
  }

  get languages() {
    return this.encoder.languages ?? modelLanguages
  }

  start() {
    if (!this.languages.length) return
    this.store.onHeadsChanged = () => this.enqueue()
    this.enqueue()
  }

  private enqueue() {
    if (this.closed) return
    clearTimeout(this.poll)
    if (this.indexing) {
      this.reschedule = true
      return
    }
    this.indexing = true
    setImmediate(() => void this.drain())
  }

  private async drain() {
    try {
      while (!this.closed) {
        const job = this.store.nextVectorJob(this.languages.length === 1 ? this.languages[0] : undefined)
        if (!job) break
        await yieldToHost()
        if (this.closed) return
        try {
          const rule = this.store.read(job.domain, job.id, job.rev)
          if (rule) await this.indexRule({ rule, domain: job.domain })
          else this.store.finishVectorJob(job.domain, job.id, job.rev)
        } catch {
          if (!this.closed) this.store.deferVectorJob(job.rid, Date.now() + 5000)
        }
      }
    } catch {
      // A busy or temporarily unavailable DB is retried by the same durable queue.
    } finally {
      this.indexing = false
      if (!this.closed) {
        if (this.reschedule) {
          this.reschedule = false
          this.enqueue()
        } else {
          // Also discover writes from another process which cannot notify this instance.
          this.poll = setTimeout(() => this.enqueue(), 5000)
          this.poll.unref()
        }
      }
    }
  }

  private passages(rule: Rule, text: string, cached?: ReturnType<MemoryStore['headVectors']>) {
    const model = encoderId(language(text))
    const segments = rule.action.split(/[，,；;。！？：:\n]+/u).map(s => s.trim())
      .filter(s => s.length >= 6 && s !== rule.action)
    const parts = [...new Set([text, ...segments])].slice(0, 8)
    return parts.map((part, i) => {
      const key = model + '/passage-' + i
      const digest = createHash('sha256').update(part).digest('hex')
      const entry = cached?.get(key)
      return { text: part, key, digest, vector: entry?.digest === digest ? entry.vector : undefined }
    })
  }

  // The only background producer submits one head at a time, yielding before the next head.
  // Queries join ahead of all as-yet unsubmitted passages. Worker deadlines start at dispatch.
  private encode(lang: 'zh' | 'en', texts: string[], trace?: SearchTrace) {
    const queued = performance.now()
    const result = this.inferenceTail.then(async () => {
      if (this.closed) throw Error('embedding_unavailable')
      const started = performance.now()
      if (trace) trace.queueMs += started - queued
      try {
        return await this.encoder.encode(lang, texts)
      } finally {
        if (trace) trace.encoderMs += performance.now() - started
      }
    })
    this.inferenceTail = result.then(() => {}, () => {})
    return result
  }

  async indexRule(row: SearchRow) {
    const text = document(row.rule)
    const missing = this.passages(row.rule, text, this.store.headVectors(row.domain, row.rule.id, row.rule.rev)).filter(p => !p.vector)
    if (!missing.length) {
      this.store.finishVectorJob(row.domain, row.rule.id, row.rule.rev)
      return
    }
    const vectors = await this.encode(language(text), missing.map(p => p.text))
    if (this.closed || !this.store.read(row.domain, row.rule.id, row.rule.rev)) return
    if (vectors.length !== missing.length || !vectors.every(v =>
      v instanceof Float32Array && v.length > 0 && v.length <= 8192 && v.every(Number.isFinite))) {
      throw Error('embedding_unavailable')
    }
    for (const [i, passage] of missing.entries()) {
      // The SQL insert also checks the current revision atomically against other processes.
      this.store.cacheVector(row.domain, row.rule.id, row.rule.rev, passage.key, passage.digest, vectors[i])
    }
    this.store.finishVectorJob(row.domain, row.rule.id, row.rule.rev)
  }

  private async queryVector(query: string, lang: ModelLanguage, trace?: SearchTrace) {
    const instruction = lang === 'zh'
      ? '为这个句子生成表示以用于检索相关文章：'
      : 'Represent this sentence for searching relevant passages: '
    const [vector] = await this.encode(lang, [instruction + query], trace)
    return vector
  }

  // Compare existing document vectors without loading historical quotes or keeping a
  // SQLite reader open during inference. Empty or unindexed domains cost no encoding.
  async reviewTopics(domains: string[], query: string) {
    const hits: KeywordHit[] = []
    for (const lang of queryLanguages(query)) {
      if (!this.languages.includes(lang)) continue
      try {
        hits.push(...await this.reviewLanguage(domains, query, lang))
      } catch {
        // Another installed language and the lexical index can still offer candidates.
      }
    }
    return hits.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
  }

  private async reviewLanguage(domains: string[], query: string, lang: ModelLanguage) {
    const model = encoderId(lang) + '/passage-0'
    const probe = this.store.reviewVectors(domains, model)
    const empty = probe.next().done
    probe.return()
    if (empty) return []
    const q = await this.queryVector(query, lang)
    const hits: KeywordHit[] = []
    for (const { domain, id, rev, vector } of this.store.reviewVectors(domains, model)) {
      if (vector.length !== q.length) continue
      const score = vector.reduce((sum, value, i) => sum + value * q[i], 0)
      // A review shortlist includes weaker paraphrases than a normal search result.
      // The model must still identify one target and the write path verifies the quote.
      if (score >= 0.4) hits.push({ domain, id, rev, score })
    }
    return hits
  }

  async scores(query: string, docs: (SearchRow & { text: string })[], trace: SearchTrace, lang: ModelLanguage) {
    const groups = new Map<string, typeof docs>()
    for (const doc of docs) {
      if (language(doc.text) !== lang) continue
      const group = groups.get(doc.domain)
      if (group) group.push(doc)
      else groups.set(doc.domain, [doc])
    }
    const scores = new Map<string, number>()
    let q: Float32Array | undefined
    let missing = false
    for (const [domain, group] of groups) {
      // Read complete candidate batches before yielding. Other sessions can write during
      // inference, and a broad query never holds all passage vectors in memory.
      for (let start = 0; start < group.length; start += 96) {
        if (start) await yieldToHost()
        const batch = group.slice(start, start + 96)
        const before = performance.now()
        const stored = this.store.headVectorsMany(domain, batch.map(({rule}) => ({id: rule.id, rev: rule.rev})))
        trace.sqliteMs += performance.now() - before
        for (const { rule, text } of batch) {
          const cached = stored.get(rule.id)
          if (!cached) { missing = true; continue }
          for (const { vector } of this.passages(rule, text, cached)) {
            if (!vector) { missing = true; continue }
            q ??= await this.queryVector(query, lang, trace)
            if (vector.length !== q.length) continue
            let score = 0
            for (let i = 0; i < q.length; i++) score += vector[i] * q[i]
            scores.set(rule.id, Math.max(scores.get(rule.id) ?? -1, score))
          }
        }
      }
    }
    trace.coverage = missing ? q ? 'partial' : 'missing' : 'complete'
    return scores
  }

  close() {
    this.closed = true
    this.store.onHeadsChanged = undefined
    clearTimeout(this.poll)
    this.encoder.close()
  }
}
