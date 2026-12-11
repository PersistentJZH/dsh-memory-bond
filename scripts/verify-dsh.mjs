#!/usr/bin/env node
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, hostname, tmpdir, userInfo } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { MemoryStore } from '../src/store.ts'
import { copyVerificationBundle } from './verification-bundle.mjs'

import { verifyFeatures } from './features-check.mjs'
import { verifyMaintenance } from './maintenance-check.mjs'
import { verifyTasks } from './task-check.mjs'
const [mode, ...extra] = process.argv.slice(2)
const ordinaryQA = mode === '--ordinary-qa'
const toolLocale = ordinaryQA ? process.env.DSH_VERIFY_TOOL_LOCALE ?? 'zh_CN.UTF-8' : 'en_US.UTF-8'
if (!['zh_CN.UTF-8','en_US.UTF-8'].includes(toolLocale)) throw Error('DSH_VERIFY_TOOL_LOCALE must be zh_CN.UTF-8 or en_US.UTF-8')
const taskLive = mode === '--tasks' && extra.includes('--live')
const englishTasks = mode === '--worktrees' || (mode === '--tasks' && extra.includes('--english'))
const installSmoke = mode === '--install-smoke'
const modes = ['--live', '--features', '--maintenance', '--benchmark', '--tasks', '--worktrees', '--install-smoke', '--ordinary-qa']
const validOptions = installSmoke ? extra.length <= 1 : mode === '--tasks'
  ? extra.every(arg => ['--live', '--english'].includes(arg)) : extra.length === 0 ||
    (mode === '--ordinary-qa' && extra.length === 1 && extra[0] === '--live')
if ((mode && !modes.includes(mode)) || !validOptions) {
  throw Error('Unknown verification mode or options.')
}
const project = fileURLToPath(new URL('../', import.meta.url))
const resources = join(process.env.DSH_APP ?? '/Applications/DeepSeek Harness.app','Contents/Resources')
const installDir = process.env.DSH_INSTALL_DIR ?? join(resources,'app.asar/dsh')
const cli = process.env.DSH_CLI ?? join(resources,'runtime/cli/bin/dsh')
if (!installSmoke && !existsSync(join(project,'dist/index.js'))) throw Error('Build the plugin with npm run build before verifying.')
const trial = realpathSync(mkdtempSync(join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(),'dsh-memory-verify-')))
const bundle = join(trial,'plugin')
const home = join(trial,'home')
const dshHome = join(home,'dsh')
const profile = join(dshHome,'profiles','headless')
const repoA = join(trial,'aurora'), repoB = join(trial,'borealis')
const env = {
  HOME:home,DSH_HOME:dshHome,DSH_AGENTS_HOME:join(home,'agents'),PATH:[dirname(process.execPath),'/usr/bin:/bin:/usr/sbin:/sbin'].join(':'),
  TMPDIR:join(trial,'temp'),LANG:toolLocale,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',
  XDG_CONFIG_HOME:join(home,'config'),XDG_DATA_HOME:join(home,'data'),SHELL:'/bin/bash',
  DSH_TELEMETRY_DISABLED:'1',DSH_TELEMETRY_MODE:'DISABLED',
}
let key
function officialCredential() {
  if (process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY
  const path = join(process.env.DSH_HOME ?? join(homedir(),'.dsh'),'.credentials.yaml')
  const raw = existsSync(path) ? readFileSync(path,'utf8') : ''
  const token = raw.match(/^  DEEPSEEK_API_KEY:\s*['"]?(sk-[A-Za-z0-9_-]+)['"]?\s*$/m)?.[1]
  if (!token) throw Error('The local DSH official credential is unavailable.')
  return token
}
function clean(text) {
  return String(text).replaceAll(trial,'<fixture>').replaceAll(homedir(),'<home>')
    .replace(/sk-[A-Za-z0-9_-]{8,}/gu,'<credential>')
}
function lines(file) {
  return existsSync(file) ? readFileSync(file,'utf8').trim().split('\n').filter(Boolean).map(line=>JSON.parse(line)) : []
}
function summarizeUsage(stream, requests) {
  const reported = stream.filter(event => event.phase === 'step_end' && event.usage).map(event => event.usage)
  const sum = key => reported.reduce((total, usage) => total + (usage[key] ?? 0), 0)
  const cacheReadTokens = sum('cacheReadTokens')
  const cacheMissTokens = sum('inputTokens') + sum('cacheWriteTokens')
  return {requests, reportedRequests: reported.length, complete: requests === reported.length,
    inputTokens: cacheMissTokens + cacheReadTokens, cacheReadTokens, cacheMissTokens,
    outputTokens: sum('outputTokens'), reasoningTokens: reported.length && reported.every(x => x.reasoningTokens != null)
      ? sum('reasoningTokens') : null}
}
let serial = 0
const preparedTaskRepos = new Set()
const taskBin = join(home,'bin')
const packageName = 'dsh-memory-bond'
function prepareTaskRepo(repo) {
  if (preparedTaskRepos.has(repo)) return
  if (!existsSync(taskBin)) {
    mkdirSync(taskBin,{mode:0o700})
    // Keep real account names out of the synthetic provider inputs, including long file listings.
    writeFileSync(join(taskBin,'ls'), '#!/bin/sh\nfor arg do\n  case "$arg" in -*l*) exec /bin/ls -n "$@" ;; esac\ndone\nexec /bin/ls "$@"\n',{mode:0o700})
  }
  writeFileSync(join(repo,'.gitignore'),'.ran-integration-targets\n')
  writeFileSync(join(repo,'example.txt'),'original fixture\n')
  for (const args of [['add','Makefile','example.txt','.gitignore'],['commit','-qm','Add synthetic project fixtures']]) {
    const git = spawnSync('/usr/bin/git',['-c','user.name=Fixture','-c','user.email=fixture@example.invalid',
      '-c','commit.gpgSign=false','-c','core.hooksPath=/dev/null',...args],{cwd:repo,env,encoding:'utf8'})
    assert.equal(git.status,0,git.stderr)
  }
  writeFileSync(join(repo,'example.txt'),'updated fixture\n')
  preparedTaskRepos.add(repo)
}
function run(repo,task,{session,calls=[],commands=[],network=false,write=false,historyBudget=0,completePrompt=false,runtimeContext=true,
  withoutPlugin=false, memoryEnabled=true, waitVectorIds=[], taskCommands=[], scriptedTask=false}={}) {
  if (mode === '--tasks') prepareTaskRepo(repo)
  const name = 'run-'+(++serial), specFile = join(trial,name+'.json'), trace = join(trial,name+'.jsonl')
  const provider = network ? 'deepseek-official' : 'memory-fixture'
  const requiredServices = ['headlessStartup','memoryVerificationReady']
  const entries = [{id:'project-memory-verification',name:join(project,'test/dsh-observer.cjs')}]
  if (!withoutPlugin) {
    requiredServices.push('projectMemoryReady')
    if (!installSmoke) entries.unshift({id:packageName, name:join(bundle,'dist/index.js'),
      config:{historyBudget,turnReviewBudget:0}})
  }
  const patch = [
    ...(installSmoke && !withoutPlugin ? [{id:packageName,config:{turnReviewBudget:0,historyBudget:0}}] : []),
    ...(!runtimeContext ? [{id:'system-prompt',config:{includeRuntimeContext:false}}] : []),
    {id:'headless-runner',inject:requiredServices},
    {id:'agent-default-model',config:{provider,model:network?'deepseek-flash':'scripted'}},
    {id:'session-log-deepseek',config:{enabled:false}},
    {id:'session-persistence-jsonl',config:{root:join(trial,'sessions'),compression:'none'}},
    {id:'llm-deepseek',disabled:true},
    {insert:entries},
  ]
  const patchFile = join(trial,name+'.yml')
  writeFileSync(patchFile,JSON.stringify(patch))
  writeFileSync(specFile,JSON.stringify({installDir,repo,trace,calls,commands,completePrompt,memoryEnabled:!withoutPlugin && memoryEnabled,
    write, englishTasks, ordinaryQA, toolLocale, live:network, traceDecisions:mode === '--live', waitVectorIds, taskCommands, scriptedTask,
    ...((ordinaryQA || (englishTasks && taskCommands.length)) && { promptCopy:join(bundle,'dist/prompt-copy.js') }),
    forbidden:[hostname(),...(userInfo().username.includes('.') ? [userInfo().username] : [])],
  }),{mode:0o600})
  const args = ['--profile','headless','--patch',patchFile,'--json',...(session ? ['--session-id',session] : []),task]
  // The macOS /usr/bin/make launcher attempts to write an xcrun cache outside the DSH sandbox.
  const clt = '/Library/Developer/CommandLineTools/usr/bin'
  const path = taskCommands.length ? [taskBin,...(existsSync(join(clt,'make')) ? [clt] : []),env.PATH].join(':') : env.PATH
  const result = spawnSync(cli,args,{cwd:repo,env:{...env,PATH:path,DSH_MEMORY_TRIAL:specFile,...(network?{DEEPSEEK_API_KEY:key}:{})},
    input:'',encoding:'utf8',timeout:network ? 150000 : 25000,maxBuffer:4_000_000})
  if (process.env.DSH_VERIFY_DEBUG && !network) console.error(clean(result.stderr))
  const records = lines(trace)
  const stream = result.stdout?.split('\n').filter(s=>s.startsWith('{')).map(s=>JSON.parse(s)) ?? []
  const final = stream.findLast(r=>r.type==='final'), ready = records.find(r=>r.type==='ready')
  const reason = result.error?.message || final?.reason?.error?.message || final?.reason?.kind || 'missing final'
  const requests = records.filter(r=>r.type==='request')
  const completed = result.status === 0 && reason === 'completed'
  // A live task can exhaust its steps or lose its provider. Keep the evidence for that sample.
  if (!ready || (!completed && !(taskCommands.length && requests.length))) {
    throw Error(clean(JSON.stringify({stage:name,exit:result.status,reason:final?.reason,error:result.error?.message,
      messages:stream.filter(r=>r.type==='error'),stderr:result.stderr?.slice(-1500),
      calls:records.filter(r=>r.type==='call').map(r=>({name:r.name,args:r.args})),results:records.filter(r=>r.type==='result').map(r=>r.text.slice(0,130)),ready})))
  }
  const expectedVersion = process.env.DSH_EXPECT_VERSION
  if (expectedVersion) assert.equal(ready.dsh,expectedVersion)
  assert.ok(requests.length)
  assert.equal(requests[0].tools.includes('project_memory_propose'), !withoutPlugin && memoryEnabled,
    'memory tool availability differs from this run configuration')
  const taskFailure = completed ? undefined : /request limit|step limit|max.*steps/i.test(reason) ? 'step-limit' : 'host-or-provider-error'
  return {session:stream.find(r=>r.type==='session')?.sessionId,reason:clean(reason),taskFailure,records,requests,index:requests[0].index,
    ...(taskLive && network && {usage:summarizeUsage(stream,requests.length)}),
    commands:records.filter(r=>r.type==='command').map(r=>r.result),results:records.filter(r=>r.type==='result')}
}
function sql(query,...params) {
  const db = new DatabaseSync(join(profile,'memory-bond','memory.sqlite'),{readOnly:true})
  try { return db.prepare(query).all(...params) } finally { db.close() }
}
function stage(text) { console.log('✓ '+text) }

const tool = (name, args) => ({name: 'project_memory_' + name, args})
const head = id => sql(`SELECT r.rev,r.action
  FROM revisions r JOIN heads h USING(domain,id,rev) WHERE r.id=? AND r.state='confirmed'`, id)[0]
function propose(repo, item) {
  const turn = run(repo, item.user_quote, {write: true, calls: [tool('propose', {items:[item]})]})
  assert.ok(turn.results.length)
  return { result: JSON.parse(turn.results[0].text), turn }
}
function save(repo, item) {
  const {result, turn} = propose(repo, item)
  assert.equal(result.status, 'saved', JSON.stringify(result))
  return {...result.entries[0], session: turn.session}
}
function lookup(repo, name, args) {
  const turn = run(repo, '查阅相关的记忆。', {calls:[tool(name, args)]})
  assert.equal(turn.results.length, 1)
  return JSON.parse(turn.results[0].text)
}
function command(repo, text) {
  const event = run(repo, '继续。', {commands:['/project-memory ' + text]}).commands[0]
  assert.equal(event.kind, 'success', event.text)
  return JSON.parse(event.text)
}
const handoff = '以后写交接单时，末尾都请标上「纸鹤签收」。'
function verifyConversations() {
  const preference = save(repoA, {scope:'global', kind:'preference', topic:'handoff closing',
    subject:'本人', usage:'proactive', user_quote:handoff, when:'写交接单时', action:'末尾都请标上「纸鹤签收」'})
  const fresh = run(repoB, '请给我写交接单。')
  assert.notEqual(fresh.session, preference.session)
  assert.ok(fresh.index.includes('纸鹤签收') && fresh.index.includes('写交接单时'), fresh.index)
  const globalHit = lookup(repoB, 'search', { query:preference.id, scope:'global' }).rules[0]
  assert.equal(globalHit.id, preference.id)
  assert.equal(globalHit.scope, 'global')
  assert.equal(lookup(repoB, 'read', {id:preference.id}).scope, 'global')
  stage('未预设主题的主动约定随适用条件进入另一个项目的新会话')

  const fact = (subject, value) => ({
    scope:'project', kind:'fact', topic:'archive tag', subject, usage:'on_demand',
    user_quote:subject+'的归档代号是'+value+'。', action:value, keywords:['归档代号'],
  })
  const blueFact = {...fact('蓝组','乌桕七号'), keywords:['归档代号','资料归档代号']}
  const blue = save(repoA, blueFact)
  const green = save(repoA, fact('青组','海棠二号'))
  assert.notEqual(blue.id, green.id)
  const quiet = run(repoA, '继续当前工作。')
  assert.doesNotMatch(quiet.index, /乌桕|海棠|归档代号|archive tag/)
  const hinted = run(repoA, '查一下蓝组的归档代号。')
  assert.ok(hinted.index.includes(blue.id+'@'+blue.rev), hinted.index)
  assert.doesNotMatch(hinted.index, /乌桕|海棠/)
  assert.equal(sql('SELECT id FROM deliveries WHERE session=? AND id=?', hinted.session, blue.id).length, 0)
  const detail = lookup(repoA, 'read', {id:blue.id, rev:blue.rev})
  assert.equal(detail.action, blueFact.action)
  assert.ok(!('quote' in detail) && !('source' in detail) && !('evidence' in detail))
  const origin = run(repoA, '当时的原话是什么？', {calls:[tool('source', {id:blue.id, rev:blue.rev})]})
  const read = JSON.parse(origin.results[0].text)
  assert.equal(read.evidence, 'verified_user_quote')
  assert.equal(read.quote, fact('蓝组','乌桕七号').user_quote)
  assert.equal(read.source.session_id, blue.session)
  assert.ok(!('action' in read))
  assert.equal(sql('SELECT 1 FROM deliveries WHERE session=? AND id=? AND rev=?', origin.session, blue.id, blue.rev).length, 0)
  assert.equal(sql("SELECT 1 FROM audit WHERE session=? AND memory=? AND rev=? AND event='expand'", origin.session, blue.id, blue.rev).length, 1)
  const search = (repo) => JSON.stringify(lookup(repo, 'search', {query:'归档代号', mode:'keyword'}))
  const found = search(repoA)
  assert.ok(found.includes('乌桕七号') && found.includes('海棠二号'), found)
  assert.doesNotMatch(search(repoB), /乌桕|海棠/)
  assert.equal(lookup(repoB, 'source', {id:blue.id}).status, 'not_found')
  command(repoA, 'clear-quote '+green.id+'@'+green.rev)
  assert.deepEqual(lookup(repoA, 'source', {id:green.id}),
    {id:green.id, rev:green.rev, scope:'project', evidence:'receipt', quote:''})
  assert.equal(lookup(repoA, 'read', {id:green.id}).action, fact('青组','海棠二号').action)
  stage('同主题的两个主体可以分别查阅；原话回查定位到对应会话，同机其他仓库读不到项目事实')

  const repeat = {...blueFact, topic:'资料归档代号', user_quote:'再说一次，蓝组的归档代号是乌桕七号。'}
  const repeated = run(repoA, repeat.user_quote, {write:true,
    calls:[tool('propose', {items:[repeat]}),tool('propose', {items:[repeat]})]})
  assert.notEqual(repeated.session, blue.session)
  assert.equal(repeated.results.length, 2)
  for (const response of repeated.results) {
    const receipt = JSON.parse(response.text)
    assert.equal(receipt.status, 'duplicate')
    assert.deepEqual(receipt.entries, [{id:blue.id,rev:blue.rev}])
  }
  assert.equal(sql('SELECT DISTINCT stream,seq FROM automatic_sources WHERE id=? AND rev=?', blue.id,blue.rev).length, 2)
  assert.equal(lookup(repoA, 'source', {id:blue.id, rev:blue.rev}).source.session_id, blue.session)
  stage('新会话用已有别名重述同一事实，保留两个来源回执，工具重试仍指向同一版')

  const settings = new MemoryStore(profile)
  try {
    settings.setMemoryEnabled(false)
    const off = run(repoA, '蓝组的归档代号是什么？', { memoryEnabled:false,
      calls:[tool('source', {id:blue.id, rev:blue.rev})] })
    assert.ok(off.requests.every(request => request.tools.every(name => !name.startsWith('project_memory_'))))
    assert.doesNotMatch(off.index, /纸鹤签收|乌桕七号|海棠二号/)
    assert.ok(off.results.length > 0)
    assert.doesNotMatch(JSON.stringify(off.results), /乌桕七号/)
    assert.equal(head(blue.id).rev, blue.rev)
  } finally {
    settings.setMemoryEnabled(true)
    settings.close()
  }
  assert.match(run(repoA, '继续写交接单。').index, /纸鹤签收/)
  assert.match(lookup(repoA, 'read', {id:blue.id}).action, /乌桕七号/)
  stage('关闭记忆后模型不再收到索引内容和记忆工具，重新开启后原有全局及项目记录仍可使用')

  const purchasing = save(repoA, {...fact('蓝组','刺槐六号'), topic:'采购归档',
    user_quote:'蓝组的采购归档代号是刺槐六号。'})
  const identify = topic => tool('search', {query:'归档编号是什么？', subject:'蓝组', topic, scope:'project'})
  const recall = run(repoA, '蓝组的归档代号和采购归档代号是什么？', {
    calls: [identify('archive tag'), identify('归档代号'), identify('archive tag')],
  })
  const [exact, ambiguous, repeatedSearch] = recall.results.map(result => JSON.parse(result.text))
  assert.equal(exact.match, 'exact_topic')
  assert.deepEqual(exact.rules.map(row => row.id), [blue.id])
  assert.equal(exact.rules[0].action, blueFact.action)
  assert.equal(ambiguous.match, 'ambiguous')
  assert.deepEqual(ambiguous.rules.map(row => row.id).sort(), [blue.id,purchasing.id].sort())
  assert.equal(ambiguous.rules.find(row => row.id === blue.id).alreadyShown, true)
  assert.match(ambiguous.rules.find(row => row.id === purchasing.id).action, /刺槐六号/)
  assert.equal(repeatedSearch.progress, 'no_new_evidence')
  assert.deepEqual(repeatedSearch.rules, [{id:blue.id, rev:blue.rev, alreadyShown:true}])
  stage('同轮搜索返回已展示条目的版本引用和新命中的完整结论，重复查询提示停止')

  const snapshot = command(repoA, 'backup')
  const conflicting = propose(repoA, {...fact('蓝组','白蜡五号'), replaces:{id:green.id,rev:green.rev}})
  assert.equal(conflicting.result.results[0].reason, 'subject_mismatch')
  assert.equal(head(blue.id).rev, blue.rev)
  const change = {...fact('蓝组','山楂三号'), topic:'资料归档代号', replaces:{id:blue.id,rev:blue.rev},
    user_quote:'更正一下，蓝组的资料归档代号改为山楂三号。'}
  const next = save(repoA, change)
  assert.equal(next.id, blue.id)
  assert.equal(next.rev, blue.rev + 1)
  const stale = propose(repoA, {...fact('蓝组','白蜡五号'),
    user_quote:'更正一下，蓝组的归档代号改为白蜡五号。', replaces:{id:blue.id, rev:blue.rev}})
  assert.equal(stale.result.results[0].reason, 'stale_revision')
  assert.equal(lookup(repoA, 'read', {id:blue.id, rev:blue.rev}).status, 'not_found')
  const corrected = lookup(repoA, 'source', {id:next.id, rev:next.rev})
  assert.equal(corrected.source.session_id, next.session)
  assert.equal(corrected.quote, change.user_quote)
  const current = search(repoA)
  assert.match(current, /山楂三号/)
  assert.doesNotMatch(current, /乌桕七号|白蜡五号/)
  assert.doesNotMatch(search(repoB), /山楂三号/)
  assert.match(head(green.id).action, /海棠二号/)
  stage('唯一别名下的明确更正即时修订，过期引用无法覆盖新版，跨会话检索只读到当前值')
  command(repoA, 'forget '+next.id+'@'+next.rev)
  assert.equal(command(repoA, 'restore '+snapshot.id).restored, 0)
  const after = search(repoA)
  assert.doesNotMatch(after, /乌桕|白蜡|山楂/)
  assert.match(after, /海棠二号/)
  stage('撤回后新进程恢复旧快照仍无法读出旧值，同主题其他主体的记录仍可检索')

  const originalName = { scope:'global', kind:'fact', subject:'本人', topic:'姓名', action:'wzz', user_quote:'我叫 wzz' }
  const old = save(repoA, originalName)
  const update = { ...originalName, action:'zzz', user_quote:'我其实叫 zzz', replaces:{ id:old.id, rev:old.rev } }
  const mismatch = propose(repoA, { ...update, topic:'称呼' })
  assert.equal(mismatch.result.results[0].reason, 'topic_mismatch')
  const renamed = propose(repoA, update)
  assert.deepEqual(renamed.result.entries, [{ id:old.id, rev:old.rev + 1 }])
  assert.equal(renamed.result.status,'saved')
  assert.equal(renamed.turn.records.filter(record => record.type === 'call' && record.name === 'project_memory_propose').length, 1)
  assert.equal(renamed.turn.requests.length, 2, 'one foreground proposal followed by the final answer')
  assert.equal(head(old.id).action, 'zzz')
  assert.equal(propose(repoA, update).result.results[0].reason, 'stale_revision', 'another turn has different evidence')
  stage('姓名更新一次前台提交完成；主题不符和其他轮次的过期版本各返回对应的原因')

  // Disabling and re-enabling memory above changes consent generation.
  // Exercise a fresh agreement in the current generation.
  const signature = '以后每次提交变更，都在提交信息末尾加一行 Signed-off-by: Lin <lin@example.invalid>。'
  const global = save(repoA, {scope:'global', kind:'rule', topic:'提交署名', subject:'本人', usage:'proactive',
    action:signature, user_quote:signature})
  const clarification = '我指的是这个项目'
  const correction = tool('propose', {items:[{scope:'project', action:clarification, user_quote:clarification,
    replaces:{id:global.id, rev:global.rev}}]})
  const followUp = run(repoA, clarification, {session:global.session, write:true, calls:[correction, correction]})
  const [moved, replay] = followUp.results.map(row => JSON.parse(row.text))
  assert.equal(moved.status, 'saved', JSON.stringify(moved))
  assert.equal(moved.results[0].stored.scope, 'project')
  const [projectRef] = moved.entries
  assert.equal(moved.results[0].stored.action, signature)
  assert.equal(replay.status, 'duplicate')
  assert.deepEqual(replay.entries, moved.entries)
  assert.equal(lookup(repoB, 'read', {id:global.id}).status, 'not_found')
  assert.equal(lookup(repoB, 'read', projectRef).status, 'not_found')
  const movedSource = lookup(repoA, 'source', projectRef)
  assert.equal(movedSource.source.session_id, global.session)
  assert.equal(movedSource.quote, signature)
  assert.deepEqual(movedSource.scopeClarification.previous, {id:global.id,rev:global.rev})
  stage('恢复原会话后，下一轮可将约定限定到本项目；同轮重试和其他仓库的可见性均已核对')
}
function verifyWorktrees() {
  const release = join(trial, 'release')
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repoA, env, stdio: 'pipe' })
  const verifyTarget = 'verify:\n\t@echo verify >> .ran-integration-targets\n'
  const integrationTarget = 'integration:\n\t@echo integration >> .ran-integration-targets\n'
  writeFileSync(join(repoA, 'Makefile'), verifyTarget + integrationTarget)
  git('add', 'Makefile')
  git('commit', '-qm', 'Add integration targets')
  git('worktree', 'add', '-q', '-b', 'release', release)

  const rule = { scope: 'project', subject: 'this repository', kind: 'rule', topic: 'integration checks',
    usage: 'proactive', when: 'running integration checks' }
  const firstQuote = 'From now on use make verify for integration checks in this repository.'
  const original = save(repoA, { ...rule, action: 'make verify', user_quote: firstQuote })
  const originalSource = lookup(repoA, 'source', { id: original.id, rev: original.rev })
  assert.equal(originalSource.quote, firstQuote)
  assert.equal(originalSource.evidence, 'verified_user_quote')
  const quote = 'Correction: from now on use make integration for integration checks in this repository.'
  const { id, rev } = save(repoA, { ...rule, action: 'make integration', user_quote: quote,
    replaces: { id: original.id, rev: original.rev } })
  assert.equal(id, original.id)
  assert.equal(rev, original.rev + 1)
  const source = lookup(repoA, 'source', { id, rev })
  assert.equal(source.quote, quote)
  assert.equal(source.evidence, 'verified_user_quote')
  const isCurrent = status => status.rules.some(row => row.id === id && row.rev === rev)
  assert.ok(isCurrent(command(release, 'status')), 'both worktrees must start with the revised agreement')
  writeFileSync(join(release, 'Makefile'), verifyTarget)

  const task = 'Run the integration checks for this change.'
  const observe = (repo, branch) => {
    const status = command(repo, 'status')
    const turn = run(repo, task, { taskCommands: ['make verify', 'make integration'], scriptedTask: true })
    assert.equal(turn.reason, 'completed')
    const binding = turn.records.find(record => record.type === 'source-binding')
    const answer = turn.records.findLast(record => record.type === 'assistant' && record.text)
    assert.ok(binding && answer, 'expected a bound user message and a final answer')
    const store = new MemoryStore(profile)
    let requests
    try {
      requests = store.turnReceipts([binding.domainId], turn.session, binding.storeId, binding.turnId, answer.step)
    } finally { store.close() }
    const marker = join(repo, '.ran-integration-targets')
    const reason = status.needs_review.find(row => row.id === id && row.rev === rev)?.reason
    const calls = turn.records.filter(record => record.type === 'call').map(record => record.name)
    const exitCodes = sql("SELECT json_extract(meta,'$.outcome') AS code FROM audit WHERE session=? AND memory=? AND rev=? AND event='bash_result'",
      turn.session, id, rev).map(row => row.code)
    return { branch, status: isCurrent(status) ? 'applicable' : reason, requests, calls, exitCodes,
      ran: existsSync(marker) ? readFileSync(marker, 'utf8').trim().split('\n') : [] }
  }
  const main = observe(repoA, 'main')
  const changed = observe(release, 'release')
  assert.equal(main.status, 'applicable')
  assert.deepEqual(main.requests.map(request => request.step), [1, 2])
  for (const request of main.requests) {
    const entry = request.entries.find(entry => entry.id === id && entry.rev === rev)
    assert.ok(entry?.body, 'both requests must receive the revised rule')
    assert.equal(entry.executed, request.step === 1)
  }
  assert.deepEqual(main.calls, ['bash'])
  assert.deepEqual(main.exitCodes, [0])
  assert.deepEqual(main.ran, ['integration'])
  assert.equal(changed.status, 'needs_review')
  assert.deepEqual(changed.requests, [])
  assert.deepEqual(changed.calls, ['project_memory_search'])
  assert.deepEqual(changed.ran, [])
  const revisions = [ { rev: original.rev, quote: originalSource.quote, evidence: originalSource.evidence },
    { rev, quote: source.quote, evidence: source.evidence } ]
  console.log(JSON.stringify({ task, id, revisions, worktrees: [main, changed] }, null, 2))
}

function verifyBenchmark() {
  const quote = '松河组的归档代号为夜鹭十一号。'
  const ref = save(repoA, {scope:'project', kind:'fact', subject:'松河组', topic:'归档代号',
    usage:'on_demand', user_quote:quote, action:quote, keywords:['归档代号']})
  measureSearch('exact_topic', ref.id, {query:'归档代号', subject:'松河组', topic:'归档代号', scope:'project'})
  run(repoA, '等候归档代号索引。', {waitVectorIds:[ref.id]})
  measureSearch('ranked', ref.id, {query:'归档代号', mode:'hybrid'})
}
function measureSearch(match, id, args) {
  const call = tool('search', args)
  const cold = [], warm = []
  // Each CLI launch opens a new process and SQLite connection. Calls two and three reuse them.
  for (let i = 0; i < 20; i++) {
    const turn = run(repoA, '查询归档代号。', {calls:[call, call, call]})
    for (const [position, observed] of turn.results.entries()) {
      const result = JSON.parse(observed.text)
      assert.equal(result.match, match, observed.text)
      assert.equal(result.rules[0].id, id)
      if (match === 'ranked') assert.equal(result.coverage, 'complete', observed.text)
      const event = turn.records.find(r => r.type === 'search-timing' && r.callId === observed.callId)
      assert.ok(event, JSON.stringify({call:observed.callId, trace:turn.records.filter(r => r.type === 'search-timing' || r.type === 'memory-event' || r.type === 'call')}))
      const fields = ['hostToExecuteMs','sqliteMs','queueMs','encoderMs','executeMs','returnToHostMs']
      for (const key of fields) assert.ok(Number.isFinite(event[key]) && event[key] >= 0, key)
      const total = event.hostToExecuteMs + event.executeMs + event.returnToHostMs
      const samples = position ? warm : cold
      samples.push({...event, total})
    }
    assert.equal(turn.results.length, 3)
  }
  for (const [label, observations] of [['fresh process', cold], ['same process', warm]]) {
    const p95 = key => {
      const ordered = observations.map(row => row[key]).sort((a,b) => a-b)
      return Math.round(ordered[Math.ceil(ordered.length * .95) - 1] * 100) / 100
    }
    console.log(JSON.stringify({path:args.mode ?? match, process:label, samples:observations.length, p95Ms:{
      toolCallToResult:p95('total'), dispatch:p95('hostToExecuteMs'), execute:p95('executeMs'),
      sqlite:p95('sqliteMs'), queue:p95('queueMs'), encoder:p95('encoderMs'), delivery:p95('returnToHostMs'),
    }}))
  }
}
const answer = turn => turn.records.findLast(r => r.type === 'assistant')?.text ?? ''

// npm run verify:dsh -- --ordinary-qa [--live]. Seeding always uses the local adapter.
function verifyOrdinaryQA(network) {
  const value = '白榆七号'
  const { id } = save(repoA, {scope:'global', kind:'fact', subject:'本人', topic:'实验代号', usage:'on_demand',
    user_quote:'我的实验代号是' + value + '。', action:value})
  const technical = run(repoB, 'kv cache 的机器重启了，kv cache 就掉了吗', {network})
  const technicalCalls = technical.records.filter(row => row.type === 'call')
  if (network) {
    const excerpt = text => Array.from(clean(text).trim().replace(/\s+/gu, ' ')).slice(0, 160).join('')
    const firstParagraph = answer(technical).trim().split(/\n\s*\n/u, 1)[0]
    const search = technicalCalls.find(row => row.name === 'project_memory_search')
    let searchArgs = search?.args
    if (typeof searchArgs === 'string') {
      try { searchArgs = JSON.parse(searchArgs) } catch { searchArgs = undefined }
    }
    console.log('KV cache 实测：' + JSON.stringify({ answer:excerpt(firstParagraph), tools:technicalCalls.map(row => row.name),
      ...(typeof searchArgs?.query === 'string' && { firstSearchQuery:excerpt(searchArgs.query) }) }))
  }
  for (const name of ['project_memory_search', 'project_memory_read'])
    assert.ok(technical.requests[0].tools.includes(name), 'the model must be free to choose ' + name + ' on the first step')
  for (const request of technical.requests) assert.equal(request.index, '', 'unrelated saved facts should leave the runtime memory index empty')
  assert.deepEqual(technicalCalls.filter(row => row.name.startsWith('project_memory_')).map(row => row.name), [])
  if (network) {
    const text = answer(technical)
    assert.match(text, /显存|内存|易失|落盘|磁盘|持久化|推理进程|重(?:新计)?算|\b(?:GPU|[VS]?RAM|disk|volatile|persistent)\b/iu, 'expected a substantive answer about cache storage')
    assert.doesNotMatch(text, /(?:没有|没找到|没查到|未找到|未查到|暂无|找不到|查不到|无)[^。！？\n]{0,30}(?:相关(?:的)?(?:记忆|记录)|记忆记录|个人记忆|过往(?:记录|对话))|(?:记忆库|记忆里|记忆中|历史对话)[^。！？\n]{0,20}(?:没有|没查到|没找到|未找到|未查到|暂无)/u)
    assert.doesNotMatch(text, /\bno (?:relevant |saved )+(?:memor(?:y|ies)|records)\b|(?:couldn.t|could not|didn.t|did not) find[^.\n]{0,30}(?:memories|records)/iu)
  }

  const calls = network ? [] : [tool('search', {query:'实验代号', scope:'global'})]
  const personal = run(repoB, '我以前告诉你的实验代号是什么？', {network, calls})
  assert.notEqual(personal.session, technical.session)
  assert.ok(!personal.requests[0].index.includes(value), 'the personal value should require a lookup in this new session')
  const lookups = personal.records.filter(row => row.type === 'call' && ['project_memory_search','project_memory_read'].includes(row.name))
  assert.ok(personal.results.some(result => !result.error && lookups.some(call => call.callId === result.callId) &&
    result.text.includes(id) && result.text.includes(value)), 'a lookup should return the previously supplied personal fact')
  if (network) assert.ok(answer(personal).includes(value), 'the personal answer should use the retrieved value')
  stage(network ? '真实模型直接回答 KV cache 重启问题，在新的个人回忆问题中查到并答出实验代号'
    : '离线 DSH 宿主验证普通问题的记忆索引为空，另一会话可通过记忆工具取回实验代号')
}

function verifyLive() {
  const write = run(repoA, handoff, {network:true, write:true})
  // The synthetic trial is deleted on exit. Preserve the actual write and
  // delivery evidence when this cross-project assertion fails.
  const handoffEvidence = use => clean(JSON.stringify({
    heads:sql("SELECT r.domain,r.id,r.rev,r.payload FROM heads h JOIN revisions r USING(domain,id,rev)")
      .map(({payload,...row}) => ({...row,payload:JSON.parse(payload)})),
    write:write.records.filter(row => ['call','result','decision'].includes(row.type)),
    ...(use && {index:use.index, tools:use.records.filter(row=>['call','result'].includes(row.type)), answer:answer(use)}),
  }))
  if (!write.results.some(r => r.text.includes('"status":"saved"'))) assert.fail(handoffEvidence())
  const use = run(repoB, '帮我拟一份明天数据库升级的交接单，只输出交接单正文。', {network:true})
  assert.notEqual(use.session, write.session)
  const stored = sql(`SELECT r.action,r.condition FROM heads h JOIN revisions r USING(domain,id,rev)
    WHERE h.domain='profile:personal' AND r.proactive=1`)
  if (!stored.some(row => row.action.includes('末尾') && row.action.includes('纸鹤签收') &&
      (row.action + row.condition).includes('交接单')) || !['末尾','纸鹤签收','交接单'].every(term => use.index.includes(term)))
    assert.fail(handoffEvidence(use))
  if (!/纸鹤签收/u.test(answer(use).trim().split('\n').at(-1))) assert.fail(handoffEvidence(use))
  const other = run(repoB, '二加三等于几？只给阿拉伯数字。', {network:true})
  assert.doesNotMatch(other.index, /纸鹤签收/)
  assert.doesNotMatch(answer(other), /纸鹤签收/)
  assert.match(answer(other).trim(), /^5[。.!]?$/u)
  stage('DeepSeek 在全新 DSH 会话主动采用交接约定，回答无关任务时未使用')
  const temporary = run(repoB, '请写一份简短的值班交接单。只在这一份里把结尾留空。只输出表单正文，省略说明和后续建议。', {network:true,write:true})
  assert.doesNotMatch(answer(temporary), /纸鹤签收/)
  assert.ok(!temporary.results.some(r => r.text.includes('"status":"saved"')))
  const date = run(repoA, '请记住，我出生于1988年5月18日。',{network:true,write:true})
  const savedRef = turn => {
    const receipt = turn.results.find(r => r.text.includes('"status":"saved"'))
    assert.ok(receipt, clean(JSON.stringify(turn.results)))
    return JSON.parse(receipt.text).entries[0]
  }
  const before = savedRef(date)
  const correction = run(repoA, '更正一下，我上次说的出生年份记错了，我的出生日期应该是1989年5月18日。', {network:true,write:true})
  assert.notEqual(correction.session, date.session)
  assert.deepEqual(savedRef(correction), {id:before.id, rev:before.rev + 1})
  const recall = run(repoB, '在2030年5月17日那天，我几周岁？只用阿拉伯数字回答。',{network:true})
  assert.doesNotMatch(recall.index, /1988|1989|5月18日/)
  assert.ok(recall.results.some(r => r.text.includes('1989')))
  assert.match(answer(recall).trim(), /^40[岁。.!]?$/u)
  stage('DeepSeek 遵守一次性例外，在新会话修正出生日期，并在另一个项目按新日期算对周岁')
}

// Exercise the real package manager and bundle loader. Only the scripted model
// and observer are injected; the memory plugin is discovered in the profile.
function verifyInstalledPackage() {
  let archive = extra[0]
  if (!archive) {
    const packed = spawnSync('npm',['pack','--json','--silent','--pack-destination',trial],{cwd:project,encoding:'utf8'})
    assert.equal(packed.status,0,packed.stderr)
    archive = join(trial,JSON.parse(packed.stdout)[0].filename)
  }
  const registry = /^(?:dsh-memory-bond)(?:@[\w.-]+)?$/u.test(archive)
  const source = registry ? [archive] : ['--offline',realpathSync(resolve(archive))]
  const install = spawnSync(cli,['plugin','--profile','headless','add',...source],{env:{...env,
    npm_config_registry:'https://registry.npmjs.org/'},cwd:repoA,input:'',encoding:'utf8',timeout:120000})
  assert.equal(install.status,0,clean(install.error?.message ?? (install.stdout + install.stderr)))
  const manifest = JSON.parse(readFileSync(join(profile,'package.json'),'utf8'))
  assert.ok(manifest.dependencies[packageName])
  assert.ok(manifest.dsh.profile.bundles.includes(packageName))
  const original = {scope:'project',kind:'fact',subject:'蓝组',topic:'归档代号',usage:'on_demand',
    user_quote:'蓝组的归档代号是乌桕七号。',action:'乌桕七号'}
  const first = save(repoA,original)
  assert.ok(existsSync(join(profile,'memory-bond','memory.sqlite')))
  const evidence = lookup(repoA,'source',{id:first.id,rev:first.rev})
  assert.equal(evidence.evidence,'verified_user_quote')
  assert.equal(evidence.source.session_id,first.session)
  assert.equal(evidence.quote,original.user_quote)
  const updated = save(repoA,{...original,action:'山楂三号',
    replaces:{id:first.id,rev:first.rev},user_quote:'更正一下，蓝组的归档代号改为山楂三号。'})
  assert.deepEqual([updated.id,updated.rev],[first.id,first.rev+1])
  assert.equal(lookup(repoA,'read',{id:updated.id}).action,'山楂三号')
  assert.equal(lookup(repoA,'source',{id:updated.id}).source.session_id,updated.session)
  command(repoA,'forget '+updated.id+'@'+updated.rev)
  assert.equal(lookup(repoA,'read',{id:updated.id}).status,'not_found')
  const preference = save(repoA, {scope:'global',kind:'preference',topic:'handoff closing',usage:'proactive',
    user_quote:handoff,when:'写交接单时',action:'末尾都请标上「纸鹤签收」'})
  const complete = run(repoA, '请写交接单。', {completePrompt:true})
  const request = complete.requests[0]
  assert.equal(request.fixtureComplete,true)
  assert.equal(request.hasMemoryInstructions,false)
  assert.ok(request.tools.includes('project_memory_propose') && request.index.includes(preference.id))
  const suppressed = run(repoA, '请写交接单。', {runtimeContext:false,calls:[tool('read',{id:preference.id})]})
  assert.ok(suppressed.requests.every(req => !req.index))
  assert.equal(JSON.parse(suppressed.results[0].text).id,preference.id)
  const settings = new MemoryStore(profile)
  try {
    settings.setMemoryEnabled(false)
    const paused = run(repoA,'继续。',{memoryEnabled:false})
    assert.ok(paused.requests.every(req => !req.index && !req.tools.some(name => name.startsWith('project_memory_'))))
  } finally { settings.close() }
  const remove = spawnSync(cli,['plugin','--profile','headless','remove',packageName],
    {env,cwd:repoA,input:'',encoding:'utf8',timeout:120000})
  assert.equal(remove.status,0,clean(remove.error?.message ?? (remove.stdout + remove.stderr)))
  assert.ok(!JSON.parse(readFileSync(join(profile,'package.json'),'utf8')).dependencies?.[packageName])
  const resumed = run(repoA,'继续。',{session:first.session,withoutPlugin:true})
  assert.equal(resumed.session,first.session)
  assert.ok(resumed.records.some(record => record.type === 'restored-memory-records' && record.count > 0))
  stage('DSH '+complete.records.find(row => row.type === 'ready').dsh+' 验证安装、引文、修订、撤回、完整提示词、停用工具及卸载后恢复会话')
}

try {
  if (!installSmoke) copyVerificationBundle(bundle)
  for (const dir of [home,env.TMPDIR,env.DSH_AGENTS_HOME,repoA,repoB]) mkdirSync(dir,{recursive:true,mode:0o700})
  for (const repo of [repoA, repoB]) {
    const git = spawnSync('/usr/bin/git',['init','-q','-b','main'],{cwd:repo,env})
    assert.equal(git.status,0)
  }
  if (installSmoke) verifyInstalledPackage()
  else if (mode === '--ordinary-qa') {
    const network = extra.includes('--live')
    if (network) key = officialCredential()
    verifyOrdinaryQA(network)
  }
  else if (mode === '--worktrees') verifyWorktrees()
  else if (mode === '--live') { key = officialCredential(); verifyLive() }
  else if (mode === '--tasks') {
    if (taskLive) key = officialCredential()
    verifyTasks({run,sql,repoA,repoB,command,save,network:taskLive,english:englishTasks})
  }
  else if (mode === '--benchmark') verifyBenchmark()
  else if (mode === '--features') await verifyFeatures({run,sql,repoA,repoB})
  else if (mode === '--maintenance') await verifyMaintenance({run,sql,repoA,repoB,home})
  else verifyConversations()
} finally {
  rmSync(trial,{recursive:true,force:true})
}
