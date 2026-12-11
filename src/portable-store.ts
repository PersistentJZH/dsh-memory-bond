import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { cleanRelative } from './domain.ts'
import { episodeBodyDays } from './maintenance-episodes.ts'
import type { MaintenanceState } from './maintenance-store.ts'
import { isMemorySlot } from './personal.ts'
import { validGeneralApplicability } from './retention.ts'
import { StoreError, validStatement, type DraftItem, type Rule } from './store.ts'

export interface PortableRecord {
  id: string
  familyId: string
  rev: number
  confirmedAt: number
  pinned: boolean
  item: DraftItem
  ancestors: string[]
}
export interface PortableProject {
  projectId: string
  records: PortableRecord[]
  removed: string[]
  erased: string[]
  clearedQuotes: string[]
}
export interface PortableExportPlan {
  domain: string
  includeQuotes: boolean
  root?: string
  data: PortableProject
  stamp: string
}
export interface PortableCounts {
  conflictDetails: { id: string; local: string; incoming: string; resolvable: boolean }[]
  added: number
  updated: number
  existing: number
  conflicts: number
  skipped: number
  removed: number
  clearedQuotes: number
}
interface Operations {
  tx<T>(work: () => T): T
  list(domain: string): Rule[]
  revoke(domain: string, id: string, rev: number, session: string): unknown
  clear(domain: string, id: string, rev: number, session: string): unknown
  clearQuote(domain: string, id: string, rev: number, session: string): unknown
  stamp(...domains: string[]): string
  bump(domain: string): void
  fingerprint(item: DraftItem): string
}
export const portableSchema = `
  CREATE TABLE IF NOT EXISTS portable_projects(domain TEXT PRIMARY KEY,project TEXT NOT NULL UNIQUE,root TEXT);
  CREATE TABLE IF NOT EXISTS portable_lineage(domain TEXT NOT NULL,id TEXT NOT NULL,body TEXT NOT NULL,ancestors TEXT NOT NULL,
    PRIMARY KEY(domain,id));`

const personal = 'profile:personal'
const uuidPattern = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}'
const memoryId = new RegExp('^mem-' + uuidPattern + '$')
const familyId = new RegExp('^fam-' + uuidPattern + '$')
const projectId = new RegExp('^' + uuidPattern + '$')
const sha256 = /^[a-f0-9]{64}$/u
const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(x => typeof x === 'string')
const only = (obj: Record<string, unknown>, keys: readonly string[]) => Object.keys(obj).every(k => keys.includes(k))
const relative = (v: unknown) => {
  if (typeof v !== 'string') return false
  try { return cleanRelative(v) === v } catch { return false }
}
const itemKeys = ['action', 'statement', 'when', 'exceptions', 'paths', 'conflicts_with_repo_guidance', 'user_quote', 'usage', 'usageOverride', 'generalAcrossTasks',
  'kind', 'sensitive', 'slot', 'subject', 'semanticTopic', 'keywords', 'hard', 'guidance', 'localException', 'knowledge',
  'actionInferred', 'provenance'] as const

function portableItem(rule: Rule, includeQuotes: boolean): DraftItem {
  const item = Object.fromEntries(itemKeys.filter(k => rule[k] !== undefined).map(k => [k, rule[k]])) as DraftItem
  item.user_quote = includeQuotes ? rule.user_quote : ''
  if (object(item.guidance)) {
    const guidance = item.guidance
    const files = Array.isArray(guidance.files) ? guidance.files : []
    // External instruction files have machine-local authority. Preserve the need for review
    // without exposing an absolute path or allowing the importer to open that file.
    item.guidance = files.some(f => !object(f) || f.external || !relative(f.path))
      ? { files: [], origin: '.', status: 'review_required' }
      : { files: files.map(f => ({ path: f.path, hash: f.hash })), origin: guidance.origin, status: guidance.status }
  }
  if (object(item.knowledge)) {
    const { proof, ...knowledge } = item.knowledge
    if (proof || knowledge.verification === 'observed_success') knowledge.verification = 'user_reported'
    item.knowledge = knowledge
  }
  return item
}

function validConditions(item: Record<string, unknown>): boolean {
  if (item.hard !== undefined) {
    const h = item.hard
    if (!object(h) || !only(h, ['files', 'targets', 'branch']) || (h.branch !== undefined && typeof h.branch !== 'string') ||
      (h.files !== undefined && (!strings(h.files) || !h.files.every(relative))) ||
      (h.targets !== undefined && (!Array.isArray(h.targets) || !h.targets.every(t => object(t) && relative(t.path) &&
        typeof t.name === 'string' && ['just', 'make'].includes(String(t.dialect)))))) return false
  }
  if (item.guidance !== undefined) {
    const g = item.guidance
    if (!object(g) || !only(g, ['origin', 'files', 'status']) || !relative(g.origin) || !Array.isArray(g.files) ||
      !['clear', 'duplicate', 'mandatory', 'ambiguous', 'permitted', 'unavailable', 'review_required'].includes(String(g.status)) ||
      !g.files.every(f => object(f) && only(f, ['path', 'hash']) && relative(f.path) && sha256.test(String(f.hash)))) return false
  }
  if (item.localException !== undefined) {
    const x = item.localException
    if (!object(x) || !only(x, ['commands', 'machine', 'environment', 'scope']) ||
      ![x.machine, x.environment, x.scope].every(v => typeof v === 'string') || (x.commands !== undefined &&
        (!object(x.commands) || !strings(x.commands.present) || !strings(x.commands.absent)))) return false
  }
  if (item.knowledge !== undefined) {
    const k = item.knowledge
    if (!object(k) || !only(k, ['verification', 'anchors', 'source', 'steps', 'match', 'failure', 'trigger']) ||
      !['anchored', 'unverified', 'pointer', 'user_reported', 'user_confirmed'].includes(String(k.verification)) ||
      !Array.isArray(k.anchors) || !k.anchors.every(a => object(a) && relative(a.path) && sha256.test(String(a.digest)) &&
        (a.symbol === undefined || typeof a.symbol === 'string')) ||
      (k.source !== undefined && typeof k.source !== 'string')) return false
    for (const key of ['steps', 'match', 'failure', 'trigger']) {
      const fields = k[key]
      if (fields !== undefined && (!object(fields) || !Object.values(fields).every(v => typeof v === 'string'))) return false
    }
  }
  return true
}

function validRecord(raw: unknown): raw is PortableRecord {
  if (!object(raw) || !only(raw, ['id', 'familyId', 'rev', 'confirmedAt', 'pinned', 'ancestors', 'item']) ||
    typeof raw.id !== 'string' || !memoryId.test(raw.id) || typeof raw.familyId !== 'string' || !familyId.test(raw.familyId) || !Number.isSafeInteger(raw.rev) ||
    Number(raw.rev) < 1 || Number(raw.rev) >= Number.MAX_SAFE_INTEGER || !Number.isSafeInteger(raw.confirmedAt) ||
    Number(raw.confirmedAt) < 0 || typeof raw.pinned !== 'boolean' || !strings(raw.ancestors) ||
    !raw.ancestors.every(x => sha256.test(x))) return false
  const item = raw.item
  return object(item) && only(item, itemKeys) && Buffer.byteLength(JSON.stringify(item)) <= 48_000 &&
    typeof item.action === 'string' && !!item.action.trim() && typeof item.when === 'string' &&
    validStatement(item.statement) &&
    typeof item.exceptions === 'string' && typeof item.user_quote === 'string' && strings(item.paths) &&
    item.paths.every(relative) && typeof item.conflicts_with_repo_guidance === 'boolean' &&
    (item.usage === undefined || item.usage === 'on_demand' || item.usage === 'proactive' && !item.sensitive) &&
    validGeneralApplicability(item) &&
    ['usageOverride', 'sensitive', 'actionInferred'].every(k => item[k] === undefined || typeof item[k] === 'boolean') &&
    ['slot', 'subject', 'semanticTopic', 'provenance'].every(k => item[k] === undefined || typeof item[k] === 'string') &&
    (item.kind === undefined || ['fact', 'preference', 'rule', 'episode', 'reference', 'runbook', 'guard'].includes(String(item.kind))) &&
    (item.keywords === undefined || strings(item.keywords)) && validConditions(item)
}

export function validatePortableProject(value: unknown): asserts value is PortableProject {
  if (!object(value) || !only(value, ['projectId', 'records', 'removed', 'erased', 'clearedQuotes']) ||
    (typeof value.projectId !== 'string' || (value.projectId !== personal && !projectId.test(value.projectId))) ||
    !Array.isArray(value.records) || !value.records.every(validRecord) ||
    new Set(value.records.map(r => r.id)).size !== value.records.length ||
    ![value.removed, value.erased, value.clearedQuotes].every(v => strings(v) && v.every(id => memoryId.test(id)) && new Set(v).size === v.length))
    throw new StoreError('invalid_portable_project')
}

function digest(value: unknown): string {
  const ordered = (_key: string, v: unknown) => object(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v
  return createHash('sha256').update(JSON.stringify(value, ordered)).digest('hex')
}
const bodyHash = (r: PortableRecord) => digest([r.id, r.familyId, r.pinned, { ...r.item, user_quote: '' }])
const version = (body: string, ancestors: string[]) => digest([body, ancestors.at(-1) ?? null])
type Comparable = Pick<PortableRecord, 'item' | 'pinned'>
function conflictDetail(local: Comparable, incoming: PortableRecord, resolvable: boolean) {
  const text = (v: unknown) => v === undefined ? '—' : JSON.stringify(v)
  const excerpt = (s: string, at = 0) => {
    const start = Math.max(0, at - 34), end = start + 130
    return (start ? '…' : '') + s.slice(start, end) + (end < s.length ? '…' : '')
  }
  let left = excerpt(local.item.action), right = excerpt(incoming.item.action)
  const fields = ['action', 'statement', 'when', 'exceptions', 'paths', 'usage', 'pinned', 'sensitive', 'kind', 'slot',
    'subject', 'semanticTopic', 'keywords', 'hard', 'guidance', 'localException', 'knowledge', 'usageOverride', 'generalAcrossTasks',
    'actionInferred', 'provenance', 'conflicts_with_repo_guidance']
  let differences = 0
  for (const key of fields) {
    const a = text(key === 'pinned' ? local.pinned : local.item[key])
    const b = text(key === 'pinned' ? incoming.pinned : incoming.item[key])
    if (a === b) continue
    let at = 0
    while (at < a.length && at < b.length && a[at] === b[at]) at++
    if (key === 'action' && left !== right) break
    left += '\n' + key + ' = ' + excerpt(a, at)
    right += '\n' + key + ' = ' + excerpt(b, at)
    if (++differences === 4) break
  }
  return { id: incoming.id, local: left, incoming: right, resolvable }
}
export type PortableResolutions = Record<string, 'local' | 'incoming'>
const blankCounts = (): PortableCounts => ({ conflictDetails: [], added: 0, updated: 0, existing: 0, conflicts: 0, skipped: 0, removed: 0, clearedQuotes: 0 })

export class PortableStore {
  private db: DatabaseSync
  private maintenance: MaintenanceState
  private ops: Operations
  constructor(db: DatabaseSync, maintenance: MaintenanceState, ops: Operations) {
    this.db = db
    this.maintenance = maintenance
    this.ops = ops
  }

  projectId(domain: string): string | undefined {
    if (domain === personal) return personal
    return this.db.prepare('SELECT project FROM portable_projects WHERE domain=?').get(domain)?.project as string | undefined
  }
  boundDomain(project: string): string | undefined {
    if (project === personal) return personal
    return this.db.prepare('SELECT domain FROM portable_projects WHERE project=?').get(project)?.domain as string | undefined
  }
  boundRoot(project: string): string | undefined {
    return this.db.prepare('SELECT root FROM portable_projects WHERE project=?').get(project)?.root as string || undefined
  }
  private binding(domain: string, project: string, previousDomain?: string) {
    const bound = this.boundDomain(project)
    const local = this.projectId(domain)
    if ((domain === personal) !== (project === personal) || (local && local !== project) ||
      (bound && bound !== domain && bound !== previousDomain) || (previousDomain && bound !== previousDomain))
      throw new StoreError('portable_binding_conflict')
  }
  private bind(domain: string, project: string, root?: string, previousDomain?: string) {
    if (previousDomain && previousDomain !== domain)
      this.db.prepare('DELETE FROM portable_projects WHERE domain=? AND project=?').run(previousDomain, project)
    this.db.prepare(`INSERT INTO portable_projects(domain,project,root) VALUES(?,?,?) ON CONFLICT(domain)
      DO UPDATE SET root=excluded.root WHERE excluded.root IS NOT NULL AND portable_projects.root IS NOT excluded.root`).run(domain, project, root ?? null)
  }

  private localRecord(domain: string, rule: Rule, quotes: boolean): PortableRecord {
    const r = {
      id: rule.id, familyId: rule.familyId, rev: rule.rev, pinned: rule.pinned, confirmedAt: rule.confirmedAt,
      item: portableItem(rule, quotes), ancestors: [] as string[]
    }
    const previous = this.db.prepare('SELECT body,ancestors FROM portable_lineage WHERE domain=? AND id=?').get(domain, r.id)
    if (previous) {
      r.ancestors = JSON.parse(String(previous.ancestors))
      if (previous.body !== bodyHash(r)) r.ancestors.push(version(String(previous.body), r.ancestors))
    }
    return r
  }
  private track(domain: string, r: PortableRecord) {
    this.db.prepare(`INSERT INTO portable_lineage VALUES(?,?,?,?) ON CONFLICT(domain,id)
      DO UPDATE SET body=excluded.body, ancestors=excluded.ancestors
      WHERE body<>excluded.body OR ancestors<>excluded.ancestors`).run(domain, r.id, bodyHash(r), JSON.stringify(r.ancestors))
  }
  private snapshot(domain: string, projectId: string, includeQuotes: boolean) {
    const rules = this.ops.list(domain)
    const guards = this.maintenance.portableGuards(domain)
    const records = rules.filter(r => !guards.erased.has(r.id) && !guards.removed.has(r.id)).map(rule =>
      this.localRecord(domain, rule, includeQuotes && !guards.clearedQuotes.has(rule.id)))
    const data = {
      projectId, records, removed: [...guards.removed].sort(), erased: [...guards.erased].sort(),
      clearedQuotes: [...guards.clearedQuotes].sort()
    }
    validatePortableProject(data)
    return data
  }
  prepareExport(domain: string, includeQuotes = false, root?: string): PortableExportPlan {
    return this.ops.tx(() => {
      const project = this.projectId(domain) ?? randomUUID()
      const data = this.snapshot(domain, project, includeQuotes)
      return { domain, root, includeQuotes, data, stamp: this.ops.stamp(domain) }
    })
  }
  commitExports(plans: readonly PortableExportPlan[]) {
    this.ops.tx(() => {
      for (const plan of plans) {
        const { domain, data, stamp, includeQuotes } = plan
        this.binding(domain, data.projectId)
        if (this.ops.stamp(domain) !== stamp || digest(this.snapshot(domain, data.projectId, includeQuotes)) !== digest(data))
          throw new StoreError('stale_preview')
      }
      for (const { domain, root, data } of plans) {
        this.bind(domain, data.projectId, root)
        for (const row of data.records) this.track(domain, row)
      }
    })
  }
  exportProject(domain: string, includeQuotes = false, root?: string): PortableProject {
    const plan = this.prepareExport(domain, includeQuotes, root)
    this.commitExports([plan])
    return plan.data
  }
  preview(domain: string, project: PortableProject, previousDomain?: string, resolutions: PortableResolutions = {}) {
    return this.ops.tx(() => this.merge(domain, project, previousDomain, resolutions))
  }
  apply(domain: string, project: PortableProject, session: string, previousDomain?: string, root?: string, expectedStamp?: string, resolutions: PortableResolutions = {}) {
    if (!session) throw new StoreError('invalid_source')
    return this.ops.tx(() => {
      if (expectedStamp !== undefined && expectedStamp !== this.ops.stamp(domain, ...(previousDomain ? [previousDomain] : []))) throw new StoreError('stale_preview')
      const counts = this.merge(domain, project, previousDomain, resolutions, session)
      this.bind(domain, project.projectId, root, previousDomain)
      return counts
    })
  }
  private merge(domain: string, project: PortableProject, previousDomain: string | undefined, resolutions: PortableResolutions, session?: string) {
    validatePortableProject(project)
    this.binding(domain, project.projectId, previousDomain)
    const counts = blankCounts()
    const current = new Map(this.ops.list(domain).map(r => [r.id, r]))
    const guards = this.maintenance.portableGuards(domain)
    const prior = previousDomain && previousDomain !== domain ? this.maintenance.portableGuards(previousDomain) : undefined
    const movedHeads = previousDomain && previousDomain !== domain
      ? new Map(this.ops.list(previousDomain).map(r => [r.id, r])) : undefined
    const erased = new Set([...project.erased, ...prior?.erased ?? []])
    const removed = new Set([...project.removed, ...erased, ...prior?.removed ?? []])
    const quotes = new Set([...project.clearedQuotes, ...prior?.clearedQuotes ?? []])
    if (session) this.db.prepare('INSERT OR IGNORE INTO memory_domains(domain) VALUES(?)').run(domain)

    for (const id of removed) {
      const local = current.get(id)
      const body = erased.has(id)
      if (!local && (body ? guards.erased.has(id) : guards.removed.has(id))) continue
      counts.removed++
      if (session) {
        const head = this.db.prepare('SELECT rev FROM heads WHERE domain=? AND id=?').get(domain, id)
        if (body && head) this.ops.clear(domain, id, Number(head.rev), session)
        else if (local) this.ops.revoke(domain, id, local.rev, session)
        this.maintenance.rememberPortableGuard(domain, id, body ? 'body' : 'removed')
      }
      current.delete(id)
    }
    for (const id of quotes) {
      if (guards.clearedQuotes.has(id) || erased.has(id)) continue
      counts.clearedQuotes++
      if (session) {
        const head = this.db.prepare('SELECT rev FROM heads WHERE domain=? AND id=?').get(domain, id)
        if (head) this.ops.clearQuote(domain, id, Number(head.rev), session)
        this.maintenance.rememberPortableGuard(domain, id, 'quote')
      }
    }
    const fingerprints = new Map([...current.values()].map(r => [this.ops.fingerprint(r), r.id]))
    const slots = new Map([...current.values()].filter(r => isMemorySlot(r.slot)).map(r => [r.slot, r.id]))
    const display = new Map<string, Comparable>([...current].map(([id, r]) => [id, { item: portableItem(r, false), pinned: r.pinned }]))
    const decided = new Set<string>()
    for (let incoming of project.records) {
      const id = incoming.id
      if (removed.has(id) || guards.erased.has(id) || guards.removed.has(id) ||
        (incoming.item.kind === 'episode' && incoming.confirmedAt <= Date.now() - episodeBodyDays * 86400000)) {
        counts.skipped++
        continue
      }
      const moved = movedHeads?.get(id)
      if (moved && previousDomain) {
        // A move changes the local domain but does not supersede edits made in the
        // old directory since the exported snapshot. Never invent a common ancestor.
        const latest = this.localRecord(previousDomain, moved, false)
        const oldBody = bodyHash(incoming), latestBody = bodyHash(latest)
        if (oldBody !== latestBody) {
          if (latest.ancestors.includes(version(oldBody, incoming.ancestors))) incoming = latest
          else if (!incoming.ancestors.includes(version(latestBody, latest.ancestors)))
            throw new StoreError('portable_relocation_conflict')
        }
      }
      const local = current.get(id)
      if (!local && this.maintenance.fenced(domain, id, incoming.rev)) {
        counts.skipped++
        continue
      }
      const print = this.ops.fingerprint(incoming.item)
      const twin = fingerprints.get(print)
      const owner = slots.get(incoming.item.slot)
      const collision = [twin, owner].find(other => other && other !== id)
      if (collision) {
        counts.conflicts++
        counts.conflictDetails.push(conflictDetail(display.get(collision)!, incoming, false))
        continue
      }
      if (local) {
        const ours = this.localRecord(domain, local, false)
        const ourBody = bodyHash(ours), theirBody = bodyHash(incoming)
        const ourVersion = version(ourBody, ours.ancestors), theirVersion = version(theirBody, incoming.ancestors)
        if (ourBody === theirBody) {
          const quote = incoming.item.user_quote
          const hydrate = quote && !local.user_quote && !guards.clearedQuotes.has(id) && !quotes.has(id)
          if (hydrate) {
            counts.updated++
            if (session) {
              this.db.prepare("UPDATE evidence SET quote=?,type='confirmed_wording' WHERE domain=? AND id=? AND rev=?")
                .run(quote, domain, id, local.rev)
              this.ops.bump(domain)
            }
          } else counts.existing++
          if (session && incoming.ancestors.includes(ourVersion)) this.track(domain, incoming)
          continue
        }
        if (ours.ancestors.includes(theirVersion)) { counts.existing++; continue }
        if (!incoming.ancestors.includes(ourVersion)) {
          counts.conflictDetails.push(conflictDetail(ours, incoming, true))
          const decision = resolutions[id]
          if (!decision) { counts.conflicts++; continue }
          if (decision !== 'local' && decision !== 'incoming') throw new StoreError('invalid_portable_resolution')
          decided.add(id)
          const ancestors = [...new Set([...ours.ancestors, ourVersion, ...incoming.ancestors, theirVersion])]
          if (decision === 'local') {
            if (session) this.track(domain, { ...ours, ancestors })
            counts.existing++
            continue
          }
          incoming = { ...incoming, ancestors }
        }
      }
      if (local) {
        counts.updated++
        fingerprints.delete(this.ops.fingerprint(local))
        slots.delete(local.slot)
      } else counts.added++
      display.set(id, incoming)
      fingerprints.set(print, id)
      if (isMemorySlot(incoming.item.slot)) slots.set(incoming.item.slot, id)
      if (session) {
        const quote = guards.clearedQuotes.has(id) || quotes.has(id) ? '' : incoming.item.user_quote
        const rule: Rule = {
          ...incoming.item, id, rev: Math.max(incoming.rev, (local?.rev ?? 0) + 1),
          familyId: incoming.familyId, confirmedAt: incoming.confirmedAt, pinned: incoming.pinned, user_quote: quote,
          source: { storeId: 'portable', sessionId: session, turnId: 'import', seq: 0, origin: 'manual' }, quoteType: quote ? 'confirmed_wording' : 'receipt'
        }
        this.maintenance.installSnapshotRule(domain, session, rule, local)
        this.track(domain, incoming)
      }
    }
    if (Object.keys(resolutions).some(id => !decided.has(id))) throw new StoreError('invalid_portable_resolution')
    if (session && (counts.added || counts.updated || counts.removed || counts.clearedQuotes)) this.ops.bump(domain)
    return counts
  }
}
