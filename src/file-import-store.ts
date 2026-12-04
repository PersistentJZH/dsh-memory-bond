import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { digest } from './domain.ts'
import type { ImportFile } from './file-import.ts'
import { StoreError, type DraftItem, type Proposal, type Ref, type Rule, type Source } from './store.ts'

export const fileImportSchema = `
  CREATE TABLE file_import_batches (
    domain TEXT NOT NULL, id TEXT NOT NULL, request TEXT NOT NULL, created INTEGER NOT NULL,
    summary TEXT NOT NULL, undo TEXT, PRIMARY KEY(domain,id), UNIQUE(domain,request)
  );
  CREATE TABLE file_import_entries (
    domain TEXT NOT NULL, batch TEXT NOT NULL, proposal TEXT NOT NULL, fingerprint TEXT NOT NULL,
    PRIMARY KEY(domain,proposal), FOREIGN KEY(domain,batch) REFERENCES file_import_batches(domain,id),
    FOREIGN KEY(domain,proposal) REFERENCES proposals(domain,id)
  );
  CREATE INDEX file_import_by_batch ON file_import_entries(domain,batch);
`
interface Operations {
  tx<T>(fn: () => T): T
  expire(domain: string): void
  list(domain: string): Rule[]
  create(domain: string, session: string, source: Source, item: DraftItem, idem: string): Proposal
  revoke(domain: string, id: string, rev: number, session: string): Ref
}
interface BatchSummary {
  batchId: string
  proposals: string[]
  files: Record<string, string>
  duplicates: number
  skipped: number
  next?: string
}
interface UndoSummary {
  batchId: string
  cancelled: number
  revoked: number
  preserved: Ref[]
}
export class FileImportStore {
  private db: DatabaseSync
  private operations: Operations
  constructor(db: DatabaseSync, operations: Operations) {
    this.db = db
    this.operations = operations
  }
  list(domain: string) {
    return this.db.prepare('SELECT id,created,summary,undo FROM file_import_batches WHERE domain=? ORDER BY created DESC,id')
      .all(domain).map(row => ({ batchId: String(row.id), created: Number(row.created),
        proposals: (JSON.parse(String(row.summary)) as BatchSummary).proposals.length, undone: row.undo !== null }))
  }
  stage(domain: string, source: Source, selection: string, files: Record<string, string>, skipped: number,
    entries: {file: ImportFile; item: DraftItem}[], next?: string, staleImports = new Set<string>()): BatchSummary {
    const request = digest(JSON.stringify([source.storeId, source.sessionId, source.seq, selection]))
    return this.operations.tx(() => {
      const previous = this.db.prepare('SELECT summary FROM file_import_batches WHERE domain=? AND request=?').get(domain, request)
      if (previous) return JSON.parse(String(previous.summary))
      this.operations.expire(domain)
      const batchId = 'import-' + randomUUID()
      const result: BatchSummary = { batchId, proposals: [], files, skipped, duplicates: 0, ...(next ? { next } : {}) }
      const key = (r: DraftItem) => digest(JSON.stringify([r.action.normalize('NFC').trim(),
        r.when.normalize('NFC').trim(), r.exceptions, [...r.paths].sort()]))
      const current = this.operations.list(domain)
      const stale = new Set(current.filter(rule => rule.source.fileImport).map(rule => rule.id + '@' + rule.rev)
        .filter(ref => staleImports.has(ref)))
      const existing = new Set(current.filter(rule => !stale.has(rule.id + '@' + rule.rev)).map(key))
      const previousEntries = this.db.prepare(`SELECT i.fingerprint,p.id,p.source,p.state,p.receipt FROM file_import_entries i
        JOIN file_import_batches b ON b.domain=i.domain AND b.id=i.batch
        JOIN proposals p ON p.domain=i.domain AND p.id=i.proposal WHERE i.domain=? AND b.undo IS NULL`).all(domain)
      for (const row of previousEntries) {
        const file: ImportFile | undefined = JSON.parse(String(row.source)).fileImport
        if (row.state === 'pending' && file && files[file.path] && files[file.path] !== file.sha256) {
          this.cancel(domain, String(row.id))
          continue
        }
        if (row.state === 'confirmed' && row.receipt) {
          const refs = JSON.parse(String(row.receipt)).entries as Ref[]
          // An approved import whose repository guidance changed needs a fresh human review.
          // The original batch continues to own only the original revision.
          if (refs.length && refs.every(ref => stale.has(ref.id + '@' + ref.rev))) continue
        }
        if (row.state !== 'expired' && row.state !== 'cancelled') existing.add(String(row.fingerprint))
      }
      this.db.prepare('INSERT INTO file_import_batches(domain,id,request,created,summary) VALUES(?,?,?,?,?)')
        .run(domain, batchId, request, Date.now(), '{}')
      for (const { file, item } of entries) {
        const fingerprint = key(item)
        if (existing.has(fingerprint)) {
          result.duplicates++
          continue
        }
        const p = this.operations.create(domain, source.sessionId, { ...source, origin: 'manual', fileImport: file },
          item, batchId + '/' + fingerprint)
        result.proposals.push(p.id)
        this.db.prepare('INSERT INTO file_import_entries(domain,batch,proposal,fingerprint) VALUES(?,?,?,?)')
          .run(domain, batchId, p.id, fingerprint)
        existing.add(fingerprint)
      }
      this.db.prepare('UPDATE file_import_batches SET summary=? WHERE domain=? AND id=?')
        .run(JSON.stringify(result), domain, batchId)
      return result
    })
  }
  private cancel(domain: string, id: string) {
    this.db.prepare("UPDATE proposals SET state='cancelled',items='[]' WHERE domain=? AND id=? AND state='pending'").run(domain, id)
  }
  undo(domain: string, session: string, id: string): UndoSummary {
    return this.operations.tx(() => {
      const batch = this.db.prepare('SELECT undo FROM file_import_batches WHERE domain=? AND id=?').get(domain, id)
      if (!batch) throw new StoreError('not_found')
      if (batch.undo) return JSON.parse(String(batch.undo))
      this.operations.expire(domain)
      const rows = this.db.prepare(`SELECT p.id,p.state,p.receipt FROM file_import_entries i JOIN proposals p
        ON p.domain=i.domain AND p.id=i.proposal WHERE i.domain=? AND i.batch=?`).all(domain, id)
      const current = new Map(this.operations.list(domain).map(r => [r.id, r]))
      const result: UndoSummary = { batchId: id, cancelled: 0, revoked: 0, preserved: [] }
      for (const row of rows) {
        if (row.state === 'pending') {
          this.cancel(domain, String(row.id))
          result.cancelled++
          continue
        }
        if (row.state !== 'confirmed' || !row.receipt) continue
        for (const ref of JSON.parse(String(row.receipt)).entries as Ref[]) {
          const head = current.get(ref.id)
          if (!head) continue
          if (head.rev !== ref.rev || head.pinned) {
            result.preserved.push({ id: head.id, rev: head.rev })
            continue
          }
          this.operations.revoke(domain, head.id, head.rev, session)
          result.revoked++
        }
      }
      this.db.prepare('UPDATE file_import_batches SET undo=? WHERE domain=? AND id=?').run(JSON.stringify(result), domain, id)
      return result
    })
  }
}
