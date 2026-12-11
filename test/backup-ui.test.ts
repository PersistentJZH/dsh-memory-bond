import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { backupDispatcher } from '../src/backup-ui.ts'
import { resolveDomain } from '../src/domain.ts'
import { decryptPortablePackage } from '../src/portable-package.ts'
import { semanticSlot } from '../src/personal.ts'
import type { Host, Session } from '../src/host.ts'
import { MemoryStore } from '../src/store.ts'

function device(t: TestContext) {
  const profile = mkdtempSync(join(tmpdir(), 'bond-backup-ui-'))
  const store = new MemoryStore(profile)
  t.after(() => { store.close(); rmSync(profile, { recursive: true, force: true }) })
  const roots = ['api', 'web'].map(name => join(profile, name))
  roots.forEach(path => mkdirSync(path))
  const targets = roots.map((root, i) => ({ sessionId: 'session-' + i, root: resolveDomain(profile, root, roots)!.root,
    projectKey: resolveDomain(profile, root, roots)!.id }))
  const sessions = targets.map(({sessionId}) => ({ id: sessionId, header: { origin: 'user' } } as Session))
  function domainOf(session: Session) { return resolveDomain(profile, roots[sessions.indexOf(session)], roots) }
  const access = { global: true, readOnly: false, denied: '' }
  const host = { agents: { get(id: string) { const session = sessions.find(s => s.id === id); return session && { id, session } } },
    get(name: string) {
      if (name === 'remoteAccess') return { allows: (s: { id?: string }) => access.global && s.id !== access.denied }
      if (name === 'sandboxPolicy') return { resolve: () => ({ mode: access.readOnly ? 'read-only' : 'write' }) }
    } } as unknown as Host
  const dispatch = backupDispatcher(host, { store, domainOf }, () => {})
  const call = async (method: string, args: object) => await dispatch(method, args, new AbortController().signal) as any
  const seed = (i: number, action: string) => store.commitManual(targets[i].projectKey, sessions[i].id,
    { storeId: 'example', sessionId:sessions[i].id, turnId:action, seq:1, origin:'manual' },
    { action, when:'', exceptions:'', user_quote:'', conflicts_with_repo_guidance:false, paths:[] })
  return { call, targets, seed, store, roots, sessions, domainOf, access }
}
const password = 'portable memories'

test('new memory packages keep retained wording on the source device, including exports requested by an old client', async t => {
  const { store, call, targets } = device(t)
  const quote = 'My original wording from the local conversation'
  const statement = 'Check release notes for this project before publishing.'
  const target = targets[0]
  const [ref] = store.saveAutomatic(target.projectKey, target.sessionId,
    {storeId:'local-chat', sessionId:target.sessionId, turnId:'1', seq:1, origin:'user'},
    [{action:'Check the release notes', statement, when:'', exceptions:'', paths:[], conflicts_with_repo_guidance:false,
      kind:'rule', usage:'proactive', generalAcrossTasks:true, slot:semanticSlot('project','release notes'),
      user_quote:quote, evidence:{seq:1, start:0, end:quote.length}}]).entries
  for (const options of [{}, { includeQuotes: true }]) {
    const {file} = await call('portable-export', { targets:[targets[0]], password, ...options })
    const decoded = await decryptPortablePackage(Buffer.from(file, 'base64'), password)
    assert.ok(JSON.stringify(decoded.projects).includes('Check the release notes'))
    assert.ok(!JSON.stringify(decoded.projects).includes(quote))
    assert.deepEqual(decoded.projects[0].generalAcrossTasks, [ref.id])
    assert.deepEqual(decoded.projects[0].statements, { [ref.id]: statement })
    assert.ok(!JSON.stringify(decoded.projects[0].data).includes(statement))
    assert.ok(!JSON.stringify(decoded.projects[0].data).includes('generalAcrossTasks'))
    if (!('includeQuotes' in options)) {
      const other = device(t)
      const {token, projects} = await other.call('portable-inspect', {targets:other.targets, file, password})
      const {preview} = await other.call('portable-preview', {token,
        selections:[{projectId:projects[0].projectId, target:other.targets[0]}]})
      await other.call('portable-apply', {token,preview})
      const restored = other.store.read(other.targets[0].projectKey, ref.id)!
      assert.equal(restored.generalAcrossTasks, true)
      assert.equal(restored.statement, statement)
      assert.equal(restored.user_quote, '')
    }
  }
  assert.equal(store.list(targets[0].projectKey)[0].user_quote, quote)
})

test('the current importer restores a v1 file exported by 93522c0 into two projects and global memory', async t => {
  // Captured from the DSH Web export UI of 93522c0 using only synthetic memories.
  // Keep these bytes independent of the current writer to detect incompatible format changes.
  const file = readFileSync(new URL('./fixtures/portable-v1.bondbackup', import.meta.url), 'base64')
  const { call, store, targets } = device(t)
  const cases = [
    { name: 'atlas-desktop', target: targets[0], actions: ['发布前运行桌面端测试', '更新桌面版时同步更新发布记录'] },
    { name: 'atlas-docs', target: targets[1], actions: ['以后提交前先更新发布记录'] },
    { name: 'Personal', target: { sessionId: '', root: '', projectKey: 'profile:personal' }, actions: ['优先使用简体中文'] },
  ]
  const { token, projects } = await call('portable-inspect', {
    file, password: 'round-trip-UI', targets: cases.map(entry => entry.target),
  })
  assert.equal(projects.length, cases.length)
  const selections = cases.map(({ name, target, actions }) => {
    const project = projects.find((p: { name: string }) => p.name === name)
    assert.ok(project, name)
    assert.equal(project.count, actions.length)
    return { projectId: project.projectId, target }
  })
  const plan = await call('portable-preview', { token, selections })
  assert.deepEqual(plan.projects.map((p: { added: number }) => p.added), [2, 1, 1])
  await call('portable-apply', { token, preview: plan.preview })
  for (const { target, actions } of cases) {
    assert.deepEqual(store.list(target.projectKey).map(rule => rule.action).sort(), actions.toSorted())
  }
})

test('two projects can be matched, previewed, and transferred between profiles with single-use confirmation', async t => {
  const mac = device(t), windows = device(t)
  mac.seed(0, 'API conventions')
  mac.seed(1, 'Web conventions')
  const { file } = await mac.call('portable-export', { targets:mac.targets, password, includeQuotes:false })
  const inspect = () => windows.call('portable-inspect', { targets:windows.targets, file, password })
  const opened = await inspect()
  assert.deepEqual(opened.projects.map((p: any) => p.kind), ['unmatched','unmatched'])
  const selections = opened.projects.map((p: any, i: number) => ({ projectId:p.projectId, target:windows.targets[i] }))
  const preview = (token:string, choices = selections) => windows.call('portable-preview', { token, selections:choices })
  await assert.rejects(preview(opened.token,[selections[0],{...selections[1],target:windows.targets[0]}]), {code:'invalid_input'})
  const first = await preview(opened.token)
  assert.deepEqual(first.projects.map((p:any)=>p.added), [1,1])
  assert.equal(windows.store.list(windows.targets[0].projectKey).length,0)
  windows.access.denied = windows.targets[1].sessionId
  const applied = await windows.call('portable-apply', { token:opened.token, preview:first.preview })
  assert.equal(applied.projects[0].added,1)
  assert.equal(applied.projects[1].error,'unavailable')
  assert.equal(windows.store.list(windows.targets[1].projectKey).length,0)
  await assert.rejects(windows.call('portable-apply',{token:opened.token,preview:first.preview}),{code:'stale_preview'})
  windows.access.denied = ''
  const repeated = await inspect()
  assert.equal(repeated.projects[0].kind,'bound')
  const second = await preview(repeated.token)
  assert.deepEqual(second.projects.map((p:any)=>p.added),[0,1])
  await windows.call('portable-apply',{token:repeated.token,preview:second.preview})
  assert.deepEqual(windows.targets.map(k=>windows.store.list(k.projectKey).map(r=>r.action)),[['API conventions'],['Web conventions']])

  // Moving the original folder allows an explicit binding to its new local identity.
  const previous = windows.roots[0]
  windows.roots[0] = previous + '-moved'
  renameSync(previous, windows.roots[0])
  const moved = windows.domainOf(windows.sessions[0])!
  windows.targets[0] = {sessionId:windows.sessions[0].id,root:moved.root,projectKey:moved.id}
  const relocated = await inspect()
  const plan = await preview(relocated.token, [{projectId:selections[0].projectId,target:windows.targets[0]}])
  const rebound = await windows.call('portable-apply',{token:relocated.token,preview:plan.preview})
  assert.equal(rebound.projects[0].added,1)
  assert.equal(windows.store.portable.boundDomain(selections[0].projectId),moved.id)
})

test('snapshots require exact target, writable session and owner access',async t=>{
  const {targets,call,access} = device(t)
  const target=targets[0]
  const made=await call('backup-create',{target})
  assert.equal(made.snapshots[0].id,made.id)
  await assert.rejects(call('backup-restore',{target:targets[1],id:made.id}),{code:'not_found'})
  await assert.rejects(call('backup-list',{target:{...target,root:targets[1].root}}),{code:'unavailable'})
  access.readOnly=true
  assert.equal((await call('backup-list',{target})).snapshots.length,1)
  await assert.rejects(call('backup-delete',{target,id:made.id}),{code:'read_only'})
  access.readOnly=false
  access.global=false
  await assert.rejects(call('backup-list',{target}),{code:'unavailable'})
})

test('creating a snapshot from settings preserves older snapshots even for a previous client', async t => {
  const { targets, call } = device(t)
  const target = targets[0]
  const first = await call('backup-create', { target })
  const second = await call('backup-create', { target, retain: 1 })
  assert.deepEqual(new Set(second.snapshots.map((snapshot: { id: string }) => snapshot.id)), new Set([first.id, second.id]))
})
