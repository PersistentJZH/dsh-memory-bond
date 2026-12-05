import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { backupDispatcher } from '../src/backup-ui.ts'
import { personalBackup, registerBackupSchedules, snapshotsChanged } from '../src/backup-schedule.ts'
import type { Agent, Host, Session } from '../src/host.ts'
import { MemoryStore } from '../src/store.ts'
import { tempDirectory } from './temp-directory.ts'

const day = 86_400_000
const start = 1_700_000_000_000
const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
const project = { sessionId: 'old', projectKey: 'project:alpha', root: '/alpha' }
const global = { sessionId: '', projectKey: personalBackup, root: '' }
function environment(store: MemoryStore) {
  const owners = new Map<string, Agent>()
  const mode = { global: true, readonly: false, denied: '', readonlySession: '' }
  const events: string[][] = []
  const loader = { resolveAgent: async (_id: string): Promise<{ agent?: Agent }> => ({}) }
  const host = {
    agents: { get: (id: string) => owners.get(id), list: () => [...owners.values()] },
    get(name: string) {
      if (name === 'remoteAccess') return { allows: ({ id }: { id?: string }) => mode.global && id !== mode.denied }
      if (name === 'sandboxPolicy') return { resolve: ({ session }: { session?: Session }) => ({
        mode: mode.readonly || session?.id === mode.readonlySession ? 'read-only' : 'write',
      }) }
      if (name === 'sessionController') return loader
    },
    emit(...args: string[]) { events.push(args) },
    logger: { warn(message: string) { throw new Error(message) } },
  } as unknown as Host
  const api = { store, domainOf: (session: Session) => {
    const root = session.header.cwd!
    return { root, cwd: root, id: 'project:' + root.slice(1), profileDir: store.directory, machine: 'test', git: false }
  } }
  function owner(id = project.sessionId, root = project.root, origin = 'user') {
    const agent = { id, session: { id, header: { cwd: root, origin } } as Session }
    owners.set(id, agent)
    return agent
  }
  const dispatch = backupDispatcher(host, api, () => {})
  const call = (method: string, args: object) => dispatch(method, args, new AbortController().signal)
  return { owners, owner, mode, events, loader, call, startScheduler: () => registerBackupSchedules(host, api) }
}

test('schedule RPCs isolate scopes, preserve the deadline on retry, and enforce current owner access', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const store = new MemoryStore(tempDirectory('backup-scope-'))
  t.after(() => store.close())
  const { call, mode, owner } = environment(store)
  const agent = owner()
  const get = (target = project) => call('backup-schedule-get', { target })
  const set = (frequency: string, target = project) => call('backup-schedule-set', { frequency, target })
  assert.deepEqual(await get(), { timeZone, frequency: 'off', nextAt: null })
  assert.deepEqual(await set('daily'), { timeZone, frequency: 'daily', nextAt: start + day })
  t.mock.timers.tick(100)
  assert.deepEqual(await set('daily'), { timeZone, frequency: 'daily', nextAt: start + day })
  assert.deepEqual(await set('weekly', global), { timeZone, frequency: 'weekly', nextAt: start + 100 + 7 * day })
  assert.deepEqual(await set('weekly'), { timeZone, frequency: 'weekly', nextAt: start + 100 + 7 * day })
  await assert.rejects(set('monthly'), { code: 'invalid_input' })
  await assert.rejects(get({ ...project, root: '/moved' }), { code: 'unavailable' })
  mode.readonlySession = project.sessionId
  assert.deepEqual(await get(), { timeZone, frequency: 'weekly', nextAt: start + 100 + 7 * day })
  await assert.rejects(set('off'), { code: 'read_only' })
  mode.readonlySession = ''
  mode.denied = project.sessionId
  await assert.rejects(get(), { code: 'unavailable' })
  mode.denied = ''
  agent.session.header.origin = 'subagent'
  await assert.rejects(set('off'), { code: 'unavailable' })
  agent.session.header.origin = 'user'
  assert.deepEqual(await set('off'), { timeZone, frequency: 'off', nextAt: null })
  assert.deepEqual(await get(global), { timeZone, frequency: 'weekly', nextAt: start + 100 + 7 * day })
  mode.readonly = true
  await assert.rejects(set('off', global), { code: 'read_only' })
})

test('schedule listings show only authorized plans, recover saved owners, and prefer writable sessions', async t => {
  const store = new MemoryStore(tempDirectory('backup-schedule-list-'))
  t.after(() => store.close())
  const { call, owner, mode, owners, loader } = environment(store)
  const second = { sessionId:'other', projectKey:'project:beta', root:'/beta' }
  const missing = { sessionId:'missing', projectKey:'project:missing', root:'/missing' }
  const unscheduled = { sessionId:'empty', projectKey:'project:empty', root:'/empty' }
  owner()
  owner(second.sessionId, second.root)
  owner(unscheduled.sessionId, unscheduled.root)
  store.maintenance.setBackupSchedule(global, 'weekly', start)
  store.maintenance.setBackupSchedule(project, 'cron', start, '* * * * *')
  store.maintenance.setBackupSchedule(second, 'daily', start)
  mode.readonlySession = project.sessionId
  const list = (targets: object[], includeSaved = false) => call('backup-schedule-list', {targets, includeSaved})
  assert.deepEqual(await list([]), {schedules:[], unavailable:[], timeZone})
  assert.deepEqual(await list([project, missing, unscheduled]), {schedules:[{
    ...store.maintenance.listBackupSchedules([project.projectKey])[0], target:{...project, readOnly:true},
  }], unavailable:[missing.projectKey], timeZone})
  await assert.rejects(list([project, project]), {code:'invalid_input'})
  owners.delete(second.sessionId)
  loader.resolveAgent = async id => id === second.sessionId ? {agent:owner(id, second.root)} : {}
  owner('replacement', project.root)
  const expanded = await list([project], true)
  assert.deepEqual(expanded.schedules.map((s: any) => s.target), [
    {...project, sessionId:'replacement', readOnly:false}, {...second, readOnly:false}, {...global, readOnly:false},
  ])
  mode.denied = second.sessionId
  owners.delete(second.sessionId)
  loader.resolveAgent = async () => { throw new Error('denied owner must not be loaded') }
  const limited = await list([], true)
  assert.ok(!JSON.stringify(limited).includes(second.root))
  assert.deepEqual(limited.unavailable, [])
  mode.denied = ''
  loader.resolveAgent = async () => { throw new Error('old session store is gone') }
  assert.deepEqual(await list([], true), limited)
  mode.global = false
  await assert.rejects(list([], true), {code:'unavailable'})
})

test('listing saved owners rechecks all scopes after asynchronous session recovery', async t => {
  const store = new MemoryStore(tempDirectory('backup-schedule-reauthorize-'))
  t.after(() => store.close())
  const { call, mode, loader, owner } = environment(store)
  owner()
  const other = { sessionId:'other', projectKey:'project:beta', root:'/beta' }
  store.maintenance.setBackupSchedule(project, 'daily', start)
  store.maintenance.setBackupSchedule(other, 'daily', start)
  loader.resolveAgent = async id => {
    mode.denied = project.sessionId
    return {agent:owner(id, other.root)}
  }
  const result = await call('backup-schedule-list', {targets:[project], includeSaved:true})
  assert.deepEqual(result.unavailable, [project.projectKey])
  assert.deepEqual(result.schedules.map((s: any) => s.projectKey), [other.projectKey])
})

test('schedule edits and deletion reject stale cadences across hosts while accepting timer advancement', async t => {
  const profile = tempDirectory('backup-plan-edit-')
  const a = new MemoryStore(profile), b = new MemoryStore(profile)
  t.after(() => { b.close(); a.close() })
  const { owner, call } = environment(a)
  owner()
  const write = (frequency: string, expected: object, expression?: string) =>
    call('backup-schedule-set', {target:project, frequency, expression, expected})
  const history = a.maintenance.backup(project.projectKey)
  const historyVersion = a.maintenance.backupVersion()
  const version = b.maintenance.scheduleVersion()
  const daily = {frequency:'daily'}
  const cron = {frequency:'cron', expression:'0 8 * * 1-5'}
  await write('daily', {frequency:'off'})
  assert.equal(b.maintenance.scheduleVersion(), version + 1)
  await assert.rejects(write('weekly', {frequency:'off'}), {code:'schedule_changed'})
  await write('cron', daily, cron.expression)
  await assert.rejects(write('off', daily), {code:'schedule_changed'})
  await assert.rejects(write('off', {frequency:'cron', expression:'0 9 * * 1-5'}), {code:'schedule_changed'})
  assert.equal(a.maintenance.backupVersion(), historyVersion)
  assert.equal(b.maintenance.scheduleVersion(), version + 2)
  const next = b.maintenance.backupSchedule(project.projectKey).nextAt!
  const [due] = b.maintenance.dueBackups(next)
  assert.ok(b.maintenance.runDueBackup(due, next))
  assert.equal(a.maintenance.scheduleVersion(), version + 3)
  const snapshots = a.maintenance.listBackups(project.projectKey)
  assert.equal(snapshots.length, 2)
  assert.ok(snapshots.some(s => s.id === history.id))
  const scheduledHistoryVersion = a.maintenance.backupVersion()
  await write('off', cron)
  await assert.rejects(write('daily', cron), {code:'schedule_changed'})
  assert.equal(b.maintenance.scheduleVersion(), version + 4)
  assert.equal(b.maintenance.backupVersion(), scheduledHistoryVersion)
  assert.deepEqual(b.maintenance.listBackups(project.projectKey), snapshots)
  assert.deepEqual(await call('backup-schedule-list', {targets:[project]}), {schedules:[], timeZone, unavailable:[]})
})

test('plan history follows edits but isolates scopes, manual snapshots and recreated plans', async t => {
  const store = new MemoryStore(tempDirectory('snapshot-origin-'))
  t.after(() => store.close())
  const {maintenance} = store
  const {call, owner, mode} = environment(store)
  owner()
  const manual = await call('backup-create', {target:project})
  const list = async (planId: string, target = project) => (await call('backup-list', {target, planId})).snapshots
  maintenance.setBackupSchedule(project, 'daily', start)
  const [first] = maintenance.dueBackups(start + day)
  assert.match(first.planId, /^[a-f0-9]{32}$/u)
  const scheduled = maintenance.runDueBackup(first, start + day)!
  assert.deepEqual((await list(first.planId)).map((s: any) => [s.id, s.source]), [[scheduled.id, 'scheduled']])
  assert.equal(manual.snapshots[0].source, 'manual')
  assert.deepEqual(await list(first.planId, global), [])
  mode.readonlySession = project.sessionId
  assert.equal((await list(first.planId))[0].id, scheduled.id)
  await assert.rejects(call('backup-delete', {target:project, id:scheduled.id, planId:first.planId}), {code:'read_only'})
  mode.readonlySession = ''
  mode.denied = project.sessionId
  await assert.rejects(list(first.planId), {code:'unavailable'})
  mode.denied = ''
  await assert.rejects(list('bad'), {code:'invalid_input'})

  maintenance.setBackupSchedule(project, 'hourly', start)
  const [edited] = maintenance.dueBackups(start + day)
  assert.equal(edited.planId, first.planId)
  maintenance.setBackupSchedule(project, 'off')
  maintenance.setBackupSchedule(project, 'hourly', start)
  const [replacement] = maintenance.dueBackups(start + day)
  assert.notEqual(replacement.planId, first.planId)
  // Even an identical target, cadence and deadline cannot execute a deleted plan's queued job.
  assert.equal(maintenance.runDueBackup(edited, start + day), undefined)
  assert.deepEqual(await list(replacement.planId), [])
  const current = maintenance.runDueBackup(replacement, start + day)!
  const restored = await call('backup-restore', {target:project, planId:replacement.planId, id:current.id})
  assert.deepEqual(restored.snapshots.map((s: any) => s.id), [current.id])
  assert.equal((await list(first.planId))[0].id, scheduled.id)
  assert.equal(maintenance.listBackups(project.projectKey).length, 3)
  const deleted = await call('backup-delete', {target:project, planId:replacement.planId, id:current.id})
  assert.deepEqual(deleted.snapshots, [])
  assert.equal(maintenance.listBackups(project.projectKey).length, 2)
})

test('reopened hosts share one catch-up per scope, keep older snapshots and roll back a failed archive write', t => {
  const profile = tempDirectory('backup-reopen-')
  const first = new MemoryStore(profile)
  const manual = first.maintenance.backup(project.projectKey)
  const version = first.maintenance.backupVersion()
  first.maintenance.setBackupSchedule(project, 'daily', start)
  first.maintenance.setBackupSchedule(global, 'weekly', start)
  first.close()
  const a = new MemoryStore(profile), b = new MemoryStore(profile)
  const archive = new DatabaseSync(join(a.directory, 'backups', 'projects.sqlite'))
  t.after(() => { archive.close(); b.close(); a.close() })
  const late = start + 10 * day + 12_345
  assert.deepEqual(a.maintenance.dueBackups(start + day - 1), [])
  const due = a.maintenance.dueBackups(late)
  assert.deepEqual(due, b.maintenance.dueBackups(late))
  assert.equal(b.maintenance.backupVersion(), version)
  archive.exec("CREATE TRIGGER fail_schedule BEFORE UPDATE ON snapshot_schedules BEGIN SELECT RAISE(ABORT,'failed'); END")
  assert.throws(() => a.maintenance.runDueBackup(due[0], late), /failed/u)
  assert.deepEqual(archive.prepare('SELECT backup FROM snapshot_origins').all().map(row => row.backup), [manual.id])
  assert.deepEqual(a.maintenance.listBackups(project.projectKey).map(row => row.id), [manual.id])
  assert.deepEqual(a.maintenance.dueBackups(late), due)
  assert.equal(b.maintenance.backupVersion(), version)
  archive.exec('DROP TRIGGER fail_schedule')
  for (const entry of due) {
    assert.ok(a.maintenance.runDueBackup(entry, late))
    assert.equal(b.maintenance.runDueBackup(entry, late), undefined)
  }
  assert.deepEqual(b.maintenance.dueBackups(late), [])
  assert.equal(b.maintenance.backupSchedule(project.projectKey).nextAt, start + 11 * day)
  assert.equal(b.maintenance.backupSchedule(personalBackup).nextAt, start + 14 * day)
  assert.equal(b.maintenance.listBackups(project.projectKey).length, 2)
  assert.deepEqual(b.maintenance.listBackups(project.projectKey).map(row => row.source), ['scheduled', 'manual'])
  assert.equal(b.maintenance.listBackups(personalBackup).length, 1)
  assert.equal(b.maintenance.backupVersion(), version + 2)
  const [stale] = a.maintenance.dueBackups(start + 11 * day)
  b.maintenance.setBackupSchedule(project, 'off')
  assert.equal(a.maintenance.runDueBackup(stale, start + 11 * day), undefined)
  b.maintenance.restore(project.projectKey, manual.id, 'owner')
  assert.equal(a.maintenance.backupVersion(), version + 2)
  b.maintenance.deleteBackup(project.projectKey, manual.id)
  assert.equal(archive.prepare('SELECT 1 FROM snapshot_origins WHERE backup=?').get(manual.id), undefined)
  assert.equal(a.maintenance.backupVersion(), version + 3)
})

test('restore feedback reports the counts from each completed restore, including a repeated restore', async t => {
  const profile = tempDirectory('snapshot-restore-result-')
  const before = new MemoryStore(profile)
  const save = (seq: number, action: string) => before.commitManual(project.projectKey, project.sessionId,
    {storeId:'snapshots', sessionId:project.sessionId, turnId:String(seq), seq, origin:'manual'},
    {action, when:'', exceptions:'', paths:[], user_quote:'', conflicts_with_repo_guidance:false})
  save(1, 'Run the release tests')
  const first = before.maintenance.backup(project.projectKey)
  save(2, 'Keep the migration notes')
  const both = before.maintenance.backup(project.projectKey)
  before.close()
  rmSync(join(before.directory, 'memory.sqlite'))
  const recovered = new MemoryStore(profile)
  t.after(() => recovered.close())
  const {owner, call} = environment(recovered)
  owner()
  async function counts(id: string) {
    const {restored, skipped} = await call('backup-restore', {target:project, id})
    return [restored, skipped]
  }
  assert.deepEqual(await counts(first.id), [1, 0])
  assert.deepEqual(await counts(both.id), [1, 1])
  assert.deepEqual(await counts(both.id), [0, 2])
})

test('a legacy daily/weekly schedule table migrates with its original deadlines, targets and snapshots', t => {
  const profile = tempDirectory('backup-schedule-upgrade-')
  const legacy = new MemoryStore(profile)
  const manual = legacy.maintenance.backup(project.projectKey)
  const archivePath = join(legacy.directory, 'backups', 'projects.sqlite')
  legacy.close()
  const archive = new DatabaseSync(archivePath)
  archive.exec(`DROP TABLE snapshot_schedules;
    CREATE TABLE snapshot_schedules(domain TEXT PRIMARY KEY,root TEXT NOT NULL,session TEXT NOT NULL,
      frequency TEXT NOT NULL CHECK(frequency IN ('daily','weekly')),next_at INTEGER NOT NULL)`)
  const insert = archive.prepare('INSERT INTO snapshot_schedules VALUES(?,?,?,?,?)')
  insert.run(project.projectKey, project.root, project.sessionId, 'daily', start)
  insert.run(global.projectKey, global.root, global.sessionId, 'weekly', start + 1)
  archive.close()

  const upgraded = new MemoryStore(profile), second = new MemoryStore(profile)
  t.after(() => { second.close(); upgraded.close() })
  assert.deepEqual(second.maintenance.dueBackups(start + 1).map(({planId, ...row}) => {
    assert.match(planId, /^[a-f0-9]{32}$/u)
    return row
  }), [
    { ...project, frequency: 'daily', nextAt: start }, { ...global, frequency: 'weekly', nextAt: start + 1 },
  ])
  assert.equal(second.maintenance.listBackups(project.projectKey)[0].id, manual.id)
  assert.equal(upgraded.maintenance.setBackupSchedule(project, 'daily').nextAt, start)
  const hourly = upgraded.maintenance.setBackupSchedule(project, 'hourly', start)
  assert.deepEqual(hourly, { frequency: 'hourly', nextAt: start + day / 24 })
  assert.deepEqual(second.maintenance.backupSchedule(project.projectKey), hourly)
  assert.equal(second.maintenance.backupSchedule(global.projectKey).nextAt, start + 1)
  // A still-running old host edits this scope using its original five-column upsert.
  upgraded.maintenance.setBackupSchedule(project, 'cron', start, '* * * * *')
  const oldWriter = new DatabaseSync(archivePath)
  try {
    oldWriter.prepare(`INSERT INTO snapshot_schedules(domain,root,session,frequency,next_at)
      VALUES(?,?,?,?,?) ON CONFLICT(domain) DO UPDATE SET root=excluded.root,session=excluded.session,
      frequency=excluded.frequency,next_at=excluded.next_at`)
      .run(project.projectKey, project.root, project.sessionId, 'daily', start)
  } finally { oldWriter.close() }
  const [due] = second.maintenance.dueBackups(start)
  assert.ok(second.maintenance.runDueBackup(due, start))
  assert.deepEqual(upgraded.maintenance.backupSchedule(project.projectKey), { frequency: 'daily', nextAt: start + day })
})

test('upgrading an existing cron plan preserves its deadline and keeps older snapshot sources unknown', t => {
  const profile = tempDirectory('backup-cron-origin-upgrade-')
  const initial = new MemoryStore(profile)
  const archivePath = join(initial.directory, 'backups', 'projects.sqlite')
  initial.close()
  const oldHost = new DatabaseSync(archivePath)
  t.after(() => oldHost.close())
  oldHost.exec(`DROP TABLE snapshot_schedules;
    CREATE TABLE snapshot_schedules(domain TEXT PRIMARY KEY,root TEXT,session TEXT,frequency TEXT,next_at INTEGER,expression TEXT)`)
  const cron = '0 9 * * 1-5'
  oldHost.prepare('INSERT INTO snapshot_schedules VALUES(?,?,?,?,?,?)')
    .run(project.projectKey, project.root, project.sessionId, 'cron', start, cron)
  const snapshots = oldHost.prepare('INSERT INTO snapshots VALUES(?,?,?)')
  snapshots.run(project.projectKey, 'legacy', start)
  const upgraded = new MemoryStore(profile)
  t.after(() => upgraded.close())
  const {maintenance} = upgraded
  const [plan] = maintenance.listBackupSchedules([project.projectKey])
  assert.deepEqual([plan.frequency, plan.expression, plan.nextAt], ['cron', cron, start])
  // An older host still writing to this archive produces no origin metadata.
  snapshots.run(project.projectKey, 'old-host', start + 1)
  assert.deepEqual(maintenance.listBackups(project.projectKey).map(s => s.source), ['unknown', 'unknown'])
  assert.deepEqual(maintenance.listBackups(project.projectKey, plan.planId), [])
  const made = maintenance.runDueBackup(maintenance.dueBackups(start)[0], start)!
  snapshots.run(global.projectKey, made.id, start)
  assert.equal(maintenance.listBackups(global.projectKey)[0].source, 'unknown')
  oldHost.prepare('DELETE FROM snapshots WHERE domain=? AND id=?').run(global.projectKey, made.id)
  assert.deepEqual(maintenance.listBackups(project.projectKey, plan.planId).map(s => s.id), [made.id])
  const kept = maintenance.backup(project.projectKey, 1)
  assert.deepEqual(maintenance.listBackups(project.projectKey).map(s => [s.id, s.source]), [[kept.id, 'manual']])
  assert.deepEqual(oldHost.prepare('SELECT backup FROM snapshot_origins').all().map(row => row.backup), [kept.id])
})

test('cron preview validates against the host clock without changing the plan or bypassing target access', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const store = new MemoryStore(tempDirectory('backup-schedule-preview-'))
  t.after(() => store.close())
  const { call, mode, owner } = environment(store)
  owner()
  const set = (frequency: string, expression?: unknown) => call('backup-schedule-set', { target: project, frequency, expression })
  const preview = (frequency: string, expression?: unknown) => call('backup-schedule-preview', { target: project, frequency, expression })
  const get = () => call('backup-schedule-get', { target: project })
  const first = Math.floor(start / 60_000) * 60_000 + 60_000
  await set('hourly')
  const hourly = { frequency: 'hourly', nextAt: start + day / 24, timeZone }
  assert.deepEqual(await get(), hourly)
  for (const invalid of ['', 'not a cron', '0 0 31 FEB *', 1, undefined]) {
    await assert.rejects(preview('cron', invalid), { code: 'invalid_cron' })
    await assert.rejects(set('cron', invalid), { code: 'invalid_cron' })
  }
  await assert.rejects(set('daily', '* * * * *'), { code: 'invalid_input' })
  mode.readonlySession = project.sessionId
  assert.deepEqual(await preview('cron', '* * * * *'), { nextAt: first, timeZone })
  assert.deepEqual(await get(), hourly)
  await assert.rejects(set('cron', '* * * * *'), { code: 'read_only' })
  mode.denied = project.sessionId
  await assert.rejects(preview('cron', '* * * * *'), { code: 'unavailable' })
  mode.readonlySession = mode.denied = ''
  const cron = { frequency: 'cron', expression: '* * * * *', nextAt: first, timeZone }
  assert.deepEqual(await set('cron', '  * *  * * * '), cron)
  t.mock.timers.tick(day)
  assert.deepEqual(await preview('cron', '* * * * *'), { nextAt: first, timeZone })
  assert.deepEqual(await set('cron', '* * * * *'), cron)
  assert.equal(store.maintenance.listBackups(project.projectKey).length, 0)
  assert.deepEqual(await set('off'), { frequency: 'off', nextAt: null, timeZone })
})

test('edited cron expressions invalidate stale jobs even with identical deadlines and catch up only once', t => {
  const profile = tempDirectory('backup-cron-restart-')
  const original = new MemoryStore(profile)
  const first = Math.floor(start / 60_000) * 60_000 + 60_000
  const minute = new Date(first).getMinutes()
  original.maintenance.setBackupSchedule(project, 'cron', start, '* * * * *')
  const [stale] = original.maintenance.dueBackups(first)
  const edited = original.maintenance.setBackupSchedule(project, 'cron', start, minute + ' * * * *')
  assert.equal(edited.nextAt, first)
  assert.equal(original.maintenance.runDueBackup(stale, first), undefined)
  original.close()

  const a = new MemoryStore(profile), b = new MemoryStore(profile)
  t.after(() => { a.close(); b.close() })
  const late = first + 5 * 60 * 60_000 + 1
  const [due] = a.maintenance.dueBackups(late)
  assert.ok(b.maintenance.runDueBackup(due, late))
  assert.equal(a.maintenance.runDueBackup(due, late), undefined)
  assert.deepEqual(a.maintenance.dueBackups(late), [])
  assert.equal(a.maintenance.listBackups(project.projectKey).length, 1)
  assert.equal(a.maintenance.backupSchedule(project.projectKey).nextAt, first + 6 * 60 * 60_000)
})

test('host timer runs without settings, waits for permission and uses an authorized replacement session', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: start + 2 * day })
  const store = new MemoryStore(tempDirectory('backup-timer-'))
  const { owner, mode, events, startScheduler } = environment(store)
  store.maintenance.setBackupSchedule(project, 'daily', start)
  store.maintenance.setBackupSchedule(global, 'daily', start)
  owner('old', '/moved')
  owner('child', project.root, 'subagent')
  owner('new')
  mode.readonlySession = 'new'
  mode.global = false
  const stop = startScheduler()
  t.after(() => { stop(); store.close() })
  const tick = async (ms: number) => { t.mock.timers.tick(ms); await setImmediate() }
  await tick(1)
  assert.deepEqual(events, [])
  mode.global = true
  mode.readonly = true
  await tick(60_000)
  assert.deepEqual(events, [])
  mode.readonly = false
  await tick(60_000)
  assert.deepEqual(events, [[snapshotsChanged, '']])
  mode.readonlySession = ''
  mode.denied = 'new'
  await tick(60_000)
  assert.equal(store.maintenance.listBackups(project.projectKey).length, 0)
  mode.denied = ''
  await tick(60_000)
  assert.deepEqual(events, [[snapshotsChanged, ''], [snapshotsChanged, 'new']])
  assert.equal(store.maintenance.listBackups(project.projectKey).length, 1)
})

test('resuming a saved owner rechecks policy after the await and shutdown cancels pending work', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: start + day })
  const store = new MemoryStore(tempDirectory('backup-resume-'))
  t.after(() => store.close())
  store.maintenance.setBackupSchedule(project, 'daily', start)
  const { owner, owners, mode, events, loader, startScheduler } = environment(store)
  let finish!: () => void
  loader.resolveAgent = async () => {
    await new Promise<void>(resolve => { finish = resolve })
    return { agent: owner() }
  }
  const stop = startScheduler()
  t.after(stop)
  t.mock.timers.tick(1)
  mode.readonly = true
  finish()
  await setImmediate()
  assert.deepEqual(events, [])
  mode.readonly = false
  owners.clear()
  t.mock.timers.tick(60_000)
  stop()
  finish()
  await setImmediate()
  assert.deepEqual(events, [])
  owners.clear()
  const restarted = startScheduler()
  t.after(restarted)
  t.mock.timers.tick(1)
  finish()
  await setImmediate()
  assert.deepEqual(events, [[snapshotsChanged, project.sessionId]])
})
