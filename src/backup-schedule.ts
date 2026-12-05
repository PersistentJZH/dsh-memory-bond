import type { Host } from './host.ts'
import type { BackupTarget } from './maintenance-store.ts'
import type { ProjectMemory } from './service.ts'
import { StoreError } from './store.ts'

export const personalBackup = 'profile:personal'
export const snapshotsChanged = 'project-memory/snapshots-changed'
type Api = Pick<ProjectMemory, 'store' | 'domainOf'>

export function backupAccess(host: Host, api: Api) {
  function globalAccess(signal: AbortSignal, write: boolean) {
    if (signal.aborted || host.get('remoteAccess')?.allows({ kind: 'global' }) === false) throw new StoreError('unavailable')
    if (write && host.get('sandboxPolicy')?.resolve({}).mode === 'read-only') throw new StoreError('read_only')
  }
  function sessionAllowed(id: string) {
    return host.get('remoteAccess')?.allows({ kind: 'session', id }) !== false
  }
  function authorize(target: BackupTarget, signal: AbortSignal, write: boolean) {
    globalAccess(signal, write)
    if (target.projectKey === personalBackup) return
    const agent = host.agents.get(target.sessionId)
    if (!agent || agent.session.header.origin === 'subagent' || !sessionAllowed(target.sessionId)) throw new StoreError('unavailable')
    const live = api.domainOf(agent.session)
    if (!live || live.id !== target.projectKey || live.root !== target.root) throw new StoreError('unavailable')
    if (write && host.get('sandboxPolicy')?.resolve({ session: agent.session }).mode === 'read-only') throw new StoreError('read_only')
    return live
  }
  function visibleScope(target: BackupTarget, signal: AbortSignal) {
    try { authorize(target, signal, false) } catch (error) {
      if (error instanceof StoreError && error.code === 'unavailable') return
      throw error
    }
    const policy = host.get('sandboxPolicy')
    const session = target.sessionId ? host.agents.get(target.sessionId)?.session : undefined
    const readOnly = policy?.resolve({}).mode === 'read-only' ||
      (!!session && policy?.resolve({session}).mode === 'read-only')
    return { ...target, readOnly }
  }
  return { globalAccess, sessionAllowed, authorize, visibleScope }
}

/** Find an authorized owner of the original scope, even after restarting DSH. */
export async function resolveSavedBackupTarget(host: Host, api: Api, saved: BackupTarget, signal: AbortSignal, write: boolean) {
  const { globalAccess, sessionAllowed, visibleScope } = backupAccess(host, api)
  globalAccess(signal, false)
  function inspect(sessionId: string) {
    const scope = visibleScope({sessionId, projectKey:saved.projectKey, root:saved.root}, signal)
    return write && scope?.readOnly ? undefined : scope
  }
  const original = inspect(saved.sessionId)
  if (saved.projectKey === personalBackup || (original && !original.readOnly)) return original
  let fallback = original
  for (const agent of host.agents.list?.() ?? []) {
    if (agent.id === saved.sessionId) continue
    const candidate = inspect(agent.id)
    if (candidate && !candidate.readOnly) return candidate
    fallback ??= candidate
  }
  if (!host.agents.get(saved.sessionId) && sessionAllowed(saved.sessionId) && !signal.aborted) {
    // A removed/archived session must not prevent other plans from being listed.
    let loaded
    try { loaded = await host.get('sessionController')?.resolveAgent(saved.sessionId) } catch {
      return fallback && inspect(fallback.sessionId)
    }
    if (!signal.aborted && loaded?.agent && loaded.agent === host.agents.get(saved.sessionId)) {
      const recovered = inspect(saved.sessionId)
      if (recovered) return recovered
    }
  }
  // A pending load can outlive a permission or directory change.
  return fallback && inspect(fallback.sessionId)
}

/** Runs with the plugin, including while the settings panel is closed. */
export function registerBackupSchedules(host: Host, api: Api) {
  const controller = new AbortController()
  const signal = controller.signal
  const { globalAccess, authorize } = backupAccess(host, api)
  const maintenance = api.store.maintenance
  type Schedule = ReturnType<typeof maintenance.dueBackups>[number]
  async function attempt(schedule: Schedule) {
    const target = await resolveSavedBackupTarget(host, api, schedule, signal, true)
    if (!target || signal.aborted) return
    try { authorize(target, signal, true) } catch (error) {
      if (error instanceof StoreError) return
      throw error
    }
    if (maintenance.runDueBackup(schedule)) host.emit(snapshotsChanged, target.sessionId)
  }
  const pending = new Set<string>()
  function tick() {
    try {
      globalAccess(signal, true)
      for (const schedule of maintenance.dueBackups()) {
        if (pending.has(schedule.projectKey)) continue
        pending.add(schedule.projectKey)
        void attempt(schedule).catch(() => {
          if (!signal.aborted) host.logger.warn('无法创建定期记忆快照，将在下一次检查时重试。')
        }).finally(() => pending.delete(schedule.projectKey))
      }
    } catch (error) {
      if (!(error instanceof StoreError)) host.logger.warn('无法读取定期记忆快照设置，将在下一次检查时重试。')
    }
  }
  const initial = setTimeout(tick, 0)
  const timer = setInterval(tick, 60_000)
  initial.unref()
  timer.unref()
  return () => { controller.abort(); clearTimeout(initial); clearInterval(timer) }
}
