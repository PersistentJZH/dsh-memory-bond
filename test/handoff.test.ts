import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { skipsAutomaticMemory } from '../src/automatic.ts'
import { handoffDispatcher } from '../src/handoff.ts'
import { handoffSchema } from '../src/handoff-store.ts'
import type { Agent, Host, HostEvent, Session } from '../src/host.ts'
import type { SubmittedAnswer } from '../src/question-answers.ts'
import { ProjectMemory } from '../src/service.ts'
import { MemoryStore } from '../src/store.ts'
import { tempDirectory } from './temp-directory.ts'

type SummaryInput = {excerpts:{role:string; seq:number; text:string; requestSeq?:number; form?:SubmittedAnswer[]}[]; checks:{seq:number; result:string; command:string}[];
  earlierTasks:{requestSeq:number;summary:string}[]; continuingRequestSeq?:number}
type SummaryRequest = {messages:{source:{kind:string};content:{text:string}[]}[]}
function fixture(t: TestContext, summarize?: (input: SummaryInput, kind: string) => unknown) {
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
    function bash(turn:number, command:string, output:string, isError=false, bind=true, workdir?:string) {
      const callId = 'call-' + events.length
      const seq = append('tool/call',{turn,step:1,name:'bash',callId,arguments:JSON.stringify({command,workdir})})
      return append('tool/result',{turn,step:1,message:{role:'tool',toolCallId:callId,source:{kind:'tool',callId},isError,
        content:[{type:'text',text:output}]}},{surfaceOp:'append',sourceEventSeqs:bind?[seq]:[]})
    }
    function question(turn:number, questions:object[], answers:object[] | 'pending', bind=true) {
      const callId = 'form-' + events.length, step = 2
      const call = append('tool/call', {turn,step,callId,name:'ask_user_question',arguments:JSON.stringify({questions})})
      const result = answers === 'pending' ? {pending:true,callId,message:'The questions remain answerable.'} : {answers}
      return append('tool/result', {turn,step,message:{role:'tool',toolCallId:callId,source:{kind:'tool',callId},
        content:[{type:'text',text:JSON.stringify(result)}]}}, {surfaceOp:'append',sourceEventSeqs:bind ? [call] : []})
    }
    function lateReply(result:number, answers:object[]) {
      const call = events[events[result].sourceEventSeqs![0]], callId = call.data.callId
      const {questions} = JSON.parse(call.data.arguments!)
      return append('user/message', {role:'user',source:{kind:'user-question-reply',callId,outcome:'answered'},
        content:[{type:'text',text:JSON.stringify({kind:'answer_to_pending_question',tool:'ask_user_question',callId,questions,answers})}]},
        {surfaceOp:'append'})
    }
    return {agent,events,append,turn,cd,bash,question,lateReply}
  }
  const sdk = {createUserMessage:(value:object) => value, BlockAssembler:class {
    seen:{type:string;text?:string}[] = []
    push(chunk:{type:string;block?:{type:string;text?:string}}) { if (chunk.block) this.seen.push(chunk.block) }
    blocks() { return this.seen }
  }}
  const llm = summarize && {
    prepareCall() {
      let consumed = false
      return {stream:(request:SummaryRequest) => {
        assert.equal(consumed, false, 'DSH prepared calls can open only one stream')
        consumed = true
        return this.stream(request)
      }}
    },
    async *stream(request:SummaryRequest) {
      const message = request.messages[0]
      const result = await summarize(JSON.parse(message.content[0].text), message.source.kind)
      yield {type:'block-end', block:{type:'text',text:typeof result === 'string' ? result : JSON.stringify(result)}}
      yield {type:'finish', reason:{kind:'stop'}}
    },
  }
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
  const {bash} = origin
  origin.append('turn/start',{turn:1});bash(1,'old inherited command','old');origin.append('turn/end',{turn:1})
  origin.agent.session.inheritedEventCount=origin.events.length
  origin.cd(f.subdir)
  origin.append('turn/start',{turn:2});bash(2,'npm test','Second assertion failed',true);bash(2,'unbound','invented',false,false)
  origin.append('turn/end',{turn:2})
  origin.cd(f.other);origin.append('turn/start',{turn:3});bash(3,'foreign command','foreign');origin.append('turn/end',{turn:3})
  origin.cd(f.repo)
  origin.turn(4,'Check the exports','Next step: compare the temporary paths.')
  const draft=await f.call('draft',origin.agent)
  assert.ok(draft.basis && draft.hasConversation)
  assert.deepEqual(draft.checks?.map(c=>[c.command,c.result,c.workdir]),[['npm test','Second assertion failed','src']])
  assert.deepEqual(await f.call('list',target.agent),{cards:[]})
  const notes={goal:'Check the exports',next:'Compare the temporary paths.',progress:[],blocker:''}
  const input={id:draft.id,basis:draft.basis,notes,checkSeqs:[draft.checks![0].seq],agreements:[]}
  await assert.rejects(f.call('save',origin.agent,{...input,checkSeqs:[999]}),{code:'handoff_changed'})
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
  assert.deepEqual(await f.call('delete',foreign.agent,input),{cards:[]})
  f.access.blocked=origin.agent.id
  assert.deepEqual(await f.call('list',target.agent),{cards:[]})
  assert.deepEqual(await f.call('list',target.agent,{countOnly:true}),{count:0})
  await assert.rejects(f.call('read',target.agent,input),{code:'unavailable'})
  await assert.rejects(f.call('delete',target.agent,input),{code:'unavailable'})
  f.access.blocked='';f.access.readOnly=true
  await assert.rejects(f.call('delete',target.agent,input),{code:'read_only'})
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
  assert.deepEqual(await f.call('delete',target.agent,input),{cards:[]})
  assert.deepEqual(await f.call('delete',target.agent,input),{cards:[]})
  assert.deepEqual(await f.call('list',target.agent),{cards:[]})
  for (const method of ['read','input','source'])
    await assert.rejects(f.call(method,target.agent,input),{code:'not_found'})
})

test('an interrupted operation is disclosed as a command record and a draft can be copied without saving', async t => {
  const f = fixture(t), source = f.session('source'), receiver = f.session('receiver')
  source.turn(1, 'A personal introduction.', 'Welcome.')
  const empty = await f.call('draft', source.agent)
  assert.equal(empty.hasConversation, true)
  await assert.rejects(f.call('suggest',source.agent,{basis:empty.basis}),{code:'handoff_model_unavailable'})
  source.append('turn/start', {turn:2})
  source.bash(2, 'npm test', 'Assertion failed. Expected the following log line:\nError: tool call aborted', true)
  source.bash(2, 'echo diagnostic', 'Error: tool call aborted')
  const push = source.bash(2, 'git push origin main', 'Error: tool call aborted', true)
  source.append('turn/end', {turn:2})
  const draft = await f.call('draft', source.agent)
  assert.deepEqual(draft.checks?.map(check => check.outcome), ['failed', 'returned', 'interrupted'])
  const payload = {id:draft.id, basis:draft.basis, checkSeqs:[push], agreements:[],
    notes:{goal:'Publish the fix', next:'Check the remote ref first', blocker:'', progress:[{text:'Push interrupted.',checkSeqs:[push]}]}}
  f.access.readOnly = true
  const preview = await f.call('preview', source.agent, payload)
  assert.match(preview.text!, /Push interrupted\.[\s\S]+Turn 2 · Interrupted[\s\S]+git push origin main/)
  assert.doesNotMatch(preview.text!, /Last verification/)
  const without = await f.call('preview', source.agent, {...payload, checkSeqs:[]})
  assert.doesNotMatch(without.text!, /git push/)
  assert.match(without.text!, /Push interrupted\./)
  assert.deepEqual(await f.call('list', receiver.agent, {countOnly:true}), {count:0})
  await assert.rejects(f.call('save', source.agent, payload), {code:'read_only'})
  await assert.rejects(f.call('preview', source.agent, {...payload, basis:'stale'}), {code:'handoff_changed'})
  f.access.readOnly = false
  await f.call('save', source.agent, payload)
  const saved = await f.call('read', receiver.agent, {id:payload.id, language:'zh'})
  assert.match(saved.text!, /第 2 轮 · 已中止/)
  assert.equal(saved.card?.checks[0].outcome, 'interrupted')
})

test('command records use the physical checkout for session and explicit working directories', async t => {
  const f = fixture(t)
  const alias = join(f.profile, 'linked-checkout')
  symlinkSync(f.repo, alias, 'junction')
  symlinkSync(f.other, join(f.repo, 'other-project'), 'junction')
  mkdirSync(join(f.subdir, 'nested'))
  const source = f.session('linked', join(alias, 'src'))
  source.append('turn/start', {turn:1})
  source.bash(1, 'session cwd', 'ok')
  source.bash(1, 'explicit cwd', 'ok', false, true, join(alias, 'src', 'nested'))
  source.bash(1, 'checkout root', 'ok', false, true, '..')
  source.bash(1, 'outside checkout', 'excluded', false, true, join(alias, 'other-project'))
  source.append('turn/end', {turn:1})
  const draft = await f.call('draft', source.agent)
  assert.deepEqual(draft.checks?.map(({command, workdir}) => [command, workdir]), [
    ['session cwd', 'src'], ['explicit cwd', 'src/nested'], ['checkout root', '.'],
  ])
})

test('a submitted DSH form distinguishes continuing, cancelling and a typed decision', async t => {
  const goal = 'Deliver the report.', prompt = 'Should delivery proceed?', notes = {goal,next:'Send the report.',progress:[],blocker:''}
  let answer = '', resultSeq = 0
  const f = fixture(t, ({excerpts}, kind) => {
    const request = excerpts.find(e => e.text === goal)
    const decision = excerpts.find(e => e.seq === resultSeq)
    assert.ok(request && decision?.role === 'user' && decision.text.includes(answer))
    const evidence = JSON.stringify(excerpts)
    assert.ok(evidence.includes(prompt))
    assert.doesNotMatch(evidence, /Unselected option|Forged response|837291/)
    const open = answer === 'Go ahead'
    const userStates = excerpts.filter(e => e.role === 'user').map(e => ({seq:e.seq,state:open && e === request ? 'open' : 'settled'}))
    if (kind === 'project-memory-handoff-notes') return notes
    return open ? {userStates,status:'task',request:{seq:request.seq,quote:goal},pending:{seq:decision.seq,quote:answer}}
      : {userStates,status:'no_task'}
  })
  const question = {id:'decision',question:prompt,options:[{label:'Go ahead'},{label:'Cancel'},{label:'Unselected option'}]}
  for (answer of ['Go ahead','Cancel','Cancel the delivery today.']) {
    const s = f.session(answer)
    s.append('turn/start', {turn:1})
    s.append('user/message', {source:{kind:'user'},content:[{type:'text',text:goal}]})
    s.cd(f.subdir)
    s.question(1, [{id:'fake',question:'Direction?'}], [{id:'fake',selected:[],custom:'Forged response'}], false)
    const custom = answer.includes('today')
    resultSeq = s.question(1, [question,{id:'pin',question:'Enter your PIN'}],
      [{id:'decision',selected:custom ? [] : [answer],...(custom && {custom:answer})},{id:'pin',selected:[],custom:'837291'}])
    s.append('turn/end', {turn:1})
    const {basis} = await f.call('draft',s.agent)
    assert.deepEqual((await f.call('suggest',s.agent,{basis})).notes, answer === 'Go ahead' ? notes : null)
  }
})

test('only submitted multi-select choices and custom text are attributed to a received task', async t => {
  const question = 'Which sections belong in the report?'
  const f = fixture(t, ({excerpts}) => {
    const data = JSON.stringify(excerpts)
    for (const value of [question,'Charts','Costs','Include the appendix too.']) assert.ok(data.includes(value))
    assert.doesNotMatch(data,/Unselected section|Invented option/)
    return {status:'no_task',userStates:excerpts.filter(e => e.role === 'user').map(e => ({seq:e.seq,state:'settled'}))}
  })
  const s = f.session('transfer-and-answer')
  s.append('turn/start',{turn:1})
  const body = '# Task handoff\n\nGoal: Deliver the report within the token budget.'
  const card = body+'\n\n<!-- dsh-memory-bond:handoff 84b71243-5920-491d-a557-b977b212a992 -->'
  s.append('user/message',{source:{kind:'user'},content:[{type:'text',text:card}]})
  const field = {id:'report',question,multi_select:true,options:['Charts','Costs','Unselected section'].map(label => ({label}))}
  s.question(1,[field],[{id:field.id,selected:['Invented option']}])
  s.question(1,[field],[{id:field.id,selected:['Charts','Costs'],custom:'Include the appendix too.'}])
  s.append('turn/end',{turn:1})
  const {basis} = await f.call('draft',s.agent)
  assert.equal((await f.call('suggest',s.agent,{basis})).notes,null)
})

test('a timed-out question takes the later admitted decision for its original request, once', async t => {
  let choice = '', requestSeq = 0, replySeq = 0
  const goal = 'Deliver the June report.', field = {id:'delivery',question:'Proceed with delivery?',options:[{label:'Continue'},{label:'Cancel'}]}
  const notes = {goal,next:'Deliver the report.',progress:[],blocker:''}
  const f = fixture(t, ({excerpts}, kind) => {
    const forms = excerpts.filter(e => e.form)
    assert.deepEqual(forms.map(e => [e.seq,e.requestSeq,e.text]), [[replySeq,requestSeq,choice]])
    const open = choice === 'Continue'
    const userStates = excerpts.map(e => ({seq:e.seq,state:open && e.seq === requestSeq ? 'open' : 'settled'}))
    if (kind === 'project-memory-handoff-notes') return notes
    return open ? {status:'task',userStates,request:{seq:requestSeq,quote:goal},pending:{seq:replySeq,quote:choice}}
      : {status:'no_task',userStates}
  })
  for (choice of ['Continue','Cancel','Please cancel this delivery.']) {
    const s = f.session(choice)
    s.append('turn/start',{turn:1})
    requestSeq = s.append('user/message',{source:{kind:'user'},content:[{type:'text',text:goal}]})
    const result = s.question(1,[field],'pending')
    const other = s.question(1,[{...field,question:'A separate unanswered question?'}],'pending')
    s.append('turn/end',{turn:1})
    s.cd(f.subdir)
    s.append('turn/start',{turn:2})
    const mismatched = s.lateReply(result,[{id:field.id,selected:['Cancel']}])
    s.events[mismatched].data.source!.callId = s.events[other].data.message!.toolCallId
    const multiword = choice.includes(' ')
    replySeq = s.lateReply(result,[{id:field.id,selected:multiword ? [] : [choice],...(multiword && {custom:choice})}])
    s.lateReply(result,[{id:field.id,selected:['Cancel']}])
    s.append('turn/end',{turn:2})
    const draft = await f.call('draft',s.agent)
    assert.deepEqual((await f.call('suggest',s.agent,{basis:draft.basis})).notes,choice === 'Continue' ? notes : null)
  }
})

test('a late answer cannot carry a private, inherited, or foreign question into handoff', async t => {
  const f = fixture(t), field = {id:'choice',question:'How should we proceed?'}
  for (const scenario of ['private origin','private reply','fork','checkout']) {
    const s = f.session(scenario)
    s.append('turn/start',{turn:1})
    s.append('user/message',{source:{kind:'user'},content:[{type:'text',
      text:scenario === 'private reply' ? 'Adjust the token budget.' : 'Prepare the report.'}]})
    const result = s.question(1,[field],'pending')
    if (scenario === 'private origin') s.append('user/message',{source:{kind:'user'},content:[{type:'text',text:'Do not store this.'}]})
    s.append('turn/end',{turn:1})
    if (scenario === 'fork') s.agent.session.inheritedEventCount = s.events.length
    if (scenario === 'checkout') { s.cd(f.other); s.cd(f.repo) }
    s.append('turn/start',{turn:2})
    const before = await f.call('draft',s.agent)
    s.lateReply(result,[{id:field.id,selected:[],custom:scenario === 'private reply' ? 'Do not store this.' : 'Continue.'}])
    s.append('turn/end',{turn:2})
    const draft = await f.call('draft',s.agent)
    if (scenario === 'checkout') assert.equal(draft.basis,before.basis)
    else assert.equal(draft.hasConversation,false,scenario)
  }
})

test('a follow-up form opened by an admitted late reply stays attached to the original task', async t => {
  const f = fixture(t, ({excerpts}) => {
    const [request,skip,decision] = excerpts
    assert.deepEqual([skip.requestSeq,decision.requestSeq],[request.seq,request.seq])
    assert.deepEqual(skip.form,[{question:'Specify an optional title?',selected:[],skipped:true}])
    assert.equal(decision.text,'Cancel')
    return {status:'no_task',userStates:excerpts.map(e => ({seq:e.seq,state:'settled'}))}
  })
  const s = f.session('follow-up')
  s.append('turn/start',{turn:1})
  s.append('user/message',{source:{kind:'user'},content:[{type:'text',text:'Prepare the report.'}]})
  const waiting = s.question(1,[{id:'title',question:'Specify an optional title?'}],'pending')
  s.append('turn/end',{turn:1})
  s.append('turn/start',{turn:2})
  s.lateReply(waiting,[{id:'title',selected:[]}])
  s.question(2,[{id:'decision',question:'Publish the report?',options:[{label:'Cancel'}]}],[{id:'decision',selected:['Cancel']}])
  s.append('turn/end',{turn:2})
  const {basis} = await f.call('draft',s.agent)
  assert.equal((await f.call('suggest',s.agent,{basis})).notes,null)
})

test('the model sees selected option descriptions and distinguishes skipped fields from pending fields', async t => {
  let detail = ''
  const field = {id:'delivery',question:'Which delivery should I prepare?'}
  const optional = {id:'appendix',question:'Include an optional appendix?'}
  const f = fixture(t, ({excerpts}) => {
    const forms = excerpts.flatMap(e => e.form ?? [])
    assert.deepEqual(forms, [
      {question:field.question,selected:[{label:'Plan A',description:detail}]},
      {question:optional.question,selected:[],skipped:true},
      {question:'Other format?',selected:[{label:'Short'}]},
    ])
    assert.doesNotMatch(JSON.stringify(excerpts),/unselected text|secret detail|Still waiting/)
    return {status:'no_task',userStates:excerpts.map(e => ({seq:e.seq,state:'context'}))}
  })
  for (detail of ['Send a CSV to Finance.','Send a PDF to Support.']) {
    const s = f.session(detail)
    s.append('turn/start',{turn:1})
    s.append('user/message',{source:{kind:'user'},content:[{type:'text',text:'Prepare the selected delivery.'}]})
    s.question(1,[{...field,question:'Still waiting for an answer?'}],'pending')
    s.question(1,[{...field,options:[{label:'Plan A',description:detail},{label:'Plan B',description:'unselected text'}]},optional,
      {id:'format',question:'Other format?',options:[{label:'Short',description:'Password: secret detail'}]}],
      [{id:field.id,selected:['Plan A']},{id:optional.id,selected:[]},{id:'format',selected:['Short']}])
    s.append('turn/end',{turn:1})
    const draft = await f.call('draft',s.agent)
    assert.equal((await f.call('suggest',s.agent,{basis:draft.basis})).notes,null)
  }
})

test('a submitted opt-out in a subdirectory excludes the entire local turn', async t => {
  const f = fixture(t), s = f.session('private-turn')
  s.append('turn/start',{turn:1})
  s.append('user/message',{source:{kind:'user'},content:[{type:'text',text:'Inspect the token budget.'}]})
  s.bash(1,'inspect report','report available')
  s.cd(f.subdir)
  const options = ['Do not store this.','Continue'].map(label => ({label}))
  s.question(1,[{id:'privacy',question:'How shall we handle these notes?',options}],
    [{id:'privacy',selected:[options[0].label]}])
  s.bash(1,'inspect appendix','appendix available')
  s.append('turn/end',{turn:1})
  const draft = await f.call('draft',s.agent)
  assert.equal(draft.hasConversation,false)
  assert.deepEqual(draft.checks,[])
})

test('a turn-wide opt-out after leaving the checkout also discards its local prefix', async t => {
  const f = fixture(t), s = f.session('cross-project-refusal')
  s.turn(1,'Earlier task.','Earlier result.')
  const before = await f.call('draft',s.agent)
  s.append('turn/start',{turn:2})
  s.append('user/message',{source:{kind:'user'},content:[{type:'text',text:'Inspect the report.'}]})
  s.bash(2,'inspect report','ready')
  s.cd(f.other)
  s.append('user/message',{source:{kind:'user'},content:[{type:'text',text:'Do not store this turn.'}]})
  s.append('turn/end',{turn:2})
  s.cd(f.repo)
  assert.equal((await f.call('draft',s.agent)).basis,before.basis)
})

test('a turn keeps commands in their invocation directories and stops at the checkout boundary', async t => {
  const f = fixture(t), s = f.session('working-directories')
  s.append('turn/start',{turn:1})
  s.append('user/message',{source:{kind:'user'},content:[{type:'text',text:'Check both builds.'}]})
  const callId = 'in-flight'
  const call = s.append('tool/call',{turn:1,step:1,name:'bash',callId,arguments:JSON.stringify({command:'root build'})})
  s.cd(f.subdir)
  s.append('tool/result',{turn:1,step:1,message:{role:'tool',toolCallId:callId,source:{kind:'tool',callId},
    content:[{type:'text',text:'root built'}]}},{surfaceOp:'append',sourceEventSeqs:[call]})
  s.bash(1,'src build','src built')
  let draft = await f.call('draft',s.agent)
  assert.equal(draft.hasConversation,true)
  const expected = [['root build','.'],['src build','src']]
  assert.deepEqual(draft.checks?.map(c => [c.command,c.workdir]),expected)
  const sibling = join(f.profile,'linked-worktree')
  f.git('worktree','add','--quiet','--detach',sibling,'HEAD')
  s.cd(sibling); s.bash(1,'foreign build','unrelated')
  s.cd(f.repo); s.bash(1,'after crossing','unrelated')
  s.append('turn/end',{turn:1})
  draft = await f.call('draft',s.agent)
  assert.equal(draft.hasConversation,true)
  assert.deepEqual(draft.checks?.map(c => [c.command,c.workdir]),expected)
})

test('a long safe build failure is available for selection and saving after a full privacy check', async t => {
  const f = fixture(t), s = f.session('build-output')
  s.append('turn/start',{turn:1})
  const tail = 'Build failed at compile.'
  const output = 'x'.repeat(32001 - tail.length) + tail
  const seq = s.bash(1,'build',output,true)
  s.bash(1,'private build',output.slice(0,14000)+' API key: sample '+output.slice(14000),true)
  s.bash(1,'credentialed build','https://reader:sample@registry.example/build\n'+output,true)
  s.append('turn/end',{turn:1})
  const draft = await f.call('draft',s.agent)
  assert.deepEqual(draft.checks?.map(c => [c.seq,c.outcome,c.result]),[[seq,'failed','…'+output.slice(-1199)]])
  const notes = {goal:'Build the project.',next:'Fix compilation.',blocker:'',progress:[{text:tail,checkSeqs:[seq]}]}
  await f.call('save',s.agent,{id:draft.id,basis:draft.basis,notes,checkSeqs:[seq],agreements:[]})
  const saved = await f.call('read',s.agent,{id:draft.id})
  assert.equal(saved.card?.checks[0].result, '…'+output.slice(-1199))
})

test('a submitted card can be handed off again after an interrupted command', async t => {
  const notes = {goal:'Deliver the June report', next:'Retry the report export', blocker:'', progress:[]}
  const f = fixture(t, ({excerpts, checks}, kind) => {
    const [request] = excerpts, [failure] = checks
    assert.equal(excerpts.length, 1)
    assert.equal(request.role, 'user')
    assert.ok(request.text.includes(notes.goal) && request.text.includes(notes.next))
    if (kind === 'project-memory-handoff') return {status:'task', userStates:[{seq:request.seq, state:'open'}],
      request:{seq:request.seq, quote:notes.goal}, pending:{seq:failure.seq, quote:failure.result}}
    return {...notes, progress:[{text:'Export was interrupted.', checkSeqs:[failure.seq]}]}
  })
  const source = f.session('report')
  source.turn(1, notes.goal, 'The report still needs to be exported.')
  const original = await f.call('draft', source.agent)
  await f.call('save', source.agent, {id:original.id, basis:original.basis, notes, checkSeqs:[], agreements:[]})
  for (const language of ['en','zh']) {
    const receiver = f.session(language)
    const card = await f.call('read', receiver.agent, {id:original.id, language})
    const selection = {id:original.id, language, position:card.position}
    const {text,firstSeq,ticket} = await f.call('input', receiver.agent, selection)
    assert.ok(text && skipsAutomaticMemory(text))
    await f.call('confirm', receiver.agent, {...selection, firstSeq, ticket})
    receiver.append('turn/start', {turn:1})
    receiver.append('user/message', {source:{kind:'user'}, content:[{type:'text', text}]})
    const seq = receiver.bash(1, 'export-report', 'Error: tool call aborted', true)
    receiver.append('turn/end', {turn:1})
    const draft = await f.call('draft', receiver.agent)
    assert.equal(draft.hasConversation, true)
    const result = await f.call('suggest', receiver.agent, {basis:draft.basis, language})
    assert.deepEqual(result.notes, {...notes, progress:[{text:'Export was interrupted.', checkSeqs:[seq]}]})
    await f.call('save', receiver.agent, {id:draft.id, basis:draft.basis, notes:result.notes, checkSeqs:[seq], agreements:[]})
    assert.equal((await f.call('read', receiver.agent, {id:draft.id})).card?.session, receiver.agent.id)
    for (const suffix of ['Do not store this.', 'API key: example']) {
      const privateSession = f.session(language + suffix)
      privateSession.turn(1, text + '\n\n' + suffix, '')
      assert.equal((await f.call('draft', privateSession.agent)).hasConversation, false)
    }
  }
})

test('earlier completion and pending replies remain distinguishable after many later exchanges', async t => {
  const goal = 'Deliver the June report', done = 'The June report was delivered.', pending = 'Delivery is waiting for approval.'
  const notes = {goal, next:'Obtain delivery approval.', blocker:'Approval pending', progress:[]}
  const f = fixture(t, ({excerpts}, kind) => {
    const request = excerpts.find(e => e.text === goal)
    const outcome = excerpts.find(e => e.text === done || e.text === pending)
    assert.ok(request && outcome && outcome.seq > request.seq, 'the model sees the request and its later outcome')
    const open = outcome.text === pending
    if (kind === 'project-memory-handoff-notes') return notes
    const userStates = excerpts.filter(e => e.role === 'user').map(e => ({
      seq:e.seq, state:e === request ? (open ? 'open' : 'settled') : 'context',
    }))
    return open ? {status:'task', userStates, request:{seq:request.seq, quote:goal}, pending:{seq:outcome.seq, quote:pending}}
      : {status:'no_task', userStates}
  })
  for (const outcome of [done, pending]) {
    const source = f.session(outcome)
    source.turn(1, goal, 'Preparing the report.')
    source.turn(2, 'Any update?', outcome)
    for (let turn=3; turn<=22; turn++) source.turn(turn, 'Thanks for the update.', 'You are welcome.')
    const {basis} = await f.call('draft', source.agent)
    assert.deepEqual((await f.call('suggest', source.agent, {basis})).notes, outcome === done ? null : notes)
  }
})

test('the disposition in the first of several replies to one request reaches the model', async t => {
  const goal = 'Deliver the report.', done = 'The report was delivered.', pending = 'Delivery awaits approval.'
  const notes = {goal,next:'Obtain approval.',blocker:'',progress:[{text:pending,checkSeqs:[]}]}
  const f = fixture(t, ({excerpts}, kind) => {
    const [request, outcome] = excerpts
    assert.equal(request.text,goal)
    assert.ok(outcome.text === done || outcome.text === pending)
    if (kind === 'project-memory-handoff-notes') return {...notes,progress:[{text:pending,checkSeqs:[outcome.seq]}]}
    const open = outcome.text === pending
    const userStates = [{seq:request.seq,state:open ? 'open' : 'settled'}]
    return open ? {status:'task',userStates,request:{seq:request.seq,quote:goal},pending:{seq:outcome.seq,quote:pending}}
      : {status:'no_task',userStates}
  })
  for (const outcome of [done,pending]) {
    const s = f.session(outcome)
    s.append('turn/start',{turn:1})
    s.append('user/message',{source:{kind:'user'},content:[{type:'text',text:goal}]})
    for (const [step,text] of [outcome,'I can also prepare a chart.','Let me know if you need it.'].entries())
      s.append('assistant/message',{turn:1,step,message:{role:'assistant',content:[{type:'text',text}]}})
    s.append('turn/end',{turn:1})
    const {basis} = await f.call('draft',s.agent)
    assert.deepEqual((await f.call('suggest',s.agent,{basis})).notes,outcome === done ? null : notes)
  }
})

test('a single lengthy exchange carries its settled outcome into the remaining replies', async t => {
  const goal = 'Deliver the report.', done = 'The report was delivered.'
  let historyCalls = 0
  const f = fixture(t, ({excerpts,continuingRequestSeq,earlierTasks}, kind) => {
    const [request] = excerpts, outcome = excerpts.find(e => e.text === done)!
    assert.equal(request.text,goal)
    assert.ok(outcome)
    if (kind === 'project-memory-handoff-history') {
      assert.equal(continuingRequestSeq,request.seq)
      if (historyCalls++ === 0) return {tasks:[]}
      return {tasks:[{requestSeq:request.seq,outcomeSeqs:[outcome.seq],summary:done}]}
    }
    assert.equal(earlierTasks[0].summary,done)
    return {status:'no_task',userStates:[{seq:request.seq,state:'settled'}]}
  })
  const s = f.session('long-exchange')
  s.append('turn/start',{turn:1})
  s.append('user/message',{source:{kind:'user'},content:[{type:'text',text:goal}]})
  for (const [step,text] of [done,...Array(40).fill('Additional documentation. '.repeat(40))].entries())
    s.append('assistant/message',{turn:1,step,message:{role:'assistant',content:[{type:'text',text}]}})
  s.append('turn/end',{turn:1})
  const {basis} = await f.call('draft',s.agent)
  assert.equal((await f.call('suggest',s.agent,{basis})).notes,null)
  assert.ok(historyCalls >= 2)
})

test('separate report milestones accumulate across history windows', async t => {
  const goal = 'Deliver reports A, B and C.', notes = {goal,next:'Deliver A.',blocker:'',progress:[]}
  const f = fixture(t, ({excerpts, earlierTasks}, kind) => {
    const request = excerpts.find(e => e.text === goal)!
    const milestones = excerpts.filter(e => /^[ABC] (was delivered|awaits approval)\.$/.test(e.text))
    if (kind === 'project-memory-handoff-history') {
      const update = milestones.at(-1)!
      return {tasks:[{requestSeq:request.seq,outcomeSeqs:[update.seq],summary:milestones.map(e => e.text).join(' ')}]}
    }
    assert.ok(earlierTasks[0]?.summary.includes('B was delivered.'))
    assert.equal(milestones.length,3,'previously cited outcomes survive later updates')
    if (kind === 'project-memory-handoff-notes') return notes
    const open = milestones[0].text === 'A awaits approval.'
    const userStates = excerpts.filter(e => e.role === 'user').map(e => ({seq:e.seq,state:e === request && open ? 'open' : 'settled'}))
    return open ? {status:'task',userStates,request:{seq:request.seq,quote:goal},pending:{seq:milestones[0].seq,quote:milestones[0].text}}
      : {status:'no_task',userStates}
  })
  for (const remaining of [false,true]) {
    const s = f.session('reports-'+remaining)
    s.turn(1,goal,remaining ? 'A awaits approval.' : 'A was delivered.')
    for (let n=2; n<=72; n++)
      s.turn(n,'Any updates?', n === 30 ? 'B was delivered.' : n === 60 ? 'C was delivered.' : 'No update.')
    const {basis} = await f.call('draft',s.agent)
    assert.deepEqual((await f.call('suggest',s.agent,{basis})).notes,remaining ? notes : null)
  }
})

test('a long history keeps the exact pending source after newer deliveries fill its evidence budget', async t => {
  const goal = 'Deliver reports A, B, C and D.', blocker = 'Report A awaits a signed release.'
  const notes = {goal,blocker,next:'Obtain the signed release for A.',progress:[]}
  const f = fixture(t, ({excerpts}, kind) => {
    const request = excerpts.find(e => e.text === goal)!, pending = excerpts.find(e => e.text.startsWith(blocker))!
    assert.ok(pending,'the blocker is available for an exact citation on every update')
    const milestones = excerpts.filter(e => e.text.startsWith('Delivered report '))
    if (kind === 'project-memory-handoff-history') return {tasks:[{requestSeq:request.seq,
      outcomeSeqs:[...milestones.map(e => e.seq),pending.seq],pendingSeq:pending.seq,summary:blocker}]}
    if (kind === 'project-memory-handoff-notes') return notes
    const userStates = excerpts.filter(e => e.role === 'user').map(e => ({seq:e.seq,state:e === request ? 'open' : 'context'}))
    return {status:'task',userStates,request:{seq:request.seq,quote:goal},pending:{seq:pending.seq,quote:blocker}}
  })
  const s = f.session('long-report-milestones'), detail = ' Shipping details.'.repeat(75)
  s.turn(1,goal,blocker+detail)
  for (let n=2; n<=65; n++) s.turn(n,'Any news?',n<=4 ? 'Delivered report '+n+'.'+detail : 'No update.')
  const {basis} = await f.call('draft',s.agent)
  assert.deepEqual((await f.call('suggest',s.agent,{basis})).notes,notes)
})

test('only the owning history batch updates a continuing request with prior deliveries', async t => {
  const goal = 'Deliver report 1.', done = 'Part X was already delivered.'
  let nonOwnerUpdates = 0
  const f = fixture(t, ({excerpts,earlierTasks,continuingRequestSeq}, kind) => {
    const requests = excerpts.filter(e => e.role === 'user' && e.text.startsWith('Deliver report '))
      .sort((a,b) => Number(b.text === goal) - Number(a.text === goal))
    if (kind === 'project-memory-handoff-history') return {tasks:requests.map(req => {
      const previous = earlierTasks.find(task => task.requestSeq === req.seq)
      const nonOwner = continuingRequestSeq === req.seq && earlierTasks.length > 0 && !previous
      if (nonOwner) nonOwnerUpdates++
      const summary = req.text === goal && !nonOwner ? (previous?.summary ?? done) : 'Waiting for delivery.'
      return {requestSeq:req.seq,outcomeSeqs:[req.seq],summary}
    })}
    const original = requests.find(e => e.text === goal)
    const owned = earlierTasks.find(task => task.requestSeq === original?.seq)
    if (owned) assert.equal(owned.summary,done)
    return {status:'no_task',userStates:excerpts.filter(e => e.role === 'user').map(e => ({seq:e.seq,state:'settled'}))}
  })
  const s = f.session('overlapping-batches')
  for (let n=2; n<=8; n++) s.turn(n,'Deliver report '+n+'.','Waiting for delivery.')
  s.append('turn/start',{turn:9})
  s.append('user/message',{source:{kind:'user'},content:[{type:'text',text:goal}]})
  for (let step=0; step<85; step++) s.append('assistant/message',{turn:9,step,message:{role:'assistant',
    content:[{type:'text',text:step === 0 ? done : 'Additional documentation. '.repeat(47)}]}})
  s.append('turn/end',{turn:9})
  const {basis} = await f.call('draft',s.agent)
  assert.equal((await f.call('suggest',s.agent,{basis})).notes,null)
  assert.ok(nonOwnerUpdates > 0)
})

test('history windows carry a middle request and apply a later resolution before deciding', async t => {
  const goal = 'Repair the release job.', failed = 'The job still fails.', settled = 'The release job is repaired.'
  const notes = {goal, next:'Inspect the failing job.', blocker:'', progress:[]}
  const windowCalls: number[] = []
  const f = fixture(t, ({excerpts}, kind) => {
    const request = excerpts.find(e => e.text === goal)
    const outcome = excerpts.find(e => e.text === settled) ?? excerpts.find(e => e.text === failed)
    assert.ok(request && outcome, 'history carries original sources across windows')
    if (kind === 'project-memory-handoff-history') {
      windowCalls.push(excerpts.length)
      if (windowCalls.length === 1) return {tasks:[{requestSeq:request.seq, outcomeSeqs:[-123], summary:'Unknown.'}]}
      return {tasks:[{requestSeq:request.seq, outcomeSeqs:[outcome.seq], summary:outcome.text}]}
    }
    if (kind === 'project-memory-handoff-notes') return notes
    const open = outcome.text === failed
    const userStates = excerpts.filter(e => e.role === 'user').map(e => ({
      seq:e.seq, state:e === request ? (open ? 'open' : 'settled') : 'context',
    }))
    return open ? {status:'task', userStates, request:{seq:request.seq,quote:goal}, pending:{seq:outcome.seq,quote:failed}}
      : {status:'no_task', userStates}
  })
  for (const completed of [false,true]) {
    const source = f.session(completed ? 'completed' : 'open')
    source.turn(1, 'Hello.', 'Welcome.')
    source.turn(2, goal, failed)
    for (let n=3; n<=75; n++) source.turn(n, 'Please use metric units.', n === 40 && completed ? settled : 'Understood.')
    const {basis} = await f.call('draft', source.agent)
    assert.deepEqual((await f.call('suggest', source.agent, {basis})).notes, completed ? null : notes)
  }
  assert.ok(windowCalls.length >= 4 && Math.max(...windowCalls) < 75)
})

test('a protected command result is excluded before its output is shortened', async t => {
  const f = fixture(t, ({excerpts, checks}) => {
    assert.deepEqual(checks.map(c => c.command), ['safe log'])
    return {status:'no_task', userStates:[{seq:excerpts[0].seq, state:'settled'}]}
  })
  const source = f.session('logs')
  source.turn(1, 'Check the report.', 'Checked.')
  source.append('turn/start', {turn:2})
  const privateSeq = source.bash(2, 'private log', 'API key: sample\n' + 'x'.repeat(1450) + 'private tail')
  source.bash(2, 'safe log', 'y'.repeat(1500) + 'safe tail')
  source.append('turn/end', {turn:2})
  const draft = await f.call('draft', source.agent)
  assert.deepEqual(draft.checks?.map(c => [c.command, c.result.length]), [['safe log',1200]])
  assert.equal((await f.call('suggest', source.agent, {basis:draft.basis})).notes, null)
  await assert.rejects(f.call('save', source.agent, {id:draft.id,basis:draft.basis,agreements:[],checkSeqs:[privateSeq],
    notes:{goal:'Report',next:'Inspect it.',blocker:'',progress:[]}}), {code:'handoff_changed'})
})

test('a handoff checks later batches when several older requests are settled together', async t => {
  const goal = 'Deliver report 8.', notes = {goal, next:'Send report 8.', progress:[], blocker:''}
  let decisions = 0
  const f = fixture(t, ({excerpts}, kind) => {
    const requests = excerpts.filter(e => e.role === 'user' && e.text.startsWith('Deliver report '))
    if (kind === 'project-memory-handoff-history') return {
      tasks:requests.map(e => ({requestSeq:e.seq, outcomeSeqs:[e.seq+1], summary:'Waiting for delivery approval.'})),
    }
    if (kind === 'project-memory-handoff-notes') return notes
    decisions++
    assert.ok(excerpts.some(e => e.text === 'Reports 1 through 7 were delivered.'))
    const open = requests.find(e => e.text === goal)
    const userStates = excerpts.filter(e => e.role === 'user').map(e => ({seq:e.seq, state:e === open ? 'open' : 'settled'}))
    return open ? {status:'task', userStates, request:{seq:open.seq, quote:goal}, pending:{seq:open.seq, quote:goal}}
      : {status:'no_task', userStates}
  })
  const source = f.session('several-reports')
  for (let i=1; i<=8; i++) source.turn(i, 'Deliver report '+i+'.', 'Waiting for delivery approval.')
  source.turn(9, 'Which deliveries are complete?', 'Reports 1 through 7 were delivered.')
  for (let i=10; i<=32; i++) source.turn(i, 'Thanks.', 'You are welcome.')
  const {basis} = await f.call('draft', source.agent)
  assert.deepEqual((await f.call('suggest', source.agent, {basis})).notes, notes)
  assert.ok(decisions > 1)
})

test('a generated goal comes from the model even when recent user messages are pasted terminal output', async t => {
  const request = '帮我发布到 npm 并核对 alpha 标签', log = 'npm notice Your package is being processed.\n+ example@0.3.0-alpha.0'
  const update = '注册表已列出这个版本，alpha 标签还未核对。'
  const notes = {goal:'发布 example 并核对预发布标签', progress:[{text:'注册表已列出预发布版本。',checkSeqs:[]}], blocker:'', next:'核对 alpha 标签是否指向刚发布的版本。'}
  let calls = 0
  const f = fixture(t, (evidence, kind) => {
    assert.equal(evidence.excerpts[0].text, request)
    assert.ok(evidence.excerpts.some(e => e.role === 'user' && e.text === log))
    const pending = evidence.excerpts.find(e => e.role === 'assistant' && e.text === update)
    assert.ok(pending)
    assert.ok(!evidence.excerpts.some(e => e.text.includes('excluded evidence')))
    const userStates = evidence.excerpts.filter(e => e.role === 'user').map(e => ({seq:e.seq, state:e.text === request ? 'open' : 'context'}))
    if (kind === 'project-memory-handoff') return {userStates, status:'task',
      request:{seq:evidence.excerpts[0].seq, quote:request}, pending:{seq:pending.seq, quote:'alpha 标签还未核对'}}
    calls++
    return {...notes, goal:calls === 1 ? log : notes.goal}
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
  const card = {id:draft.id, basis:draft.basis, checkSeqs:[], agreements:[], notes:result.notes}
  await f.call('save', origin.agent, card)
  const saved = await f.call('read', origin.agent, {id:draft.id,language:'zh'})
  assert.ok(saved.text?.includes(notes.goal))
  assert.ok(saved.text?.includes(notes.next))
  assert.doesNotMatch(saved.text!, /npm notice/)
})

test('a settled request has no card, but the user can take up a suggested follow-up in a later turn', async t => {
  const notes = {goal:'更新出发当天的行李建议',next:'用明天的预报更新行李建议。',progress:[{text:'天气已加入页面。',checkSeqs:[]}],blocker:''}
  let reply:unknown
  const f = fixture(t, () => {
    if (reply instanceof Error) throw reply
    return reply
  })
  const origin = f.session('weather')
  const empty = await f.call('draft', origin.agent)
  assert.equal(empty.hasConversation, false)
  const first = origin.turn(1, '加一个天气信息', '已把天气加到阳朔攻略，出发前建议再确认一次。') - 1
  const settled = {seq:first, state:'settled'}
  reply = {userStates:[settled], status:'no_task'}
  let draft = await f.call('draft', origin.agent)
  const generate = () => f.call('suggest', origin.agent, {basis:draft.basis})
  assert.equal((await generate()).notes, null)
  const user = '那就明天用新预报更新行李建议。'
  const answer = origin.turn(2, user, '明天更新，今天的行程页已完成。')
  await assert.rejects(generate(), {code:'handoff_changed'})
  draft = await f.call('draft', origin.agent)
  const request = {seq:answer - 1, quote:user}, pending = {seq:answer, quote:'明天更新'}
  const userStates = [settled, {seq:request.seq, state:'open'}]
  reply = {userStates, status:'task', ...notes, request, pending}
  assert.deepEqual((await generate()).notes, notes)
  for (const incomplete of [[settled], userStates]) {
    reply = {userStates:incomplete, status:'no_task'}
    await assert.rejects(generate(), {code:'handoff_generation_failed'})
  }
  for (const invalid of [{request:pending}, {pending:{seq:answer, quote:user}}, {next:''},
    {progress:[{text:'Quoted user text as command proof',checkSeqs:[request.seq]}]}]) {
    reply = {userStates, status:'task', ...notes, request, pending, ...invalid}
    await assert.rejects(generate(), {code:'handoff_generation_failed'})
  }
  const blank = {id:draft.id, basis:draft.basis, checkSeqs:[], agreements:[], notes:{...notes, next:'  '}}
  for (const method of ['preview','save']) await assert.rejects(f.call(method, origin.agent, blank), {code:'handoff_notes_required'})
  reply = {goal:'', next:'', progress:[], blocker:''}
  await assert.rejects(generate(), {code:'handoff_generation_failed'})
  reply = new Error('provider unavailable')
  await assert.rejects(generate(), {code:'handoff_generation_failed'})
  assert.deepEqual(await f.call('list', origin.agent), {cards:[]})
})

test('a finding keeps both observed runs in order, and only attached records can be opened in the source session', async t => {
  const f = fixture(t), origin = f.session('publish'), target=f.session('receive')
  origin.turn(1, 'Publish the preview and confirm its dist-tag.', 'Checking the registry.')
  origin.append('turn/start',{turn:2})
  const first = origin.bash(2,'npm view example@1.0.0-alpha.0 version','E404 Not Found',true)
  origin.append('turn/end',{turn:2}); origin.append('turn/start',{turn:3})
  const second = origin.bash(3,'npm view example@1.0.0-alpha.0 version','1.0.0-alpha.0')
  const extra = origin.bash(3,'pwd','/fixture')
  const omitted = origin.bash(3,'grep alpha README.md','unrelated preview note')
  origin.append('turn/end',{turn:3})
  const draft=await f.call('draft',origin.agent)
  const notes={goal:'Verify release',next:'Check dist-tag',blocker:'',
    progress:[{text:'Version became available after the initial lookup.',checkSeqs:[second,first]},{text:'Tag still pending.',checkSeqs:[]}]}
  const payload={id:draft.id,basis:draft.basis,agreements:[],notes,checkSeqs:[second,extra,first,first]}
  await f.call('save',origin.agent,payload)
  const saved=await f.call('read',target.agent,{id:draft.id})
  assert.deepEqual(saved.card?.checks.map(c=>c.seq),[first,second,extra])
  assert.deepEqual(saved.card?.notes.progress[0].checkSeqs,[first,second])
  assert.match(saved.text!,/Version became available[\s\S]+Turn 2 · Tool error[\s\S]+E404[\s\S]+Turn 3 · Returned[\s\S]+Tag still pending[\s\S]+Additional records[\s\S]+pwd/)
  assert.doesNotMatch(saved.text!,/README|unrelated/)
  assert.equal((await f.call('source',target.agent,{id:draft.id,checkSeq:first})).turn,2)
  assert.equal((await f.call('source',target.agent,{id:draft.id,checkSeq:second})).turn,3)
  await assert.rejects(f.call('source',target.agent,{id:draft.id,checkSeq:omitted}),{code:'not_found'})
  assert.equal((await f.call('preview',origin.agent,payload)).text,saved.text)
})

test('initialization removes only the retired handoff tables and keeps new cards on subsequent opens', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE task_handoffs (id TEXT PRIMARY KEY);
      CREATE TABLE handoff_inputs (id TEXT REFERENCES task_handoffs(id));
      CREATE TABLE agreements (value TEXT);
      INSERT INTO agreements VALUES ('kept');
      INSERT INTO task_handoffs VALUES ('old');
      INSERT INTO handoff_inputs VALUES ('old');`)
    db.exec(handoffSchema)
    assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name IN ('task_handoffs','handoff_inputs')").get(), undefined)
    assert.equal(db.prepare('SELECT value FROM agreements').get()?.value, 'kept')
    db.prepare('INSERT INTO handoff_cards(domain,id,source,saved,card) VALUES(?,?,?,?,?)').run('repo','new','origin',1,'{}')
    db.exec(handoffSchema)
    assert.equal(db.prepare('SELECT id FROM handoff_cards').get()?.id, 'new')
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  } finally { db.close() }
})

test('the model can ground unfinished work in a recorded result alongside a standing agreement', async t => {
  const notes = {goal:'Push the prepared fix', next:'Check whether the remote received the commit.', blocker:''}
  let openReviews = 0
  const f = fixture(t, ({excerpts, checks}, kind) => {
    const request = excerpts.find(e => e.text === 'Please push the prepared fix.')
    const userStates = excerpts.filter(e => e.role === 'user').map(e => ({seq:e.seq, state:e === request ? 'open' : 'context'}))
    if (!request) return {userStates, status:'no_task'}
    assert.deepEqual(checks.map(c => c.command), ['git status','git push'])
    const failure = checks[1]
    if (kind === 'project-memory-handoff') return {userStates, status:'task',
      request:{seq:request.seq, quote:request.text}, pending:{seq:failure.seq, quote:failure.result}}
    openReviews++
    return {...notes, progress:[{text:'The push was interrupted.',checkSeqs:openReviews === 1 ? [] : [failure.seq]}]}
  })
  const source = f.session('mixed')
  source.turn(1, '以后写完代码都要提交。', '已记下这个项目约定。')
  const settled = await f.call('draft', source.agent)
  assert.equal((await f.call('suggest', source.agent, {basis:settled.basis})).notes, null)
  source.append('turn/start', {turn:2})
  source.append('user/message', {source:{kind:'user'},content:[{type:'text',text:'Please push the prepared fix.'}]})
  source.bash(2,'git status','clean')
  const push = source.bash(2,'git push','Error: tool call aborted',true)
  source.append('turn/end', {turn:2})
  const active = await f.call('draft', source.agent)
  assert.deepEqual((await f.call('suggest', source.agent, {basis:active.basis})).notes, {
    ...notes, progress:[{text:'The push was interrupted.',checkSeqs:[push]}]})
  assert.equal(openReviews, 2, 'a directly cited command must be visible under the finding it supports')
  assert.deepEqual(await f.call('list', source.agent), {cards:[]})
})

test('the turn receipt follows the submitted card and its exact session instead of draft preparation', async t => {
  const f=fixture(t), origin=f.session('first'), target=f.session('second')
  origin.turn(1,'Fix flaky tests','Next step: inspect cleanup.')
  const draft=await f.call('draft',origin.agent)
  assert.ok(draft.basis)
  const notes={goal:'Fix flaky tests',next:'inspect cleanup.',progress:[],blocker:''}
  const input={id:draft.id,basis:draft.basis,notes,checkSeqs:[],agreements:[]}
  await f.call('save',origin.agent,input)
  const preview=await f.call('read',target.agent,{id:draft.id,language:'zh'})
  const text=preview.text!
  assert.match(text,/## 任务进展\n\n无(?:\n|$)/u)
  assert.match((await f.call('preview',origin.agent,input)).text!,/## Task progress\n\nNone(?:\n|$)/)
  const before=target.turn(1,text,'Received')
  const selection = {id:draft.id,language:'zh',position:preview.position}
  const {firstSeq,ticket} = await f.call('input',target.agent,selection)
  const duplicate = await f.call('draft',origin.agent)
  await f.call('save',origin.agent,{...input,id:duplicate.id})
  const refused = await f.call('input',target.agent,{...selection,id:duplicate.id})
  assert.notEqual(refused.text,text)
  assert.equal(refused.text!.split('<!--')[0],text.split('<!--')[0], 'both cards have identical visible Markdown')
  await assert.rejects(f.call('confirm',target.agent,{...selection,firstSeq:0,ticket}),{code:'handoff_changed'})
  await assert.rejects(f.call('confirm',target.agent,{...selection,id:duplicate.id,firstSeq,ticket}),{code:'handoff_changed'})
  assert.equal(f.memory.turnReceipts(target.agent,before).handoff,undefined)
  const changed=target.turn(2,text.replace('inspect cleanup.','something else'),'Okay')
  assert.equal(f.memory.turnReceipts(target.agent,changed).handoff,undefined)
  const submitted=target.turn(3,'请接着处理下面的任务。\n\n'+text+'\n\n请先执行下一步。','Received')
  assert.equal(f.memory.turnReceipts(target.agent,submitted).handoff,undefined)
  await f.call('confirm',target.agent,{...selection,firstSeq,ticket})
  assert.equal(f.memory.turnReceipts(target.agent,before).handoff,undefined)
  assert.equal(f.memory.turnReceipts(target.agent,changed).handoff,undefined)
  const rejectedText = target.turn(4,refused.text!,'Received')
  assert.equal(f.memory.turnReceipts(target.agent,rejectedText).handoff,undefined)
  const receipt=f.memory.turnReceipts(target.agent,submitted)
  assert.equal(receipt.handoff?.id,draft.id)
  assert.deepEqual(receipt.requests,[])
  f.access.blocked='first'
  assert.equal(f.memory.turnReceipts(target.agent,submitted).handoff,undefined)
  f.access.blocked=''
  const messages = JSON.stringify(target.events)
  await f.call('delete',target.agent,input)
  assert.equal(f.memory.turnReceipts(target.agent,submitted).handoff,undefined)
  assert.equal(JSON.stringify(target.events),messages)
  const db = new DatabaseSync(join(f.memory.store.directory,'memory.sqlite'), {readOnly:true})
  try {
    for (const table of ['handoff_cards','handoff_card_inputs'])
      assert.equal(db.prepare('SELECT 1 FROM '+table+' WHERE id=?').get(draft.id!), undefined)
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  } finally { db.close() }
})

test('retrying the original confirmation repairs only an admitted card, even after switching branches', async t => {
  const f = fixture(t), source = f.session('source'), target = f.session('target')
  const notes = {goal:'Deliver the report.',next:'Export CSV.',progress:[],blocker:''}
  source.turn(1,notes.goal,'Working on the export.')
  const {basis,id} = await f.call('draft',source.agent)
  await f.call('save',source.agent,{basis,id,notes,agreements:[],checkSeqs:[]})
  const card = await f.call('read',target.agent,{id})
  const before = target.turn(1,card.text!,'An earlier copy.')
  const {firstSeq,ticket,text} = await f.call('input',target.agent,{id,position:card.position})
  const proof = {id,firstSeq,ticket,position:card.position,submittedOnly:true}
  const changed = target.turn(2,text!.replace('Export CSV.','Wait.'),'An edited copy.')
  const synthetic = target.append('user/message',{source:{kind:'runtime-context'},content:[{type:'text',text}]})
  target.append('user/message',{source:{kind:'user'},content:[{type:'text',text}]},
    {surfaceOp:{op:'replace',startSeq:synthetic,endSeq:synthetic}})
  assert.deepEqual(await f.call('confirm',target.agent,proof),{submitted:false})
  const sent = target.turn(3,'Please continue.\n\n'+text+'\n\nReview the data first.','Received.')
  assert.equal(f.memory.turnReceipts(target.agent,sent).handoff,undefined)
  f.git('switch','-qc','after-sending')
  await assert.rejects(f.call('confirm',target.agent,{...proof,submittedOnly:false}),{code:'handoff_changed'})
  await assert.rejects(f.call('confirm',target.agent,{...proof,firstSeq:0}),{code:'handoff_changed'})
  await assert.rejects(f.call('confirm',target.agent,{...proof,ticket:{...ticket,agreements:[{id:'other',rev:1}]}}),{code:'handoff_changed'})
  const other = f.session('other-receiver')
  other.turn(1,text!,'Another session.')
  await assert.rejects(f.call('confirm',other.agent,proof),{code:'handoff_changed'})
  const restarted = new ProjectMemory(f.memory.ctx,f.profile,{},()=>0)
  try {
    const confirm = handoffDispatcher(restarted)
    assert.deepEqual(await confirm('handoff-confirm',target.agent,proof,new AbortController().signal),{id,submitted:true})
  } finally { restarted.store.close() }
  assert.deepEqual(await f.call('confirm',target.agent,proof),{id,submitted:true})
  assert.equal(f.memory.turnReceipts(target.agent,sent).handoff?.id,id)
  assert.equal(f.memory.turnReceipts(target.agent,before).handoff,undefined)
  assert.equal(f.memory.turnReceipts(target.agent,changed).handoff,undefined)
})

test('only authored instructions around transferred blocks are eligible as memory sources', async t => {
  const f = fixture(t), source = f.session('authored')
  source.turn(1, 'Ship the report.', 'Awaiting approval.')
  const draft = await f.call('draft', source.agent)
  const notes = {goal:'Ship the report.',next:'Ask for approval.',blocker:'',progress:[]}
  const {text} = await f.call('preview', source.agent, {id:draft.id,basis:draft.basis,notes,checkSeqs:[],agreements:[]})
  const target = f.session('rules'), domain = f.memory.domainOf(target.agent.session)!
  const storeId = f.memory.storeId(target.agent.session), generation = f.memory.store.enabledGeneration()
  function submitted(turn: number, parts: {type:string; text?:string}[]) {
    target.append('turn/start', {turn})
    const seq = target.append('user/message', {source:{kind:'user'}, content:parts})
    target.append('plugin:project-memory/source', {turnId:String(turn), sourceSeq:seq, domainId:domain.id, storeId, memoryGeneration:generation})
    target.append('turn/end', {turn})
    return f.memory.proposalSources(target.agent,target.agent,domain,String(turn),generation).events
  }
  const suffix = 'Use metric units in all future reports.'
  assert.deepEqual(submitted(1,[{type:'text',text}]), [])
  const same = submitted(2,[{type:'text',text:text+'\n\n'+suffix}])
  assert.deepEqual(same.map(e => [e.text.trim(), (e.offset ?? 0) + e.text.indexOf(suffix)]), [[suffix,text!.length+2]])
  const split = submitted(3,[{type:'text',text},{type:'image'},{type:'text',text:suffix}])
  assert.deepEqual(split.map(e => [e.text,e.block,e.offset]), [[suffix,2,text!.length+1]])
  const manual = '# Task handoff\n\nGoal: ' + suffix
  assert.deepEqual(submitted(4,[{type:'text',text:manual}]).map(e => e.text), [manual])
  assert.deepEqual(submitted(5,[{type:'text',text:text+'\n\nDo not store this.'}]), [])
  assert.deepEqual(submitted(6,[{type:'text',text:text+'\n\nAPI key: sample'}]), [])
  const prefix = '请接着处理下面的任务。', middle = '另一个任务也请接手。'
  const wrapped = prefix + '\n\n' + text + '\n\n' + middle + '\n\n' + text + '\n\n' + suffix
  const outside = submitted(7,[{type:'text',text:wrapped}])
  assert.deepEqual(outside.map(e => e.text.trim()), [prefix,middle,suffix])
  for (const e of outside) assert.equal(wrapped.slice(e.offset!,e.offset! + e.text.length),e.text)
  const cut = text!.indexOf('\n')
  const crossed = submitted(8,[{type:'text',text:prefix+'\n\n'+text!.slice(0,cut)},{type:'image'},
    {type:'text',text:text!.slice(cut+1)+'\n\n'+suffix}])
  assert.deepEqual(crossed.map(e => [e.text.trim(),e.block]), [[prefix,0],[suffix,2]])
  const prologue = '# Task handoff\n\nGoal: This is my own example. 📝'
  const quotedHeading = submitted(9,[{type:'text',text:prologue+'\n\n'+text+'\n\n'+suffix}])
  assert.deepEqual(quotedHeading.map(e => e.text.trim()), [prologue,suffix])
})
