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

function fixture(t: TestContext) {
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
    const agent = {id,session}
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
  const host = {agents, workingDirectory:{get:(s: Session)=>dirs.get(s.id)},
    get:(key:string) => key==='sandboxPolicy' ? {resolve:()=>({mode:access.readOnly?'read-only':'write'})}
      : key==='remoteAccess' ? {allows:(query:{id?:string})=>query.id!==access.blocked}:undefined,
    logger:{warn(){}}, emit(){} } as unknown as Host
  const memory = new ProjectMemory(host,profile,{nonGitRoots:[other]},()=>0)
  t.after(()=>memory.store.close())
  const dispatch=handoffDispatcher(memory)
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
  assert.ok('basis' in draft && draft.notes)
  assert.deepEqual(draft.checks?.map(c=>[c.command,c.result,c.workdir]),[['npm test','Second assertion failed','src']])
  assert.equal(draft.notes.next,'compare the temporary paths.')
  assert.deepEqual(await f.call('list',target.agent),{cards:[]})
  const input={id:draft.id,basis:draft.basis,notes:draft.notes,checkSeq:draft.checkSeq,agreements:[]}
  await assert.rejects(f.call('save',origin.agent,{...input,checkSeq:999}),{code:'handoff_changed'})
  await f.call('save',origin.agent,input)
  await f.call('save',origin.agent,input)
  const list = await f.call('list',target.agent)
  assert.deepEqual(list.cards?.map(row => ({...row})),[{id:draft.id,source:'origin',goal:'Check the exports'}])
  assert.deepEqual(await f.call('list',foreign.agent),{cards:[]})
  await assert.rejects(f.call('read',foreign.agent,input),{code:'not_found'})
  f.access.blocked=origin.agent.id
  assert.deepEqual(await f.call('list',target.agent),{cards:[]})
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

test('the turn receipt follows the submitted card and its exact session instead of draft preparation', async t => {
  const f=fixture(t), origin=f.session('first'), target=f.session('second')
  origin.turn(1,'Fix flaky tests','Next step: inspect cleanup.')
  const draft=await f.call('draft',origin.agent)
  assert.ok('basis' in draft && draft.notes)
  const input={id:draft.id,basis:draft.basis,notes:draft.notes,checkSeq:null,agreements:[]}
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
