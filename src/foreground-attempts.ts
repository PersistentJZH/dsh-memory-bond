import { digest } from './domain.ts'
import type { UserSource } from './policy.ts'
import { standingRequest } from './question-answers.ts'
import { foregroundAttemptLimit, type ReviewLedger } from './turn-review-store.ts'

const sentences = new Intl.Segmenter(undefined, { granularity: 'sentence' })

export const foregroundTurnKey = (store: string, session: string, turn: string, domain: string, generation: number) =>
  digest(JSON.stringify([store, session, turn, domain, generation]))

// Use the native source coordinates, never a model-supplied topic, target or scope.
// Citing a smaller part of a sentence still consumes the same allowance. Explicit
// list separators let independent instructions on one line be cited separately.
export function foregroundEvidence(event: UserSource, turnKey: string, start = 0, end = event.text.length) {
  const ranges: { key: string; start: number; end: number }[] = []
  const segments = sentences.segment(event.text)
  let sentence = segments.containing(start)
  while (sentence && sentence.index < end) {
    const selections = standingRequest(sentence.segment)
      ? event.formSelections?.map(option => [option.resultSeq, option.questionId, option.label]) : undefined
    for (const clause of sentence.segment.matchAll(/[^,，;；\r\n]+/gu)) {
      const offset = sentence.index + clause.index
      if (offset >= end || offset + clause[0].length <= start || !clause[0].trim()) continue
      const key = digest(JSON.stringify([turnKey, event.seq, event.block, offset, clause[0], event.question, selections]))
      ranges.push({ key, start: offset, end: offset + clause[0].length })
    }
    sentence = segments.containing(sentence.index + sentence.segment.length)
  }
  return ranges
}

type Reservation = { indices: number[]; attempt: number }
type Batch = Map<string, Reservation>

/** One instance per foreground submission. SQLite shares the actual allowance across callers. */
export class ForegroundAttempts {
  private ledger: ReviewLedger
  private turnKey: string
  private keys = new Map<number, string[]>()
  private batches: Batch[] = []

  constructor(ledger: ReviewLedger, turnKey: string) {
    this.ledger = ledger
    this.turnKey = turnKey
  }

  bind(index: number, event: UserSource, quote: string) {
    const start = event.text.indexOf(quote)
    this.keys.set(index, foregroundEvidence(event, this.turnKey, start, start + quote.length).map(range => range.key))
  }

  private evidence(index: number) {
    const keys = this.keys.get(index)
    // Malformed or unlocatable proposals have their own allowance. They cannot use
    // up an authentic source's attempts, even when submitted together in one tool call.
    return keys?.length ? keys : [this.turnKey]
  }

  exhausted(index: number) {
    return this.ledger.foregroundExhausted(this.evidence(index))
  }

  batch(): Batch {
    const batch: Batch = new Map()
    this.batches.push(batch)
    return batch
  }

  admit(index: number, batch: Batch) {
    const keys = this.evidence(index)
    const fresh = keys.filter(key => !batch.has(key))
    if (fresh.length) {
      const attempt = this.ledger.reserveForeground(fresh)
      if (!attempt) return false
      for (const key of fresh) batch.set(key, { indices: [], attempt })
    }
    for (const key of keys) batch.get(key)!.indices.push(index)
    return true
  }

  finish(saved: (index: number) => boolean): Set<number> {
    const lastAttempts = new Set<number>()
    for (const batch of this.batches) {
      const refund: string[] = []
      for (const [key, reservation] of batch) {
        if (reservation.indices.every(saved)) refund.push(key)
        else if (reservation.attempt === foregroundAttemptLimit)
          for (const index of reservation.indices) if (!saved(index)) lastAttempts.add(index)
      }
      if (refund.length) this.ledger.releaseForeground(refund)
    }
    // A multi-clause reservation reports the largest counter. A sibling that cites
    // just one clause may still have credit, including after a concurrent refund.
    for (const index of lastAttempts) if (!this.exhausted(index)) lastAttempts.delete(index)
    return lastAttempts
  }
}
