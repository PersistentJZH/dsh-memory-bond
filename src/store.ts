import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { encoderId } from './encoder.ts'
import { indexRevision, promptRole, SearchIndex } from './search-index.ts'
import { hintWordForms, usesAutomaticApplicability } from './index-policy.ts'
import { EpisodeHistory, episodeBodyDays, episodeSchema } from './maintenance-episodes.ts'
import { MaintenanceState, maintenanceSchema, oneTimeSchema, sourceDetailPaths } from './maintenance-store.ts'
import { PortableStore, portableSchema } from './portable-store.ts'
import { ReviewLedger } from './turn-review-store.ts'
import { validGeneralApplicability } from './retention.ts'
import { ConsolidationStore } from './consolidation-store.ts'
import { isMemorySlot, isPersonalSlot, isSemanticSlot, semanticSlot, type MemorySlot } from './personal.ts'

import { isImportScaffolding, type ImportFile } from './file-import.ts'
import { FileImportStore, fileImportSchema } from './file-import-store.ts'
import { HandoffStore, handoffSchema } from './handoff-store.ts'

import type { SubmittedOption } from './question-answers.ts'

export interface Source {
  assistantContextSeq?: number
  formSelection?: SubmittedOption
  fileImport?: ImportFile
  scopeClarification?: { turnId: string; seq: number; start: number; end: number; previous: Ref }
  storeId: string
  sessionId: string
  turnId: string
  seq: number
  time?: number
  origin?: 'user' | 'manual' | 'tool'
  toolResult?: { callId: string; callSeq: number; resultSeq: number; command: string; workdir: string; exitCode: number }
}

export type MemoryUsage = 'proactive' | 'on_demand'

export interface DraftItem {
  subject?: string
  usage?: MemoryUsage
  usageOverride?: boolean
  generalAcrossTasks?: true
  sensitive?: boolean
  user_quote: string
  action: string
  statement?: string
  when: string
  exceptions: string
  paths: string[]
  conflicts_with_repo_guidance: boolean
  kind?: 'rule' | 'preference' | 'fact' | 'episode' | 'reference' | 'runbook' | 'guard'
  slot?: string
  semanticTopic?: string
  keywords?: string[]
  evidence?: { seq: number; start: number; end: number }
  [key: string]: unknown
}

export interface Ref {
  id: string
  rev: number
}
export interface Rule extends DraftItem, Ref {
  domainId?: string
  familyId: string
  confirmedAt: number
  channel?: SaveChannel
  pinned: boolean
  source: Source
  quoteType: 'user_quote' | 'confirmed_wording' | 'receipt' | 'tool_result'
}
export type ProposalState = 'pending' | 'confirmed' | 'rejected' | 'expired' | 'cancelled'
export type ReviewChannel = 'owner_card' | 'user_command' | 'in_process'
type SaveChannel = ReviewChannel | 'automatic'
export interface AutomaticResult {
  state: 'saved' | 'duplicate' | 'stale'
  entries: Ref[]
}
interface ReviewOptions {
  decision: unknown
  channel?: ReviewChannel
  placement?: (entries: Ref[]) => Pick<Receipt, 'entries' | 'displaced'>
}
export interface Receipt {
  channel?: SaveChannel
  state: 'confirmed' | 'rejected'
  entries: (Ref & { indexed?: boolean })[]
  displaced?: string[]
}
export interface Proposal {
  id: string
  revision: number
  digest: string
  epoch: number
  state: ProposalState
  sessionId: string
  turnId: string
  source: Source
  items: DraftItem[]
  createdAt: number
  receipt?: Receipt
}
export interface Selection {
  index: number
  item?: DraftItem
  replace?: Ref
}
export interface AuditMeta {
  id?: string
  rev?: number
  agent?: string
  turn?: string
  step?: string | number
  call?: string
  seq?: number
  store?: string
  outcome?: string | number
  retry?: number
}
export interface RequestReceipt {
  step: number
  retry: number
  entries: (Ref & { hint: boolean; body: boolean; cited: boolean; executed: boolean; topic?: string })[]
}
export class StoreError extends Error {
  code: string
  constructor(code: string, message = code) {
    super(message)
    this.code = code
  }
}

const ttl = 14 * 24 * 60 * 60 * 1000
const uid = (prefix: string) => prefix + '-' + randomUUID()
// Retain governance receipts for replay protection and idempotent exports.
const prunableAudit =
  "event IN ('delivery','request_hint','request_body','cite','attempt','tool_result','bash_result','search','ticket_offer','ticket_read','guard_attempt','guard_block')"
const requestEvents = "event IN ('request_hint','request_body','cite','bash_result')"

// Stable key order makes a retry independent of the JSON encoder used by the client.
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, v]) => [key, sorted(v)]),
    )
  }
  return value
}
const hash = (value: unknown) =>
  createHash('sha256')
    .update(JSON.stringify(sorted(value)))
    .digest('hex')
type SourcePosition = Pick<Source, 'storeId' | 'sessionId' | 'turnId' | 'seq'>
const narrowingKey = (ref: Ref, source: SourcePosition, clarification: string) =>
  'narrow:' + hash([ref.id, ref.rev, source.storeId, source.sessionId, source.turnId, source.seq, clarification])
// Open topic labels may themselves reveal personal information. Source clocks survive a
// content purge, so store a body-free topic key in both the primary and backup clock tables.
const clockSlot = (slot: MemorySlot) => isSemanticSlot(slot) ? hash(['semantic-clock', slot]) : slot
// The source occurrence belongs to the submitted claim, even if a later semantic
// comparison selects a different target or extracts a different value from it.
export function inputClaimKey(source: Source, proposed: MemorySlot | undefined, item: DraftItem) {
  const span = item.evidence
  if (!proposed || !span) return
  return 'input:' + hash(['claim', source.storeId, source.sessionId, span.seq, span.start, span.end,
    proposed, item.kind ?? 'preference', item.when, item.exceptions, [...item.paths].sort()])
}
function fields(item: DraftItem) {
  return [
    item.action,
    item.when,
    item.exceptions,
    [...item.paths].sort(),
    item.kind ?? 'preference',
    item.usage ?? 'on_demand', item.usageOverride === true, item.sensitive === true,
    item.subject ?? null, item.semanticTopic ?? null, item.keywords ?? [],
    item.hard ?? null,
    item.guidance ?? null,
    item.localException ?? null,
    ...(isMemorySlot(item.slot) ? [item.slot] : []),
    ...(item.knowledge === undefined ? [] : [item.knowledge]),
    ...(item.generalAcrossTasks === true ? ['generalAcrossTasks'] : []),
  ]
}
export function validStatement(value: unknown) {
  return value === undefined || typeof value === 'string' && value.length <= 4096 && !!value.trim() && !value.includes('\0')
}
function validateItem(item: DraftItem) {
  if (
    !item ||
    typeof item.action !== 'string' ||
    !item.action.trim() ||
    !validStatement(item.statement) ||
    typeof item.when !== 'string' ||
    typeof item.exceptions !== 'string' ||
    typeof item.user_quote !== 'string' ||
    typeof item.conflicts_with_repo_guidance !== 'boolean' ||
    (item.usage !== undefined && item.usage !== 'proactive' && item.usage !== 'on_demand') ||
    (item.sensitive === true && item.usage === 'proactive') ||
    !validGeneralApplicability(item) ||
    !Array.isArray(item.paths) ||
    !item.paths.every((p) => typeof p === 'string') ||
    Buffer.byteLength(JSON.stringify(item)) > 48_000
  )
    throw new StoreError('invalid_item')
}

function validateBatch(domain: string, session: string, source: Source, items: DraftItem[]) {
  if (
    !domain ||
    !session ||
    !source?.storeId ||
    !source.sessionId ||
    !source.turnId ||
    !Number.isSafeInteger(source.seq) ||
    source.seq < 0 ||
    (source.time !== undefined && (!Number.isSafeInteger(source.time) || source.time < 0))
  )
    throw new StoreError('invalid_source')
  if (!Array.isArray(items) || !items.length || items.length > 32) throw new StoreError('invalid_item')
  items.forEach(validateItem)
}

const schemaVersion = 4
const schema = `
  CREATE TABLE memory_domains (
    domain TEXT PRIMARY KEY, epoch INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE proposals (
    domain TEXT NOT NULL REFERENCES memory_domains(domain), id TEXT NOT NULL, session TEXT NOT NULL,
    turn TEXT NOT NULL, source TEXT NOT NULL, items TEXT NOT NULL, created INTEGER NOT NULL,
    rev INTEGER NOT NULL, epoch INTEGER NOT NULL, digest TEXT NOT NULL, idem TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending','confirmed','rejected','expired','cancelled')),
    answer TEXT, receipt TEXT, PRIMARY KEY(domain,id), UNIQUE(domain,session,idem)
  );
  CREATE INDEX proposals_inbox ON proposals(domain,session,created);
  ${fileImportSchema}
  CREATE TABLE revisions (
    rid INTEGER PRIMARY KEY, proactive INTEGER,
    domain TEXT NOT NULL REFERENCES memory_domains(domain), id TEXT NOT NULL, rev INTEGER NOT NULL,
    batch TEXT NOT NULL, previous INTEGER, family TEXT NOT NULL, slot TEXT, action TEXT NOT NULL,
    condition TEXT NOT NULL, paths TEXT NOT NULL, payload TEXT NOT NULL, confirmed INTEGER NOT NULL,
    retired INTEGER, state TEXT NOT NULL CHECK(state IN ('confirmed','superseded','revoked')), fingerprint TEXT NOT NULL,
    UNIQUE(domain,id,rev), FOREIGN KEY(domain,batch) REFERENCES proposals(domain,id),
    FOREIGN KEY(domain,id,previous) REFERENCES revisions(domain,id,rev)
  );
  CREATE INDEX revision_family ON revisions(domain,family);
  CREATE INDEX revision_action ON revisions(domain,action);
  CREATE INDEX revision_paths ON revisions(domain,paths);
  CREATE INDEX revision_condition ON revisions(domain,condition);
  CREATE INDEX revision_fingerprint ON revisions(domain,fingerprint);
  CREATE TABLE evidence (
    domain TEXT NOT NULL, id TEXT NOT NULL, rev INTEGER NOT NULL, type TEXT NOT NULL,
    quote TEXT NOT NULL, source TEXT NOT NULL,
    PRIMARY KEY(domain,id,rev), FOREIGN KEY(domain,id,rev) REFERENCES revisions(domain,id,rev)
  );
  CREATE TABLE heads (
    domain TEXT NOT NULL, id TEXT NOT NULL, rev INTEGER NOT NULL, pinned INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(domain,id), FOREIGN KEY(domain,id,rev) REFERENCES revisions(domain,id,rev)
  );
  CREATE TABLE deliveries (
    domain TEXT NOT NULL, session TEXT NOT NULL, id TEXT NOT NULL, rev INTEGER NOT NULL,
    last_delivered INTEGER NOT NULL, expanded INTEGER NOT NULL CHECK(expanded IN (0,1)),
    PRIMARY KEY(domain,session,id,rev), FOREIGN KEY(domain,id,rev) REFERENCES revisions(domain,id,rev)
  );
  CREATE INDEX delivery_revision ON deliveries(domain,id,rev);
  CREATE TABLE audit (
    seq INTEGER PRIMARY KEY, domain TEXT NOT NULL REFERENCES memory_domains(domain), session TEXT NOT NULL,
    event TEXT NOT NULL, memory TEXT, rev INTEGER, meta TEXT NOT NULL, time INTEGER NOT NULL
  );
  CREATE INDEX audit_memory ON audit(domain,memory,seq);
`
// CROSS JOIN (not JOIN) is load-bearing: it stops SQLite from ever reordering this join, so every
// consumer of headQuery stays driven by the live-head-bounded `heads` table rather than by
// `revisions` -- whose row count only grows with a domain's total history, never shrinks -- without
// depending on fresh ANALYZE statistics to make that choice correctly.
const headQuery = `
  FROM heads h CROSS JOIN revisions r USING(domain,id,rev) CROSS JOIN evidence e USING(domain,id,rev)
  WHERE h.domain=? AND r.state='confirmed'`
// Slot and fingerprint lookups have selective revision indexes; start there and check the live head.
const selectedHead = `FROM revisions r CROSS JOIN heads h USING(domain,id,rev)
  WHERE r.domain=? AND r.state='confirmed'`
const baseColumns = 'h.domain,h.id,h.rev,h.pinned,r.family,r.confirmed,r.payload'
const ruleColumns = baseColumns + ',e.type,e.quote,e.source'
const rankColumns = baseColumns + ",'receipt' AS type,'' AS quote,'{}' AS source"
const knowledgeField = (path: string) => `json_extract(payload,'$.knowledge.${path}')`
const commandFields = {
  guard: ['match.command', 'match.workdir'],
  runbook: ['steps.verify', 'steps.workdir'],
  episode: ['failure.command', 'failure.workdir'],
  trigger: ['trigger.command', 'trigger.workdir'],
} as const
const knowledgeTrigger = knowledgeField('trigger.text')
const triggerPrefix = `substr(${knowledgeTrigger},1,2)`
const currentTextTrigger = `state='confirmed' AND ${knowledgeTrigger} IS NOT NULL`
// Sparse expression indexes stay in sync with edits, withdrawals, imports and restores.
const knowledgeHookIndexes = Object.entries(commandFields).map(([key, [command, cwd]]) =>
  `CREATE INDEX IF NOT EXISTS knowledge_${key}_command ON revisions(domain,${knowledgeField(command)},${knowledgeField(cwd)})
   WHERE state='confirmed' AND ${knowledgeField(command)} IS NOT NULL;`).join('\n') +
  `CREATE INDEX IF NOT EXISTS knowledge_text_trigger ON revisions(domain,${triggerPrefix},${knowledgeTrigger})
   WHERE ${currentTextTrigger}`
const knowledgeCandidateRows = `SELECT ${ruleColumns} FROM revisions r
  CROSS JOIN heads h USING(domain,id,rev) CROSS JOIN evidence e USING(domain,id,rev)`
type Row = Record<string, unknown>
const parse = (v: unknown) => JSON.parse(String(v))
export function storedVector(row: Row) {
  const dimensions = Number(row.dimensions)
  if (!(row.vector instanceof Uint8Array) || dimensions < 1 || dimensions > 8192 ||
      row.vector.byteLength !== dimensions * 4) return
  const vector = new Float32Array(Uint8Array.from(row.vector).buffer)
  return vector.every(Number.isFinite) ? vector : undefined
}
function rule(row: Row): Rule {
  return {
    ...parse(row.payload),
    domainId: row.domain,
    user_quote: row.quote,
    id: row.id,
    rev: row.rev,
    familyId: row.family,
    confirmedAt: row.confirmed,
    pinned: !!row.pinned,
    source: parse(row.source),
    quoteType: row.type,
  }
}

/** Reuse the stored draft, including its original applicability, for a new revision. */
export function revisionDraft(rule: Rule): DraftItem {
  const { id, rev, domainId, familyId, confirmedAt, pinned, source, quoteType, channel, ...draft } = rule
  return draft
}
export function canMarkOneTime(rule: Rule, session: string, storeId: string) {
  return rule.channel === 'automatic' && rule.source.sessionId === session && rule.source.storeId === storeId &&
    rule.quoteType === 'user_quote' && Boolean(rule.evidence)
}
export function canLimitToProject(rule: Rule) {
  return rule.domainId === 'profile:personal' && (rule.kind === 'preference' || rule.kind === 'rule' || rule.kind === undefined) &&
    !rule.knowledge && !rule.localException && !rule.paths.length && (!rule.slot || isPersonalSlot(rule.slot))
}
// A quote is associated with one occurrence in a particular physical session store. Older
// manual receipts without offsets can only be matched to the exact retained wording in that event.
function quoteKey(source: Partial<Source>, evidence: DraftItem['evidence'], quote: string) {
  if (!source.storeId || !source.sessionId || !Number.isSafeInteger(evidence?.seq ?? source.seq)) return
  if (!evidence && !quote) return
  return hash([
    source.storeId,
    source.sessionId,
    evidence?.seq ?? source.seq,
    evidence ? [evidence.start, evidence.end] : quote,
  ])
}
function proposalFrom(row: Row): Proposal {
  return {
    id: String(row.id),
    revision: Number(row.rev),
    digest: String(row.digest),
    epoch: Number(row.epoch),
    state: row.state as ProposalState,
    sessionId: String(row.session),
    turnId: String(row.turn),
    source: parse(row.source),
    items: parse(row.items),
    createdAt: Number(row.created),
    ...(row.receipt ? { receipt: parse(row.receipt) } : {}),
  }
}

// Older imports may already have staged index entries and explanatory paragraphs.
// Omit them from the inbox without modifying an import batch or its review history.
function visibleProposal(p: Proposal): boolean {
  const file = p.source.fileImport
  return !file || p.state !== 'pending' || p.items.some(item => !isImportScaffolding(item.action, item.when, file.path))
}

export class MemoryStore {
  onHeadsChanged?: (domain: string) => void
  onMemoryDisabled?: () => void
  private changedDomains = new Set<string>()

  indexDomains(): string[] {
    return this.db.prepare('SELECT DISTINCT domain FROM heads').all().map((row) => String(row.domain))
  }
  private db: DatabaseSync
  readonly directory: string
  private readonly searchIndex: SearchIndex
  readonly portable: PortableStore
  readonly handoffs: HandoffStore
  readonly fileImports: FileImportStore
  readonly turnReviews: ReviewLedger
  readonly consolidation: ConsolidationStore
  readonly maintenance: MaintenanceState
  private episodes: EpisodeHistory
  private readonly historyDays: number
  constructor(profileDir: string, historyDays = 90) {
    if (!Number.isSafeInteger(historyDays) || historyDays < 0 || historyDays > 36500)
      throw new StoreError('invalid_history_days')
    this.historyDays = historyDays
    if (!isAbsolute(profileDir)) throw new StoreError('profile_required')
    this.directory = join(profileDir, 'memory-bond')
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    chmodSync(this.directory, 0o700)
    const path = join(this.directory, 'memory.sqlite')
    this.db = new DatabaseSync(path)
    this.searchIndex = new SearchIndex(this.db)
    this.episodes = new EpisodeHistory(this.db)
    let maintenance: MaintenanceState | undefined
    try {
      this.maintenance = maintenance = new MaintenanceState(this.directory, this.db, {
        transact: (fn) => this.tx(fn),
        list: (domain) => this.list(domain),
        epoch: (domain) => this.epoch(domain),
        bump: (domain) => this.bump(domain),
        duplicate: (domain, item) => Boolean(this.duplicate(domain, hash(fields(item)))),
        draft: (domain, session, source, items, idem) =>
          this.createBatch(domain, session, source, items, 'history', idem, 'p'),
        validate: (domain, session, source, items) => validateBatch(domain, session, source, items),
        fingerprint: (item) => hash(fields(item)),
      })
      chmodSync(path, 0o600)
      this.db.exec('PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL')
      this.tx(() => {
        const version = Number(this.db.prepare('PRAGMA user_version').get()?.user_version)
        if (version !== schemaVersion) {
          if (version !== 0 || this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table'").get())
            throw new StoreError('unsupported_schema')
          this.db.exec(schema)
          this.db.exec(`CREATE INDEX revision_retirement ON revisions(retired) WHERE retired IS NOT NULL;
            CREATE INDEX proposal_expiry ON proposals(created) WHERE state='pending';
            CREATE TABLE automatic_sources (
              domain TEXT NOT NULL, occurrence TEXT NOT NULL, stream TEXT NOT NULL, seq INTEGER NOT NULL,
              time INTEGER, slot TEXT, id TEXT NOT NULL, rev INTEGER NOT NULL,
              PRIMARY KEY(domain,occurrence), FOREIGN KEY(domain,id,rev) REFERENCES revisions(domain,id,rev)
            );
            CREATE INDEX automatic_slot ON automatic_sources(domain,slot,stream,seq);
            CREATE INDEX automatic_source_revision ON automatic_sources(domain,id,rev);
            CREATE INDEX audit_event_time ON audit(domain,event,time);
            CREATE INDEX proposal_subject ON proposals(domain,idem);
            CREATE TABLE memory_settings (
              generation INTEGER PRIMARY KEY, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
              changed_at INTEGER NOT NULL
            );
            INSERT INTO memory_settings VALUES(0,1,0);
            ${maintenanceSchema}; ${episodeSchema}; PRAGMA user_version=${schemaVersion}`)
          this.searchIndex.create()
        }
        this.db.exec(`DROP TRIGGER IF EXISTS release_proposal_evidence;
          DROP TRIGGER IF EXISTS release_settled_evidence;
          CREATE TRIGGER IF NOT EXISTS release_settled_source_details AFTER UPDATE OF state ON proposals
          WHEN NEW.state<>'pending' AND NEW.source<>json_remove(NEW.source,${sourceDetailPaths}) BEGIN
            UPDATE proposals SET source=json_remove(NEW.source,${sourceDetailPaths}) WHERE domain=NEW.domain AND id=NEW.id;
          END;
          CREATE INDEX IF NOT EXISTS proposal_turn ON proposals(domain,session,turn);
          CREATE INDEX IF NOT EXISTS revision_batch ON revisions(domain,batch);
          CREATE INDEX IF NOT EXISTS revision_domain_retirement ON revisions(domain,retired) WHERE retired IS NOT NULL;
          CREATE INDEX IF NOT EXISTS proposal_domain_expiry ON proposals(domain,created) WHERE state='pending';
          CREATE INDEX IF NOT EXISTS proposal_review_source ON proposals(domain,json_extract(source,'$.storeId'),
            json_extract(source,'$.sessionId')) WHERE id NOT GLOB 'auto-*';
          CREATE INDEX IF NOT EXISTS evidence_session ON evidence(domain,json_extract(source,'$.sessionId'));
          CREATE INDEX IF NOT EXISTS audit_request ON audit(
          domain,session,json_extract(meta,'$.store'),json_extract(meta,'$.turn'),json_extract(meta,'$.step')
        ) WHERE ${requestEvents}`)
        this.db.exec(oneTimeSchema)
        this.db.exec(portableSchema)
        this.db.exec(handoffSchema)
        this.db.exec(knowledgeHookIndexes)
        this.maintenance.reconcileConsent(version === 0)
        this.searchIndex.ensureTopicLabels()
        this.searchIndex.syncVectorFormat()
      })
      this.handoffs = new HandoffStore(this.db, work => this.tx(work))
      this.portable = new PortableStore(this.db, this.maintenance, {
        tx: work => this.tx(work),
        list: domain => this.list(domain),
        revoke: (domain, id, rev, session) => this.revokeCurrent(domain, id, rev, session),
        clear: (domain, id, rev, session) => this.clearCurrent(domain, id, rev, session),
        clearQuote: (domain, id, rev, session) => this.clearCurrentQuote(domain, id, rev, session),
        bump: domain => this.bump(domain),
        stamp: (...domains) => this.uiChangeStamp(domains),
        fingerprint: item => hash(fields(item)),
      })
      this.fileImports = new FileImportStore(this.db, {
        expire: domain => this.expire(domain),
        tx: fn => this.tx(fn),
        list: domain => this.list(domain),
        create: (domain, session, source, item, idem) => {
          validateBatch(domain, session, source, [item])
          return this.createBatch(domain, session, source, [item], source.turnId, idem, 'p')
        },
        revoke: (domain, id, rev, session) => this.revokeCurrent(domain, id, rev, session),
      })
      this.turnReviews = new ReviewLedger(this.db)
      this.consolidation = new ConsolidationStore(this.db, {
        transaction: fn => this.tx(fn),
        generation: () => this.enabledGeneration(),
        revoke: (domain, ref, session) => this.revokeCurrent(domain, ref.id, ref.rev, session),
      })
      this.tx(() => this.maintenance.reconcileArchive())
      this.expire()
      this.expireEpisodes()
      // Refreshes the query planner's statistics (a cheap no-op once they are already current, per
      // SQLite's own guidance) so ad hoc queries that aren't pinned by INDEXED BY/CROSS JOIN above
      // still get a reasonable plan on a database with a long history, without a full ANALYZE.
      this.db.exec('PRAGMA optimize')
    } catch (e) {
      maintenance?.close()
      this.db.close()
      throw e
    }
  }
  close() {
    this.onHeadsChanged = undefined
    this.onMemoryDisabled = undefined
    this.db.exec('PRAGMA optimize')
    this.maintenance.close()
    this.db.close()
  }

  enabledGeneration(): number | undefined {
    return this.maintenance.consentGeneration()
  }

  memoryEnabled(): boolean {
    return this.enabledGeneration() !== undefined
  }

  /** Unbound native logs have only millisecond timestamps. A boundary millisecond cannot prove consent. */
  memoryEnabledAt(time: number): boolean {
    return this.maintenance.consentAt(time)
  }

  setMemoryEnabled(enabled: boolean): void {
    if (typeof enabled !== 'boolean') throw new StoreError('invalid_input')
    const changed = this.maintenance.setConsent(enabled)
    if (changed && !enabled) this.onMemoryDisabled?.()
  }

  private tx<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      this.maintenance.flushGuards()
      this.db.exec('COMMIT')
      if (this.onHeadsChanged && this.changedDomains.size) {
        const committed = [...this.changedDomains]
        queueMicrotask(() => committed.forEach(domain => this.onHeadsChanged?.(domain)))
      }
      return result
    } catch (error) {
      this.maintenance.discardGuards()
      // SQLITE_FULL and some I/O errors can roll back implicitly. Preserve the write failure.
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      if ((error as { errcode?: number })?.errcode === 13)
        throw new StoreError('storage_full', '磁盘空间不足，项目记忆写入失败。')
      throw error
    } finally {
      this.changedDomains.clear()
    }
  }
  private expireEpisodes(domain?: string, now = Date.now()) {
    const cutoff = now - episodeBodyDays * 86400000
    const scope = domain === undefined ? '' : ' AND domain=?'
    const args = domain === undefined ? [cutoff] : [cutoff, domain]
    const due = "json_extract(payload,'$.kind')='episode' AND confirmed<=?" + scope
    const signatures = 'end_day<=?' + scope
    const days = domain === undefined ? [Math.floor(now / 86400000)] : [Math.floor(now / 86400000), domain]
    // INDEXED BY pins this guard -- run on every list()/read(), i.e. at least once per model step --
    // to the partial index over episode rows alone. Appending the domain filter would otherwise let
    // SQLite drive it from a (domain,...) index on the whole table instead, scaling with a domain's
    // total history rather than its (typically far smaller) episode count.
    if (
      !this.db
        .prepare('SELECT 1 FROM revisions INDEXED BY episode_body_due WHERE ' + due + ' LIMIT 1')
        .get(...args) &&
      !this.db.prepare('SELECT 1 FROM episode_signatures WHERE ' + signatures + ' LIMIT 1').get(...days)
    )
      return
    const clean = () => {
      for (const r of this.db
        .prepare('SELECT domain,id,rev,state FROM revisions INDEXED BY episode_body_due WHERE ' + due)
        .all(...args)) {
        this.maintenance.expireEpisode(String(r.domain), String(r.id), Number(r.rev))
        this.db
          .prepare(
            "UPDATE evidence SET quote='',source='{}',type='receipt' WHERE domain=? AND id=? AND rev=?",
          )
          .run(r.domain, r.id, r.rev)
        this.db
          .prepare(
            `UPDATE revisions SET action='',condition='',paths='[]',payload='{}',proactive=NULL,fingerprint='',retired=NULL,slot=NULL,
          state=CASE WHEN state='confirmed' THEN 'revoked' ELSE state END WHERE domain=? AND id=? AND rev=?`,
          )
          .run(r.domain, r.id, r.rev)
        if (r.state === 'confirmed') {
          this.bump(String(r.domain))
          this.audit(String(r.domain), '', 'episode_expired', { id: String(r.id), rev: Number(r.rev) })
        }
      }
      this.episodes.expire(now, domain)
    }
    if (this.db.isTransaction) clean()
    else this.tx(clean)
  }
  episodeStats(domain: string, id: string, now = Date.now()) {
    this.expireEpisodes(domain, now)
    return this.episodes.stats(domain, id)
  }
  recordEpisodeFailure(
    domain: string,
    id: string,
    rev: number,
    key: string,
    rootOccurrence: string,
    now = Date.now(),
  ) {
    return this.tx(() => {
      this.expireEpisodes(domain, now)
      return this.episodes.record(domain, id, rev, key, rootOccurrence, now)
    })
  }
  recurEpisodes(domain: string, key: string, rootOccurrence: string, now = Date.now()) {
    this.tx(() => {
      this.expireEpisodes(domain, now)
      this.episodes.recur(domain, key, rootOccurrence, now)
    })
  }
  private expire(domain?: string) {
    const now = Date.now()
    const cutoff = now - this.historyDays * 86400000
    const scope = domain === undefined ? '' : ' AND domain=?'
    const key = domain === undefined ? [] : [domain]
    const due = "state IN ('superseded','revoked') AND retired IS NOT NULL AND retired<=?" + scope
    const pending = "state='pending' AND created<=?" + scope
    const auditDue = 'time<=? AND ' + prunableAudit + scope
    // The usual case has no expired rows. Seek the deadline itself, even when a fresh
    // database's planner has no statistics for the other domain-leading indexes.
    const revisions = 'revisions INDEXED BY ' + (domain === undefined ? 'revision_retirement' : 'revision_domain_retirement')
    const proposals = 'proposals INDEXED BY ' + (domain === undefined ? 'proposal_expiry' : 'proposal_domain_expiry')
    if (
      !this.db.prepare(`SELECT 1 FROM ${revisions} WHERE ${due} LIMIT 1`).get(cutoff, ...key) &&
      !this.db.prepare(`SELECT 1 FROM ${proposals} WHERE ${pending} LIMIT 1`).get(now - ttl, ...key) &&
      !this.db.prepare('SELECT 1 FROM audit WHERE ' + auditDue + ' LIMIT 1').get(cutoff, ...key)
    )
      return
    const clean = () => {
      // The composite keys are selected under the same write lock as every erasure below. A
      // competing process can never observe an erased rule body with a retained source quote, or
      // vice versa.
      this.db
        .prepare(
          `UPDATE evidence SET quote='',type='receipt',source='{}' WHERE (domain,id,rev) IN
        (SELECT domain,id,rev FROM ${revisions} WHERE ${due})`,
        )
        .run(cutoff, ...key)
      // A retired revision's own provenance row is redundant by this point: retire() (called when
      // it was superseded/revoked, always well before this cutoff) already folded its slot/stream
      // clock into profile_clocks and its occurrence/content into `suppressions`, so neither the
      // cross-stream slot check nor the per-occurrence dedup below needs the raw row to survive.
      this.db
        .prepare(
          `DELETE FROM automatic_sources WHERE (domain,id,rev) IN
        (SELECT domain,id,rev FROM ${revisions} WHERE ${due})`,
        )
        .run(cutoff, ...key)
      this.db
        .prepare(
          `UPDATE ${revisions} SET action='',condition='',paths='[]',slot=NULL,payload='{}',proactive=NULL,
        fingerprint='',retired=NULL WHERE ${due}`,
        )
        .run(cutoff, ...key)
      this.db
        .prepare(`UPDATE ${proposals} SET state='expired',items='[]' WHERE ${pending}`)
        .run(now - ttl, ...key)
      this.db.prepare('DELETE FROM audit WHERE ' + auditDue).run(cutoff, ...key)
    }
    if (this.db.isTransaction) clean()
    else this.tx(clean)
  }
  epoch(domain: string) {
    return Number(this.db.prepare('SELECT epoch FROM memory_domains WHERE domain=?').get(domain)?.epoch ?? 0)
  }
  private bump(domain: string) {
    this.db.prepare('UPDATE memory_domains SET epoch=epoch+1 WHERE domain=?').run(domain)
    if (this.onHeadsChanged) this.changedDomains.add(domain)
  }
  /** Follow the retained predecessor chain, stopping at withdrawal, erasure or expiry. */
  *previousVersions(domain: string, id: string, rev: number): IterableIterator<Rule> {
    const predecessor = this.db.prepare(
      `SELECT p.domain,p.id,p.rev,0 AS pinned,p.family,p.confirmed,p.payload,e.type,e.quote,e.source
       FROM revisions r JOIN revisions p ON p.domain=r.domain AND p.id=r.id AND p.rev=r.previous
       JOIN evidence e ON e.domain=p.domain AND e.id=p.id AND e.rev=p.rev
       WHERE r.domain=? AND r.id=? AND r.rev=? AND p.rev<r.rev
         AND p.state='superseded' AND p.action<>'' AND p.retired>?`,
    )
    const cutoff = Date.now() - this.historyDays * 86400000
    for (;;) {
      const row = predecessor.get(domain, id, rev, cutoff)
      if (!row) return
      const version = rule(row)
      yield version
      rev = version.rev
    }
  }
  previous(domain: string, id: string, rev: number, accept?: (version: Rule) => boolean): Rule | undefined {
    for (const version of this.previousVersions(domain, id, rev))
      if (!accept || accept(version)) return version
  }
  list(domain: string): Rule[] {
    this.expireEpisodes(domain)
    return this.db
      .prepare('SELECT ' + ruleColumns + headQuery + ' ORDER BY r.confirmed DESC,h.id')
      .all(domain)
      .map(rule)
  }
  hasCurrent(domain: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 ' + headQuery + ' LIMIT 1').get(domain))
  }
  // Exact duplicate and conflict checks compare rule fields and do not need the source quotation.
  comparisonHeads(domain: string, field: 'action' | 'condition' | 'slot', value: string): Rule[] {
    this.expireEpisodes(domain)
    return this.db.prepare(`SELECT ${rankColumns} ${selectedHead} AND r.${field}=?`).all(domain, value).map(rule)
  }
  commandCandidates(domain: string, command: string, workdir: string, phase: 'attempt' | 'guard' | 'failure'): Rule[] {
    this.expireEpisodes(domain)
    const keys: (keyof typeof commandFields)[] = phase === 'attempt' ? ['guard']
      : phase === 'guard' ? ['guard', 'runbook', 'episode'] : ['trigger']
    const matches = keys.map(key => {
      const [cmd, cwd] = commandFields[key]
      return `SELECT rid FROM revisions INDEXED BY knowledge_${key}_command
        WHERE domain=? AND state='confirmed' AND ${knowledgeField(cmd)}=? AND ${knowledgeField(cwd)}=?`
    }).join(' UNION ALL ')
    return this.db.prepare(`${knowledgeCandidateRows} WHERE r.rid IN (${matches}) ORDER BY r.confirmed DESC,h.id`)
      .all(...keys.flatMap(() => [domain, command, workdir])).map(rule)
  }
  messageCandidates(domain: string, messages: string[]): Rule[] {
    this.expireEpisodes(domain)
    const triggers = `FROM revisions INDEXED BY knowledge_text_trigger WHERE domain=? AND ${currentTextTrigger}`
    if (!messages.length || !this.db.prepare(`SELECT 1 ${triggers} LIMIT 1`).get(domain)) return []
    // Match literal substrings within one message. Typical prompts probe the index by the
    // first two code points. For large pasted inputs, scan only this domain's trigger keys.
    const args = [domain]
    let prefixFilter = ''
    if (messages.reduce((length, text) => length + text.length, 0) <= 8192) {
      const prefixes = new Set<string>()
      for (const message of messages) {
        let previous = ''
        for (const character of message) {
          prefixes.add(character)
          if (previous) prefixes.add(previous + character)
          previous = character
        }
      }
      prefixFilter = `AND ${triggerPrefix} IN (SELECT value FROM json_each(?))`
      args.push(JSON.stringify([...prefixes]))
    }
    args.push(JSON.stringify(messages))
    const matches = `SELECT rid ${triggers} ${prefixFilter} AND EXISTS (
      SELECT 1 FROM json_each(?) msg WHERE instr(msg.value,${knowledgeTrigger})>0)`
    return this.db.prepare(`${knowledgeCandidateRows} WHERE r.rid IN (${matches}) ORDER BY r.confirmed DESC,h.id`)
      .all(...args).map(rule)
  }
  read(domain: string, id: string, rev?: number): Rule | undefined {
    this.expireEpisodes(domain)
    const row = this.db.prepare('SELECT ' + ruleColumns + headQuery + ' AND h.id=?').get(domain, id)
    return row && (rev === undefined || rev === row.rev) ? rule(row) : undefined
  }
  replayedReplacement(domain: string, ref: Ref, source: Source, item: DraftItem): Ref | undefined {
    const head = this.read(domain, ref.id, ref.rev + 1)
    if (!head || head.channel !== 'automatic' || head.quoteType !== 'user_quote' ||
        head.source.turnId !== source.turnId || !head.evidence || !item.evidence ||
        quoteKey(head.source, head.evidence, head.user_quote) !== quoteKey(source, item.evidence, item.user_quote) ||
        head.user_quote !== item.user_quote || head.action !== item.action || head.when !== item.when ||
        head.exceptions !== item.exceptions || JSON.stringify(head.paths) !== JSON.stringify(item.paths) ||
        head.kind !== item.kind || head.slot !== item.slot || Boolean(head.sensitive) !== Boolean(item.sensitive) ||
        (head.usage ?? 'on_demand') !== (item.usage ?? 'on_demand')) return
    return { id: head.id, rev: head.rev }
  }
  readMany(domain: string, refs: readonly { id: string; rev?: number }[]): Rule[] {
    if (!refs.length) return []
    if (refs.length === 1) {
      const head = this.read(domain, refs[0].id, refs[0].rev)
      return head ? [head] : []
    }
    return this.rowsByRef(domain, refs, true)
  }
  // Only applicability and ranking fields are needed in the first pass. Retained quotes
  // and provenance stay on disk until the caller rechecks a winning revision.
  searchHeads(domain: string, refs?: readonly { id: string; rev?: number }[], topicsOnly = false): Rule[] {
    if (refs) return refs.length ? this.rowsByRef(domain, refs, false, topicsOnly) : []
    this.expireEpisodes(domain)
    return this.db.prepare(`SELECT ${rankColumns} FROM heads h CROSS JOIN revisions r USING(domain,id,rev)
      WHERE h.domain=? AND r.state='confirmed' ORDER BY r.confirmed DESC,h.id`).all(domain).map(rule)
  }
  private rowsByRef(domain: string, refs: readonly { id: string; rev?: number }[], evidence: boolean, topicsOnly = false) {
    this.expireEpisodes(domain)
    // Drive indexed head lookups from the hit list, including when a broad term matches
    // hundreds of records in a much larger domain. json_each uses one bind parameter.
    return this.db.prepare(`SELECT ${evidence ? ruleColumns : rankColumns} FROM json_each(?) wanted
      CROSS JOIN heads h ON h.domain=? AND h.id=json_extract(wanted.value,'$.id')
      CROSS JOIN revisions r ON r.domain=h.domain AND r.id=h.id AND r.rev=h.rev
      ${evidence ? 'CROSS JOIN evidence e ON e.domain=h.domain AND e.id=h.id AND e.rev=h.rev' : ''}
      WHERE r.state='confirmed' AND (json_type(wanted.value,'$.rev') IS NULL OR h.rev=json_extract(wanted.value,'$.rev'))
      ${topicsOnly ? "AND json_type(r.payload,'$.semanticTopic')='text'" : ''}`)
      .all(JSON.stringify(refs), domain).map(rule)
  }
  private getProposalRow(domain: string, session: string, id: string) {
    return this.db
      .prepare('SELECT * FROM proposals WHERE domain=? AND session=? AND id=?')
      .get(domain, session, id)
  }
  proposal(domain: string, session: string, id: string): Proposal | undefined {
    this.expire(domain)
    const row = this.getProposalRow(domain, session, id)
    return row && !id.startsWith('auto-') ? proposalFrom(row) : undefined
  }
  inbox(domain: string, session: string): Proposal[] {
    this.expire(domain)
    return this.db
      .prepare("SELECT * FROM proposals WHERE domain=? AND session=? AND state='pending' ORDER BY created,id")
      .all(domain, session)
      .map(proposalFrom).filter(visibleProposal)
  }
  // turn cards are recovered by session + turn even if the user already answered the card.
  turn(domain: string, session: string, turnId: string): Proposal[] {
    this.expire(domain)
    return this.db
      .prepare(
        "SELECT * FROM proposals WHERE domain=? AND session=? AND turn=? AND id NOT GLOB 'auto-*' ORDER BY created,id",
      )
      .all(domain, session, turnId)
      .map(proposalFrom).filter(visibleProposal)
  }
  propose(
    domain: string,
    session: string,
    source: Source,
    items: DraftItem[],
    displayTurn = source.turnId,
  ): Proposal {
    validateBatch(domain, session, source, items)
    // A batch can cite multiple genuine user messages. The representative seq on the envelope
    // changes when the model reorders such rows, so bind each row to its own source instead.
    const { seq, ...batchSource } = source
    const idem = source.origin === 'tool' ? hash(['bash', source.storeId, source.sessionId, seq])
      : hash([batchSource, items.map((item) => hash([item, item.evidence?.seq ?? seq])).sort()])
    return this.tx(() => {
      this.expire(domain)
      const existing = this.db
        .prepare('SELECT * FROM proposals WHERE domain=? AND session=? AND idem=?')
        .get(domain, session, idem)
      if (existing) return proposalFrom(existing)
      const prints = items.map((item) => hash(fields(item)))
      if (new Set(prints).size < prints.length || prints.every((p) => this.duplicate(domain, p)))
        throw new StoreError('duplicate')
      const p = this.createBatch(domain, session, source, items, displayTurn, idem, 'p')
      this.audit(domain, session, 'propose', { turn: source.turnId, seq: source.seq, store: source.storeId })
      return p
    })
  }
  private createBatch(
    domain: string,
    session: string,
    source: Source,
    items: DraftItem[],
    displayTurn: string,
    idem: string,
    prefix: 'p' | 'auto',
  ) {
    if (prefix === 'p' && items.some(item => !item.replace) && !this.memoryEnabled())
      throw new StoreError('memory_disabled')
    this.db.prepare('INSERT OR IGNORE INTO memory_domains(domain) VALUES(?)').run(domain)
    const id = uid(prefix)
    const epoch = this.epoch(domain)
    const digest = hash([domain, session, id, 1, epoch, source, items])
    this.db
      .prepare(
        `INSERT INTO proposals(domain,id,session,turn,source,items,created,rev,epoch,digest,idem,state)
        VALUES(?,?,?,?,?,?,?,1,?,?,?,'pending')`,
      )
      .run(
        domain,
        id,
        session,
        displayTurn,
        JSON.stringify(source),
        JSON.stringify(items),
        Date.now(),
        epoch,
        digest,
        idem,
      )
    return proposalFrom(this.getProposalRow(domain, session, id)!)
  }
  /** Called only after the host binds the text and its rule to a genuine user event. */
  saveAutomatic(
    domain: string,
    session: string,
    source: Source,
    items: DraftItem[],
    expectedEpoch?: number,
    expectedGeneration?: number,
    proposedSlots?: readonly MemorySlot[],
  ): AutomaticResult {
    validateBatch(domain, session, source, items)
    if (proposedSlots && (proposedSlots.length !== items.length || !proposedSlots.every(isMemorySlot)))
      throw new StoreError('invalid_item')
    // /remember is a new direct user command, not a quotation from an earlier conversation.
    if (source.origin === 'manual')
      items = items.map((item) => ({ ...item, user_quote: '', source: undefined, evidence: undefined }))
    return this.tx(() => {
      const generation = this.enabledGeneration()
      if (generation === undefined || (expectedGeneration !== undefined && generation !== expectedGeneration))
        return { state: 'stale', entries: [] }
      if (expectedEpoch !== undefined && this.epoch(domain) !== expectedEpoch)
        throw new StoreError('conflict')
      const profileActions = new Map<MemorySlot, string>()
      const profileHeads = new Map<MemorySlot, Rule | undefined>()
      for (const item of items) {
        if (!isMemorySlot(item.slot)) continue
        const previous = profileActions.get(item.slot)
        if (previous && previous !== item.action)
          throw new StoreError('ambiguous_topic')
        profileActions.set(item.slot, item.action)
        if (!profileHeads.has(item.slot)) profileHeads.set(item.slot, this.currentSlot(domain, item.slot))
      }
      const sourceKeys = new Map<
        string,
        { stream: string; seq: number; time: number | null; slot: string | null; print: string }
      >()
      const refs = new Map<string, Ref>()
      const fresh = new Map<string, { item: DraftItem; replace?: Ref }>()
      const duplicateSpans: NonNullable<DraftItem['evidence']>[] = []
      const stale: AutomaticResult = { state: 'stale', entries: [] }
      for (const [index, item] of items.entries()) {
        const observed = item.source as Partial<Source> | undefined
        if (
          (observed?.storeId && observed.storeId !== source.storeId) ||
          (observed?.sessionId && observed.sessionId !== source.sessionId)
        )
          throw new StoreError('invalid_source')
        const seq = item.evidence?.seq ?? source.seq
        const time = observed?.time ?? source.time ?? null
        if (
          !Number.isSafeInteger(seq) ||
          seq < 0 ||
          (time !== null && (!Number.isSafeInteger(time) || time < 0))
        )
          throw new StoreError('invalid_source')
        const stream = hash([source.storeId, source.sessionId])
        const slot = isMemorySlot(item.slot) ? item.slot : null
        const currentSlot = slot ? profileHeads.get(slot) : undefined
        const fingerprint = hash(fields(item))
        const print = slot ? hash([slot, item.action]) : fingerprint
        const occurrence = hash([
          stream,
          seq,
          slot ?? (item.evidence ? [item.evidence.start, item.evidence.end] : print),
        ])
        // A retry may quote a longer span or lose the alias-to-head mapping after withdrawal.
        // Bind the meaning key to the input topic, independently of the resolved slot.
        const proposed = proposedSlots?.[index]
        const meaning = (proposed ? 'input:' : '') + hash([stream, seq, 'content', proposed ?? slot,
          item.action, item.when, item.exceptions, [...item.paths].sort()])
        const claim = inputClaimKey(source, proposed, item)
        const keys = claim ? [occurrence, meaning, claim] : [occurrence, meaning]
        if (proposed && (this.maintenance.retiredInput(domain, meaning) ||
            (claim && this.maintenance.retiredInput(domain, claim)))) continue
        if (keys.some(key => sourceKeys.has(key) && sourceKeys.get(key)!.print !== print))
          throw new StoreError('ambiguous_source')
        const seen = this.db
          .prepare('SELECT DISTINCT id,rev FROM automatic_sources WHERE domain=? AND occurrence IN (?,?,?)')
          .all(domain, occurrence, meaning, claim ?? null)
        // Each item in the batch is independent: a stale or blocked sibling must only drop itself,
        // never the other, unrelated items already resolved (or still to be resolved) in this call.
        if (seen.length > 1) continue
        if (seen.length) {
          const ref = { id: String(seen[0].id), rev: Number(seen[0].rev) }
          const live = this.read(domain, ref.id, ref.rev)
          // The occurrence identifies an event and slot, even if a subsequent extraction
          // disagrees about its value. Only the committed content can reuse its receipt.
          if (!live || hash(fields(live)) !== fingerprint) continue
          if (proposed && slot) {
            const bound = { stream, seq, time, slot: clockSlot(slot), print }
            sourceKeys.set(meaning, bound)
            if (claim) sourceKeys.set(claim, bound)
          }
          refs.set(print, ref)
          if (item.evidence) duplicateSpans.push(item.evidence)
          continue
        }
        if (this.maintenance.blockedOccurrence(domain, source, item)) continue
        // A human review decision on this source also binds later retries.
        const card = this.db
          .prepare(
            `SELECT 1 FROM proposals p WHERE p.domain=? AND p.id NOT GLOB 'auto-*'
          AND json_extract(p.source,'$.storeId')=? AND json_extract(p.source,'$.sessionId')=?
          AND (json_extract(p.source,'$.seq')=? OR EXISTS (SELECT 1 FROM json_each(p.items) i
            WHERE json_extract(i.value,'$.evidence.seq')=?)) LIMIT 1`,
          )
          .get(domain, source.storeId, source.sessionId, seq, seq)
        if (card) return stale
        const clock = slot ? clockSlot(slot) : null
        if (slot && clock) {
          // An item with no timestamp can never be proven newer or older than anything already
          // recorded for the slot (SQL NULL propagation would otherwise make every staleness check
          // below pass vacuously). It can still introduce a genuinely new value -- the host never
          // omits a real event's time, so an untimed item is not itself a normal occurrence -- but it
          // must never resurrect a value this slot has already moved away from.
          if (
            time === null &&
            this.db
              .prepare(
                `SELECT 1 FROM automatic_sources s JOIN revisions r ON r.domain=s.domain AND r.id=s.id AND r.rev=s.rev
            WHERE s.domain=? AND s.slot=? AND r.action=? AND r.state<>'confirmed' LIMIT 1`,
              )
              .get(domain, clock, item.action)
          )
            continue
          if (this.newerSlotObservation(domain, clock, stream, seq, time)) continue
          if (
            time !== null &&
            this.db
              .prepare(
                `SELECT 1 FROM audit a WHERE a.domain=? AND a.event IN ('revoke','revise','confirm') AND a.time>?
            AND (a.memory=? OR EXISTS(SELECT 1 FROM automatic_sources s WHERE s.domain=a.domain AND s.id=a.memory AND s.slot=?)) LIMIT 1`,
              )
              .get(domain, time, currentSlot ? String(currentSlot.id) : null, clock)
          )
            continue
        }
        const observedKey = { stream, seq, time, slot: clock, print }
        for (const key of keys) sourceKeys.set(key, observedKey)
        const repeated = this.duplicate(domain, fingerprint)
        if (repeated && (!slot || currentSlot?.id === repeated.id)) {
          refs.set(print, { id: String(repeated.id), rev: Number(repeated.rev) })
          if (item.evidence) duplicateSpans.push(item.evidence)
        } else if (fresh.has(print)) {
          // Keep the first proposal's quote and cover subsequent supporting spans in this turn.
          if (item.evidence) duplicateSpans.push(item.evidence)
        } else {
          const old = slot ? currentSlot : undefined
          fresh.set(print, { item, replace: old ? { id: String(old.id), rev: Number(old.rev) } : undefined })
        }
      }
      if (fresh.size) {
        // This provenance row, its receipt, revisions and replay keys all commit together. No
        // database reader or client can observe an automatic batch as a pending human decision.
        const plans = [...fresh.values()]
        const p = this.createBatch(
          domain,
          session,
          source,
          plans.map((plan) => plan.item),
          source.turnId,
          'auto:' + hash([...sourceKeys.keys()].sort()),
          'auto',
        )
        const channel = source.origin === 'manual' ? 'user_command' : 'automatic'
        const answer = this.finishBatch(
          domain,
          session,
          p.id,
          p.revision,
          p.digest,
          plans.map((plan, index) => ({ index, replace: plan.replace })),
          { decision: channel, channel },
        )
        const writes = [...fresh.keys()]
        writes.forEach((print, index) => refs.set(print, answer.entries[index]))
      }
      if (!refs.size) return stale
      this.turnReviews.noteHandled(domain, source, duplicateSpans)
      const record = this.db.prepare(
        'INSERT INTO automatic_sources(domain,occurrence,stream,seq,time,slot,id,rev) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(domain,occurrence) DO NOTHING',
      )
      for (const [occurrence, key] of sourceKeys) {
        const ref = refs.get(key.print)!
        record.run(domain, occurrence, key.stream, key.seq, key.time, key.slot, ref.id, ref.rev)
      }
      return {
        state: fresh.size ? 'saved' : 'duplicate',
        entries: [...new Map([...refs.values()].map((ref) => [ref.id, ref])).values()],
      }
    })
  }
  narrowedProjectRef(project: string, ref: Ref, source: SourcePosition, clarification: string): Ref | undefined {
    // Keep retries bound to the actual destination write. A restore, later revision, withdrawal or
    // deletion of its source no longer attests this operation.
    const row = this.db.prepare(`SELECT r.id,r.rev FROM proposals p JOIN revisions r ON r.domain=p.domain AND r.batch=p.id
      JOIN heads h ON h.domain=r.domain AND h.id=r.id AND h.rev=r.rev JOIN evidence e ON e.domain=r.domain AND e.id=r.id AND e.rev=r.rev
      WHERE p.domain=? AND p.session=? AND p.idem=? AND p.state='confirmed' AND r.state='confirmed' AND e.type='user_quote'`)
      .get(project, source.sessionId, narrowingKey(ref, source, clarification))
    return row && { id: String(row.id), rev: Number(row.rev) }
  }
  soleTurnAgreement(domains: string[], source: Source, ref: Ref): boolean {
    if (!domains.length) return false
    const rows = this.db.prepare(`SELECT DISTINCT r.id FROM proposals p JOIN revisions r ON r.domain=p.domain AND r.batch=p.id
      WHERE p.domain IN (${domains.map(() => '?').join(',')}) AND p.session=? AND p.turn=? AND json_extract(p.source,'$.storeId')=?
      AND p.state='confirmed' AND coalesce(json_extract(r.payload,'$.kind'),'preference') IN ('preference','rule') LIMIT 2`)
      .all(...domains, source.sessionId, source.turnId, source.storeId)
    return rows.length === 1 && rows[0].id === ref.id
  }
  narrowToProject(project: string, ref: Ref, source: Source, clarification: string,
    span: NonNullable<DraftItem['evidence']>, generation: number, epochs: ReadonlyMap<string, number>,
    projectConditions: (old: Rule) => Pick<DraftItem, 'guidance' | 'hard'>) {
    const profile = 'profile:personal'
    return this.tx(() => {
      if (!project || project === profile || source.origin !== 'user' || source.seq !== span.seq ||
          !Number.isSafeInteger(span.start) || span.start < 0 || span.end - span.start !== clarification.length || !clarification.trim())
        throw new StoreError('invalid_source')
      if (generation === undefined || this.enabledGeneration() !== generation) throw new StoreError('memory_disabled')
      const replay = this.narrowedProjectRef(project, ref, source, clarification)
      if (replay) return { status: 'duplicate' as const, entries: [replay] }
      if ([profile, project].some(domain => this.epoch(domain) !== epochs.get(domain)))
        throw new StoreError('conflict')
      const old = this.read(profile, ref.id, ref.rev)
      if (!old || !isPersonalSlot(old.slot) || !old.semanticTopic || !['rule', 'preference'].includes(old.kind ?? '') || old.channel !== 'automatic' ||
          old.quoteType !== 'user_quote' || !old.user_quote || !old.evidence || old.sensitive || old.pinned ||
          old.usageOverride || old.localException || old.paths.length || old.source.origin !== 'user')
        throw new StoreError('protected_revision')
      if (old.source.storeId !== source.storeId || old.source.sessionId !== source.sessionId ||
          old.evidence.seq >= source.seq || old.source.turnId === source.turnId)
        throw new StoreError('invalid_source')
      const slot = semanticSlot('project', old.semanticTopic, old.subject, old)
      if (!slot || this.currentSlot(project, slot) ||
          this.canonicalTopicHeads(project, 'project', old.semanticTopic, old.subject).length)
        throw new StoreError('conflict')
      // A scope clarification retains the old lifetime decision and only changes
      // its owner. The repository review supplies filesystem conditions.
      const { guidance, hard } = projectConditions(old)
      const item = { ...revisionDraft(old), guidance, hard, slot, source: {
        ...old.source, scopeClarification: { ...span, turnId: source.turnId, previous: ref },
      } }
      const stream = hash([source.storeId, source.sessionId])
      if (this.maintenance.blockedHistory(project, old.source, item) ||
          this.newerSlotObservation(project, clockSlot(slot), stream, source.seq, source.time ?? null))
        throw new StoreError('conflict')
      validateBatch(project, source.sessionId, source, [item])
      const idem = narrowingKey(ref, source, clarification)
      const proposal = this.createBatch(project, source.sessionId, source, [item], source.turnId, idem, 'auto')
      const { entries } = this.finishBatch(project, source.sessionId, proposal.id, proposal.revision, proposal.digest,
        [{ index: 0 }], { channel: 'automatic', decision: idem })
      const target = entries[0]
      this.db.prepare('INSERT INTO automatic_sources VALUES(?,?,?,?,?,?,?,?)')
        .run(project, idem, stream, source.seq, source.time ?? null,
          clockSlot(slot), target.id, target.rev)
      this.turnReviews.noteHandled(project, source, [span])
      this.finishScopeMove(project, old, target, source)
      return { status: 'saved' as const, entries }
    })
  }
  projectLimitReplay(project: string, ref: Ref): Ref | undefined {
    const row = this.db.prepare(`SELECT s.id,s.rev FROM automatic_sources s JOIN heads h USING(domain,id,rev)
      JOIN revisions r USING(domain,id,rev) WHERE s.domain=? AND s.occurrence=? AND r.state='confirmed'`)
      .get(project, 'scope-edit:' + ref.id + '@' + ref.rev)
    return row && { id: String(row.id), rev: Number(row.rev) }
  }
  /** An explicit settings action selects the current revision, including older agreements. */
  limitToProject(project: string, ref: Ref, edit: Source,
    prepare: (old: Rule) => Pick<DraftItem, 'guidance' | 'hard'> & {needsReview: boolean}) {
    const profile = 'profile:personal'
    return this.tx(() => {
      if (!project || project === profile || edit.origin !== 'manual') throw new StoreError('invalid_scope')
      const old = this.read(profile, ref.id, ref.rev)
      if (!old) {
        const replay = this.projectLimitReplay(project, ref)
        if (replay) return { status: 'duplicate' as const, entries: [replay] }
        throw new StoreError('conflict')
      }
      if (!canLimitToProject(old)) throw new StoreError('invalid_scope')
      const slot = old.semanticTopic ? semanticSlot('project', old.semanticTopic, old.subject, old) : undefined
      if (old.slot && !slot) throw new StoreError('invalid_scope')
      const {needsReview, guidance, hard} = prepare(old)
      const item = { ...revisionDraft(old), guidance, hard, slot }
      const identical = this.duplicate(project, hash(fields(item)))
      const decision = 'scope-edit:' + ref.id + '@' + ref.rev
      let target: Ref
      if (identical) {
        target = { id: String(identical.id), rev: Number(identical.rev) }
        const existing = this.read(project, target.id, target.rev)!
        if (existing.pinned !== old.pinned || existing.channel !== old.channel)
          throw new StoreError('scope_move_conflict')
      } else {
        if ((slot && this.currentSlot(project, slot)) || (old.semanticTopic &&
          this.canonicalTopicHeads(project, 'project', old.semanticTopic, old.subject).some(row => row.when === item.when && !row.paths.length)))
          throw new StoreError('scope_move_conflict')
        const source = old.source.storeId ? old.source : edit
        if (this.maintenance.blockedHistory(project, source, item)) throw new StoreError('scope_move_conflict')
        validateBatch(project, edit.sessionId, source, [item])
        const batch = this.createBatch(project, edit.sessionId, source, [item], 'settings', decision, 'auto')
        const result = this.finishBatch(project, edit.sessionId, batch.id, batch.revision, batch.digest, [{ index: 0 }],
          { decision, channel: old.channel }, true)
        target = result.entries[0]
        this.db.prepare('UPDATE evidence SET type=?,source=? WHERE domain=? AND id=? AND rev=?')
          .run(old.quoteType, JSON.stringify(old.source), project, target.id, target.rev)
        if (old.pinned) this.db.prepare('UPDATE heads SET pinned=1 WHERE domain=? AND id=? AND rev=?')
          .run(project, target.id, target.rev)
      }
      this.db.prepare('INSERT INTO automatic_sources VALUES(?,?,?,?,?,?,?,?)')
        .run(project, decision, hash([edit.storeId, edit.sessionId]), edit.seq, Date.now(), slot ? clockSlot(slot) : null, target.id, target.rev)
      this.finishScopeMove(project, old, target, edit)
      if (needsReview) {
        const draft = { ...item, user_quote: '', evidence: undefined, replace: target }
        const card = this.createBatch(project, edit.sessionId, edit, [draft], 'settings', decision + ':review', 'p')
        this.audit(project, edit.sessionId, 'propose', { turn: edit.turnId, seq: edit.seq, store: edit.storeId })
        return { status: 'review_required' as const, entries: [target], proposal_id: card.id }
      }
      return { status: 'saved' as const, entries: [target] }
    })
  }
  private finishScopeMove(project: string, old: Ref, target: Ref, source: Source) {
    this.revokeCurrent('profile:personal', old.id, old.rev, source.sessionId)
    this.maintenance.releaseTransferredRevision('profile:personal', old.id, old.rev)
    this.audit(project, source.sessionId, 'narrow_scope', { ...target, turn: source.turnId, seq: source.seq, store: source.storeId })
  }
  commitManual(
    domain: string,
    session: string,
    source: Source,
    item: DraftItem,
    replace?: Ref,
    channel: 'owner_card' | 'user_command' = 'user_command',
  ): Receipt {
    return this.tx(() => this.writeManual(domain, session, source, item, replace, channel))
  }

  private writeManual(domain: string, session: string, source: Source, item: DraftItem,
    replace: Ref | undefined, channel: 'owner_card' | 'user_command', restored?: Rule): Receipt {
    if (source.origin !== 'manual') throw new StoreError('invalid_source')
    const draft: DraftItem = { ...item, user_quote: '', evidence: undefined, source: undefined }
    if (restored && usesAutomaticApplicability(restored)) {
      draft.provenance = 'restored_automatic'
    } else {
      delete draft.generalAcrossTasks
      if (draft.provenance === 'restored_automatic') draft.provenance = 'manual'
    }
    validateBatch(domain, session, source, [draft])
    const idem = hash(['manual', source, draft, replace, channel])
    const previous = this.db.prepare('SELECT receipt FROM proposals WHERE domain=? AND session=? AND idem=?')
      .get(domain, session, idem)
    if (previous?.receipt) return parse(previous.receipt)
    const p = this.createBatch(domain, session, source, [draft], source.turnId, idem, 'auto')
    return this.finishBatch(domain, session, p.id, p.revision, p.digest, [{ index: 0, replace }], {
      decision: idem, channel,
    })
  }

  undoAutomatic(domain: string, session: string, ref: Ref, oneTimeStore: string | undefined,
    restore?: { previousRev: number; source: Source }) {
    return this.tx(() => {
      const rule = this.read(domain, ref.id, ref.rev)
      if (!rule) throw new StoreError('conflict')
      if (rule.channel !== 'automatic') throw new StoreError('invalid_command')
      if (oneTimeStore !== undefined) {
        if (!rule.evidence || !canMarkOneTime(rule, session, oneTimeStore)) throw new StoreError('invalid_source')
        this.maintenance.markOneTime(rule.source, rule.evidence)
        this.audit(domain, session, 'one_time', ref)
      }
      if (!restore) {
        this.revokeCurrent(domain, ref.id, ref.rev, session)
        return { status: 'revoked', ...ref }
      }
      const before = this.previous(domain, ref.id, ref.rev)
      if (before?.rev !== restore.previousRev) throw new StoreError('conflict')
      const item = { ...revisionDraft(before), replace: ref, provenance: 'manual', actionInferred: true }
      const receipt = this.writeManual(domain, session, restore.source, item, ref, 'owner_card', before)
      return { status: 'restored', entries: receipt.entries }
    })
  }

  setUsage(domain: string, session: string, ref: Ref, usage: MemoryUsage) {
    return this.tx(() => {
      const old = this.read(domain, ref.id, ref.rev)
      if (!old) throw new StoreError('conflict')
      if (old.sensitive && usage === 'proactive') throw new StoreError('sensitive_on_demand')
      if ((old.usage ?? 'on_demand') === usage && (old.usageOverride || old.kind === 'fact')) return ref
      const item: DraftItem = { ...revisionDraft(old), usage, usageOverride: true }
      delete item.generalAcrossTasks
      const decision = 'usage:' + old.id + '@' + old.rev + ':' + usage
      const batch = this.createBatch(domain, session, old.source, [item], old.source.turnId || '0', decision, 'auto')
      const receipt = this.finishBatch(domain, session, batch.id, batch.revision, batch.digest,
        [{ index: 0, replace: ref }], { decision, channel: 'owner_card' })
      const next = receipt.entries[0]
      this.db.prepare('UPDATE evidence SET type=?,source=? WHERE domain=? AND id=? AND rev=?')
        .run(old.quoteType, JSON.stringify(old.source), domain, old.id, next.rev)
      return next
    })
  }

  keywordMatches(domains: string[], query: string, topic = '', filter?: 'review_topics') {
    for (const domain of domains) this.expireEpisodes(domain)
    return this.searchIndex.matches(domains, query, topic, filter)
  }

  private *promptHeads(domain: string, proactive: boolean): IterableIterator<Rule> {
    this.expireEpisodes(domain)
    const query = this.db.prepare(`SELECT h.domain,h.id,h.rev,h.pinned,r.family,r.confirmed,r.payload,
      'receipt' AS type,'' AS quote,'{}' AS source FROM revisions r CROSS JOIN heads h USING(domain,id,rev)
      WHERE r.domain=? AND r.proactive=? AND r.state='confirmed' ORDER BY r.rid`)
    for (const row of query.iterate(domain, +proactive)) yield rule(row)
  }
  indexHeads(domain: string) {
    return [...this.promptHeads(domain, true)]
  }
  onDemandHeads(domain: string) {
    return this.promptHeads(domain, false)
  }

  onDemandCandidates(domain: string, terms: string[]): Rule[] {
    const forms = hintWordForms(terms)
    if (!forms.size) return []
    const expression = '(' + [...forms.keys()].map(word => Buffer.from(word).toString('hex')).join(' OR ') + ')'
    const query = `SELECT h.domain,h.id,h.rev,h.pinned,r.family,r.confirmed,r.payload,
      'receipt' AS type,'' AS quote,'{}' AS source FROM memory_fts
      CROSS JOIN revisions r ON r.rid=memory_fts.rowid CROSS JOIN heads h USING(domain,id,rev)
      WHERE memory_fts MATCH ? AND r.domain=? AND r.state='confirmed' AND r.proactive=0
        AND json_extract(r.payload,'$.sensitive') IS NOT 1 AND json_extract(r.payload,'$.semanticTopic') IS NOT NULL`
    const labels = this.db.prepare(query + ' ORDER BY bm25(memory_fts,0,0,1),r.rid LIMIT 32').all('labels:' + expression, domain)
    if (domain !== 'profile:personal' || new Set(forms.values()).size < 2) return labels.map(rule)
    // Keep the bounded label shortlist intact even when many other memories
    // mention the same word in their value. Old indexes already have this column.
    const preferences = this.db.prepare(query + ` AND r.slot GLOB 'profile.topic.*'
      AND json_extract(r.payload,'$.kind')='preference' AND json_extract(r.payload,'$.usageOverride') IS NOT 1
      AND COALESCE(json_extract(r.payload,'$.subject'),'self')='self' AND r.condition=''
      ORDER BY bm25(memory_fts,1,0,0),r.rid LIMIT 24`).all('words:' + expression, domain)
    return [...new Map([...labels, ...preferences].map(row => [row.id, row])).values()].map(rule)
  }

  nextVectorJob(language?: 'en' | 'zh') {
    const eligible = language ? 'AND j.language=?' : ''
    const row = this.db.prepare(`SELECT j.rid,r.domain,r.id,r.rev FROM memory_vector_jobs j
      CROSS JOIN revisions r ON r.rid=j.rid WHERE j.available<=? ${eligible}
      ORDER BY j.available,j.rid LIMIT 1`).get(Date.now(), ...(language ? [language] : []))
    return row && { rid: Number(row.rid), domain: String(row.domain), id: String(row.id), rev: Number(row.rev) }
  }
  finishVectorJob(domain: string, id: string, rev: number) {
    this.db.prepare(`DELETE FROM memory_vector_jobs WHERE rid=(
      SELECT rid FROM revisions WHERE domain=? AND id=? AND rev=?)`).run(domain, id, rev)
  }
  deferVectorJob(rid: number, available: number) {
    this.db.prepare('UPDATE memory_vector_jobs SET available=? WHERE rid=?').run(available, rid)
  }

  // A queued revision counts as unfinished even when some of its passages are already
  // cached, so `total - pending` is the number of fully encoded heads for these models.
  vectorProgress(languages: readonly ('en' | 'zh')[]) {
    if (!languages.length) return { pending: 0, total: 0 }
    const languageSlots = languages.map(() => '?').join(',')
    const models = languages.flatMap(lang =>
      Array.from({ length: 8 }, (_, index) => `${encoderId(lang)}/passage-${index}`))
    const modelSlots = models.map(() => '?').join(',')
    const row = this.db.prepare(`SELECT
      (SELECT COUNT(*) FROM memory_vector_jobs WHERE language IN (${languageSlots})) AS pending,
      (SELECT COUNT(*) FROM (
        SELECT rid FROM memory_vector_jobs WHERE language IN (${languageSlots})
        UNION
        SELECT r.rid FROM memory_vectors v
          CROSS JOIN heads h ON h.domain=v.domain AND h.id=v.id AND h.rev=v.rev
          CROSS JOIN revisions r ON r.domain=v.domain AND r.id=v.id AND r.rev=v.rev
        WHERE v.model IN (${modelSlots})
      )) AS total`).get(...languages, ...languages, ...models) as
      { pending: number; total: number } | undefined
    return { pending: Number(row?.pending ?? 0), total: Number(row?.total ?? 0) }
  }

  *reviewVectors(domains: string[], model: string) {
    if (!domains.length) return
    const rows = this.db.prepare(`SELECT h.domain,h.id,h.rev,v.dimensions,v.vector
      FROM heads h JOIN revisions r USING(domain,id,rev) JOIN memory_vectors v USING(domain,id,rev)
      WHERE h.domain IN (${domains.map(() => '?').join(',')}) AND v.model=? AND r.state='confirmed'
      AND r.slot IS NOT NULL AND json_extract(r.payload,'$.semanticTopic') IS NOT NULL
      AND json_extract(r.payload,'$.sensitive') IS NOT 1`)
    for (const row of rows.iterate(...domains, model)) {
      const vector = storedVector(row)
      if (vector) yield { domain: String(row.domain), id: String(row.id), rev: Number(row.rev), vector }
    }
  }
  vectorRefs(domain: string, models: string[]) {
    if (!models.length) return []
    return this.db.prepare(`SELECT DISTINCT id,rev FROM memory_vectors
      WHERE domain=? AND model IN (SELECT value FROM json_each(?))`)
      .all(domain, JSON.stringify(models)).map(row => ({ domain, id: String(row.id), rev: Number(row.rev) }))
  }

  headVectors(domain: string, id: string, rev: number) {
    return this.headVectorsMany(domain, [{ id, rev }]).get(id) ?? new Map<string, { digest: string; vector: Float32Array }>()
  }
  headVectorsMany(domain: string, refs: readonly Ref[]) {
    const result = new Map<string, Map<string, { digest: string; vector: Float32Array }>>()
    if (!refs.length) return result
    this.expireEpisodes(domain)
    const rows = this.db.prepare(`SELECT h.id,v.model,v.content_hash,v.dimensions,v.vector FROM json_each(?) wanted
      CROSS JOIN heads h ON h.domain=? AND h.id=json_extract(wanted.value,'$.id') AND h.rev=json_extract(wanted.value,'$.rev')
      CROSS JOIN revisions r ON r.domain=h.domain AND r.id=h.id AND r.rev=h.rev
      CROSS JOIN memory_vectors v ON v.domain=h.domain AND v.id=h.id AND v.rev=h.rev
      WHERE r.state='confirmed'`)
    for (const row of rows.iterate(JSON.stringify(refs), domain)) {
      const vector = storedVector(row)
      if (!vector) continue
      const id = String(row.id)
      let cached = result.get(id)
      if (!cached) result.set(id, cached = new Map())
      cached.set(String(row.model), { digest: String(row.content_hash), vector })
    }
    return result
  }
  vector(domain: string, id: string, rev: number, model: string, contentHash: string) {
    const entry = this.headVectors(domain, id, rev).get(model)
    return entry?.digest === contentHash ? entry.vector : undefined
  }
  cacheVector(
    domain: string,
    id: string,
    rev: number,
    model: string,
    contentHash: string,
    values: Float32Array,
  ): void {
    this.expireEpisodes(domain)
    if (
      !model ||
      !contentHash ||
      !(values instanceof Float32Array) ||
      !values.length ||
      values.length > 8192 ||
      !values.every(Number.isFinite)
    )
      return
    this.db
      .prepare(
        'INSERT OR REPLACE INTO memory_vectors(domain,id,rev,model,dimensions,content_hash,vector) SELECT h.domain,h.id,h.rev,?,?,?,? ' +
          headQuery +
          ' AND h.id=? AND h.rev=?',
      )
      .run(
        model,
        values.length,
        contentHash,
        new Uint8Array(values.buffer, values.byteOffset, values.byteLength),
        domain,
        id,
        rev,
      )
  }
  currentSlot(domain: string, slot: MemorySlot): Rule | undefined {
    const row = this.db.prepare(`SELECT ${ruleColumns}
      FROM revisions r CROSS JOIN heads h USING(domain,id,rev) CROSS JOIN evidence e USING(domain,id,rev)
      WHERE r.domain=? AND r.state='confirmed' AND r.slot=?`).get(domain, slot)
    return row ? rule(row) : undefined
  }
  canonicalTopicHeads(domain: string, scope: 'global' | 'project', topic: string, subject?: string): Rule[] {
    return this.readMany(domain, this.searchIndex.topicRefs(domain, topic, subject, scope))
  }
  topicRefs(domain: string, topic: string, subject?: string) {
    return this.searchIndex.topicRefs(domain, topic, subject)
  }
  private newerSlotObservation(domain: string, clock: string, stream: string, seq: number, time: number | null) {
    return this.maintenance.staleSlot(domain, clock, stream, seq, time) || this.db.prepare(
      `SELECT 1 FROM automatic_sources WHERE domain=? AND slot=? AND
       ((stream=? AND seq>?) OR (stream<>? AND (time>? OR (time=? AND stream>?)))) LIMIT 1`,
    ).get(domain, clock, stream, seq, stream, time, time, stream)
  }
  private duplicate(domain: string, print: string) {
    return this.db
      .prepare('SELECT h.id,h.rev ' + selectedHead + ' AND r.fingerprint=? LIMIT 1')
      .get(domain, print)
  }

  // Called when the user opens the latest card for review after a domain change.
  // The new revision and digest make an older open tab fail CAS.
  refresh(
    domain: string,
    session: string,
    id: string,
    offered?: { digest: string; items: DraftItem[] },
  ): Proposal | undefined {
    return this.tx(() => {
      this.expire(domain)
      const row = this.getProposalRow(domain, session, id)
      if (!row) return undefined
      const p = proposalFrom(row)
      const epoch = this.epoch(domain)
      if (p.state !== 'pending' || (offered && offered.digest !== p.digest)) return p
      const items = offered?.items ?? p.items
      if (p.epoch === epoch && hash(items) === hash(p.items)) return p
      const revision = p.revision + 1
      const digest = hash([domain, session, id, revision, epoch, p.source, items])
      this.db
        .prepare('UPDATE proposals SET rev=?,digest=?,epoch=?,items=? WHERE domain=? AND session=? AND id=?')
        .run(revision, digest, epoch, JSON.stringify(items), domain, session, id)
      return { ...p, revision, digest, epoch, items }
    })
  }

  review(
    domain: string,
    session: string,
    id: string,
    revision: number,
    digest: string,
    selections: Selection[],
    options?: ReviewOptions,
  ): Receipt {
    if (id.startsWith('auto-')) throw new StoreError('not_found')
    return this.tx(() => this.finishBatch(domain, session, id, revision, digest, selections, options))
  }
  private finishBatch(
    domain: string,
    session: string,
    id: string,
    revision: number,
    digest: string,
    selections: Selection[],
    options?: Omit<ReviewOptions, 'channel'> & { channel?: SaveChannel },
    transferringExisting = false,
  ): Receipt {
    this.expire(domain)
    const row = this.getProposalRow(domain, session, id)
    if (!row) throw new StoreError('not_found')
    const p = proposalFrom(row)
    if (p.revision !== revision || p.digest !== digest) throw new StoreError('conflict')
    if (!Array.isArray(selections) || selections.length > 32) throw new StoreError('invalid_selection')
    const answer = hash(options?.decision ?? selections)
    if (row.answer === answer && p.receipt) return p.receipt
    if (!transferringExisting && selections.some(selection => !selection.replace) && !this.memoryEnabled())
      throw new StoreError('memory_disabled')
    if (p.state !== 'pending' || (selections.length && this.epoch(domain) !== p.epoch))
      throw new StoreError('conflict', '请重新打开收件箱，核对现行条目后再提交。')
    const usedIndexes = new Set<number>()
    const usedIds = new Set<string>()
    const entries: Ref[] = []
    const now = Date.now()
    for (const { index, item: edit, replace } of selections) {
      if (!Number.isInteger(index) || index < 0 || index >= p.items.length || usedIndexes.has(index))
        throw new StoreError('invalid_selection')
      usedIndexes.add(index)
      const original = p.items[index]
      if (
        String(row.idem).startsWith('history:') &&
        this.maintenance.blockedHistory(domain, p.source, original)
      )
        throw new StoreError('conflict')
      let item = edit ?? original
      validateItem(item)
      if (p.source.fileImport && replace) throw new StoreError('invalid_selection')
      const old = replace && this.read(domain, replace.id, replace.rev)
      if (replace && (!Number.isInteger(replace.rev) || !old || usedIds.has(replace.id)))
        throw new StoreError('conflict')
      // Explicit manual changes to the same head preserve its canonical slot. Assigning a second
      // head to it (or moving a head between slots) would make future recall ambiguous.
      if (isMemorySlot(old?.slot)) {
        if (isMemorySlot(item.slot) && item.slot !== old.slot) throw new StoreError('conflict')
        item = { ...item, slot: old.slot }
      }
      if (isMemorySlot(item.slot)) {
        if (item.kind === 'fact' && item.usage === 'proactive' && !(old?.kind === 'fact' && old.usage === 'proactive'))
          throw new StoreError('fact_on_demand')
        const owner = this.currentSlot(domain, item.slot)
        if (owner && owner.id !== old?.id) throw new StoreError('conflict')
      }
      const print = hash(fields(item))
      const repeated = this.duplicate(domain, print)
      if (repeated && repeated.id !== old?.id) throw new StoreError('duplicate')
      const ref = { id: old?.id ?? uid('mem'), rev: (old?.rev ?? 0) + 1 }
      usedIds.add(ref.id)
      const paths = JSON.stringify([...item.paths].sort())
      let family = old?.familyId
      if (!family && item.slot) {
        const related = this.db
          .prepare(`SELECT r.family FROM revisions r INDEXED BY revision_current_slot CROSS JOIN heads h USING(domain,id,rev)
            WHERE r.domain=? AND r.state='confirmed' AND r.slot=? AND r.paths=? ORDER BY r.family LIMIT 1`)
          .get(domain, item.slot, paths)
        if (related) family = String(related.family)
      }
      family ??= uid('fam')
      if (old?.kind === 'episode') this.maintenance.forgetSignature(domain, old.id, old.rev)
      if (old) this.maintenance.retire(domain, old.id, old.rev)
      if (old)
        this.db
          .prepare("UPDATE revisions SET state='superseded',retired=? WHERE domain=? AND id=? AND rev=?")
          .run(now, domain, old.id, old.rev)
      // The evidence record is the only copy of a retained quote on a confirmed revision.
      const { user_quote: quote, source: _ignored, channel: _channel, ...payload } = item
      if (options?.channel) payload.channel = options.channel
      const type = p.source.origin === 'tool' && p.source.toolResult ? 'tool_result' : !quote
        ? 'receipt'
        : p.source.origin === 'manual' || original.user_quote !== quote
          ? 'confirmed_wording'
          : 'user_quote'
      const observed = original.source && typeof original.source === 'object' ? original.source : {}
      const source =
        type === 'tool_result' ? p.source : type === 'user_quote'
          ? { ...p.source, ...observed, seq: original.evidence?.seq ?? p.source.seq }
          : {
              storeId: p.source.storeId,
              sessionId: session,
              turnId: p.turnId,
              seq: p.source.seq,
              origin: 'manual',
              ...(p.source.fileImport ? { fileImport: p.source.fileImport } : {}),
            }
      if (type !== 'user_quote') delete payload.evidence
      const saved = this.db
        .prepare(
          `INSERT INTO revisions(domain,id,rev,batch,previous,family,slot,action,condition,paths,payload,
          confirmed,state,fingerprint,proactive) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'confirmed',?,?)`,
        )
        .run(
          domain,
          ref.id,
          ref.rev,
          id,
          old?.rev ?? null,
          family,
          payload.slot ?? null,
          item.action,
          item.when,
          paths,
          JSON.stringify(payload),
          now,
          print,
          promptRole(item),
        )
      indexRevision(this.db, domain, saved.lastInsertRowid, item)
      this.db
        .prepare('INSERT INTO evidence(domain,id,rev,type,quote,source) VALUES(?,?,?,?,?,?)')
        .run(domain, ref.id, ref.rev, type, quote, JSON.stringify(source))
      this.db
        .prepare(
          `INSERT INTO heads(domain,id,rev) VALUES(?,?,?)
          ON CONFLICT(domain,id) DO UPDATE SET rev=excluded.rev`,
        )
        .run(domain, ref.id, ref.rev)
      const event = options?.channel === 'automatic' ? (old ? 'auto_revise' : 'auto_save') : old ? 'revise' : 'confirm'
      this.audit(domain, session, event, {
        ...ref,
        turn: p.turnId,
        outcome: options?.channel,
      })
      entries.push(ref)
    }
    this.maintenance.rejectDrafts(
      domain,
      p.source,
      p.items.filter((_, index) => !usedIndexes.has(index)),
    )
    if (this.historyDays === 0) this.expire(domain)
    const receipt: Receipt = {
      ...(options?.channel ? { channel: options.channel } : {}),
      state: entries.length ? 'confirmed' : 'rejected',
      entries,
      ...(options?.placement ? options.placement(entries) : {}),
    }
    if (entries.length) this.bump(domain)
    else this.audit(domain, session, 'reject', { turn: p.turnId })
    this.db
      .prepare(
        "UPDATE proposals SET state=?,items='[]',answer=?,receipt=? WHERE domain=? AND session=? AND id=?",
      )
      .run(receipt.state, answer, JSON.stringify(receipt), domain, session, id)
    return receipt
  }
  cards(domain: string, session: string): Proposal[] {
    this.expire(domain)
    return this.db
      .prepare(
        "SELECT * FROM proposals WHERE domain=? AND session=? AND id NOT GLOB 'auto-*' ORDER BY created,id",
      )
      .all(domain, session)
      .map(proposalFrom).filter(visibleProposal)
  }
  /** A conversation needs the suggestion count and confirmed references, without the review payload. */
  conversationCards(domain: string, session: string) {
    this.expire(domain)
    const rows = this.db.prepare(`SELECT p.id,p.turn,p.state,json_array_length(p.items) AS count,p.receipt
      FROM proposals p WHERE p.domain=? AND p.session=? AND p.id NOT GLOB 'auto-*'
        AND p.state IN ('pending','confirmed') AND p.turn NOT IN ('history','restore','settings')
        AND json_extract(p.source,'$.sessionId')=p.session
        AND NOT EXISTS (SELECT 1 FROM file_import_entries i WHERE i.domain=p.domain AND i.proposal=p.id)
      ORDER BY p.created,p.id`).all(domain, session)
    return rows.map(row => ({
      id: String(row.id), turnId: String(row.turn), state: String(row.state), count: Number(row.count),
      entries: row.receipt ? (JSON.parse(String(row.receipt)) as Receipt).entries.map(({ id, rev }) => ({ id, rev })) : [],
    }))
  }
  /** Current revisions a conversation can display in its turn receipts. */
  chatHeads(domain: string, session: string, receipts: readonly Ref[]) {
    const refs = this.db.prepare(`SELECT h.id,h.rev
      FROM evidence e CROSS JOIN heads h USING(domain,id,rev) CROSS JOIN revisions r USING(domain,id,rev)
      WHERE e.domain=? AND json_extract(e.source,'$.sessionId')=? AND r.state='confirmed'
        AND json_extract(r.payload,'$.channel')='automatic'
      UNION SELECT h.id,h.rev
      FROM deliveries d CROSS JOIN heads h USING(domain,id,rev) CROSS JOIN revisions r USING(domain,id,rev)
      WHERE d.domain=? AND d.session=? AND r.state='confirmed' AND r.proactive=1`).all(domain, session, domain, session)
    const wanted = new Map(receipts.map(ref => [ref.id + '@' + ref.rev, ref]))
    for (const row of refs) wanted.set(row.id + '@' + row.rev, { id: String(row.id), rev: Number(row.rev) })
    return this.readMany(domain, [...wanted.values()])
  }
  private observesUI = false
  uiChangeStamp(domains: readonly string[]) {
    if (!this.observesUI) {
      // Only desktop/web readers need this connection-local clock. Temp triggers share
      // the writer's transaction (including rollback) without growing the profile database.
      this.db.exec('CREATE TEMP TABLE IF NOT EXISTS ui_domain_changes(domain TEXT PRIMARY KEY, seq INTEGER NOT NULL) WITHOUT ROWID')
      for (const table of ['heads', 'revisions', 'evidence', 'proposals', 'deliveries', 'consolidation_pairs',
        'memory_domains', 'portable_lineage', 'portable_projects']) {
        for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
          const row = operation === 'DELETE' ? 'OLD' : 'NEW'
          this.db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS ui_${table}_${operation} AFTER ${operation} ON main.${table}
            BEGIN UPDATE ui_domain_changes SET seq=seq+1 WHERE domain=${row}.domain; END`)
        }
      }
      this.observesUI = true
    }
    const clocks = domains.map(domain => {
      const clock = this.db.prepare('SELECT seq FROM ui_domain_changes WHERE domain=?').get(domain)
      if (clock) return clock.seq
      this.db.prepare('INSERT INTO ui_domain_changes VALUES(?,0)').run(domain)
      return 0
    })
    // External processes may use a different release. Rebuild conservatively after any external commit.
    return [this.db.prepare('PRAGMA main.data_version').get()!.data_version, this.enabledGeneration(), ...clocks].join('/')
  }
  revoke(domain: string, id: string, rev: number, session = ''): Ref {
    return this.tx(() => this.revokeCurrent(domain, id, rev, session))
  }
  clear(domain: string, id: string, rev: number, session = ''): Ref {
    return this.tx(() => this.clearCurrent(domain, id, rev, session))
  }
  private clearCurrent(domain: string, id: string, rev: number, session: string) {
    const head = this.db.prepare('SELECT rev FROM heads WHERE domain=? AND id=?').get(domain, id)
    if (!head) throw new StoreError('not_found')
    if (head.rev !== rev) throw new StoreError('conflict')
    if (this.read(domain, id)) this.revokeCurrent(domain, id, rev, session)
    this.maintenance.forgetSignature(domain, id, rev)
    this.maintenance.erase(domain, id, rev)
    this.bump(domain)
    this.audit(domain, session, 'clear', { id, rev })
    return { id, rev }
  }
  private revokeCurrent(domain: string, id: string, rev: number, session: string): Ref {
    const current = this.read(domain, id)
    if (!current) {
      // An expired episode has a body-free head; the user's explicit forget still clears its recurrence count.
      const expired = this.db
        .prepare(
          `SELECT 1 FROM heads h JOIN audit a ON a.domain=h.domain AND a.memory=h.id AND a.rev=h.rev
          WHERE h.domain=? AND h.id=? AND h.rev=? AND a.event='episode_expired'`,
        )
        .get(domain, id, rev)
      if (!expired) throw new StoreError('not_found')
      this.maintenance.forgetSignature(domain, id, rev)
      this.audit(domain, session, 'revoke', { id, rev })
      return { id, rev }
    }
    if (current.rev !== rev) throw new StoreError('conflict')
    this.maintenance.rememberPortableGuard(domain, id, 'removed')
    if (current.kind === 'episode') this.maintenance.forgetSignature(domain, id, rev)
    this.maintenance.retire(domain, id, rev)
    this.db
      .prepare("UPDATE revisions SET state='revoked',retired=? WHERE domain=? AND id=? AND rev=?")
      .run(Date.now(), domain, id, rev)
    // Retain a private pointer to the terminal version for same-session withdrawals.
    // All content reads join to the revision state.
    const pending = this.db
      .prepare("SELECT id,items FROM proposals WHERE domain=? AND state='pending'")
      .all(domain)
    const print = hash(fields(current))
    for (const row of pending) {
      const linked = (parse(row.items) as DraftItem[]).some((item) => {
        const target = item.replace as Partial<Ref> | undefined
        return (
          target?.id === id ||
          hash(fields(item)) === print ||
          (item.slot != null &&
            item.slot === current.slot &&
            hash([...item.paths].sort()) === hash([...current.paths].sort()) &&
            item.when === current.when)
        )
      })
      if (linked)
        this.db
          .prepare("UPDATE proposals SET state='cancelled', items='[]' WHERE domain=? AND id=?")
          .run(domain, String(row.id))
    }
    this.bump(domain)
    this.audit(domain, session, 'revoke', { id, rev })
    if (this.historyDays === 0) this.expire(domain)
    return { id, rev }
  }
  clearQuote(domain: string, id: string, rev: number, session: string) {
    return this.tx(() => this.clearCurrentQuote(domain, id, rev, session))
  }
  private clearCurrentQuote(domain: string, id: string, rev: number, session: string) {
    const head = this.db.prepare('SELECT rev FROM heads WHERE domain=? AND id=?').get(domain, id)
    if (!head) throw new StoreError('not_found')
    if (head.rev !== rev) throw new StoreError('conflict')
    this.maintenance.suppressQuotes(domain, id)
    const references = this.db
      .prepare(
        `SELECT e.quote,e.source,r.payload FROM evidence e JOIN revisions r
      USING(domain,id,rev) WHERE e.domain=? AND e.id=?`,
      )
      .all(domain, id)
    const spans = new Set(
      references
        .map((row) => quoteKey(parse(row.source), parse(row.payload).evidence, String(row.quote)))
        .filter(Boolean),
    )
    this.db
      .prepare("UPDATE evidence SET quote='',type='receipt',source='{}' WHERE domain=? AND id=?")
      .run(domain, id)
    this.db
      .prepare("UPDATE revisions SET payload=json_remove(payload,'$.evidence') WHERE domain=? AND id=?")
      .run(domain, id)
    this.bump(domain)
    const epoch = this.epoch(domain)
    const pending = this.db
      .prepare("SELECT * FROM proposals WHERE domain=? AND state='pending'")
      .all(domain)
    for (const raw of pending) {
      const p = proposalFrom(raw)
      const items = p.items.filter((item) => {
        if ((item.replace as Ref | undefined)?.id === id) return false
        const source = { ...p.source, ...(item.source as Partial<Source> | undefined) }
        return !spans.has(quoteKey(source, item.evidence, item.user_quote))
      })
      if (items.length === p.items.length) continue
      const revision = p.revision + 1
      const digest = hash([domain, p.sessionId, p.id, revision, epoch, p.source, items])
      this.db
        .prepare('UPDATE proposals SET items=?,state=?,epoch=?,rev=?,digest=? WHERE domain=? AND id=?')
        .run(
          JSON.stringify(items),
          items.length ? 'pending' : 'cancelled',
          epoch,
          revision,
          digest,
          domain,
          p.id,
        )
    }
    this.audit(domain, session, 'clear_quote', { id, rev })
  }
  pin(domain: string, id: string, rev: number, pinned: boolean, session = '') {
    return this.tx(() => {
      const current = this.read(domain, id)
      if (!current) throw new StoreError('not_found')
      if (current.rev !== rev) throw new StoreError('conflict')
      if (current.pinned === pinned) return
      this.db
        .prepare('UPDATE heads SET pinned=? WHERE domain=? AND id=? AND rev=?')
        .run(+pinned, domain, id, rev)
      this.bump(domain)
      this.audit(domain, session, pinned ? 'pin' : 'unpin', { id, rev })
    })
  }

  recordDelivery<T extends Ref & { viaLookup?: boolean; hintOnly?: boolean }>(domain: string, session: string, refs: T[], meta: AuditMeta = {}) {
    return this.tx(() => {
      const now = Date.now()
      const accepted = []
      for (const ref of refs) {
        const { id, rev, viaLookup, hintOnly } = ref
        // An already admitted request may contain a revision which has since been replaced.
        // Keep that exposure so the session can receive the correct withdrawal.
        const known = this.db
          .prepare('SELECT 1 FROM revisions WHERE domain=? AND id=? AND rev=?')
          .get(domain, id, rev)
        if (!known) continue
        accepted.push(ref)
        if (this.historyDays > 0 && meta.store && meta.turn && Number.isSafeInteger(meta.step) && Number.isSafeInteger(meta.retry))
          this.audit(domain, session, hintOnly ? 'request_hint' : 'request_body', { ...meta, id, rev })
        if (hintOnly) continue
        const first = this.db
          .prepare('INSERT OR IGNORE INTO deliveries(domain,session,id,rev,last_delivered,expanded) VALUES(?,?,?,?,?,?)')
          .run(domain, session, id, rev, now, viaLookup ? 1 : 0)
        // Retries of an already-recorded delivery (e.g. a retried model request re-exposing the
        // same index) need no second audit row; `deliveries` already dedupes the exposure itself.
        if (first.changes) this.audit(domain, session, 'delivery', { ...meta, id, rev })
        else this.db.prepare(`UPDATE deliveries SET last_delivered=max(last_delivered,?), expanded=max(expanded,?)
          WHERE domain=? AND session=? AND id=? AND rev=?`).run(now, viaLookup ? 1 : 0, domain, session, id, rev)
      }
      return accepted
    })
  }
  answerSourceProof(domain: string, session: string, store: string, turn: number, step: number, seq: number,
    ref: Ref, call: string, outcome?: string): 'requested' | 'legacy' | undefined {
    if (!this.historyDays) return
    const cutoff = Date.now() - this.historyDays * 86_400_000
    const rows = this.db.prepare(`SELECT event,json_extract(meta,'$.outcome') outcome FROM audit
      WHERE domain=? AND session=? AND memory=? AND rev=? AND time>? AND json_extract(meta,'$.call')=?
      AND (event='expand' OR (event='answer_source' AND json_extract(meta,'$.store')=? AND
        json_extract(meta,'$.turn')=? AND json_extract(meta,'$.step')=? AND json_extract(meta,'$.seq')=?))`)
      .all(domain, session, ref.id, ref.rev, cutoff, call, store, String(turn), step, seq)
    if (rows.some(r => r.event === 'answer_source' && (r.outcome ?? undefined) === outcome) &&
        rows.some(r => r.event === 'expand' && r.outcome === 'user_requested_provenance')) return 'requested'
    if (outcome === undefined && rows.length === 1 && rows[0].event === 'expand' && rows[0].outcome == null) return 'legacy'
  }

  turnReceipts(domains: string[], session: string, storeId: string, turn: string, throughStep: number,
    topic?: (domain: string, ref: Ref) => string | undefined): RequestReceipt[] {
    if (!domains.length || !Number.isSafeInteger(throughStep) || throughStep < 0 || this.historyDays === 0) return []
    const cutoff = Date.now() - this.historyDays * 86_400_000
    const rows = this.db.prepare(`SELECT domain,memory AS id,rev,json_extract(meta,'$.step') AS step,
      json_extract(meta,'$.retry') AS retry, max(event='request_hint') AS hint, max(event='request_body') AS body,
      max(event='cite') AS cited, max(event='bash_result' AND json_type(meta,'$.outcome')='integer') AS executed
      FROM audit WHERE domain IN (${domains.map(() => '?').join(',')}) AND session=?
        AND json_extract(meta,'$.store')=? AND json_extract(meta,'$.turn')=? AND json_extract(meta,'$.step')<=?
        AND ${requestEvents} AND time>? AND json_type(meta,'$.retry')='integer'
      GROUP BY step,retry,domain,memory,rev HAVING hint OR body ORDER BY step,retry,domain,memory,rev`)
      .all(...domains, session, storeId, turn, throughStep, cutoff)
    const requests: RequestReceipt[] = []
    const topics = new Map<string, string | undefined>()
    for (const row of rows) {
      const step = Number(row.step), retry = Number(row.retry)
      let request = requests.at(-1)
      if (!request || request.step !== step || request.retry !== retry) {
        request = { step, retry, entries: [] }
        requests.push(request)
      }
      const ref = { id: String(row.id), rev: Number(row.rev) }
      const key = [row.domain, ref.id, ref.rev].join('\u0000')
      if (row.body && topic && !topics.has(key)) topics.set(key, topic(String(row.domain), ref))
      const label = row.body && topics.get(key)
      request.entries.push({ ...ref, hint: Boolean(row.hint) && !row.body, body: Boolean(row.body),
        cited: Boolean(row.cited), executed: Boolean(row.executed), ...(label && { topic: label }) })
    }
    return requests
  }
  usageSignals(domain: string, refs?: readonly Ref[]) {
    if (refs && !refs.length) return []
    const heads = refs ? `json_each(?) wanted CROSS JOIN heads h ON h.domain=? AND
      h.id=json_extract(wanted.value,'$.id') AND h.rev=json_extract(wanted.value,'$.rev')` : 'heads h'
    const rows = this.db.prepare(`SELECT h.id,h.rev,count(d.session) AS delivered,
      coalesce(sum(d.expanded),0) AS opened,max(d.last_delivered) AS last
      FROM ${heads} CROSS JOIN revisions r ON r.domain=h.domain AND r.id=h.id AND r.rev=h.rev
      LEFT JOIN deliveries d ON d.domain=h.domain AND d.id=h.id AND d.rev=h.rev
      WHERE h.domain=? AND r.state='confirmed' GROUP BY h.id,h.rev`).all(...(refs ? [JSON.stringify(refs), domain] : []), domain)
    return rows.map(row => ({
      id: String(row.id), rev: Number(row.rev), delivered: Number(row.delivered), opened: Number(row.opened),
      lastDelivery: row.last === null ? null : Number(row.last),
    }))
  }
  delivered(domain: string, session: string): Ref[] {
    return this.db
      .prepare('SELECT id,rev FROM deliveries WHERE domain=? AND session=? ORDER BY id,rev')
      .all(domain, session)
      .map((r) => ({ id: String(r.id), rev: Number(r.rev) }))
  }
  withdrawn(domain: string, session: string): string[] {
    return this.db
      .prepare(
        `SELECT DISTINCT h.id FROM deliveries d JOIN heads h USING(domain,id)
      JOIN revisions r ON r.domain=h.domain AND r.id=h.id AND r.rev=h.rev
      WHERE d.domain=? AND d.session=? AND r.state='revoked' ORDER BY h.id`,
      )
      .all(domain, session)
      .map((r) => String(r.id))
  }
  recordExport(domain: string, session: string, ref: Ref, preview: string, target: string) {
    if (!/^[a-f0-9-]{36}$/u.test(preview) || (target !== 'AGENTS.md' && !/^skill\/[a-z][a-z0-9-]{0,62}$/u.test(target)))
      throw new StoreError('invalid_export')
    this.tx(() => {
      const seen = this.db.prepare(
        "SELECT 1 FROM audit WHERE domain=? AND memory=? AND rev=? AND event='export' AND json_extract(meta,'$.call')=? LIMIT 1",
      ).get(domain, ref.id, ref.rev, preview)
      if (!seen) this.audit(domain, session, 'export', { id: ref.id, rev: ref.rev, call: preview, outcome: target })
    })
  }
  audit(domain: string, session: string, event: string, meta: AuditMeta = {}) {
    // Exclude prompt text, raw commands, tool arguments and tool outputs.
    const data = Object.fromEntries(
      ['agent', 'turn', 'step', 'call', 'seq', 'store', 'outcome', 'retry'].flatMap((key) => {
        const value = meta[key as keyof AuditMeta]
        return typeof value === 'number' || typeof value === 'string' ? [[key, value]] : []
      }),
    )
    this.db
      .prepare(
        `INSERT INTO audit(domain,session,event,memory,rev,meta,time)
      SELECT ?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM memory_domains WHERE domain=?)`,
      )
      .run(
        domain,
        session,
        event,
        meta.id ?? null,
        meta.rev ?? null,
        JSON.stringify(data),
        Date.now(),
        domain,
      )
  }
  history(domain: string, id?: string) {
    const query = "SELECT seq,event,session,memory,rev,meta,time FROM audit WHERE domain=? AND event NOT IN ('request_hint','request_body')"
    const rows =
      id === undefined
        ? this.db.prepare(query + ' ORDER BY seq DESC LIMIT 256').all(domain)
        : this.db.prepare(query + ' AND memory=? ORDER BY seq DESC LIMIT 256').all(domain, id)
    return rows.map((r) => ({
      ...parse(r.meta),
      id: r.memory,
      rev: r.rev,
      event: r.event,
      session: r.session,
      time: r.time,
      auditSeq: r.seq,
    }))
  }
}
