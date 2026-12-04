import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { skipsAutomaticMemory } from './automatic.ts'
import { normalizeLabel } from './personal.ts'
import { indexWords } from './search-index.ts'
import { encoderId, modelLanguages } from './encoder.ts'
import { StoreError, storedVector, type Ref } from './store.ts'

export interface ConsolidationItem extends Ref {
  topic: string
  subject?: string
  kind: 'fact' | 'rule' | 'preference'
  usage: 'proactive' | 'on_demand'
  action: string
  when: string
  exceptions: string
  paths: string[]
}
export interface ConsolidationPair { left: ConsolidationItem; right: ConsolidationItem }
export interface ConsolidationLease { domain: string; token: string }
export type ConsolidationOutcome = 'duplicate' | 'distinct' | 'failed' | 'stale'

const dayMs = 86_400_000
const intervalMs = 3_600_000
const leaseMs = 300_000
const pageSize = 24
type Row = Record<string, SQLOutputValue>
interface Candidate {
  rid: number; session: string; item: ConsolidationItem; labels: string[]; words: Set<string>; constraints: string
}
interface Operations {
  transaction<T>(fn: () => T): T
  generation(): number | undefined
  revoke(domain: string, ref: Ref, session: string): void
}

// Session IDs are used only to compare origins locally. The model projection below has no
// source coordinates, raw quote, or general-purpose revision payload.
const columns = `r.rid,r.id,r.rev,r.action,r.condition,r.paths,
  json_extract(r.payload,'$.semanticTopic') topic,json_extract(r.payload,'$.subject') subject,
  json_extract(r.payload,'$.exceptions') exceptions,json_extract(r.payload,'$.keywords') keywords,
  json_extract(r.payload,'$.kind') kind,json_extract(r.payload,'$.usage') usage,
  json_extract(r.payload,'$.hard','$.guidance') constraints,json_extract(e.source,'$.sessionId') session`
const joins = `JOIN heads h USING(domain,id,rev) JOIN evidence e USING(domain,id,rev)`
const eligible = `r.state='confirmed' AND r.slot GLOB 'project.topic.*' AND h.pinned=0
  AND json_extract(r.payload,'$.channel')='automatic'
  AND json_extract(r.payload,'$.kind') IN ('fact','preference','rule')
  AND json_extract(r.payload,'$.sensitive') IS NOT 1 AND json_extract(r.payload,'$.usageOverride') IS NOT 1
  AND json_extract(r.payload,'$.localException') IS NULL AND json_extract(r.payload,'$.semanticTopic') IS NOT NULL
  AND e.type='user_quote' AND json_extract(e.source,'$.sessionId')<>''`
function candidate(row: Row | undefined): Candidate | undefined {
  if (!row) return
  const item: ConsolidationItem = {
    id: String(row.id), rev: Number(row.rev), topic: String(row.topic),
    ...(row.subject != null && { subject: String(row.subject) }),
    kind: row.kind as ConsolidationItem['kind'], usage: row.usage === 'proactive' ? 'proactive' : 'on_demand',
    action: String(row.action), when: String(row.condition), exceptions: String(row.exceptions ?? ''),
    paths: JSON.parse(String(row.paths)),
  }
  const labels: string[] = [item.topic, ...JSON.parse(String(row.keywords ?? '[]'))].map(normalizeLabel)
  if (skipsAutomaticMemory([item.subject, ...labels, item.action, item.when, item.exceptions, ...item.paths].join(' '))) return
  return { rid: Number(row.rid), session: String(row.session), constraints: String(row.constraints), labels, item,
    words: new Set(indexWords(normalizeLabel([item.topic, item.action].join(' ')))) }
}
function comparable(a: Candidate, b: Candidate) {
  // The model sees both subjects, kinds and usage policies. Repository guards
  // are not in that projection; differing guards cannot be safely compared.
  return a.session !== b.session && a.constraints === b.constraints
}
function lexicalSimilarity(a: Candidate, b: Candidate) {
  if (normalizeLabel(a.item.action) === normalizeLabel(b.item.action) || a.labels.some(l => b.labels.includes(l))) return 1
  const common = [...a.words].filter(w => b.words.has(w)).length
  return common / Math.sqrt(Math.max(1, a.words.size * b.words.size))
}
const schema = `
  CREATE TABLE IF NOT EXISTS consolidation_settings (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), enabled INTEGER NOT NULL, generation INTEGER NOT NULL
  );
  INSERT OR IGNORE INTO consolidation_settings(singleton,enabled,generation) VALUES(1,0,0);
  CREATE TABLE IF NOT EXISTS consolidation_scans(domain TEXT PRIMARY KEY,cursor INTEGER NOT NULL,checked INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS consolidation_unpin_scans(domain TEXT PRIMARY KEY,cursor INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS consolidation_vector_jobs(domain TEXT NOT NULL,rid INTEGER NOT NULL,
    PRIMARY KEY(domain,rid));
  CREATE INDEX IF NOT EXISTS consolidation_vector_lookup ON memory_vectors(domain,model) WHERE model GLOB '*/passage-0';
  CREATE TRIGGER IF NOT EXISTS queue_consolidation_vector AFTER INSERT ON memory_vectors
    WHEN NEW.model GLOB '*/passage-0' BEGIN
      INSERT OR IGNORE INTO consolidation_vector_jobs SELECT r.domain,r.rid FROM revisions r
        WHERE r.domain=NEW.domain AND r.id=NEW.id AND r.rev=NEW.rev AND r.slot GLOB 'project.topic.*';
    END;
  CREATE TRIGGER IF NOT EXISTS discard_retired_vector_job AFTER UPDATE OF state ON revisions
    WHEN OLD.state='confirmed' AND NEW.state<>'confirmed' BEGIN
      DELETE FROM consolidation_vector_jobs WHERE domain=NEW.domain AND rid=NEW.rid;
    END;
  CREATE INDEX IF NOT EXISTS consolidation_unpin_events ON audit(domain,seq) WHERE event='unpin';
  CREATE TABLE IF NOT EXISTS consolidation_pairs(
    domain TEXT NOT NULL, a INTEGER NOT NULL REFERENCES revisions(rid), b INTEGER NOT NULL REFERENCES revisions(rid),
    state TEXT NOT NULL DEFAULT 'queued', run TEXT, decided INTEGER, kept INTEGER, priority REAL NOT NULL DEFAULT 0,
    PRIMARY KEY(domain,a,b), CHECK(a<b), CHECK(kept IS NULL OR kept IN (a,b))
  );
  CREATE INDEX IF NOT EXISTS consolidation_pending ON consolidation_pairs(domain,state,b,a);
  CREATE INDEX IF NOT EXISTS consolidation_pair_run ON consolidation_pairs(run) WHERE run IS NOT NULL;
  CREATE TABLE IF NOT EXISTS consolidation_runs(
    token TEXT PRIMARY KEY, domain TEXT NOT NULL, day INTEGER NOT NULL, started INTEGER NOT NULL,
    generation INTEGER NOT NULL, memory_generation INTEGER NOT NULL, finished INTEGER, outcome TEXT
  );
  CREATE INDEX IF NOT EXISTS consolidation_day ON consolidation_runs(day);
  CREATE INDEX IF NOT EXISTS consolidation_domain_start ON consolidation_runs(domain,started);
  CREATE INDEX IF NOT EXISTS consolidation_changes ON revisions(domain,rid) WHERE state='confirmed' AND slot GLOB 'project.topic.*';
  CREATE TRIGGER IF NOT EXISTS remove_retired_consolidation AFTER UPDATE OF state ON revisions
    WHEN OLD.state='confirmed' AND NEW.state<>'confirmed' BEGIN
      DELETE FROM consolidation_pairs WHERE domain=NEW.domain AND (a=NEW.rid OR b=NEW.rid) AND state NOT IN ('accepted','dismissed');
    END;
  CREATE TRIGGER IF NOT EXISTS remove_redacted_consolidation AFTER UPDATE OF type ON evidence
    WHEN OLD.type='user_quote' AND NEW.type<>'user_quote' BEGIN
      DELETE FROM consolidation_pairs WHERE domain=NEW.domain AND state NOT IN ('accepted','dismissed')
        AND (SELECT rid FROM revisions WHERE domain=NEW.domain AND id=NEW.id AND rev=NEW.rev) IN (a,b);
    END;
`
export class ConsolidationStore {
  private db: DatabaseSync
  private ops: Operations
  constructor(db: DatabaseSync, ops: Operations) {
    this.db = db
    this.ops = ops
    this.ops.transaction(() => {
      if (db.prepare("SELECT 1 FROM pragma_table_info('consolidation_settings') WHERE name='budget'").get()) {
        db.exec(`ALTER TABLE consolidation_settings DROP COLUMN budget;
          ALTER TABLE consolidation_runs DROP COLUMN reserved;
          ALTER TABLE consolidation_runs DROP COLUMN actual;`)
      }
      db.exec(schema)
      if (!db.prepare("SELECT 1 FROM pragma_table_info('consolidation_pairs') WHERE name='priority'").get()) {
        db.exec(`ALTER TABLE consolidation_pairs ADD COLUMN priority REAL NOT NULL DEFAULT 0;
          UPDATE consolidation_scans SET cursor=-1;`)
      }
    })
  }
  private settings() {
    return this.db.prepare('SELECT enabled,generation FROM consolidation_settings WHERE singleton=1').get()!
  }
  status() {
    const now = Date.now()
    const settings = this.settings()
    const last = this.db.prepare(`SELECT COALESCE(finished,started+?) AS at,COALESCE(outcome,'failed') AS outcome
      FROM consolidation_runs WHERE finished IS NOT NULL OR started<=? ORDER BY at DESC,rowid DESC LIMIT 1`).get(leaseMs, now - leaseMs)
    const checked = this.db.prepare('SELECT max(checked) AS at FROM consolidation_scans').get()?.at
    return { enabled: Boolean(settings.enabled),
      lastScanAt: checked == null ? null : Number(checked),
      lastRun: last ? { at: Number(last.at), outcome: last.outcome as ConsolidationOutcome } : null }
  }
  configure(change: { enabled: boolean }) {
    if (typeof change?.enabled !== 'boolean') throw new StoreError('invalid_input')
    return this.ops.transaction(() => {
      if (this.ops.generation() === undefined) throw new StoreError('memory_disabled')
      const enabled = Number(change.enabled)
      this.db.prepare('UPDATE consolidation_settings SET enabled=?,generation=generation+1 WHERE singleton=1 AND enabled<>?')
        .run(enabled, enabled)
      return this.status()
    })
  }

  private byRid(domain: string, rid: number) {
    return candidate(this.db.prepare(`SELECT ${columns} FROM revisions r ${joins}
      WHERE r.domain=? AND r.rid=? AND ${eligible}`).get(domain, rid))
  }
  private byRef(domain: string, ref: Ref) {
    return candidate(this.db.prepare(`SELECT ${columns} FROM revisions r ${joins}
      WHERE r.domain=? AND r.id=? AND r.rev=? AND ${eligible}`).get(domain, ref.id, ref.rev))
  }
  private available(domain: string, now: number) {
    const settings = this.settings()
    if (!settings.enabled || this.ops.generation() === undefined || domain === 'profile:personal') return false
    return !this.db.prepare('SELECT 1 FROM consolidation_runs WHERE domain=? AND started>? LIMIT 1').get(domain, now - intervalMs)
  }
  private scan(domain: string, now: number) {
    const cursor = Number(this.db.prepare('SELECT cursor FROM consolidation_scans WHERE domain=?').get(domain)?.cursor ?? -1)
    const high = Number(this.db.prepare(`SELECT max(rid) AS rid FROM revisions
      WHERE domain=? AND state='confirmed' AND slot GLOB 'project.topic.*'`).get(domain)?.rid ?? 0)
    // Unpinning keeps the revision number. Its durable audit receipt also covers heads
    // unpinned before this cursor existed or by another process using the same profile.
    const unpins = this.db.prepare(`SELECT seq,memory,rev FROM audit WHERE domain=? AND event='unpin'
      AND seq>COALESCE((SELECT cursor FROM consolidation_unpin_scans WHERE domain=?),0)
      ORDER BY seq LIMIT ?`).all(domain, domain, pageSize)
    if (high <= cursor && !unpins.length) return
    const changes = this.db.prepare(`SELECT ${columns} FROM revisions r ${joins}
      WHERE r.domain=? AND r.rid>? AND r.rid<=? AND ${eligible} ORDER BY r.rid LIMIT ?`).all(domain, cursor, high, pageSize)
    const partners = this.db.prepare(`SELECT ${columns} FROM memory_fts CROSS JOIN revisions r ON r.rid=memory_fts.rowid ${joins}
      WHERE memory_fts MATCH ? AND r.domain=? AND r.rid<=? AND json_extract(e.source,'$.sessionId')<>?
      AND ${eligible} ORDER BY rank,r.rid LIMIT 32`)
    const vectorJob = this.db.prepare(`INSERT OR IGNORE INTO consolidation_vector_jobs
      SELECT r.domain,r.rid FROM revisions r JOIN memory_vectors v USING(domain,id,rev)
      WHERE r.domain=? AND r.rid=? AND v.model GLOB '*/passage-0'`)
    const queuePartners = (head: Candidate, throughRid: number) => {
      vectorJob.run(domain, head.rid)
      const terms = [...new Set([...head.words, ...head.labels.flatMap(indexWords)])]
      if (!terms.length) return
      let added = 0
      for (const hit of partners.iterate('words:(' + terms.join(' OR ') + ')', domain, throughRid, head.session)) {
        const other = candidate(hit)
        if (!other || !comparable(head, other)) continue
        this.queuePair(domain, head.rid, other.rid, lexicalSimilarity(head, other))
        // Bound noisy common aliases. SQLite orders partners by lexical relevance.
        if (++added === 8) break
      }
    }
    for (const row of changes) {
      const head = candidate(row)
      if (head) queuePartners(head, head.rid - 1)
    }
    const rechecked = new Set<number>()
    for (const event of unpins) {
      const head = this.byRef(domain, { id: String(event.memory), rev: Number(event.rev) })
      // Newer heads will visit this one in their ordinary scan. Recheck older and
      // newer partners which the revision cursor has already passed.
      if (!head || head.rid > cursor || rechecked.has(head.rid)) continue
      rechecked.add(head.rid)
      queuePartners(head, cursor)
    }
    if (unpins.length) this.db.prepare(`INSERT INTO consolidation_unpin_scans(domain,cursor) VALUES(?,?)
      ON CONFLICT(domain) DO UPDATE SET cursor=excluded.cursor`).run(domain, unpins.at(-1)!.seq)
    const watermark = changes.length < pageSize ? high : Number(changes.at(-1)!.rid)
    this.db.prepare(`INSERT INTO consolidation_scans VALUES(?,?,?) ON CONFLICT(domain) DO UPDATE
      SET cursor=max(cursor,excluded.cursor),checked=excluded.checked`).run(domain, watermark, now)
  }
  private queuePair(domain: string, a: number, b: number, priority: number) {
    this.db.prepare(`INSERT INTO consolidation_pairs(domain,a,b,priority) VALUES(?,?,?,?)
      ON CONFLICT(domain,a,b) DO UPDATE SET priority=max(priority,excluded.priority) WHERE state='queued'`)
      .run(domain, Math.min(a, b), Math.max(a, b), priority)
  }
  private scanVectors(domain: string) {
    const jobs = this.db.prepare('SELECT rid FROM consolidation_vector_jobs WHERE domain=? ORDER BY rid LIMIT 4').all(domain)
    if (!jobs.length) return
    const models = modelLanguages.map(lang => encoderId(lang) + '/passage-0')
    const vectors = this.db.prepare(`SELECT r.rid,v.dimensions,v.vector FROM memory_vectors v
      JOIN revisions r USING(domain,id,rev) ${joins}
      WHERE v.domain=? AND v.model=? AND v.model GLOB '*/passage-0' AND r.rid<>? AND ${eligible}
        AND json_extract(e.source,'$.sessionId')<>?
        AND json_extract(r.payload,'$.hard','$.guidance')=?`)
    for (const {rid} of jobs) {
      const head = this.byRid(domain, Number(rid))
      if (head) {
        const passages = this.db.prepare(`SELECT model,dimensions,vector FROM memory_vectors
          WHERE domain=? AND id=? AND rev=? AND model IN (?,?)`).all(domain, head.item.id, head.item.rev, ...models)
        for (const passage of passages) {
          const q = storedVector(passage)
          if (!q) continue
          const best: {rid: number; score: number}[] = []
          for (const other of vectors.iterate(domain, passage.model, rid, head.session, head.constraints)) {
            const v = storedVector(other)
            if (!v || v.length !== q.length) continue
            const score = v.reduce((sum, value, i) => sum + value * q[i], 0)
            if (score < 0.65 || (best.length === 8 && score <= best[7].score)) continue
            best.push({ rid: Number(other.rid), score })
            best.sort((a, b) => b.score - a.score || a.rid - b.rid)
            if (best.length > 8) best.pop()
          }
          for (const hit of best) this.queuePair(domain, Number(rid), hit.rid, hit.score)
        }
      }
      this.db.prepare('DELETE FROM consolidation_vector_jobs WHERE domain=? AND rid=?').run(domain, rid)
    }
  }
  next(domain: string, visible: (ref: Ref) => boolean = () => true): ConsolidationPair | undefined {
    const now = Date.now()
    if (!this.available(domain, now)) return
    const scanned = this.ops.transaction(() => {
      if (!this.available(domain, now)) return false
      const cutoff = Math.floor(now / dayMs) - 30
      // Decisions belong to immutable revisions. Keep the latest run for the settings screen.
      this.db.prepare(`UPDATE consolidation_pairs SET state='queued',run=NULL
        WHERE state IN ('failed','stale','running') AND run IN (SELECT token FROM consolidation_runs WHERE day<?)`).run(cutoff)
      this.db.prepare(`DELETE FROM consolidation_runs WHERE day<? AND token<>(
        SELECT token FROM consolidation_runs ORDER BY started DESC LIMIT 1)`).run(cutoff)
      this.scan(domain, now)
      this.scanVectors(domain)
      return true
    })
    if (!scanned) return
    const pending = this.db.prepare(`SELECT p.a,p.b FROM consolidation_pairs p LEFT JOIN consolidation_runs t ON p.run=t.token
      WHERE p.domain=? AND (p.state='queued' OR (p.state IN ('failed','stale','running') AND t.day<?))
      ORDER BY p.state='queued' DESC,p.priority DESC,p.b,p.a`)
    for (const row of pending.iterate(domain, Math.floor(now / dayMs))) {
      const left = this.byRid(domain, Number(row.a)), right = this.byRid(domain, Number(row.b))
      if (!left || !right || !comparable(left, right) || !visible(left.item) || !visible(right.item)) continue
      return { left: left.item, right: right.item }
    }
  }
  reserve(domain: string, pair: ConsolidationPair): ConsolidationLease | undefined {
    return this.ops.transaction(() => {
      const now = Date.now()
      if (!this.available(domain, now)) return
      const left = this.byRef(domain, pair.left), right = this.byRef(domain, pair.right)
      if (!left || !right || !comparable(left, right)) return
      const day = Math.floor(now / dayMs)
      const token = randomUUID()
      const changed = this.db.prepare(`UPDATE consolidation_pairs SET state='running',run=?
        WHERE domain=? AND a=? AND b=? AND (state='queued' OR (state IN ('failed','stale','running') AND
        run IN (SELECT token FROM consolidation_runs WHERE day<?)))`).run(token, domain, left.rid, right.rid, day)
      if (!changed.changes) return
      this.db.prepare(`INSERT INTO consolidation_runs(token,domain,day,started,generation,memory_generation)
        VALUES(?,?,?,?,?,?)`).run(token, domain, day, now, this.settings().generation, this.ops.generation()!)
      return { domain, token }
    })
  }
  current(lease: ConsolidationLease): boolean {
    const now = Date.now(), settings = this.settings(), generation = this.ops.generation()
    if (!settings.enabled || generation === undefined) return false
    const p = this.db.prepare(`SELECT p.a,p.b FROM consolidation_pairs p JOIN consolidation_runs t ON t.token=p.run
      WHERE p.domain=? AND p.run=? AND p.state='running' AND t.finished IS NULL AND t.started>?
      AND t.generation=? AND t.memory_generation=?`).get(lease.domain, lease.token, now - leaseMs, settings.generation, generation)
    if (!p) return false
    const left = this.byRid(lease.domain, Number(p.a)), right = this.byRid(lease.domain, Number(p.b))
    return Boolean(left && right && comparable(left, right))
  }
  finish(lease: ConsolidationLease, outcome: ConsolidationOutcome) {
    if (!['duplicate','distinct','failed','stale'].includes(outcome)) throw new StoreError('invalid_input')
    return this.ops.transaction(() => {
      if (!this.current(lease)) outcome = 'stale'
      const settled = this.db.prepare(`UPDATE consolidation_runs SET finished=?,outcome=?
        WHERE token=? AND domain=? AND finished IS NULL`).run(Date.now(), outcome, lease.token, lease.domain)
      if (!settled.changes) return false
      this.db.prepare(`UPDATE consolidation_pairs SET state=? WHERE run=? AND domain=? AND state='running'`)
        .run(outcome, lease.token, lease.domain)
      return true
    })
  }
  suggestions(domain: string): { left: Ref; right: Ref }[] {
    const result: { left: Ref; right: Ref }[] = []
    for (const row of this.db.prepare("SELECT a,b FROM consolidation_pairs WHERE domain=? AND state='duplicate' ORDER BY b,a").iterate(domain)) {
      const left = this.byRid(domain, Number(row.a)), right = this.byRid(domain, Number(row.b))
      if (left && right && comparable(left, right))
        result.push({ left: { id: left.item.id, rev: left.item.rev }, right: { id: right.item.id, rev: right.item.rev } })
    }
    return result
  }
  decide(domain: string, a: Ref, b: Ref, keep: Ref | null, sessionId: string) {
    return this.ops.transaction(() => {
      const left = this.byRef(domain, a), right = this.byRef(domain, b)
      if (!left || !right || !comparable(left, right)) throw new StoreError('conflict')
      if (keep && ![a,b].some(r => r.id === keep.id && r.rev === keep.rev)) throw new StoreError('invalid_input')
      const kept = keep ? (keep.id === a.id ? left.rid : right.rid) : null
      const decision = this.db.prepare(`UPDATE consolidation_pairs SET state=?,decided=?,kept=?
        WHERE domain=? AND a=? AND b=? AND state='duplicate'`).run(keep ? 'accepted' : 'dismissed',
          Date.now(), kept, domain, Math.min(left.rid, right.rid), Math.max(left.rid, right.rid))
      if (!decision.changes) throw new StoreError('conflict')
      if (keep) this.ops.revoke(domain, keep.id === a.id ? b : a, sessionId)
      return { status: keep ? 'accepted' : 'dismissed' }
    })
  }
}
