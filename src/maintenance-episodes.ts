import { createHmac } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

const day = 86_400_000
export const episodeBodyDays = 14
export const episodeSchema = `
 CREATE INDEX IF NOT EXISTS episode_body_due ON revisions(confirmed) WHERE json_extract(payload,'$.kind')='episode';
 CREATE TABLE IF NOT EXISTS episode_keys(domain TEXT PRIMARY KEY,secret BLOB NOT NULL);
 CREATE TABLE IF NOT EXISTS episode_signatures(domain TEXT NOT NULL,id TEXT NOT NULL,signature TEXT NOT NULL,end_day INTEGER NOT NULL,
   PRIMARY KEY(domain,id,signature));
 CREATE INDEX IF NOT EXISTS episode_signature_lookup ON episode_signatures(domain,signature,end_day);
 CREATE TABLE IF NOT EXISTS episode_failures(domain TEXT NOT NULL,id TEXT NOT NULL,signature TEXT NOT NULL,root_hash TEXT NOT NULL,bucket INTEGER NOT NULL,
   PRIMARY KEY(domain,id,root_hash),FOREIGN KEY(domain,id,signature) REFERENCES episode_signatures(domain,id,signature) ON DELETE CASCADE)`
type Stats = { count: number; lastBucket?: string }
export class EpisodeHistory {
  private db: DatabaseSync
  constructor(db: DatabaseSync) {
    this.db = db
  }
  private hash(domain: string, kind: string, value: string, create: boolean) {
    if (!value || value.length > 32768) return
    if (create) this.db.prepare('INSERT OR IGNORE INTO episode_keys VALUES(?,randomblob(32))').run(domain)
    const key = this.db.prepare('SELECT secret FROM episode_keys WHERE domain=?').get(domain)?.secret
    if (key instanceof Uint8Array)
      return createHmac('sha256', key)
        .update(kind + '\0' + value)
        .digest('hex')
  }
  expire(now: number, domain?: string) {
    const cutoff = Math.floor(now / day)
    if (domain)
      this.db.prepare('DELETE FROM episode_signatures WHERE domain=? AND end_day<=?').run(domain, cutoff)
    else this.db.prepare('DELETE FROM episode_signatures WHERE end_day<=?').run(cutoff)
  }
  record(domain: string, id: string, rev: number, key: string, occurrence: string, now: number): Stats {
    const head = this.db
      .prepare(
        `SELECT confirmed FROM heads JOIN revisions USING(domain,id,rev)
      WHERE domain=? AND id=? AND rev=? AND state='confirmed' AND json_extract(payload,'$.kind')='episode'`,
      )
      .get(domain, id, rev)
    if (!head || Number(head.confirmed) + episodeBodyDays * day <= now) return { count: 0 }
    const signature = this.hash(domain, 'failure', key, true),
      root = this.hash(domain, 'task', occurrence, false)
    if (!signature || !root) return { count: 0 }
    const end = Math.floor(Number(head.confirmed) / day) + 90
    const bucket = Math.floor(now / day)
    this.db
      .prepare('INSERT OR IGNORE INTO episode_signatures VALUES(?,?,?,?)')
      .run(domain, id, signature, end)
    this.db
      .prepare('INSERT OR IGNORE INTO episode_failures VALUES(?,?,?,?,?)')
      .run(domain, id, signature, root, bucket)
    return this.stats(domain, id)
  }
  recur(domain: string, key: string, occurrence: string, now: number) {
    const signature = this.hash(domain, 'failure', key, false),
      root = this.hash(domain, 'task', occurrence, false)
    if (!signature || !root) return
    const bucket = Math.floor(now / day)
    this.db
      .prepare(
        `INSERT OR IGNORE INTO episode_failures(domain,id,signature,root_hash,bucket)
      SELECT domain,id,signature,?,? FROM episode_signatures WHERE domain=? AND signature=? AND end_day>?`,
      )
      .run(root, bucket, domain, signature, bucket)
  }
  stats(domain: string, id: string): Stats {
    const r = this.db
      .prepare('SELECT count(*) AS n,max(bucket) AS last FROM episode_failures WHERE domain=? AND id=?')
      .get(domain, id)!
    return Number(r.n)
      ? { count: Number(r.n), lastBucket: new Date(Number(r.last) * day).toISOString().slice(0, 10) }
      : { count: 0 }
  }
}
