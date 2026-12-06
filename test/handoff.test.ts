import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { skipsAutomaticMemory } from '../src/automatic.ts'
import { handoffDispatcher } from '../src/handoff.ts'
import type { Agent, Host, HostEvent, Session } from '../src/host.ts'
import { ProjectMemory } from '../src/service.ts'
import { MemoryStore } from '../src/store.ts'
import { tempDirectory } from './temp-directory.ts'

type SummaryInput = {excerpts:{role:string; seq:number; text:string}[]; checks:{seq:number; result:string; command:string}[]}
function fixture(t: TestContext, summarize?: (input: SummaryInput) => unknown) {
  const profile = tempDirectory('handoff-')
  const repo = join(profile, 'repo'), other = join(profile, 'other'), subdir = join(repo, 'src')
  function git(...args: string[]) { execFileSync('git', ['-C', repo, ...args], {stdio:'ignore'}) }
  mkdirSync(repo); mkdirSync(other); mkdirSync(subdir)
  git('init','-q','-b','main')
  git('-c','user.name=Fixture','-c','user.email=test@example.invalid','commit','--allow-empty','-qm','one')
  const agents = new Map<string, Agent>(), dirs = new Map<string, string>()
  const access = { blocked: '', readOnly: false }
  function session(id: string, cwd = repo) {
    const events: HostEvent[] = []
    const session: Session = {id, header:{cwd,createdAt:Date.now()}, inheritedEventCount:0, snapshotEvents:() => events}
    const agent = {id,session,model:{current:() => ({provider:'test',model:'summary'})}}
    agents.set(id, agent); dirs.set(id, cwd)
    function append(type: string, data: HostEvent['data'], extra?: Partial<HostEvent>) {
      const seq=events.length
      events.push({type,data,seq,...extra});return seq
    }
    function turn(n: number, request: string, answer: string) {
      append('turn/start',{turn:n})
      append('user/message',{source:{kind:'user'},content:[{type:'text',text:request}]})
      const seq=append('assistant/message',{turn:n,step:1,message:{role:'assistant',content:[{type:'text',text:answer}]}})
      append('turn/end',{turn:n})
      return seq
    }
    function cd(path: string) { dirs.set(id,path);append('working-directory/change',{cwd:path}) }
    return {agent,events,append,turn,cd}
  }
  const sdk = {createUserMessage:(value:object) => value, BlockAssembler:class {
    seen:{type:string;text?:string}[] = []
    push(chunk:{type:string;block?:{type:string;text?:string}}) { if (chunk.block) this.seen.push(chunk.block) }
    blocks() { return this.seen }
  }}
  const llm = summarize && {async *stream(request:{messages:{content:{text:string}[]}[]}) {
    const result = await summarize(JSON.parse(request.messages[0].content[0].text))
    yield {type:'block-end', block:{type:'text',text:typeof result === 'string' ? result : JSON.stringify(result)}}
    yield {type:'finish', reason:{kind:'stop'}}
  }}
  const host = {agents, workingDirectory:{get:(s: Session)=>dirs.get(s.id)},
    get:(key:string) => key==='sandboxPolicy' ? {resolve:()=>({mode:access.readOnly?'read-only':'write'})}
      : key==='remoteAccess' ? {allows:(query:{id?:string})=>query.id!==access.blocked}:key==='llm' ? llm : undefined,
    logger:{warn(){}}, emit(){} } as unknown as Host
  const memory = new ProjectMemory(host,profile,{nonGitRoots:[other]},()=>0)
  t.after(()=>memory.store.close())
  const dispatch=handoffDispatcher(memory, sdk)
  const call = (method:string,agent:Agent,input:Record<string,unknown>={})=>
    dispatch('handoff-'+method,agent,input,new AbortController().signal)
  return {profile,repo,other,subdir,session,call,memory,access,git}
}

test('a draft uses observed commands across local turns, excludes other projects and inherited history, and saves only after review', async t => {
  const f=fixture(t), origin=f.session('origin'), target=f.session('target'), foreign=f.session('foreign',f.other)
  function bash(turn:number, command:string, output:string, bind=true) {
    const callId='call-'+origin.events.length
    const call=origin.append('tool/call',{turn,step:1,name:'bash',callId,arguments:JSON.stringify({command})})
    origin.append('tool/result',{turn,step:1,message:{role:'tool',toolCallId:callId,source:{kind:'tool',callId},isError:true,
      content:[{type:'text',text:output}]}},{surfaceOp:'append',sourceEventSeqs:bind?[call]:[]})
  }
  origin.append('turn/start',{turn:1});bash(1,'old inherited command','old');origin.append('turn/end',{turn:1})
  origin.agent.session.inheritedEventCount=origin.events.length
  origin.cd(f.subdir)
  origin.append('turn/start',{turn:2});bash(2,'npm test','Second assertion failed');bash(2,'unbound','invented',false)
  origin.append('turn/end',{turn:2})
  origin.cd(f.other);origin.append('turn/start',{turn:3});bash(3,'foreign command','foreign');origin.append('turn/end',{turn:3})
  origin.cd(f.repo)
  origin.turn(4,'Check the exports','Next step: compare the temporary paths.')
  const draft=await f.call('draft',origin.agent)
  assert.ok(draft.basis && draft.hasConversation)
  assert.deepEqual(draft.checks?.map(c=>[c.command,c.result,c.workdir]),[['npm test','Second assertion failed','src']])
  assert.deepEqual(await f.call('list',target.agent),{cards:[]})
  const notes={goal:'Check the exports',next:'Compare the temporary paths.',attempts:'',blocker:''}
  const input={id:draft.id,basis:draft.basis,notes,checkSeq:draft.checkSeq,agreements:[]}
  await assert.rejects(f.call('save',origin.agent,{...input,checkSeq:999}),{code:'handoff_changed'})
  await f.call('save',origin.agent,input)
  await f.call('save',origin.agent,input)
  const list = await f.call('list',target.agent)
  assert.deepEqual(list.cards?.map(({saved, ...row}) => row), [{
    id:draft.id, source:'origin', goal:'Check the exports', next:notes.next, branch:'main',
  }])
  assert.ok(list.cards![0].saved > 0)
  assert.deepEqual(await f.call('list',target.agent,{countOnly:true}),{count:1})
  assert.deepEqual(await f.call('list',foreign.agent),{cards:[]})
  await assert.rejects(f.call('read',foreign.agent,input),{code:'not_found'})
  f.access.blocked=origin.agent.id
  assert.deepEqual(await f.call('list',target.agent),{cards:[]})
  assert.deepEqual(await f.call('list',target.agent,{countOnly:true}),{count:0})
  await assert.rejects(f.call('read',target.agent,input),{code:'unavailable'})
  f.access.blocked='';f.access.readOnly=true
  await assert.rejects(f.call('archive',target.agent,input),{code:'read_only'})
  f.access.readOnly=false
  f.git('switch','-qc','other')
  await assert.rejects(f.call('save',origin.agent,input),{code:'handoff_changed'})
  const changed=await f.call('read',target.agent,input)
  assert.ok('card' in changed && changed.mismatch)
  assert.equal(changed.card?.position.branch,'main')
  assert.equal(changed.position?.branch,'other')
  await assert.rejects(f.call('input',target.agent,{...input,position:changed.position}),{code:'handoff_changed'})
  const prepared=await f.call('input',target.agent,{...input,position:changed.position,acceptDiff:true})
  assert.ok(prepared.text?.includes('Current checkout differs'))
  assert.match(prepared.text,/npm test/)
  assert.equal(skipsAutomaticMemory(prepared.text),true)
  f.git('-c','user.name=Fixture','-c','user.email=test@example.invalid','commit','--allow-empty','-qm','two')
  await assert.rejects(f.call('input',target.agent,{...input,position:changed.position,acceptDiff:true}),{code:'handoff_changed'})
  const sibling=new MemoryStore(f.profile)
  try { assert.equal(sibling.handoffs.list(f.memory.domainOf(origin.agent.session)!.id).length,1) } finally { sibling.close() }
  await f.call('archive',target.agent,input)
  await f.call('archive',target.agent,input)
  assert.deepEqual(await f.call('list',target.agent),{cards:[]})
})

test('an interrupted operation is disclosed as a command record and a draft can be copied without saving', async t => {
  const f = fixture(t), source = f.session('source'), receiver = f.session('receiver')
  source.turn(1, 'A personal introduction.', 'Welcome.')
  const empty = await f.call('draft', source.agent)
  assert.equal(empty.hasConversation, true)
  await assert.rejects(f.call('suggest',source.agent,{basis:empty.basis}),{code:'handoff_model_unavailable'})
  source.append('turn/start', {turn:2})
  function record(command: string, output: string, isError: boolean) {
    const callId = 'call-' + source.events.length
    const seq = source.append('tool/call', {name:'bash', turn:2, step:1, callId, arguments:JSON.stringify({command})})
    source.append('tool/result', {turn:2, step:1, message:{role:'tool', source:{kind:'tool',callId},
      toolCallId:callId, isError, content:[{type:'text',text:output}]}}, {surfaceOp:'append',sourceEventSeqs:[seq]})
  }
  record('npm test', 'Assertion failed. Expected the following log line:\nError: tool call aborted', true)
  record('echo diagnostic', 'Error: tool call aborted', false)
  record('git push origin main', 'Error: tool call aborted', true)
  source.append('turn/end', {turn:2})
  const draft = await f.call('draft', source.agent)
  assert.deepEqual(draft.checks?.map(check => check.outcome), ['interrupted', 'returned', 'failed'])
  assert.equal(draft.checkSeq, draft.checks![0].seq)
  const payload = {id:draft.id, basis:draft.basis, checkSeq:draft.checkSeq, agreements:[],
    notes:{goal:'Publish the fix', next:'Check the remote ref first', blocker:'', attempts:''}}
  f.access.readOnly = true
  const preview = await f.call('preview', source.agent, payload)
  assert.match(preview.text!, /Recorded command: git push origin main/)
  assert.match(preview.text!, /Command output \(interrupted\)/)
  assert.doesNotMatch(preview.text!, /Last verification/)
  const without = await f.call('preview', source.agent, {...payload, checkSeq:null})
  assert.doesNotMatch(without.text!, /git push/)
  assert.deepEqual(await f.call('list', receiver.agent, {countOnly:true}), {count:0})
  await assert.rejects(f.call('save', source.agent, payload), {code:'read_only'})
  await assert.rejects(f.call('preview', source.agent, {...payload, basis:'stale'}), {code:'handoff_changed'})
  f.access.readOnly = false
  await f.call('save', source.agent, payload)
  const saved = await f.call('read', receiver.agent, {id:payload.id, language:'zh'})
  assert.match(saved.text!, /命令输出（已中止）/)
  assert.equal(saved.card?.check?.outcome, 'interrupted')
})

test('a generated goal comes from the model even when recent user messages are pasted terminal output', async t => {
  const request = '帮我发布到 npm 并核对 alpha 标签', log = 'npm notice Your package is being processed.\n+ example@0.3.0-alpha.0'
  const update = '注册表已列出这个版本，alpha 标签还未核对。'
  const notes = {goal:'发布 example 并核对预发布标签', attempts:'注册表已列出预发布版本。', blocker:'', next:'核对 alpha 标签是否指向刚发布的版本。'}
  let calls = 0
  const f = fixture(t, evidence => {
    calls++
    assert.equal(evidence.excerpts[0].text, request)
    assert.ok(evidence.excerpts.some(e => e.role === 'user' && e.text === log))
    const pending = evidence.excerpts.find(e => e.role === 'assistant' && e.text === update)
    assert.ok(pending)
    assert.ok(!evidence.excerpts.some(e => e.text.includes('excluded evidence')))
    return {status:'task', ...notes, goal:calls === 1 ? log : notes.goal,
      request:{seq:evidence.excerpts[0].seq, quote:request}, pending:{seq:pending.seq, quote:'alpha 标签还未核对'}}
  })
  const origin = f.session('publish')
  origin.turn(1, request, '正在核对发布信息。')
  for (let turn=2; turn<16; turn++) origin.turn(turn, '看一下进度', '仍在等待。')
  origin.turn(16, '不要记住 excluded evidence', 'excluded evidence')
  origin.turn(17, log, update)
  const draft = await f.call('draft', origin.agent)
  assert.equal(draft.notes, undefined)
  assert.equal(calls, 0)
  const result = await f.call('suggest', origin.agent, {basis:draft.basis, language:'zh'})
  assert.equal(calls, 2, 'a multiline goal is regenerated from the evidence')
  assert.deepEqual(result.notes, notes)
  const card = {id:draft.id, basis:draft.basis, checkSeq:null, agreements:[], notes:result.notes}
  await f.call('save', origin.agent, card)
  const saved = await f.call('read', origin.agent, {id:draft.id,language:'zh'})
  assert.ok(saved.text?.includes(notes.goal))
  assert.ok(saved.text?.includes(notes.next))
  assert.doesNotMatch(saved.text!, /npm notice/)
})

test('a settled request has no card, but the user can take up a suggested follow-up in a later turn', async t => {
  const notes = {goal:'更新出发当天的行李建议',next:'用明天的预报更新行李建议。',attempts:'天气已加入页面。',blocker:''}
  let reply:unknown = {status:'no_task'}
  const f = fixture(t, () => {
    if (reply instanceof Error) throw reply
    return reply
  })
  const origin = f.session('weather')
  const empty = await f.call('draft', origin.agent)
  assert.equal(empty.hasConversation, false)
  origin.turn(1, '加一个天气信息', '已把天气加到阳朔攻略，出发前建议再确认一次。')
  let draft = await f.call('draft', origin.agent)
  const generate = () => f.call('suggest', origin.agent, {basis:draft.basis})
  assert.equal((await generate()).notes, null)
  const user = '那就明天用新预报更新行李建议。'
  const answer = origin.turn(2, user, '明天更新，今天的行程页已完成。')
  await assert.rejects(generate(), {code:'handoff_changed'})
  draft = await f.call('draft', origin.agent)
  const request = {seq:answer - 1, quote:user}, pending = {seq:answer, quote:'明天更新'}
  reply = {status:'task', ...notes, request, pending}
  assert.deepEqual((await generate()).notes, notes)
  for (const invalid of [{request:pending}, {pending:{seq:answer, quote:user}}, {next:''}]) {
    reply = {status:'task', ...notes, request, pending, ...invalid}
    await assert.rejects(generate(), {code:'handoff_generation_failed'})
  }
  const blank = {id:draft.id, basis:draft.basis, checkSeq:null, agreements:[], notes:{...notes, next:'  '}}
  for (const method of ['preview','save']) await assert.rejects(f.call(method, origin.agent, blank), {code:'handoff_notes_required'})
  reply = {goal:'', next:'', attempts:'', blocker:''}
  await assert.rejects(generate(), {code:'handoff_generation_failed'})
  reply = new Error('provider unavailable')
  await assert.rejects(generate(), {code:'handoff_generation_failed'})
  assert.deepEqual(await f.call('list', origin.agent), {cards:[]})
})

test('a previously saved card without an outstanding step can still be read and archived', async t => {
  const f = fixture(t), origin = f.session('previous')
  const draft = await f.call('draft', origin.agent)
  const notes = {goal:'Previous release', next:'', attempts:'Verified the release.', blocker:''}
  f.memory.store.handoffs.save(f.memory.rootDomain(origin.agent, true).id, {
    id:draft.id!, session:origin.agent.id, stream:f.memory.storeId(origin.agent.session), anchor:null,
    position:draft.position!, notes, check:null, agreements:[],
  })
  const saved = await f.call('read', origin.agent, {id:draft.id})
  assert.deepEqual(saved.card?.notes, notes)
  assert.doesNotMatch(saved.text!, /Next step/)
  await f.call('archive', origin.agent, {id:draft.id})
  assert.deepEqual(await f.call('list', origin.agent), {cards:[]})
})

test('the model can ground unfinished work in a recorded result alongside a standing agreement', async t => {
  const notes = {goal:'Push the prepared fix', attempts:'The push was interrupted.', next:'Check whether the remote received the commit.', blocker:''}
  const f = fixture(t, ({excerpts, checks}) => {
    const request = excerpts.find(e => e.text === 'Please push the prepared fix.')
    if (!request) return {status:'no_task'}
    assert.deepEqual(checks.map(c => c.command), ['git status','git push'])
    const failure = checks[1]
    return {status:'task', ...notes, request:{seq:request.seq, quote:request.text}, pending:{seq:failure.seq, quote:failure.result}}
  })
  const source = f.session('mixed')
  source.turn(1, '以后写完代码都要提交。', '已记下这个项目约定。')
  const settled = await f.call('draft', source.agent)
  assert.equal((await f.call('suggest', source.agent, {basis:settled.basis})).notes, null)
  source.append('turn/start', {turn:2})
  source.append('user/message', {source:{kind:'user'},content:[{type:'text',text:'Please push the prepared fix.'}]})
  for (const [command, result, isError] of [['git status','clean',false],['git push','Error: tool call aborted',true]] as const) {
    const callId = 'call-' + source.events.length
    const seq = source.append('tool/call',{turn:2,step:1,name:'bash',callId,arguments:JSON.stringify({command})})
    source.append('tool/result',{turn:2,step:1,message:{role:'tool',source:{kind:'tool',callId},toolCallId:callId,isError,
      content:[{type:'text',text:result}]}},{surfaceOp:'append', sourceEventSeqs:[seq]})
  }
  source.append('turn/end', {turn:2})
  const active = await f.call('draft', source.agent)
  assert.deepEqual((await f.call('suggest', source.agent, {basis:active.basis})).notes, notes)
  assert.deepEqual(await f.call('list', source.agent), {cards:[]})
})

test('the turn receipt follows the submitted card and its exact session instead of draft preparation', async t => {
  const f=fixture(t), origin=f.session('first'), target=f.session('second')
  origin.turn(1,'Fix flaky tests','Next step: inspect cleanup.')
  const draft=await f.call('draft',origin.agent)
  assert.ok(draft.basis)
  const notes={goal:'Fix flaky tests',next:'inspect cleanup.',attempts:'',blocker:''}
  const input={id:draft.id,basis:draft.basis,notes,checkSeq:null,agreements:[]}
  await f.call('save',origin.agent,input)
  const preview=await f.call('read',target.agent,{id:draft.id,language:'zh'})
  const text=preview.text!
  const before=target.turn(1,text,'Received')
  await f.call('input',target.agent,{id:draft.id,language:'zh',position:preview.position})
  assert.equal(f.memory.turnReceipts(target.agent,before).handoff,undefined)
  const changed=target.turn(2,text.replace('inspect cleanup.','something else'),'Okay')
  assert.equal(f.memory.turnReceipts(target.agent,changed).handoff,undefined)
  const submitted=target.turn(3,text+'\n\n请先执行下一步。','Received')
  const receipt=f.memory.turnReceipts(target.agent,submitted)
  assert.equal(receipt.handoff?.id,draft.id)
  assert.deepEqual(receipt.requests,[])
  await f.call('archive',target.agent,input)
  assert.deepEqual(f.memory.turnReceipts(target.agent,submitted).handoff,receipt.handoff)
  f.access.blocked='first'
  assert.equal(f.memory.turnReceipts(target.agent,submitted).handoff,undefined)
})
