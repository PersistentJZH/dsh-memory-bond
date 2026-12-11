import type { DatabaseSync } from 'node:sqlite'
import { encoderId, language } from './encoder.ts'
import { isKnowledge } from './knowledge.ts'
import { normalizeLabel } from './personal.ts'
import type { DraftItem, Ref } from './store.ts'

import { searchWords } from './search-words.ts'

export function document(rule: DraftItem) {
  const detail = rule.knowledge as {
    anchors?: { path: string; symbol?: string }[]
    steps?: { diagnose: string; repair: string; verify: string }
    trigger?: { text?: string }
  } | undefined
  return [rule.action, rule.statement !== rule.action && rule.statement, rule.when, rule.exceptions, ...rule.paths, rule.subject, rule.semanticTopic,
    ...(rule.keywords ?? []), ...(detail?.anchors ?? []).map(a => a.path + ' ' + (a.symbol ?? '')),
    detail?.steps?.diagnose, detail?.steps?.repair, detail?.steps?.verify, detail?.trigger?.text,
  ].filter(Boolean).join(' ').slice(0, 8192)
}

// Encode complete ICU words as single FTS tokens, including punctuation inside word-like tokens.
// The second column indexes codepoint positions and supports literal substring phrases of any length.
export const indexWords = (text: string) => searchWords(text).map(word => Buffer.from(word).toString('hex'))
const characters = (text: string) => Array.from(text, char => char.codePointAt(0)!.toString(16)).join(' ')

function indexLabels(db: DatabaseSync, domain: string, rid: number | bigint, rule: DraftItem) {
  const canonical = normalizeLabel(rule.semanticTopic ?? '')
  const aliases = new Set([canonical, ...(rule.keywords ?? []).map(normalizeLabel)])
  aliases.delete('')
  if (!aliases.size) return
  const subject = normalizeLabel(rule.subject ?? '')
  const insert = db.prepare('INSERT INTO memory_topic_labels(domain,label,subject,rid,canonical) VALUES(?,?,?,?,?)')
  for (const label of aliases)
    insert.run(domain, label, subject, rid, Number(label === canonical))
}

// Each derived row belongs to the stable primary key of its source revision.
export function indexRevision(db: DatabaseSync, domain: string, rid: number | bigint, rule: DraftItem) {
  indexLabels(db, domain, rid, rule)
  const content = document(rule)
  const text = normalizeLabel(content)
  const labels = rule.sensitive || rule.usage !== 'on_demand' ? '' :
    normalizeLabel([rule.semanticTopic, ...(rule.keywords ?? [])].filter(Boolean).join(' '))
  db.prepare('INSERT INTO memory_fts(rowid,words,chars,labels) VALUES(?,?,?,?)')
    .run(rid, indexWords(text).join(' '), characters(text), indexWords(labels).join(' '))
  db.prepare('INSERT INTO memory_vector_jobs(rid,language) VALUES(?,?)').run(rid, language(content))
}

export function promptRole(rule: DraftItem) {
  return isKnowledge(rule) ? null : Number(rule.usage === 'proactive' && !rule.sensitive)
}

export interface KeywordHit extends Ref { domain: string; score: number }
export class SearchIndex {
  private db: DatabaseSync
  constructor(db: DatabaseSync) {
    this.db = db
  }

  create() {
    this.db.exec(`
      CREATE INDEX revision_current_slot ON revisions(domain,slot)
        WHERE state='confirmed' AND slot IS NOT NULL;
      CREATE INDEX revision_prompt_role ON revisions(domain,proactive) WHERE state='confirmed';
      CREATE VIRTUAL TABLE memory_fts USING fts5(words,chars,labels,content='',contentless_delete=1);
      INSERT INTO memory_fts(memory_fts,rank) VALUES('secure-delete',1);
      CREATE TABLE memory_vector_jobs (rid INTEGER PRIMARY KEY, available INTEGER NOT NULL DEFAULT 0, language TEXT NOT NULL);
      CREATE INDEX memory_vector_ready ON memory_vector_jobs(available,rid);
      CREATE INDEX memory_vector_language_ready ON memory_vector_jobs(language,available,rid);
      CREATE TABLE memory_vector_format (version TEXT PRIMARY KEY);
      CREATE TRIGGER remove_retired_search AFTER UPDATE OF state ON revisions WHEN OLD.state='confirmed' AND NEW.state<>'confirmed' BEGIN
        DELETE FROM memory_fts WHERE rowid=NEW.rid;
        DELETE FROM memory_vector_jobs WHERE rid=NEW.rid;
      END;
    `)
  }

  ensureTopicLabels() {
    if (this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_topic_labels'").get()) {
      const pending = this.db.prepare(`SELECT r.rid,r.domain,r.payload FROM memory_unindexed_topics u
        CROSS JOIN revisions r ON u.rid=r.rid AND r.state='confirmed'`)
      for (const row of pending.iterate())
        indexLabels(this.db, String(row.domain), Number(row.rid), JSON.parse(String(row.payload)))
      this.db.exec('DELETE FROM memory_unindexed_topics')
      return
    }
    // Backfill once, under the same write transaction as initialization. Retired revisions
    // never contribute aliases and consent cleanup removes their derived labels atomically.
    // An older CLI sharing the same database can write FTS without knowing this index.
    // The heads trigger marks just those revisions. New writers have already indexed
    // their labels before they publish a head. A reader includes pending rows immediately.
    const queueUnindexed = `INSERT OR IGNORE INTO memory_unindexed_topics(domain,rid)
      SELECT r.domain,r.rid FROM revisions r WHERE r.domain=NEW.domain AND r.id=NEW.id AND r.rev=NEW.rev AND r.state='confirmed'
      AND (json_type(r.payload,'$.semanticTopic')='text' OR json_array_length(r.payload,'$.keywords')>0)
      AND NOT EXISTS(SELECT 1 FROM memory_topic_labels l WHERE l.rid=r.rid);`
    this.db.exec(`CREATE TABLE memory_topic_labels (
      domain TEXT NOT NULL, label TEXT NOT NULL, subject TEXT NOT NULL, rid INTEGER NOT NULL,
      canonical INTEGER NOT NULL, PRIMARY KEY(domain,label,subject,rid)
    ) WITHOUT ROWID;
    CREATE INDEX memory_topic_revision ON memory_topic_labels(rid);
    CREATE TABLE memory_unindexed_topics(domain TEXT NOT NULL,rid INTEGER NOT NULL,PRIMARY KEY(domain,rid)) WITHOUT ROWID;
    CREATE TRIGGER queue_legacy_topic_insert AFTER INSERT ON heads BEGIN ${queueUnindexed} END;
    CREATE TRIGGER queue_legacy_topic_update AFTER UPDATE OF rev ON heads BEGIN ${queueUnindexed} END;
    CREATE INDEX memory_scope_vector_models ON memory_vectors(domain,model,id,rev);
    CREATE TRIGGER retire_topic_labels AFTER UPDATE OF state ON revisions
      WHEN OLD.state='confirmed' AND NEW.state<>'confirmed'
      BEGIN DELETE FROM memory_topic_labels WHERE rid=OLD.rid;
        DELETE FROM memory_unindexed_topics WHERE domain=OLD.domain AND rid=OLD.rid; END;`)
    const heads = this.db.prepare(`SELECT r.domain,r.rid,r.payload FROM heads h
      CROSS JOIN revisions r USING(domain,id,rev) WHERE r.state='confirmed'`)
    for (const row of heads.iterate())
      indexLabels(this.db, String(row.domain), Number(row.rid), JSON.parse(String(row.payload)))
  }

  topicRefs(domain: string, topic: string, subject?: string, canonicalScope?: 'global' | 'project') {
    const hasSubject = canonicalScope !== undefined || subject !== undefined
    const slot = canonicalScope === 'global' ? " AND r.slot GLOB 'profile.topic.*'" :
      canonicalScope === 'project' ? " AND r.slot GLOB 'project.topic.*'" : ''
    const normalized = normalizeLabel(topic)
    const owner = normalizeLabel(subject ?? '')
    const rows = this.db.prepare(`SELECT r.id,r.rev,r.confirmed,NULL AS pending FROM memory_topic_labels l
      CROSS JOIN revisions r ON r.rid=l.rid CROSS JOIN heads h ON h.domain=r.domain AND h.id=r.id AND h.rev=r.rev
      WHERE l.domain=? AND l.label=? ${hasSubject ? 'AND l.subject=?' : ''}${canonicalScope ? ' AND l.canonical=1' : ''}${slot}
      AND r.state='confirmed'
      UNION ALL SELECT r.id,r.rev,r.confirmed,r.payload AS pending FROM memory_unindexed_topics u
      CROSS JOIN revisions r ON r.rid=u.rid CROSS JOIN heads h ON h.domain=r.domain AND h.id=r.id AND h.rev=r.rev
      WHERE u.domain=? AND r.state='confirmed'${slot} ORDER BY 3 DESC,1`)
      .all(domain, normalized, ...(hasSubject ? [owner] : []), domain)
    return rows.flatMap(row => {
      if (row.pending) {
        const rule: DraftItem = JSON.parse(String(row.pending))
        if (hasSubject && normalizeLabel(rule.subject ?? '') !== owner) return []
        const labels = canonicalScope ? [rule.semanticTopic] : [rule.semanticTopic, ...(rule.keywords ?? [])]
        if (!labels.some(label => label && normalizeLabel(label) === normalized)) return []
      }
      return [{domain, id: String(row.id), rev: Number(row.rev)}]
    })
  }

  syncVectorFormat() {
    // Changing the encoder or passage layout requeues current revisions, including completed jobs.
    const version = [encoderId('en'), encoderId('zh'), 'passages-v1'].join('|')
    if (!this.db.prepare('SELECT 1 FROM memory_vector_format WHERE version=?').get(version)) {
      this.db.exec('DELETE FROM memory_vector_format')
      const heads = this.db.prepare("SELECT r.rid,r.payload FROM heads h JOIN revisions r USING(domain,id,rev) WHERE r.state='confirmed'")
      const enqueue = this.db.prepare('INSERT OR IGNORE INTO memory_vector_jobs(rid,language) VALUES(?,?)')
      for (const row of heads.iterate())
        enqueue.run(row.rid, language(document(JSON.parse(String(row.payload)))))
      this.db.prepare('INSERT INTO memory_vector_format VALUES(?)').run(version)
    }
  }

  matches(domains: string[], query: string, topic: string, filter?: 'review_topics'): KeywordHit[] {
    if (!domains.length) return []
    const q = normalizeLabel(query)
    const terms = [...new Set(indexWords(normalizeLabel([query, topic].join(' '))))]
    const hits = new Map<number, KeywordHit>()
    const where = domains.map(() => '?').join(',')
    const reviewable = filter === 'review_topics'
      ? " AND r.slot IS NOT NULL AND json_extract(r.payload,'$.sensitive') IS NOT 1"
      : ''
    const collect = (expression: string, weight: '3' | '-bm25(memory_fts,1,0,0)') => {
      const find = this.db.prepare(`SELECT r.rid,r.domain,r.id,r.rev,${weight} AS weight
        FROM memory_fts CROSS JOIN revisions r ON r.rid=memory_fts.rowid
        WHERE memory_fts MATCH ? AND r.domain IN (${where})${reviewable}`)
      for (const row of find.iterate(expression, ...domains)) {
        const rid = Number(row.rid)
        const hit = hits.get(rid) ?? { domain: String(row.domain), id: String(row.id), rev: Number(row.rev), score: 0 }
        hit.score += Number(row.weight)
        hits.set(rid, hit)
      }
    }
    if (terms.length) collect('words:(' + terms.join(' OR ') + ')', '-bm25(memory_fts,1,0,0)')
    if (q) collect('chars:"' + characters(q) + '"', '3')
    return [...hits.values()]
  }
}
