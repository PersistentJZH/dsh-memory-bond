import type { DatabaseSync } from 'node:sqlite'
import { createHash, createHmac } from 'node:crypto'
import { StoreError, type Ref } from './store.ts'

export interface Checkout { branch: string | null; commit: string | null }
export interface ProgressNote { text: string; checkSeqs: number[] }
export interface TaskNotes { goal: string; progress: ProgressNote[]; blocker: string; next: string }
export interface Checkpoint { workdir: string; command: string; result: string; failed: boolean; seq: number; turn: number }
export interface HandoffCard {
  id: string
  session: string
  stream: string
  anchor: { seq: number; turn: number } | null
  position: Checkout
  notes: TaskNotes
  checks: Checkpoint[]
  agreements: (Ref & { turn: number })[]
}

export const handoffSchema = `
  DROP TABLE IF EXISTS handoff_inputs;
  DROP TABLE IF EXISTS task_handoffs;
  CREATE TABLE IF NOT EXISTS handoff_receipt_key (id INTEGER PRIMARY KEY CHECK(id=1), secret BLOB NOT NULL);
  INSERT OR IGNORE INTO handoff_receipt_key VALUES(1,randomblob(32));
  CREATE TABLE IF NOT EXISTS handoff_cards (
    domain TEXT NOT NULL, id TEXT NOT NULL, source TEXT NOT NULL, saved INTEGER NOT NULL,
    archived INTEGER NOT NULL DEFAULT 0, card TEXT NOT NULL, PRIMARY KEY(domain,id)
  );
  CREATE INDEX IF NOT EXISTS active_handoff_cards ON handoff_cards(domain,archived,saved DESC);
  CREATE TABLE IF NOT EXISTS handoff_card_inputs (
    domain TEXT NOT NULL, session TEXT NOT NULL, stream TEXT NOT NULL, first_seq INTEGER NOT NULL,
    digest TEXT NOT NULL, chars INTEGER NOT NULL, agreements TEXT NOT NULL, id TEXT NOT NULL,
    PRIMARY KEY(domain,session,stream,first_seq,digest),
    FOREIGN KEY(domain,id) REFERENCES handoff_cards(domain,id)
  );`

const hash = (text: string) => createHash('sha256').update(text).digest('hex')

/** Task cards have a user-selected lifetime and never enter the memory index. */
export class HandoffStore {
  private readonly db: DatabaseSync
  private readonly transaction: <T>(work: () => T) => T
  constructor(db: DatabaseSync, transaction: <T>(work: () => T) => T) {
    this.db = db
    this.transaction = transaction
  }

  save(domain: string, card: HandoffCard) {
    const body = JSON.stringify(card)
    const result = this.db.prepare('INSERT INTO handoff_cards(domain,id,source,saved,card) VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING')
      .run(domain, card.id, card.session, Date.now(), body)
    if (!result.changes) {
      const old = this.db.prepare('SELECT card,archived FROM handoff_cards WHERE domain=? AND id=?').get(domain, card.id)
      if (old?.card !== body || old.archived) throw new StoreError('conflict')
    }
  }
  list(domain: string) {
    return this.db.prepare(`SELECT id,source,saved,json_extract(card,'$.notes.goal') AS goal,
      json_extract(card,'$.notes.next') AS next,json_extract(card,'$.position.branch') AS branch
      FROM handoff_cards WHERE domain=? AND archived=0 ORDER BY saved DESC,id`)
      .all(domain) as {id: string; source: string; saved: number; goal: string; next: string; branch: string | null}[]
  }
  count(domain: string, allows: (session: string) => boolean) {
    const rows = this.db.prepare('SELECT source,count(*) AS n FROM handoff_cards WHERE domain=? AND archived=0 GROUP BY source')
    let total = 0
    for (const row of rows.iterate(domain)) if (allows(String(row.source))) total += Number(row.n)
    return total
  }
  read(domain: string, id: string) {
    const row = this.db.prepare('SELECT card FROM handoff_cards WHERE domain=? AND id=? AND archived=0').get(domain, id)
    if (!row) throw new StoreError('not_found')
    return JSON.parse(String(row.card)) as HandoffCard
  }
  delete(domain: string, id: string, allows: (session: string) => boolean) {
    return this.transaction(() => {
      const card = this.db.prepare('SELECT source FROM handoff_cards WHERE domain=? AND id=? AND archived=0').get(domain, id)
      if (!card) return []
      if (!allows(String(card.source))) throw new StoreError('unavailable')
      const inputs = this.db.prepare('DELETE FROM handoff_card_inputs WHERE domain=? AND id=? RETURNING session').all(domain, id)
      this.db.prepare('DELETE FROM handoff_cards WHERE domain=? AND id=?').run(domain, id)
      return [...new Set(inputs.map(row => String(row.session)))]
    })
  }
  signInput(scope: {domain:string; generation:number; session:string; stream:string; firstSeq:number; id:string}, digest: string, refs: Ref[]) {
    // A reconnect may start a new dispatcher. Keep its signing key with this profile's receipt ledger.
    const key = this.db.prepare('SELECT secret FROM handoff_receipt_key WHERE id=1').get()!.secret as Uint8Array
    return createHmac('sha256', key).update(JSON.stringify([scope, digest, refs])).digest('hex')
  }
  confirmInput(domain: string, session: string, stream: string, firstSeq: number, id: string, text: string, agreements: Ref[]) {
    const inserted = this.db.prepare(`INSERT INTO handoff_card_inputs(domain,session,stream,first_seq,digest,chars,agreements,id)
      SELECT domain,?,?,?,?,?,?,id FROM handoff_cards WHERE domain=? AND id=? AND archived=0
      ON CONFLICT(domain,session,stream,first_seq,digest) DO UPDATE SET id=excluded.id,agreements=excluded.agreements`)
      .run(session, stream, firstSeq, hash(text), text.length, JSON.stringify(agreements), domain, id)
    if (!inserted.changes) throw new StoreError('not_found')
  }
  received(domain: string, session: string, stream: string, seq: number, text: string) {
    const row = this.db.prepare(`SELECT h.id,h.source,json_extract(h.card,'$.notes.goal') AS goal,i.agreements
      FROM handoff_card_inputs i JOIN handoff_cards h USING(domain,id)
      WHERE i.domain=? AND i.session=? AND i.stream=? AND i.first_seq<=? AND i.chars=? AND i.digest=?
      ORDER BY i.first_seq DESC LIMIT 1`).get(domain, session, stream, seq, text.length, hash(text))
    if (row) return {id:String(row.id), source:String(row.source), goal:String(row.goal),
      agreements:JSON.parse(String(row.agreements)) as Ref[]}
  }
}
