import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { backupAccess, personalBackup as personal, resolveSavedBackupTarget } from './backup-schedule.ts'
import { resolveDomain } from './domain.ts'
import type { Host } from './host.ts'
import { isKnowledge, knowledgeValid, type AnchorCache } from './knowledge.ts'
import type { BackupCadence, BackupTarget as Target } from './maintenance-store.ts'
import { validateRule } from './policy.ts'
import { matchPortableProject, repoRemoteKey } from './portable-match.ts'
import { decryptPortablePackage, encryptPortablePackage, MAX_PACKAGE_BYTES, MAX_PACKAGE_PROJECTS } from './portable-package.ts'
import { validatePortableProject, type PortableProject } from './portable-store.ts'
import type { ProjectMemory } from './service.ts'
import { StoreError } from './store.ts'

export const backupMethods = ['backup-list', 'backup-create', 'backup-restore', 'backup-delete',
  'backup-schedule-list', 'backup-schedule-get', 'backup-schedule-set', 'backup-schedule-preview',
  'portable-export', 'portable-inspect', 'portable-preview', 'portable-apply']
type Api = Pick<ProjectMemory, 'store' | 'domainOf'>
type Resolutions = Record<string, 'local' | 'incoming'>
type Selection = { project: PortableProject; target: Target; previous?: string; stamp: string; resolutions?: Resolutions }
type ImportSession = {
  projects: Map<string, PortableProject>
  destinations: Map<string, Set<string>>
  targets: Map<string, Target>
  preview?: { id: string; rows: Selection[] }
  timeout: ReturnType<typeof setTimeout>
}
const sameTarget = (a: Target, b?: Target) =>
  a.projectKey === b?.projectKey && a.root === b.root && a.sessionId === b.sessionId
function invalid(): never { throw new StoreError('invalid_input') }
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid()
  return value as Record<string, unknown>
}
function targetOf(value: unknown): Target {
  const { sessionId, projectKey, root } = object(value)
  if (typeof sessionId !== 'string' || sessionId.length > 256 || typeof projectKey !== 'string' ||
    typeof root !== 'string' || (projectKey === personal ? (sessionId !== '' || root !== '') : (!sessionId || !root))) invalid()
  return { sessionId, projectKey, root }
}
function uniqueTargets(raw: unknown): Target[] {
  if (!Array.isArray(raw) || raw.length > MAX_PACKAGE_PROJECTS) invalid()
  const targets = raw.map(targetOf)
  if (new Set(targets.map(t => t.projectKey)).size !== targets.length) invalid()
  return targets
}
function cadenceOf(args: Record<string, unknown>): BackupCadence {
  const {frequency, expression} = args
  if (frequency === 'cron') {
    if (typeof expression !== 'string') throw new StoreError('invalid_cron')
    return { frequency, expression }
  }
  if (frequency !== 'off' && frequency !== 'hourly' && frequency !== 'daily' && frequency !== 'weekly') invalid()
  if (expression !== undefined) invalid()
  return { frequency }
}
function backupId(value: unknown) {
  if (typeof value !== 'string' || !/^backup-[a-f0-9-]{36}$/u.test(value)) invalid()
  return value
}
function resolutionMap(value: unknown) {
  if (value === undefined) return
  const choices = object(value)
  if (Object.entries(choices).some(([id, side]) =>
    !/^mem-[a-f0-9-]{36}$/u.test(id) || (side !== 'local' && side !== 'incoming'))) invalid()
  return choices as Resolutions
}
function errorCode(error: unknown) {
  if (error instanceof StoreError) return error.code
  if (error instanceof Error && /^[a-z_]{3,64}$/u.test(error.message)) return error.message
  return 'backup_failed'
}

/** Short-lived import sessions hold decrypted data only in this process. Each write rechecks its target. */
export function backupDispatcher(host: Host, api: Api, notify: (target: Target) => void) {
  const sessions = new Map<string, ImportSession>()
  function forget(token: string) {
    const session = sessions.get(token)
    if (session) clearTimeout(session.timeout)
    sessions.delete(token)
  }
  host.effect?.(() => () => { for (const token of sessions.keys()) forget(token) })
  const store = api.store
  const { globalAccess, authorize, visibleScope } = backupAccess(host, api)
  async function scheduleList(args: Record<string, unknown>, signal: AbortSignal) {
    const requested = uniqueTargets(args.targets)
    if (args.includeSaved !== undefined && typeof args.includeSaved !== 'boolean') invalid()
    const scopes = new Map<string, Target & { readOnly: boolean }>()
    for (const target of requested) {
      const scope = visibleScope(target, signal)
      if (scope) scopes.set(scope.projectKey, scope)
    }
    if (args.includeSaved) {
      const missing = store.maintenance.savedBackupTargets().filter(t => scopes.get(t.projectKey)?.readOnly !== false)
      // Restoring an earlier owner can perform I/O; keep broad profiles bounded.
      for (let i = 0; i < missing.length; i += 4) {
        globalAccess(signal, false)
        const resolved = await Promise.all(missing.slice(i, i + 4).map(target =>
          resolveSavedBackupTarget(host, api, target, signal, false)))
        for (const scope of resolved) if (scope) scopes.set(scope.projectKey, scope)
      }
      // Policies and directories may have changed while another owner was resolving.
      globalAccess(signal, false)
      for (const [key, target] of scopes) {
        const scope = visibleScope(target, signal)
        if (scope) scopes.set(key, scope)
        else scopes.delete(key)
      }
    }
    const schedules = store.maintenance.listBackupSchedules([...scopes.keys()])
      .map(row => ({ ...row, target: scopes.get(row.projectKey)! }))
    const unavailable = requested.filter(t => !scopes.has(t.projectKey)).map(t => t.projectKey)
    return { schedules, unavailable, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }
  }
  function previousDomain(project: PortableProject, t: Target) {
    const portable = store.portable
    if ((t.projectKey === personal) !== (project.projectId === personal)) invalid()
    const previous = portable.boundDomain(project.projectId)
    if (!previous || previous === t.projectKey) return
    if (priorCheckoutStillExists(project.projectId, previous))
      throw new StoreError('portable_binding_conflict')
    return previous
  }
  function priorCheckoutStillExists(projectId: string, domain: string) {
    const path = store.portable.boundRoot(projectId)
    if (!path) return true
    try {
      statSync(path)
    } catch (error) {
      // A permission failure is not evidence that a previously bound checkout moved.
      return (error as NodeJS.ErrnoException).code !== 'ENOENT'
    }
    const live = resolveDomain(dirname(store.directory), path, [path])
    return !live || live.id === domain
  }
  return async (method: string, raw: unknown, signal: AbortSignal) => {
    try {
      const args = object(raw)
      if (args.sessionId !== undefined) invalid()
      const write = !['backup-list', 'backup-schedule-list', 'backup-schedule-get', 'backup-schedule-preview', 'portable-inspect'].includes(method)
      globalAccess(signal, write)
      if (method === 'backup-schedule-list') return await scheduleList(args, signal)
      if (method.startsWith('backup-')) {
        const t = targetOf(args.target)
        authorize(t, signal, write)
        if (method.startsWith('backup-schedule-')) {
          const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
          if (method === 'backup-schedule-get') return { ...store.maintenance.backupSchedule(t.projectKey), timeZone }
          const {frequency, expression} = cadenceOf(args)
          if (method === 'backup-schedule-preview') {
            const { nextAt } = store.maintenance.previewBackupSchedule(t.projectKey, frequency, Date.now(), expression)
            return { nextAt, timeZone }
          }
          if (method !== 'backup-schedule-set') invalid()
          const expected = args.expected === undefined ? undefined : cadenceOf(object(args.expected))
          const schedule = store.maintenance.setBackupSchedule(t, frequency, Date.now(), expression, expected)
          notify(t)
          return { ...schedule, timeZone }
        }
        const { planId } = args
        if (planId !== undefined && (typeof planId !== 'string' || !/^[a-f0-9]{32}$/u.test(planId))) invalid()
        let result: object = {}
        if (method === 'backup-create') result = store.maintenance.backup(t.projectKey)
        if (method === 'backup-delete') result = store.maintenance.deleteBackup(t.projectKey, backupId(args.id))
        if (method === 'backup-restore') result = store.maintenance.restore(t.projectKey, backupId(args.id), t.sessionId || 'backup-settings')
        if (method !== 'backup-list') notify(t)
        return { ...result, snapshots: store.maintenance.listBackups(t.projectKey, planId) }
      }
      if (method === 'portable-export') {
        const targets = uniqueTargets(args.targets)
        if (!targets.length || typeof args.password !== 'string') invalid()
        for (const t of targets) authorize(t, signal, true)
        // Older clients can send includeQuotes. Source wording stays local for all new packages.
        const plans = targets.map(t => store.portable.prepareExport(t.projectKey, false, t.root))
        const projects = plans.map(({ root, data }) => {
          // V1 readers accept extra project metadata but have a strict allowlist for individual items.
          const generalAcrossTasks: string[] = []
          const statements: Record<string, string> = {}
          const records = data.records.map(record => {
            const { generalAcrossTasks: general, statement, ...item } = record.item
            if (general) generalAcrossTasks.push(record.id)
            if (statement) statements[record.id] = statement
            return { ...record, item }
          })
          return { projectId: data.projectId, name: root ? basename(root) : 'Personal',
            remote: root ? repoRemoteKey(root) : undefined, data: { ...data, records },
            ...(generalAcrossTasks.length && { generalAcrossTasks }),
            ...(Object.keys(statements).length && { statements }) }
        })
        const file = await encryptPortablePackage({ version: 1, createdAt: Date.now(), projects }, args.password)
        for (const t of targets) authorize(t, signal, true)
        store.portable.commitExports(plans)
        return { file: file.toString('base64') }
      }
      if (method === 'portable-inspect') {
        const targets = uniqueTargets(args.targets)
        if (typeof args.file !== 'string' || typeof args.password !== 'string') invalid()
        if (args.file.length > 4 * Math.ceil(MAX_PACKAGE_BYTES / 3)) throw new StoreError('backup_too_large')
        const bytes = Buffer.from(args.file, 'base64')
        if (bytes.toString('base64') !== args.file) throw new StoreError('invalid_backup_file')
        const pkg = await decryptPortablePackage(bytes, args.password)
        globalAccess(signal, false)
        const locals = targets.map(t => {
          const current = authorize(t, signal, false)
          return { domain: t.projectKey, projectId: t.projectKey === personal ? personal : store.portable.projectId(t.projectKey),
            remote: current?.git ? repoRemoteKey(t.root) : undefined }
        })
        const data = new Map<string, PortableProject>()
        const destinations = new Map<string, Set<string>>()
        const projects = pkg.projects.map(p => {
          validatePortableProject(p.data)
          if (p.data.projectId !== p.projectId) throw new StoreError('invalid_backup_file')
          if (p.generalAcrossTasks !== undefined) {
            if (!Array.isArray(p.generalAcrossTasks) || p.generalAcrossTasks.length > p.data.records.length)
              throw new StoreError('invalid_backup_file')
            const ids = new Set(p.generalAcrossTasks)
            if (ids.size !== p.generalAcrossTasks.length) throw new StoreError('invalid_backup_file')
            for (const record of p.data.records) {
              if (ids.delete(record.id)) record.item.generalAcrossTasks = true
            }
            if (ids.size) throw new StoreError('invalid_backup_file')
          }
          if (p.statements !== undefined) {
            if (!p.statements || typeof p.statements !== 'object' || Array.isArray(p.statements))
              throw new StoreError('invalid_backup_file')
            const statements = new Map(Object.entries(p.statements))
            for (const record of p.data.records) {
              if (!statements.has(record.id)) continue
              if (record.item.statement !== undefined) throw new StoreError('invalid_backup_file')
              record.item.statement = statements.get(record.id)
              statements.delete(record.id)
            }
            if (statements.size) throw new StoreError('invalid_backup_file')
          }
          if (p.generalAcrossTasks !== undefined || p.statements !== undefined) validatePortableProject(p.data)
          data.set(p.projectId, p.data)
          const bound = store.portable.boundDomain(p.projectId)
          const hasCheckout = bound && (locals.some(t => t.domain === bound) || priorCheckoutStillExists(p.projectId, bound))
          const available = locals.filter(t => (p.projectId === personal) === (t.domain === personal) &&
            (!t.projectId || t.projectId === p.projectId) && (!hasCheckout || t.domain === bound))
          const keys = available.map(t => t.domain)
          destinations.set(p.projectId, new Set(keys))
          return { projectId: p.projectId, name: p.name, count: p.data.records.length,
            ...matchPortableProject(p, available), available: keys }
        })
        if (sessions.size >= 2) forget(sessions.keys().next().value!)
        const token = randomUUID()
        const timeout = setTimeout(() => forget(token), 10 * 60_000)
        timeout.unref()
        sessions.set(token, { projects: data, destinations, targets: new Map(targets.map(t => [t.projectKey, t])), timeout })
        return { token, createdAt: pkg.createdAt, projects }
      }
      const token = args.token
      const session = typeof token === 'string' && sessions.get(token)
      if (!session || typeof token !== 'string') throw new StoreError('stale_preview')
      if (method === 'portable-preview') {
        session.preview = undefined
        if (!Array.isArray(args.selections) || !args.selections.length || args.selections.length > session.projects.size) invalid()
        const selected = new Set<string>()
        const domains = new Set<string>()
        const rows: Selection[] = []
        const projects = args.selections.map(rawSelection => {
          const s = object(rawSelection)
          const project = typeof s.projectId === 'string' && session.projects.get(s.projectId)
          const t = targetOf(s.target)
          if (!project || !session.destinations.get(project.projectId)?.has(t.projectKey) ||
            selected.has(project.projectId) || domains.has(t.projectKey) ||
            !sameTarget(t, session.targets.get(t.projectKey))) invalid()
          selected.add(project.projectId)
          domains.add(t.projectKey)
          const live = authorize(t, signal, true)
          const previous = previousDomain(project, t)
          const watchedDomains = previous ? [t.projectKey, previous] : [t.projectKey]
          const stamp = store.uiChangeStamp(watchedDomains)
          const resolutions = resolutionMap(s.resolutions)
          const counts = store.portable.preview(t.projectKey, project, previous, resolutions)
          const anchors: AnchorCache = new Map()
          const needsReview = live ? project.records.filter(({ item }) =>
            !(isKnowledge(item) ? knowledgeValid(live, item, anchors) : validateRule(live, item)).ok).length : 0
          if (stamp !== store.uiChangeStamp(watchedDomains)) throw new StoreError('stale_preview')
          rows.push({ project, target: t, previous, stamp, resolutions })
          return { projectId: project.projectId, needsReview, ...counts }
        })
        const preview = randomUUID()
        session.preview = { id: preview, rows }
        return { preview, projects }
      }
      if (method !== 'portable-apply' || !session.preview || args.preview !== session.preview.id)
        throw new StoreError('stale_preview')
      const rows = session.preview.rows
      forget(token)
      const projects = rows.map(({ project, target, previous, stamp, resolutions }) => {
        try {
          authorize(target, signal, true)
          if (previousDomain(project, target) !== previous) throw new StoreError('stale_preview')
          const counts = store.portable.apply(target.projectKey, project, target.sessionId || 'backup-settings',
            previous, target.root, stamp, resolutions)
          notify(target)
          return { projectId: project.projectId, ...counts }
        } catch (error) { return { projectId: project.projectId, error: errorCode(error) } }
      })
      return { projects }
    } catch (error) { throw new StoreError(errorCode(error)) }
  }
}
