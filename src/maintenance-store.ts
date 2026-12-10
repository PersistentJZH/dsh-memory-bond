import { createHash, createHmac, randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { StoreError, type DraftItem, type Proposal, type Rule, type Source } from './store.ts'
import { episodeBodyDays } from './maintenance-episodes.ts'
import { isMemorySlot } from './personal.ts'
import { indexRevision, promptRole } from './search-index.ts'
import { nextSnapshotCron, normalizeSnapshotCron } from './snapshot-cron.ts'

// Settled proposal receipts need their event identity. Detailed evidence belongs only to
// the erasable revision and to managed snapshots that share its deletion policy.
export const sourceDetailPaths = "'$.toolResult','$.fileImport','$.formSelection','$.scopeClarification','$.assistantContextSeq'"

// Source coordinates outlive a withdrawn revision, including restores from older snapshots.
const oneTimeSchema = `CREATE TABLE IF NOT EXISTS one_time_spans(
  event_key TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL,
  PRIMARY KEY(event_key,start,end)) WITHOUT ROWID;`

export const maintenanceSchema = `
${oneTimeSchema}
CREATE TABLE IF NOT EXISTS history_jobs (
  domain TEXT NOT NULL, stream TEXT NOT NULL, session TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL,
  source TEXT NOT NULL, proof TEXT NOT NULL, state TEXT NOT NULL, token TEXT, deadline INTEGER, epoch INTEGER,
  recipient TEXT NOT NULL, PRIMARY KEY(domain,stream,session,seq,kind)
);
CREATE TABLE IF NOT EXISTS history_cursors (
  domain TEXT NOT NULL, stream TEXT NOT NULL, session TEXT NOT NULL, kind TEXT NOT NULL, seq INTEGER NOT NULL,
  PRIMARY KEY(domain,stream,session,kind)
);
CREATE TABLE IF NOT EXISTS history_budget (domain TEXT NOT NULL,day TEXT NOT NULL,used INTEGER NOT NULL,PRIMARY KEY(domain,day));
CREATE TABLE IF NOT EXISTS suppressions (domain TEXT NOT NULL, key TEXT NOT NULL,PRIMARY KEY(domain,key));
CREATE TABLE IF NOT EXISTS memory_vectors (
  domain TEXT NOT NULL,id TEXT NOT NULL,rev INTEGER NOT NULL,model TEXT NOT NULL,dimensions INTEGER NOT NULL,
  content_hash TEXT NOT NULL,vector BLOB NOT NULL,PRIMARY KEY(domain,id,rev,model),
  FOREIGN KEY(domain,id,rev) REFERENCES revisions(domain,id,rev)
);
CREATE TRIGGER IF NOT EXISTS drop_retired_vectors AFTER UPDATE OF state ON revisions WHEN NEW.state <> 'confirmed'
BEGIN DELETE FROM memory_vectors WHERE domain=NEW.domain AND id=NEW.id AND rev=NEW.rev; END`

interface Operations {
  transact<T>(work: () => T): T
  epoch(domain: string): number
  bump(domain: string): void
  list(domain: string): Rule[]
  validate(domain: string, session: string, source: Source, items: DraftItem[]): void
  duplicate(domain: string, item: DraftItem): boolean
  fingerprint(item: DraftItem): string
  draft(domain: string, session: string, source: Source, items: DraftItem[], key: string): Proposal
}
export type BackupTarget = { projectKey: string; root: string; sessionId: string }
const backupIntervals = { hourly: 3_600_000, daily: 86_400_000, weekly: 7 * 86_400_000 }
export type BackupFrequency = keyof typeof backupIntervals | 'cron' | 'off'
export interface BackupCadence {
  frequency: BackupFrequency
  expression?: string
}
interface BackupSchedule extends BackupCadence {
  nextAt: number | null
}
interface DueBackup extends BackupTarget {
  planId: string
  frequency: Exclude<BackupFrequency, 'off'>
  expression?: string
  nextAt: number
}
// A host running the older build may still upsert a daily/weekly frequency
// without updating expression. Only cron rows interpret the expression column.
const scheduleTable = `CREATE TABLE IF NOT EXISTS snapshot_schedules(
  domain TEXT PRIMARY KEY, root TEXT NOT NULL, session TEXT NOT NULL,
  frequency TEXT NOT NULL CHECK(frequency IN ('hourly','daily','weekly','cron')),
  next_at INTEGER NOT NULL, expression TEXT, plan_id TEXT NOT NULL DEFAULT (lower(hex(randomblob(16)))),
  CHECK(frequency<>'cron' OR expression IS NOT NULL))`
export interface HistoryInput {
  source: Source
  proof: string
}
export interface HistoryLease extends HistoryInput {
  domain: string
  recipient: string
  token: string
  epoch: number
  task?: string
}
type SqlRow = Record<string, unknown>
const sameConsent = (a: SqlRow, b: SqlRow) =>
  a.generation === b.generation && a.enabled === b.enabled && a.changed_at === b.changed_at
const hash = (values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex')
const eventKey = (s: Source, seq = s.seq) => hash(['event', s.storeId, s.sessionId, seq])
function spanKey(s: Source, item: DraftItem) {
  const e = item.evidence
  return e ? hash(['span', s.storeId, s.sessionId, e.seq, e.start, e.end]) : undefined
}
function meaning(item: DraftItem) {
  return hash([
    'meaning',
    item.kind ?? 'preference',
    item.action.trim(),
    item.when.trim(),
    item.exceptions.trim(),
    [...item.paths].sort(),
  ])
}
const kind = 'project-conventions-v1'
const decode = (value: unknown) => JSON.parse(String(value))

export class MaintenanceState {
  private archive: DatabaseSync
  private guards: (() => void)[] = []
  private db: DatabaseSync
  private ops: Operations
  constructor(dir: string, db: DatabaseSync, ops: Operations) {
    this.db = db
    this.ops = ops
    const folder = join(dir, 'backups')
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    const path = join(folder, 'projects.sqlite')
    this.archive = new DatabaseSync(path)
    try {
      chmodSync(path, 0o600)
      this.archive.exec(`PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;
        ${oneTimeSchema}
        CREATE TABLE IF NOT EXISTS portable_guards(domain TEXT NOT NULL,id TEXT NOT NULL,mode TEXT NOT NULL,
          PRIMARY KEY(domain,id,mode));
        CREATE TABLE IF NOT EXISTS consent_events(
          generation INTEGER PRIMARY KEY,enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),changed_at INTEGER NOT NULL,
          pending INTEGER NOT NULL DEFAULT 0 CHECK(pending IN (0,1)));
        CREATE TABLE IF NOT EXISTS snapshots(domain TEXT NOT NULL,id TEXT NOT NULL,created INTEGER NOT NULL,PRIMARY KEY(domain,id));
        CREATE TABLE IF NOT EXISTS snapshot_origins(domain TEXT NOT NULL,backup TEXT NOT NULL,plan_id TEXT,
          PRIMARY KEY(domain,backup));
        CREATE INDEX IF NOT EXISTS snapshots_by_plan ON snapshot_origins(domain,plan_id,backup);
        CREATE TRIGGER IF NOT EXISTS snapshot_origin_removed AFTER DELETE ON snapshots
          BEGIN DELETE FROM snapshot_origins WHERE domain=OLD.domain AND backup=OLD.id; END;
        CREATE TABLE IF NOT EXISTS snapshot_catalog(singleton INTEGER PRIMARY KEY CHECK(singleton=1),version INTEGER NOT NULL);
        INSERT OR IGNORE INTO snapshot_catalog VALUES(1,0);
        CREATE TRIGGER IF NOT EXISTS snapshot_added AFTER INSERT ON snapshots
          BEGIN UPDATE snapshot_catalog SET version=version+1 WHERE singleton=1; END;
        CREATE TRIGGER IF NOT EXISTS snapshot_removed AFTER DELETE ON snapshots
          BEGIN UPDATE snapshot_catalog SET version=version+1 WHERE singleton=1; END;
        CREATE TABLE IF NOT EXISTS entries(domain TEXT NOT NULL,backup TEXT NOT NULL,id TEXT NOT NULL,rev INTEGER NOT NULL,rule TEXT NOT NULL,
          PRIMARY KEY(domain,backup,id));
        CREATE INDEX IF NOT EXISTS snapshot_memory ON entries(domain,id,rev);
        CREATE TRIGGER IF NOT EXISTS snapshot_entry_resized AFTER UPDATE OF rule ON entries
          WHEN octet_length(NEW.rule) <> octet_length(OLD.rule)
          BEGIN UPDATE snapshot_catalog SET version=version+1 WHERE singleton=1; END;
        CREATE TRIGGER IF NOT EXISTS snapshot_entry_removed AFTER DELETE ON entries
          WHEN EXISTS (SELECT 1 FROM snapshots WHERE domain=OLD.domain AND id=OLD.backup)
          BEGIN UPDATE snapshot_catalog SET version=version+1 WHERE singleton=1; END;
        CREATE TABLE IF NOT EXISTS snapshot_sources(domain TEXT NOT NULL,backup TEXT NOT NULL,occurrence TEXT NOT NULL,
          stream TEXT NOT NULL,seq INTEGER NOT NULL,time INTEGER,slot TEXT,id TEXT NOT NULL,rev INTEGER NOT NULL,
          PRIMARY KEY(domain,backup,occurrence));
        CREATE TABLE IF NOT EXISTS profile_clocks(domain TEXT NOT NULL,slot TEXT NOT NULL,stream TEXT NOT NULL,
          seq INTEGER NOT NULL,time INTEGER,PRIMARY KEY(domain,slot,stream));
        CREATE TABLE IF NOT EXISTS fences(domain TEXT NOT NULL,id TEXT NOT NULL,rev INTEGER NOT NULL,PRIMARY KEY(domain,id));
        CREATE TABLE IF NOT EXISTS transferred_revisions(domain TEXT NOT NULL,id TEXT NOT NULL,rev INTEGER NOT NULL,
          PRIMARY KEY(domain,id,rev));
        CREATE TABLE IF NOT EXISTS suppression_keys(domain TEXT PRIMARY KEY,secret BLOB NOT NULL);
        CREATE TABLE IF NOT EXISTS purges(domain TEXT NOT NULL,id TEXT NOT NULL,mode TEXT NOT NULL,rev INTEGER NOT NULL,
          PRIMARY KEY(domain,id,mode));
        CREATE TABLE IF NOT EXISTS suppressions(domain TEXT NOT NULL,key TEXT NOT NULL,PRIMARY KEY(domain,key))`)
      this.archiveTransaction(() => {
        this.archive.exec(scheduleTable)
        // Rebuild under the writer lock to assign existing plans an identity while
        // preserving deadlines, including rows that predate cron support.
        const columns = this.archive.prepare('PRAGMA table_info(snapshot_schedules)').all().map(row => row.name)
        if (!columns.includes('plan_id')) {
          this.archive.exec(`ALTER TABLE snapshot_schedules RENAME TO snapshot_schedules_legacy;
            ${scheduleTable};
            INSERT INTO snapshot_schedules(domain,root,session,frequency,next_at,expression)
              SELECT domain,root,session,frequency,next_at,${columns.includes('expression') ? 'expression' : 'NULL'} FROM snapshot_schedules_legacy;
            DROP TABLE snapshot_schedules_legacy`)
        }
        this.archive.exec(`CREATE TABLE IF NOT EXISTS schedule_catalog(singleton INTEGER PRIMARY KEY CHECK(singleton=1),version INTEGER NOT NULL);
          INSERT OR IGNORE INTO schedule_catalog VALUES(1,0);
          CREATE TRIGGER IF NOT EXISTS schedule_added AFTER INSERT ON snapshot_schedules
            BEGIN UPDATE schedule_catalog SET version=version+1 WHERE singleton=1; END;
          CREATE TRIGGER IF NOT EXISTS schedule_removed AFTER DELETE ON snapshot_schedules
            BEGIN UPDATE schedule_catalog SET version=version+1 WHERE singleton=1; END;
          CREATE TRIGGER IF NOT EXISTS schedule_changed AFTER UPDATE ON snapshot_schedules
            WHEN OLD.frequency <> NEW.frequency OR OLD.expression IS NOT NEW.expression OR OLD.next_at <> NEW.next_at
            BEGIN UPDATE schedule_catalog SET version=version+1 WHERE singleton=1; END`)
      })
      this.cleanArchivedEpisodes()
    } catch (error) {
      this.archive.close()
      throw error
    }
  }
  private archiveTransaction<T>(work: () => T): T {
    this.archive.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      this.archive.exec('COMMIT')
      return result
    } catch (error) {
      if (this.archive.isTransaction) this.archive.exec('ROLLBACK')
      throw error
    }
  }

  reconcileConsent(rebuiltPrimary: boolean) {
    // Consent is profile-wide. A project restore must never restore earlier permissions.
    // The caller holds the primary writer lock before taking the archive writer lock.
    return this.archiveTransaction(() => {
      const current = this.db.prepare('SELECT generation,enabled,changed_at FROM memory_settings ORDER BY generation').all()
      // Publishing an enable writes the archive first. A pending enable whose primary commit
      // failed or was lost must be resolved as disabled before accepting a new permission.
      for (const pending of this.archive.prepare('SELECT generation,changed_at FROM consent_events WHERE pending=1').all()) {
        const acknowledged = current.some(e => e.generation === pending.generation && e.enabled === 1 &&
          e.changed_at === pending.changed_at)
        this.archive.prepare('UPDATE consent_events SET enabled=?,pending=0 WHERE generation=?')
          .run(Number(acknowledged), pending.generation)
      }
      const archived = this.archive.prepare('SELECT generation,enabled,changed_at FROM consent_events ORDER BY generation').all()
      let events = archived
      if (!archived.length) {
        events = current
      } else if (!rebuiltPrimary) {
        const length = Math.min(current.length, archived.length)
        let common = 0
        while (common < length && sameConsent(current[common], archived[common])) common++
        if (common === length) {
          if (current.length > archived.length) events = current
        } else {
          // Independently edited copies have incomparable permission histories. Deny capture
          // from the first disputed instant and allocate a generation unused by either branch.
          const at = Math.min(Number(current[common].changed_at), Number(archived[common].changed_at))
          const generation = Math.max(Number(current.at(-1)!.generation), Number(archived.at(-1)!.generation)) + 1
          events = archived.slice(0, common)
          if (!common) events.push({ generation: 0, enabled: 0, changed_at: 0 })
          events.push({ generation, enabled: 0, changed_at: at })
        }
      }
      if (events !== archived) {
        this.archive.exec('DELETE FROM consent_events')
        const insert = this.archive.prepare('INSERT INTO consent_events(generation,enabled,changed_at) VALUES(?,?,?)')
        for (const e of events) insert.run(e.generation, e.enabled, e.changed_at)
      }
      if (current.length !== events.length || events.some((e,i) => !sameConsent(e,current[i]))) {
        this.db.exec('DELETE FROM memory_settings')
        const insert = this.db.prepare('INSERT INTO memory_settings VALUES(?,?,?)')
        for (const e of events) insert.run(e.generation, e.enabled, e.changed_at)
      }
      return events.at(-1)
    })
  }

  private latestConsent() {
    const primary = this.db.prepare('SELECT * FROM memory_settings ORDER BY generation DESC LIMIT 1').get()
    const archived = this.archive.prepare('SELECT * FROM consent_events ORDER BY generation DESC LIMIT 1').get()
    if (primary && archived && sameConsent(primary, archived)) return archived
    // Another writer may be between the archive commit and primary commit or have crashed.
    // Reconcile under the primary writer lock before using the permission.
    return this.db.isTransaction
      ? this.reconcileConsent(false)
      : this.ops.transact(() => this.reconcileConsent(false))
  }

  consentGeneration() {
    const e = this.latestConsent()
    return e?.enabled === 1 ? Number(e.generation) : undefined
  }

  consentAt(time: number) {
    const latest = this.latestConsent()
    if (!latest) return false
    const e = this.archive.prepare(`SELECT generation,enabled,changed_at FROM consent_events
      WHERE changed_at<=? AND generation<=? ORDER BY generation DESC LIMIT 1`).get(time, latest.generation)
    return e?.enabled === 1 && (e.generation === 0 || Number(e.changed_at) < time)
  }

  setConsent(enabled: boolean) {
    // Keep this permission change independent of indexing, backup cleanup and other queued
    // maintenance. A failed primary write must roll back the archive permission as well.
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const latest = this.latestConsent()
      if (!latest) throw new StoreError('settings_unavailable')
      const value = Number(enabled)
      if (latest.enabled === value) {
        this.db.exec('COMMIT')
        return false
      }
      const generation = Number(latest.generation) + 1
      const time = Math.max(Date.now(), Number(latest.changed_at))
      this.db.prepare('INSERT OR REPLACE INTO memory_settings VALUES(?,?,?)').run(generation, value, time)
      this.archiveTransaction(() => {
        this.archive.prepare('INSERT INTO consent_events(generation,enabled,changed_at,pending) VALUES(?,?,?,?)')
          .run(generation, value, time, value)
      })
      this.db.exec('COMMIT')
      if (enabled) {
        // Both copies have durably acknowledged this generation. Cleanup can be retried by
        // reconciliation; failing to remove a marker cannot turn an unsuccessful grant on.
        try {
          this.archive.prepare('UPDATE consent_events SET pending=0 WHERE generation=? AND changed_at=?').run(generation, time)
        } catch { /* Reconciliation checks the primary acknowledgement. */ }
      }
      return true
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw error
    }
  }

  private cleanArchivedEpisodes() {
    const due = this.archive
      .prepare(
        `SELECT domain,id,rev FROM entries WHERE json_extract(rule,'$.kind')='episode'
      AND json_extract(rule,'$.confirmedAt')<=? GROUP BY domain,id,rev`,
      )
      .all(Date.now() - episodeBodyDays * 86400000)
    for (const row of due) {
      this.archive
        .prepare('DELETE FROM entries WHERE domain=? AND id=? AND rev=?')
        .run(row.domain, row.id, row.rev)
      this.archive
        .prepare('DELETE FROM snapshot_sources WHERE domain=? AND id=? AND rev=?')
        .run(row.domain, row.id, row.rev)
    }
  }
  close() {
    this.archive.close()
  }
  discardGuards() {
    this.guards = []
  }
  // The archive is outside the recoverable primary DB. Publish fences durably before the
  // primary commit, after all semantic checks pass. A disk failure between commits may hide
  // an old backup entry, but can never grant permission to resurrect it.
  flushGuards() {
    if (!this.guards.length) return
    this.archive.exec('BEGIN IMMEDIATE')
    try {
      for (const work of this.guards) work()
      this.archive.exec('COMMIT')
    } catch (error) {
      if (this.archive.isTransaction) this.archive.exec('ROLLBACK')
      throw error
    } finally {
      this.discardGuards()
    }
  }
  reconcileArchive() {
    // A recovered primary may predate a later withdrawal or quote deletion. Never serve its
    // stale head while waiting for a user to select a newer snapshot.
    const changed = new Set<string>()
    // Portable guards also cover records the receiver had never seen. A recovered
    // primary can contain a later local revision than the head at import time.
    for (const row of this.archive.prepare('SELECT domain,id,mode FROM portable_guards').all()) {
      const domain = String(row.domain), id = String(row.id)
      const head = this.db.prepare('SELECT rev FROM heads WHERE domain=? AND id=?').get(domain,id)
      if (!head) continue
      const rev = Number(head.rev)
      if (row.mode !== 'quote') {
        const marked = this.db.prepare("UPDATE revisions SET state='revoked',retired=? WHERE domain=? AND id=? AND rev=? AND state='confirmed'")
          .run(Date.now(),domain,id,rev)
        if (marked.changes) { this.retire(domain,id,rev); changed.add(domain) }
      }
      if (row.mode === 'body' && this.db.prepare("SELECT 1 FROM revisions WHERE domain=? AND id=? AND payload<>'{}' LIMIT 1").get(domain,id)) {
        this.forgetSignature(domain,id,rev)
        this.erase(domain,id,rev)
        changed.add(domain)
      }
      if (row.mode === 'quote' && this.hasRetainedQuote(domain,id)) {
        this.suppressQuotes(domain,id)
        this.db.prepare("UPDATE evidence SET source='{}',quote='',type='receipt' WHERE domain=? AND id=?").run(domain,id)
        this.db.prepare("UPDATE revisions SET payload=json_remove(payload,'$.evidence') WHERE domain=? AND id=?").run(domain,id)
        changed.add(domain)
      }
    }
    for (const f of this.archive.prepare('SELECT * FROM fences').all()) {
      const head = this.db
        .prepare(
          `SELECT h.rev FROM heads h JOIN revisions r USING(domain,id,rev) WHERE
        h.domain=? AND h.id=? AND h.rev<=? AND r.state='confirmed'`,
        )
        .get(f.domain, f.id, f.rev)
      if (!head) continue
      this.retire(String(f.domain), String(f.id), Number(head.rev))
      this.db
        .prepare("UPDATE revisions SET state='revoked',retired=? WHERE domain=? AND id=? AND rev=?")
        .run(Date.now(), f.domain, f.id, head.rev)
      changed.add(String(f.domain))
    }
    for (const row of this.archive.prepare('SELECT domain,id,rev FROM transferred_revisions').iterate())
      this.eraseTransferredRevision(String(row.domain), String(row.id), Number(row.rev))
    for (const f of this.archive.prepare('SELECT * FROM purges').all()) {
      const args = [f.domain, f.id, f.rev] as const
      if (f.mode === 'signature') {
        if (this.db.prepare('SELECT 1 FROM heads WHERE domain=? AND id=? AND rev<=?').get(...args))
          this.db.prepare('DELETE FROM episode_signatures WHERE domain=? AND id=?').run(f.domain, f.id)
        continue
      }
      for (const row of this.db
        .prepare(
          `SELECT e.source,e.quote,r.payload,p.source AS batch FROM evidence e
          JOIN revisions r USING(domain,id,rev) JOIN proposals p ON p.domain=r.domain AND p.id=r.batch
          WHERE e.domain=? AND e.id=? AND e.rev<=? AND (e.quote<>'' OR e.source<>'{}')`,
        )
        .all(...args))
        this.blockSource(String(f.domain), row, f.mode === 'body')
      const redacted = this.db
        .prepare(
          "UPDATE evidence SET quote='',source='{}',type='receipt' WHERE domain=? AND id=? AND rev<=? AND (quote<>'' OR source<>'{}')",
        )
        .run(...args)
      if (f.mode === 'body')
        this.db
          .prepare(
            "UPDATE revisions SET action='',condition='',paths='[]',slot=NULL,payload='{}',proactive=NULL,fingerprint='',retired=NULL WHERE domain=? AND id=? AND rev<=?",
          )
          .run(...args)
      else
        this.db
          .prepare(
            "UPDATE revisions SET payload=json_remove(payload,'$.evidence') WHERE domain=? AND id=? AND rev<=? AND json_type(payload,'$.evidence') IS NOT NULL",
          )
          .run(...args)
      if (redacted.changes) changed.add(String(f.domain))
    }
    for (const domain of changed) {
      for (const p of this.db
        .prepare("SELECT id,source,items FROM proposals WHERE domain=? AND state='pending'")
        .all(domain))
        if ((decode(p.items) as DraftItem[]).some((i) => this.blockedHistory(domain, decode(p.source), i)))
          this.db
            .prepare("UPDATE proposals SET state='cancelled',items='[]' WHERE domain=? AND id=?")
            .run(domain, String(p.id))
      this.ops.bump(domain)
    }
  }
  // A scope correction moves the source and wording of exactly one revision. A
  // purge-through fence would also erase unrelated, earlier versions of that ID.
  releaseTransferredRevision(domain: string, id: string, rev: number) {
    this.eraseTransferredRevision(domain, id, rev)
    this.guards.push(() => {
      this.archive.prepare('INSERT OR IGNORE INTO transferred_revisions VALUES(?,?,?)').run(domain, id, rev)
    })
  }
  private eraseTransferredRevision(domain: string, id: string, rev: number) {
    const versions = [domain, id, rev] as const
    const old = this.db.prepare(`SELECT r.batch,r.payload,p.source FROM revisions r JOIN proposals p
      ON p.domain=r.domain AND p.id=r.batch WHERE r.domain=? AND r.id=? AND r.rev=? AND r.state<>'confirmed'`).get(...versions)
    if (!old) return
    if (old.payload !== '{}') {
      this.db.prepare("UPDATE evidence SET quote='',type='receipt',source='{}' WHERE domain=? AND id=? AND rev=?").run(...versions)
      this.db.prepare(`UPDATE revisions SET action='',condition='',paths='[]',slot=NULL,payload='{}',
        proactive=NULL,fingerprint='',retired=NULL WHERE domain=? AND id=? AND rev=?`).run(...versions)
      // retire() already sealed the source clock and replay guards before the move.
      this.db.prepare('DELETE FROM automatic_sources WHERE domain=? AND id=? AND rev=?').run(...versions)
    }
    if (old.source === '{}') return
    this.db.prepare(`UPDATE proposals SET source='{}' WHERE domain=? AND id=? AND NOT EXISTS
      (SELECT 1 FROM revisions WHERE domain=? AND batch=? AND (id<>? OR rev<>?))`)
      .run(domain, old.batch, domain, old.batch, id, rev)
  }
  forgetSignature(domain: string, id: string, rev: number) {
    this.db.prepare('DELETE FROM episode_signatures WHERE domain=? AND id=?').run(domain, id)
    this.purgeThrough(domain, id, 'signature', rev)
  }
  private purgeThrough(domain: string, id: string, mode: 'quote' | 'body' | 'signature', rev: number) {
    this.guards.push(() => {
      this.archive
        .prepare(
          `INSERT INTO purges VALUES(?,?,?,?) ON CONFLICT(domain,id,mode)
      DO UPDATE SET rev=max(rev,excluded.rev)`,
        )
        .run(domain, id, mode, rev)
    })
  }
  private keyed(domain: string, key: string, create: boolean) {
    let secret = this.archive
      .prepare('SELECT secret FROM suppression_keys WHERE domain=?')
      .get(domain)?.secret
    if (!(secret instanceof Uint8Array) && create) {
      this.archive.prepare('INSERT OR IGNORE INTO suppression_keys VALUES(?,randomblob(32))').run(domain)
      secret = this.archive.prepare('SELECT secret FROM suppression_keys WHERE domain=?').get(domain)?.secret
    }
    return secret instanceof Uint8Array
      ? 'h1:' + createHmac('sha256', secret).update(key).digest('hex')
      : undefined
  }
  private suppress(domain: string, key: string) {
    key = this.keyed(domain, key, true)!
    this.db.prepare('INSERT OR IGNORE INTO suppressions VALUES(?,?)').run(domain, key)
    this.guards.push(() => {
      this.archive.prepare('INSERT OR IGNORE INTO suppressions VALUES(?,?)').run(domain, key)
    })
  }
  private suppressed(domain: string, key: string) {
    const q = 'SELECT 1 FROM suppressions WHERE domain=? AND key=?'
    const keyed = this.keyed(domain, key, false)
    return !!(keyed && (this.db.prepare(q).get(domain, keyed) || this.archive.prepare(q).get(domain, keyed)))
  }
  retiredInput(domain: string, key: string) {
    return this.suppressed(domain, key)
  }
  markOneTime(source: Source, span: NonNullable<DraftItem['evidence']>) {
    const insert = 'INSERT OR IGNORE INTO one_time_spans VALUES(?,?,?)'
    const key = eventKey(source, span.seq)
    this.db.prepare(insert).run(key, span.start, span.end)
    this.guards.push(() => this.archive.prepare(insert).run(key, span.start, span.end))
  }
  private wasOneTime(source: Source, item: DraftItem) {
    if (source.origin === 'manual') return false
    const span = item.evidence
    const key = eventKey(source, span?.seq)
    const query = 'SELECT 1 FROM one_time_spans WHERE event_key=? AND start<? AND end>? LIMIT 1'
    const args = [key, span?.end ?? Number.MAX_SAFE_INTEGER, span?.start ?? 0] as const
    return !!(this.db.prepare(query).get(...args) || this.archive.prepare(query).get(...args))
  }
  blockedOccurrence(domain: string, source: Source, item: DraftItem) {
    const span = spanKey(source, item)
    return (
      this.wasOneTime(source, item) || this.suppressed(domain, eventKey(source, item.evidence?.seq)) ||
      (!!span && this.suppressed(domain, span)) ||
      this.suppressed(domain, hash(['occurrence', eventKey(source, item.evidence?.seq), meaning(item)]))
    )
  }
  blockedHistory(domain: string, source: Source, item: DraftItem) {
    return this.blockedOccurrence(domain, source, item) || this.suppressed(domain, meaning(item))
  }
  staleSlot(domain: string, slot: string, stream: string, seq: number, time: number | null) {
    return !!this.archive
      .prepare(
        `SELECT 1 FROM profile_clocks WHERE domain=? AND slot=? AND
      ((stream=? AND seq>?) OR (stream<>? AND (time>? OR (time=? AND stream>?)))) LIMIT 1`,
      )
      .get(domain, slot, stream, seq, stream, time, time, stream)
  }
  rejectDrafts(domain: string, s: Source, items: DraftItem[]) {
    for (const item of items) {
      const observed = { ...s, ...(item.source as Partial<Source> | undefined) }
      const span = spanKey(observed, item)
      if (span) this.suppress(domain, span)
      this.suppress(domain, hash(['occurrence', eventKey(observed, item.evidence?.seq), meaning(item)]))
    }
  }
  private revisions(domain: string, id: string, rev?: number) {
    const q = `SELECT e.source,e.quote,r.payload,r.fingerprint,p.source AS batch FROM evidence e
      JOIN revisions r USING(domain,id,rev) JOIN proposals p ON p.domain=r.domain AND p.id=r.batch WHERE e.domain=? AND e.id=?`
    return rev === undefined
      ? this.db.prepare(q).all(domain, id)
      : this.db.prepare(q + ' AND r.rev=?').all(domain, id, rev)
  }
  private blockSource(domain: string, row: SqlRow, allowMeaning: boolean) {
    const item = decode(row.payload) as DraftItem
    const observed = decode(row.source) as Source
    const s = observed.storeId ? observed : (decode(row.batch) as Source)
    if (s.storeId) {
      const span = spanKey(s, item)
      if (span) this.suppress(domain, span)
      else if (!item.action || s.origin !== 'manual') this.suppress(domain, eventKey(s))
      if (item.action)
        this.suppress(domain, hash(['occurrence', eventKey(s, item.evidence?.seq), meaning(item)]))
    }
    if (allowMeaning && item.action) this.suppress(domain, meaning(item))
  }
  retire(domain: string, id: string, rev: number) {
    for (const row of this.revisions(domain, id, rev)) this.blockSource(domain, row, true)
    // A duplicate can be the only occurrence that used this alias. Keep its body-free input key
    // even when a backup predates that occurrence or the retired revision ages out of the database.
    for (const row of this.db.prepare(`SELECT occurrence FROM automatic_sources
      WHERE domain=? AND id=? AND rev=? AND occurrence GLOB 'input:*'`).iterate(domain, id, rev))
      this.suppress(domain, String(row.occurrence))
    for (const p of this.db
      .prepare(
        "SELECT id,source,items FROM proposals WHERE domain=? AND state='pending' AND idem LIKE 'history:%'",
      )
      .all(domain)) {
      if ((decode(p.items) as DraftItem[]).some((i) => this.blockedHistory(domain, decode(p.source), i)))
        this.db
          .prepare("UPDATE proposals SET state='cancelled',items='[]' WHERE domain=? AND id=?")
          .run(domain, String(p.id))
    }
    const clocks = this.db
      .prepare(
        `SELECT slot,stream,max(seq) AS seq,max(time) AS time FROM automatic_sources
      WHERE domain=? AND id=? AND rev=? AND slot IS NOT NULL GROUP BY slot,stream`,
      )
      .all(domain, id, rev)
    this.guards.push(() => {
      for (const clock of clocks)
        this.archive
          .prepare(
            `INSERT INTO profile_clocks VALUES(?,?,?,?,?)
        ON CONFLICT(domain,slot,stream) DO UPDATE SET seq=max(seq,excluded.seq),
        time=CASE WHEN time IS NULL OR excluded.time>time THEN excluded.time ELSE time END`,
          )
          .run(domain, clock.slot, clock.stream, clock.seq, clock.time)
      this.archive
        .prepare('DELETE FROM snapshot_sources WHERE domain=? AND id=? AND rev<=?')
        .run(domain, id, rev)
      this.archive
        .prepare(
          'INSERT INTO fences VALUES(?,?,?) ON CONFLICT(domain,id) DO UPDATE SET rev=max(fences.rev,excluded.rev)',
        )
        .run(domain, id, rev)
      this.archive.prepare('DELETE FROM entries WHERE domain=? AND id=? AND rev<=?').run(domain, id, rev)
    })
  }
  hasRetainedQuote(domain: string, id: string): boolean {
    const quote = this.db.prepare("SELECT 1 FROM evidence WHERE domain=? AND id=? AND (quote<>'' OR type='tool_result') LIMIT 1")
    if (quote.get(domain, id)) return true
    return !!this.archive
      .prepare("SELECT 1 FROM entries WHERE domain=? AND id=? AND (json_extract(rule,'$.user_quote')<>'' OR json_extract(rule,'$.quoteType')='tool_result') LIMIT 1")
      .get(domain, id)
  }
  suppressQuotes(domain: string, id: string) {
    const head = this.db.prepare('SELECT rev FROM heads WHERE domain=? AND id=?').get(domain, id)
    if (head) this.purgeThrough(domain, id, 'quote', Number(head.rev))
    for (const row of this.revisions(domain, id)) this.blockSource(domain, row, false)
    this.guards.push(() => {
      for (const row of this.archive
        .prepare('SELECT backup,rule FROM entries WHERE domain=? AND id=?')
        .all(domain, id)) {
        const rule: Rule = decode(row.rule)
        rule.user_quote = ''
        rule.quoteType = 'receipt'
        delete rule.evidence
        this.archive
          .prepare('UPDATE entries SET rule=? WHERE domain=? AND backup=? AND id=?')
          .run(JSON.stringify({ ...rule, source: {} }), domain, String(row.backup), id)
      }
    })
  }
  expireEpisode(domain: string, id: string, rev: number) {
    this.retire(domain, id, rev)
    for (const raw of this.db
      .prepare("SELECT id,source,items FROM proposals WHERE domain=? AND state='pending'")
      .all(domain)) {
      const s = decode(raw.source) as Source
      if (
        (decode(raw.items) as DraftItem[]).some(
          (item) =>
            (item.replace as { id?: string } | undefined)?.id === id || this.blockedHistory(domain, s, item),
        )
      )
        this.db
          .prepare("UPDATE proposals SET items='[]',state='cancelled' WHERE domain=? AND id=?")
          .run(domain, String(raw.id))
    }
    const from = this.db
      .prepare('SELECT batch FROM revisions WHERE domain=? AND id=? AND rev=?')
      .get(domain, id, rev)
    if (
      from &&
      !this.db
        .prepare('SELECT 1 FROM revisions WHERE domain=? AND batch=? AND (id<>? OR rev<>?)')
        .get(domain, from.batch, id, rev)
    ) {
      this.db
        .prepare("UPDATE proposals SET source='{}',idem=id WHERE domain=? AND id=?")
        .run(domain, from.batch)
    }
  }
  erase(domain: string, id: string, rev: number) {
    this.purgeThrough(domain, id, 'body', rev)
    for (const row of this.revisions(domain, id)) this.blockSource(domain, row, true)
    this.retire(domain, id, rev)
    this.db
      .prepare("UPDATE evidence SET source='{}',quote='',type='receipt' WHERE domain=? AND id=?")
      .run(domain, id)
    this.db
      .prepare(
        "UPDATE revisions SET action='',condition='',paths='[]',payload='{}',proactive=NULL,slot=NULL,fingerprint='',retired=NULL WHERE domain=? AND id=?",
      )
      .run(domain, id)
    this.db.prepare('DELETE FROM memory_vectors WHERE domain=? AND id=?').run(domain, id)
    // A queued draft can refer to an older revision's exact utterance even after a correction.
    for (const row of this.db
      .prepare("SELECT id,source,items FROM proposals WHERE domain=? AND state='pending'")
      .all(domain)) {
      const s = decode(row.source)
      if (
        (decode(row.items) as DraftItem[]).some(
          (i) => this.blockedOccurrence(domain, s, i) || this.suppressed(domain, meaning(i)),
        )
      )
        this.db
          .prepare("UPDATE proposals SET items='[]',state='cancelled' WHERE domain=? AND id=?")
          .run(domain, String(row.id))
    }
  }
  portableGuards(domain: string) {
    const rows = this.archive.prepare(`SELECT id,mode FROM portable_guards WHERE domain=?
      UNION SELECT id,mode FROM purges WHERE domain=? AND mode IN ('body','quote')
      UNION SELECT id,'body' FROM transferred_revisions WHERE domain=?`).all(domain, domain, domain)
    // Reconciliation also marks superseded versions in a recovered primary as
    // revoked. Only an actual withdrawal is a deletion on another device.
    const revoked = this.db.prepare(`SELECT DISTINCT h.id FROM heads h JOIN audit a
      ON a.domain=h.domain AND a.memory=h.id AND a.rev=h.rev
      WHERE h.domain=? AND a.event IN ('revoke','clear','episode_expired')`).all(domain)
    return {
      removed: new Set([...rows.filter(r => r.mode === 'removed'), ...revoked].map(r => String(r.id))),
      erased: new Set(rows.filter(r => r.mode === 'body').map(r => String(r.id))),
      clearedQuotes: new Set(rows.filter(r => r.mode === 'quote').map(r => String(r.id))),
    }
  }
  rememberPortableGuard(domain: string, id: string, mode: 'removed' | 'body' | 'quote') {
    this.guards.push(() => {
      this.archive.prepare('INSERT OR IGNORE INTO portable_guards VALUES(?,?,?)').run(domain, id, mode)
      // The receiving device may have only a snapshot, with no matching primary head yet.
      this.archive.prepare('DELETE FROM snapshot_sources WHERE domain=? AND id=?').run(domain, id)
      if (mode === 'quote') this.archive.prepare(`UPDATE entries SET rule=json_set(json_remove(rule,'$.evidence'),
        '$.source',json('{}'),'$.user_quote','','$.quoteType','receipt') WHERE domain=? AND id=?`).run(domain, id)
      else this.archive.prepare('DELETE FROM entries WHERE domain=? AND id=?').run(domain, id)
    })
  }
  listBackups(domain: string, planId?: string) {
    // octet_length on a stored TEXT column uses its recorded byte length, including
    // for archived rules from older versions, without materializing their JSON.
    return this.archive.prepare(`SELECT s.id,s.created,COUNT(e.id) AS entries,
      CASE WHEN o.backup IS NULL THEN 'unknown' WHEN o.plan_id IS NULL THEN 'manual' ELSE 'scheduled' END AS source,
      COALESCE(SUM(octet_length(e.rule)),0) AS bytes FROM snapshots s
      LEFT JOIN snapshot_origins o ON o.domain=s.domain AND o.backup=s.id
      LEFT JOIN entries e ON e.domain=s.domain AND e.backup=s.id
      WHERE s.domain=? ${planId === undefined ? '' : 'AND o.plan_id=?'}
      GROUP BY s.id,s.created ORDER BY s.created DESC,s.rowid DESC`).all(...(planId === undefined ? [domain] : [domain, planId]))
      .map(row => ({ id: String(row.id), created: Number(row.created), entries: Number(row.entries),
        contentBytes: Number(row.bytes), source: String(row.source) }))
  }
  backupVersion() {
    return Number(this.archive.prepare('SELECT version FROM snapshot_catalog WHERE singleton=1').get()!.version)
  }
  scheduleVersion() {
    return Number(this.archive.prepare('SELECT version FROM schedule_catalog WHERE singleton=1').get()!.version)
  }
  savedBackupTargets(): BackupTarget[] {
    return this.archive.prepare('SELECT domain, root, session FROM snapshot_schedules').all()
      .map(row => ({ projectKey: String(row.domain), root: String(row.root), sessionId: String(row.session) }))
  }
  listBackupSchedules(domains: string[]) {
    return this.archive.prepare(`SELECT domain, plan_id, frequency, expression, next_at FROM snapshot_schedules
      WHERE domain IN (SELECT value FROM json_each(?)) ORDER BY next_at, domain`).all(JSON.stringify(domains))
      .map(row => ({ projectKey: String(row.domain), planId: String(row.plan_id), ...this.storedSchedule(row) }))
  }
  private storedSchedule(row: SqlRow): BackupSchedule {
    return { frequency: row.frequency as BackupFrequency, nextAt: Number(row.next_at),
      ...(row.frequency === 'cron' ? { expression: String(row.expression) } : {}) }
  }
  backupSchedule(domain: string): BackupSchedule {
    const row = this.archive.prepare('SELECT frequency,next_at,expression FROM snapshot_schedules WHERE domain=?').get(domain)
    return row ? this.storedSchedule(row) : { frequency: 'off', nextAt: null }
  }
  previewBackupSchedule(domain: string, frequency: BackupFrequency, now = Date.now(), expression?: string): BackupSchedule {
    if (frequency === 'off') return { frequency, nextAt: null }
    const previous = this.backupSchedule(domain)
    if (frequency === 'cron') {
      try {
        const cron = normalizeSnapshotCron(expression ?? '')
        if (previous.frequency === 'cron' && previous.expression === cron) return previous
        return { frequency, expression: cron, nextAt: nextSnapshotCron(cron, now) }
      } catch (error) {
        if (error instanceof Error && error.message === 'invalid_cron') throw new StoreError('invalid_cron')
        throw error
      }
    }
    return previous.frequency === frequency ? previous : { frequency, nextAt: now + backupIntervals[frequency] }
  }
  setBackupSchedule(target: BackupTarget, frequency: BackupFrequency, now = Date.now(), expression?: string, expected?: BackupCadence) {
    const { projectKey, root, sessionId } = target
    return this.ops.transact(() => {
      // The primary writer lock serializes this check with other editors and the timer.
      // Taking a snapshot advances next_at without changing which plan the user saw.
      if (expected) {
        const current = this.backupSchedule(projectKey)
        if (current.frequency !== expected.frequency || current.expression !== expected.expression)
          throw new StoreError('schedule_changed')
      }
      const schedule = this.previewBackupSchedule(projectKey, frequency, now, expression)
      if (frequency === 'off') {
        this.guards.push(() => this.archive.prepare('DELETE FROM snapshot_schedules WHERE domain=?').run(projectKey))
      } else {
        this.guards.push(() => this.archive.prepare(`INSERT INTO snapshot_schedules(domain,root,session,frequency,next_at,expression)
          VALUES(?,?,?,?,?,?) ON CONFLICT(domain) DO UPDATE SET root=excluded.root, session=excluded.session,
          frequency=excluded.frequency, next_at=excluded.next_at, expression=excluded.expression`)
          .run(projectKey, root, sessionId, frequency, schedule.nextAt, schedule.expression ?? null))
      }
      return schedule
    })
  }
  dueBackups(now = Date.now()): DueBackup[] {
    return this.archive.prepare('SELECT * FROM snapshot_schedules WHERE next_at<=? ORDER BY next_at,domain').all(now)
      .map(row => ({ projectKey: String(row.domain), root: String(row.root), sessionId: String(row.session),
        planId: String(row.plan_id), frequency: row.frequency as DueBackup['frequency'], nextAt: Number(row.next_at),
        ...(row.frequency === 'cron' ? { expression: String(row.expression) } : {}) }))
  }
  runDueBackup(schedule: DueBackup, now = Date.now()) {
    const { projectKey, root, sessionId, planId, frequency, nextAt, expression } = schedule
    return this.ops.transact(() => {
      // All schedule changes take the same primary writer lock. Another host may have
      // already taken this snapshot or the owner may have disabled it during authorization.
      if (nextAt > now || !this.archive.prepare(`SELECT 1 FROM snapshot_schedules WHERE domain=? AND root=? AND session=?
        AND plan_id=? AND frequency=? AND next_at=? AND (frequency<>'cron' OR expression IS ?)`)
        .get(projectKey, root, sessionId, planId, frequency, nextAt, expression ?? null)) return
      let following: number
      if (frequency === 'cron') {
        following = nextSnapshotCron(expression!, now)
      } else {
        const interval = backupIntervals[frequency]
        following = nextAt + (Math.floor((now - nextAt) / interval) + 1) * interval
      }
      const result = this.queueSnapshot(projectKey, planId)
      // flushGuards commits the snapshot and its next deadline in the same archive transaction.
      this.guards.push(() => this.archive.prepare('UPDATE snapshot_schedules SET next_at=? WHERE domain=?').run(following, projectKey))
      return result
    })
  }
  private dropSnapshot(domain: string, id: string) {
    // Removing the parent first publishes one catalog change for the whole snapshot.
    this.archive.prepare('DELETE FROM snapshots WHERE domain=? AND id=?').run(domain, id)
    this.archive.prepare('DELETE FROM snapshot_sources WHERE domain=? AND backup=?').run(domain, id)
    this.archive.prepare('DELETE FROM entries WHERE domain=? AND backup=?').run(domain, id)
  }
  deleteBackup(domain: string, id: string) {
    return this.ops.transact(() => {
      const deleted = !!this.archive.prepare('SELECT 1 FROM snapshots WHERE domain=? AND id=?').get(domain, id)
      if (deleted) this.guards.push(() => this.dropSnapshot(domain, id))
      return { deleted }
    })
  }
  backup(domain: string, retain?: number) {
    if (retain !== undefined && (!Number.isSafeInteger(retain) || retain < 1)) throw new StoreError('invalid_retention')
    return this.ops.transact(() => this.queueSnapshot(domain, null, retain))
  }
  private queueSnapshot(domain: string, planId: string | null, retain?: number) {
    const id = 'backup-' + randomUUID()
    const rules = this.ops.list(domain)
    this.guards.push(() => {
      this.archive.prepare('INSERT INTO snapshots VALUES(?,?,?)').run(domain, id, Date.now())
      // Older hosts still insert three snapshot columns. A missing origin means unrecorded.
      this.archive.prepare('INSERT INTO snapshot_origins(domain,backup,plan_id) VALUES(?,?,?)').run(domain, id, planId)
      const save = this.archive.prepare('INSERT INTO entries VALUES(?,?,?,?,?)')
      for (const rule of rules) {
        if (this.fenced(domain, rule.id, rule.rev)) continue
        save.run(domain, id, rule.id, rule.rev, JSON.stringify(rule))
        for (const s of this.db
          .prepare('SELECT * FROM automatic_sources WHERE domain=? AND id=? AND rev=?')
          .all(domain, rule.id, rule.rev))
          this.archive
            .prepare('INSERT INTO snapshot_sources VALUES(?,?,?,?,?,?,?,?,?)')
            .run(domain, id, s.occurrence, s.stream, s.seq, s.time, s.slot, rule.id, rule.rev)
      }
      if (retain !== undefined) {
        const old = this.archive.prepare('SELECT id FROM snapshots WHERE domain=? ORDER BY created DESC,rowid DESC LIMIT -1 OFFSET ?').all(domain, retain)
        for (const row of old) this.dropSnapshot(domain, String(row.id))
      }
    })
    return { id, entries: rules.filter((r) => !this.fenced(domain, r.id, r.rev)).length }
  }
  fenced(domain: string, id: string, rev: number) {
    return !!this.archive
      .prepare('SELECT 1 FROM fences WHERE domain=? AND id=? AND rev>=?')
      .get(domain, id, rev)
  }
  /** Insert a logical snapshot revision inside the caller's primary write transaction. */
  installSnapshotRule(domain: string, session: string, r: Rule, previous?: Rule) {
    if (previous) {
      if (previous.kind === 'episode') this.forgetSignature(domain, previous.id, previous.rev)
      this.retire(domain, previous.id, previous.rev)
      this.db.prepare("UPDATE revisions SET state='superseded',retired=? WHERE domain=? AND id=? AND rev=?").run(Date.now(), domain, previous.id, previous.rev)
    }
    const {
      id: memory,
      domainId: _domainId,
      rev,
      familyId,
      confirmedAt,
      pinned,
      source,
      quoteType,
      user_quote,
      ...payload
    } = r
    const batch = 'auto-' + randomUUID(),
      receipt = JSON.stringify({ state: 'confirmed', entries: [{ id: memory, rev }] })
    this.db
      .prepare(
        `INSERT INTO proposals(domain,id,session,turn,source,items,created,rev,epoch,digest,idem,state,receipt)
      VALUES(?,?,?,'restore',json_remove(?,${sourceDetailPaths}),'[]',?,1,?,'',?,'confirmed',?)`,
      )
      .run(
        domain,
        batch,
        session,
        JSON.stringify(source),
        Date.now(),
        this.ops.epoch(domain),
        batch,
        receipt,
      )
    const saved = this.db
      .prepare(
        `INSERT INTO revisions(domain,id,rev,batch,previous,family,slot,action,condition,paths,payload,confirmed,state,fingerprint,proactive)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'confirmed',?,?)`,
      )
      .run(
        domain,
        memory,
        rev,
        batch,
        previous?.rev ?? null,
        familyId,
        r.slot ?? null,
        r.action,
        r.when,
        JSON.stringify(r.paths),
        JSON.stringify(payload),
        confirmedAt,
        this.ops.fingerprint(r),
        promptRole(r),
      )
    indexRevision(this.db, domain, saved.lastInsertRowid, r)
    this.db
      .prepare('INSERT INTO evidence VALUES(?,?,?,?,?,?)')
      .run(domain, memory, rev, quoteType, user_quote, JSON.stringify(source))
    this.db
      .prepare(
        'INSERT INTO heads VALUES(?,?,?,?) ON CONFLICT(domain,id) DO UPDATE SET rev=excluded.rev,pinned=excluded.pinned',
      )
      .run(domain, memory, rev, +pinned)
    this.db
      .prepare(
        "INSERT INTO audit(domain,session,event,memory,rev,meta,time) VALUES(?,?,'restore',?,?,'{}',?)",
      )
      .run(domain, session, memory, rev, Date.now())
  }
  restore(domain: string, id: string, session: string) {
    return this.ops.transact(() => {
      this.cleanArchivedEpisodes()
      if (!this.archive.prepare('SELECT 1 FROM snapshots WHERE domain=? AND id=?').get(domain, id))
        throw new StoreError('not_found')
      const rows = this.archive
        .prepare('SELECT rule FROM entries WHERE domain=? AND backup=?')
        .all(domain, id)
      this.db.prepare('INSERT OR IGNORE INTO memory_domains(domain) VALUES(?)').run(domain)
      let restored = 0,
        skipped = 0
      for (const row of rows) {
        const r = decode(row.rule) as Rule
        const prior = this.db.prepare('SELECT rev FROM heads WHERE domain=? AND id=?').get(domain, r.id)
        const protectedHead =
          prior && (Number(prior.rev) >= r.rev || !this.fenced(domain, r.id, Number(prior.rev)))
        if (
          this.fenced(domain, r.id, r.rev) ||
          protectedHead ||
          this.ops.duplicate(domain, r) ||
          (isMemorySlot(r.slot) && this.ops.list(domain).some((x) => x.slot === r.slot))
        ) {
          skipped++
          continue
        }
        this.installSnapshotRule(domain, session, r)
        const { id: memory, rev } = r
        for (const s of this.archive
          .prepare('SELECT * FROM snapshot_sources WHERE domain=? AND backup=? AND id=? AND rev=?')
          .all(domain, id, memory, rev))
          this.db
            .prepare('INSERT OR IGNORE INTO automatic_sources VALUES(?,?,?,?,?,?,?,?)')
            .run(domain, s.occurrence, s.stream, s.seq, s.time, s.slot, memory, rev)
        restored++
      }
      if (restored) this.ops.bump(domain)
      return { restored, skipped }
    })
  }
  cursor(domain: string, stream: string, session: string) {
    return Number(
      this.db
        .prepare('SELECT seq FROM history_cursors WHERE domain=? AND stream=? AND session=? AND kind=?')
        .get(domain, stream, session, kind)?.seq ?? -1,
    )
  }
  enqueue(
    domain: string,
    stream: string,
    session: string,
    events: readonly HistoryInput[],
    lastBinding: number,
    recipient: string,
    task = kind,
  ) {
    return this.ops.transact(() => {
      const previous = this.db
        .prepare('SELECT seq FROM history_cursors WHERE domain=? AND stream=? AND session=? AND kind=?')
        .get(domain, stream, session, task)
      if (lastBinding <= Number(previous?.seq ?? -1)) return 0
      let inserted = 0
      this.db.prepare('INSERT OR IGNORE INTO memory_domains(domain) VALUES(?)').run(domain)
      for (const { source, proof } of events) {
        if (
          source.storeId !== stream ||
          source.sessionId !== session ||
          source.origin !== 'user' ||
          !proof ||
          !Number.isSafeInteger(source.seq)
        )
          throw new StoreError('invalid_source')
        inserted += Number(
          this.db
            .prepare(
              `INSERT OR IGNORE INTO history_jobs(domain,stream,session,seq,kind,source,proof,state,recipient)
          VALUES(?,?,?,?,?,?,?,'queued',?)`,
            )
            .run(domain, stream, session, source.seq, task, JSON.stringify(source), proof, recipient).changes,
        )
      }
      this.db
        .prepare(
          `INSERT INTO history_cursors VALUES(?,?,?,?,?) ON CONFLICT(domain,stream,session,kind)
        DO UPDATE SET seq=max(history_cursors.seq,excluded.seq)`,
        )
        .run(domain, stream, session, task, lastBinding)
      return inserted
    })
  }
  claim(
    domain: string,
    stream: string,
    session: string,
    recipient: string,
    budget: number | undefined,
    now = Date.now(),
    task = kind,
  ): HistoryLease | undefined {
    return this.ops.transact(() => {
      const row = this.db
        .prepare(
          `SELECT source,proof FROM history_jobs WHERE domain=? AND stream=? AND session=? AND kind=? AND
        (state='queued' OR (state='leased' AND deadline<=?)) ORDER BY seq LIMIT 1`,
        )
        .get(domain, stream, session, task, now)
      if (!row) return
      if (budget !== undefined) {
        if (!Number.isSafeInteger(budget) || budget <= 0) return
        const day = new Date(now).toISOString().slice(0, 10)
        if (
          Number(
            this.db.prepare('SELECT used FROM history_budget WHERE domain=? AND day=?').get(domain, day)
              ?.used ?? 0,
          ) >= budget
        )
          return
        this.db
          .prepare(
            'INSERT INTO history_budget VALUES(?,?,1) ON CONFLICT(domain,day) DO UPDATE SET used=used+1',
          )
          .run(domain, day)
      }
      const source = decode(row.source) as Source,
        token = randomUUID(),
        epoch = this.ops.epoch(domain)
      this.db
        .prepare(
          "UPDATE history_jobs SET state='leased',recipient=?,token=?,deadline=?,epoch=? WHERE domain=? AND stream=? AND session=? AND seq=? AND kind=?",
        )
        .run(recipient, token, now + 60000, epoch, domain, stream, session, source.seq, task)
      return { domain, source, proof: String(row.proof), epoch, recipient, token, task }
    })
  }
  defer(lease: HistoryLease) {
    this.db.prepare(`UPDATE history_jobs SET state='queued',token=NULL,deadline=NULL
      WHERE domain=? AND stream=? AND session=? AND seq=? AND kind=? AND token=? AND state='leased'`)
      .run(lease.domain, lease.source.storeId, lease.source.sessionId, lease.source.seq, lease.task ?? kind, lease.token)
  }
  complete(lease: HistoryLease, proof: string | undefined, candidates: DraftItem[], now = Date.now()) {
    return this.ops.transact(() => {
      const { domain, source, token, recipient } = lease
      const task = lease.task ?? kind
      const args = [domain, source.storeId, source.sessionId, source.seq, task, token] as const
      const where = "domain=? AND stream=? AND session=? AND seq=? AND kind=? AND token=? AND state='leased'"
      const row = this.db
        .prepare('SELECT proof,epoch,deadline,recipient FROM history_jobs WHERE ' + where)
        .get(...args)
      if (!row || Number(row.deadline) <= now) return { state: 'stale' as const }
      let card: Proposal | undefined
      if (
        proof === row.proof &&
        row.epoch === this.ops.epoch(domain) &&
        row.recipient === recipient &&
        !this.db
          .prepare('SELECT 1 FROM proposals WHERE domain=? AND idem=?')
          .get(domain, 'history:' + eventKey(source))
      ) {
        const seen = new Set<string>()
        const items = candidates.filter((item) => {
          const key = meaning(item)
          const target = item.replace as { id: string; rev: number } | undefined
          if (
            target &&
            !this.db
              .prepare(
                `SELECT 1 FROM heads h JOIN revisions r USING(domain,id,rev)
            WHERE h.domain=? AND h.id=? AND h.rev=? AND r.state='confirmed'`,
              )
              .get(domain, target.id, target.rev)
          )
            return false
          // A still-open review, including a human revision card, owns its source until settled.
          if (
            this.db
              .prepare(
                `SELECT 1 FROM proposals p WHERE domain=? AND state='pending' AND
            json_extract(p.source,'$.storeId')=? AND json_extract(p.source,'$.sessionId')=? AND
            (json_extract(p.source,'$.seq')=? OR EXISTS (SELECT 1 FROM json_each(p.items) i
            WHERE json_extract(i.value,'$.evidence.seq')=?)) LIMIT 1`,
              )
              .get(domain, source.storeId, source.sessionId, source.seq, source.seq)
          )
            return false
          if (
            seen.has(key) ||
            this.ops.duplicate(domain, item) ||
            this.blockedOccurrence(domain, source, item) ||
            this.suppressed(domain, key)
          )
            return false
          seen.add(key)
          return true
        })
        if (items.length) {
          this.ops.validate(domain, recipient, source, items)
          card = this.ops.draft(domain, recipient, source, items, 'history:' + eventKey(source))
        }
      }
      this.db
        .prepare("UPDATE history_jobs SET state='done',token=NULL,deadline=NULL WHERE " + where)
        .run(...args)
      return card ? { state: 'pending' as const, id: card.id } : { state: 'skipped' as const }
    })
  }
}
