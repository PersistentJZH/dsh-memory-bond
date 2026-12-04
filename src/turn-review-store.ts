import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

import type { DraftItem, Source } from './store.ts'

export const foregroundAttemptLimit = 3
const foregroundRetentionDays = 30

function turnKey(domain: string, session: string, turn: string, store: string) {
  return createHash('sha256').update(JSON.stringify([domain, session, turn, store])).digest('hex')
}

/** This ledger contains only accounting keys and evidence offsets. */
export class ReviewLedger {
  private readonly db: DatabaseSync
  constructor(db: DatabaseSync) {
    this.db = db
    db.exec(`CREATE TABLE IF NOT EXISTS turn_review_usage (
      turn_key TEXT PRIMARY KEY, day INTEGER NOT NULL, batch TEXT NOT NULL
    ); CREATE INDEX IF NOT EXISTS turn_review_day ON turn_review_usage(day,batch);
      CREATE TABLE IF NOT EXISTS turn_review_spans (
        turn_key TEXT NOT NULL, seq INTEGER NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL,
        day INTEGER NOT NULL, PRIMARY KEY(turn_key,seq,start,end)
      ); CREATE INDEX IF NOT EXISTS turn_review_span_day ON turn_review_spans(day);
      CREATE TABLE IF NOT EXISTS foreground_review_usage (
        evidence_key TEXT PRIMARY KEY CHECK(length(evidence_key)=64 AND evidence_key NOT GLOB '*[^0-9a-f]*'),
        day INTEGER NOT NULL,
        attempts INTEGER NOT NULL CHECK(attempts BETWEEN 1 AND ${foregroundAttemptLimit})
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS foreground_review_day ON foreground_review_usage(day);
      CREATE INDEX IF NOT EXISTS foreground_review_stopped ON foreground_review_usage(day)
        WHERE attempts=${foregroundAttemptLimit}`)
  }

  private immediate<T>(run: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = run()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private foregroundUsage(evidence: string, day: number): number {
    const row = this.db.prepare(`SELECT MAX(attempts) AS used FROM foreground_review_usage
      WHERE evidence_key IN (SELECT value FROM json_each(?)) AND day>=?`).get(evidence, day - foregroundRetentionDays)!
    return Number(row.used ?? 0)
  }

  /** Cheap early check before candidate retrieval. The reservation remains authoritative under concurrent writes. */
  foregroundExhausted(keys: readonly string[]): boolean {
    return keys.length > 0 && this.foregroundUsage(JSON.stringify(keys), Math.floor(Date.now() / 86_400_000)) >= foregroundAttemptLimit
  }

  hasExhaustedForeground(): boolean {
    return !!this.db.prepare(`SELECT 1 FROM foreground_review_usage
      WHERE attempts=${foregroundAttemptLimit} AND day>=? LIMIT 1`).get(Math.floor(Date.now() / 86_400_000) - foregroundRetentionDays)
  }

  exhaustedForegroundKeys(keys: readonly string[]): Set<string> {
    if (!keys.length) return new Set()
    const cutoff = Math.floor(Date.now() / 86_400_000) - foregroundRetentionDays
    const rows = this.db.prepare(`SELECT f.evidence_key FROM json_each(?) k CROSS JOIN foreground_review_usage f
      ON f.evidence_key=k.value WHERE f.attempts=${foregroundAttemptLimit} AND f.day>=?`).all(JSON.stringify(keys), cutoff)
    return new Set(rows.map(row => String(row.evidence_key)))
  }

  /** Reserve each distinct evidence digest once, or none if any is exhausted. */
  reserveForeground(keys: readonly string[]): number {
    if (!keys.length) return 0
    const evidence = JSON.stringify([...new Set(keys)])
    const day = Math.floor(Date.now() / 86_400_000)
    return this.immediate(() => {
      // As with turn-review claims, keep recent failures across restarts and prune old accounting.
      this.db.prepare('DELETE FROM foreground_review_usage WHERE day < ?').run(day - foregroundRetentionDays)
      const used = this.foregroundUsage(evidence, day)
      if (used >= foregroundAttemptLimit) return 0
      this.db.prepare(`INSERT INTO foreground_review_usage(evidence_key,day,attempts)
        SELECT value,?,1 FROM json_each(?) WHERE true
        ON CONFLICT(evidence_key) DO UPDATE SET attempts=attempts+1,day=excluded.day`).run(day, evidence)
      return used + 1
    })
  }

  /** A completed save refunds only its own claim, preserving overlapping failed or in-flight attempts. */
  releaseForeground(keys: readonly string[]): void {
    if (!keys.length) return
    const evidence = JSON.stringify(keys)
    this.immediate(() => {
      this.db.prepare(`DELETE FROM foreground_review_usage WHERE attempts=1
        AND evidence_key IN (SELECT value FROM json_each(?))`).run(evidence)
      this.db.prepare(`UPDATE foreground_review_usage SET attempts=attempts-1
        WHERE evidence_key IN (SELECT value FROM json_each(?))`).run(evidence)
    })
  }

  // Restatements and explicit semantic exclusions have no new revision from which
  // to recover their offsets. Keep only these ranges for subsequent turn review.
  noteHandled(domain: string, source: Source, spans: NonNullable<DraftItem['evidence']>[]) {
    if (!spans.length) return
    const key = turnKey(domain, source.sessionId, source.turnId, source.storeId)
    const day = Math.floor(Date.now() / 86_400_000)
    this.db.prepare('DELETE FROM turn_review_spans WHERE day < ?').run(day - 1)
    const insert = this.db.prepare('INSERT OR IGNORE INTO turn_review_spans VALUES(?,?,?,?,?)')
    for (const span of spans) insert.run(key, span.seq, span.start, span.end, day)
  }

  /** Claim before dispatch so multiple processes, replays and provider failures cannot spend twice. */
  reserve(keys: string[], budget: number, day = Math.floor(Date.now() / 86_400_000)): Set<string> {
    return this.immediate(() => {
      this.db.prepare('DELETE FROM turn_review_usage WHERE day < ?').run(day - 30)
      const spent = this.db.prepare('SELECT COUNT(DISTINCT batch) AS n FROM turn_review_usage WHERE day=?').get(day)
      const claimed = new Set<string>()
      if (Number(spent?.n) < budget) {
        const batch = randomUUID()
        const insert = this.db.prepare('INSERT OR IGNORE INTO turn_review_usage(turn_key,day,batch) VALUES(?,?,?)')
        for (const key of keys) if (insert.run(key, day, batch).changes) claimed.add(key)
      }
      return claimed
    })
  }

  /** Scope the evidence lookup to this session and turn; exclude pending, decided, or erased sources. */
  handledRanges(domains: string[], session: string, turn: string, store: string) {
    const ranges = new Map<number, [number, number][]>()
    const add = (seq: number, start = 0, end = Infinity) => {
      if (Number.isSafeInteger(seq)) ranges.set(seq, [...(ranges.get(seq) ?? []), [start, end]])
    }
    const batches = this.db.prepare(`SELECT id,state,items,json_extract(source,'$.seq') AS seq FROM proposals
      WHERE domain=? AND session=? AND turn=? AND json_extract(source,'$.storeId')=?`)
    const revisions = this.db.prepare(`SELECT json_extract(e.source,'$.seq') AS seq,
      json_extract(r.payload,'$.evidence.start') AS start, json_extract(r.payload,'$.evidence.end') AS end
      FROM revisions r JOIN evidence e USING(domain,id,rev) WHERE r.domain=? AND r.batch=?`)
    const duplicates = this.db.prepare('SELECT seq,start,end FROM turn_review_spans WHERE turn_key=?')
    for (const domain of domains) {
      for (const span of duplicates.all(turnKey(domain, session, turn, store)))
        add(Number(span.seq), Number(span.start), Number(span.end))
      for (const row of batches.all(domain, session, turn, store)) {
        if (row.state === 'pending') {
          for (const item of JSON.parse(String(row.items))) {
            const span = item.evidence
            if (span && Number.isSafeInteger(span.start) && Number.isSafeInteger(span.end)) add(span.seq, span.start, span.end)
            else add(Number(row.seq))
          }
        } else if (row.state === 'confirmed') {
          for (const saved of revisions.all(domain, row.id)) {
            if (saved.seq === null || saved.start === null || saved.end === null) add(Number(row.seq))
            else add(Number(saved.seq), Number(saved.start), Number(saved.end))
          }
        } else add(Number(row.seq))
      }
    }
    return ranges
  }
}
