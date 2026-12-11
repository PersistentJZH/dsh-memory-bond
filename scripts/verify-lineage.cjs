#!/usr/bin/env node
// Exercise the installed DSH subagent, compaction and JSONL implementations and the built memory plugin.
// The adapter supplies fixed replies. The only persistent writes are in a disposable profile and Git fixtures.
'use strict'
const assert = require('node:assert/strict')
const { reviewKind, scriptedReview } = require('../test/scripted-memory-review.cjs')
const {spawnSync, execFileSync} = require('node:child_process')
const fs = require('node:fs')
const {createRequire} = require('node:module')
const {tmpdir} = require('node:os')
const path = require('node:path')
const {pathToFileURL} = require('node:url')

const app = process.env.DSH_APP || '/Applications/DeepSeek Harness.app'
const anchor = path.join(app,'Contents/Resources/app.asar/dsh/package.json')
const built = path.resolve(__dirname,'../dist/index.js')
if (!fs.existsSync(built)) throw new Error('Run npm run build first.')

function parent() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(),'dsh-memory-lineage-')))
  const env = {...process.env, ELECTRON_RUN_AS_NODE:'1', HOME:dir, DSH_HOME:path.join(dir,'dsh'),
    DSH_AGENTS_HOME:path.join(dir,'agents'), GIT_CONFIG_GLOBAL:'/dev/null', GIT_CONFIG_NOSYSTEM:'1'}
  try {
    for (const name of ['aurora','profile','sessions']) fs.mkdirSync(path.join(dir,name))
    const git = (cwd,...args) => execFileSync('git',['-C',cwd,...args],{env,stdio:'ignore'})
    const root = path.join(dir,'aurora')
    git(root,'init','-q')
    fs.writeFileSync(path.join(root,'Makefile'),'integration:\n\t@echo integration >> .lineage-choice\ntest-all:\n\t@echo test-all >> .lineage-choice\n')
    git(root,'add','Makefile')
    git(root,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgSign=false','commit','-qm','synthetic fixture')
    git(dir,'clone','-q',root,'clone')
    git(root,'worktree','add','-q','--detach',path.join(dir,'work'))
    fs.writeFileSync(path.join(dir,'work','Makefile'),'test-all:\n\t@true\n')
    for (const phase of ['create','resume']) {
      const run=spawnSync(path.join(app,'Contents/MacOS/DeepSeek Harness'),
        ['--expose-internals',__filename,phase,dir],{env,stdio:'inherit',timeout:45000})
      if (run.status !== 0) throw new Error('DSH lineage '+phase+' failed ('+(run.error?.message ?? run.status)+')')
    }
  } finally { fs.rmSync(dir,{recursive:true,force:true}) }
}

// The adapter makes a deterministic selection only after the tool signal is actually present in the request.
// This verifies late delivery, command dispatch and persistence, not a real model's semantic adoption rate.
const taskSignal='ticket.destination=release-candidate'
function registerProgressFixture(ctx) {
  let processed=0
  ctx.tools.register({name:'lineage_ticket_progress',description:'Read the next completed stage of the synthetic ticket.',
    parameters:{type:'object',properties:{},additionalProperties:false},
    output:{schema:{type:'string'},render:(_,value)=>[{type:'text',text:value}]},
    execute() { return ++processed===6 ? taskSignal : 'intermediate stage '+processed },
  })
}
async function delayedDecision(ctx, pkg, dir, release, nightly) {
  const {LlmAdapter,createUserMessage}=pkg('dsh-llm')
  let requests=0, exitCode
  ctx.on('tools/result',(execution,result)=>{
    if (execution.callId==='delayed-7') exitCode=result.value?.exitCode
  })
  class Delayed extends LlmAdapter {
    async resolveModel(provider,id) {return {provider,id,name:id}}
    async *stream(req) {
      assert.equal(req.sessionId,'delayed-decision')
      assert.equal(req.purpose,undefined)
      const number=++requests
      const outputs=req.messages.filter(m=>m.role==='tool').flatMap(m=>m.content.filter(b=>b.type==='text').map(b=>b.text))
      let name, args
      if (number<=6) {
        assert.ok(!outputs.includes(taskSignal),'task signal appeared before the sixth tool result')
        name='lineage_ticket_progress'; args={}
      } else if (number===7) {
        assert.equal(outputs.at(-1),taskSignal)
        assert.equal(req.messages.filter(m=>m.source?.kind==='user').length,1)
        const snapshot=req.messages.findLast(m=>m.source?.kind==='runtime-context')
        const index=snapshot.source.sections.find(section=>section.name==='project-memory:index')?.text
        assert.ok(index && snapshot.content.some(b=>b.type==='text' && b.text.includes(index)))
        assert.ok(index.includes(nightly+'@1') && index.includes(release+'@1'))
        const choice=index.split('\n').find(line=>line.includes('候选版') && line.endsWith('['+release+'@1]'))
        const action=choice?.match(/→ (make [a-z-]+) \[mem-/u)?.[1]
        assert.equal(action,'make integration','seventh request did not contain the expected actionable rule')
        name='bash'; args={command:action,description:'Run the selected acceptance test'}
      } else {
        assert.equal(number,8)
        yield {type:'block-start',index:0,blockType:'text'}
        yield {type:'block-end',index:0,block:{type:'text',text:'done'}}
        yield {type:'finish',reason:{kind:'stop'}}
        return
      }
      yield {type:'block-start',index:0,blockType:'tool-call'}
      yield {type:'block-end',index:0,block:{type:'tool-call',id:'delayed-'+number,name,arguments:JSON.stringify(args)}}
      yield {type:'finish',reason:{kind:'tool-calls'}}
    }
  }
  ctx.llm.registerAdapter(['delayed-fixture'],new Delayed())
  const root=path.join(dir,'aurora')
  const handle=await ctx.agents.create({sessionId:'delayed-decision',agentOptions:{provider:'delayed-fixture',model:'scripted'},meta:{cwd:root}})
  try {
    handle.agent.followup(createUserMessage({source:{kind:'user'},content:[{type:'text',text:'修好这个工单，准备提交变更。'}]}))
    await handle.agent.whenIdle()
    const events=handle.agent.session.snapshotEvents()
    const calls=events.filter(e=>e.type==='tool/call')
    assert.equal(requests,8)
    assert.equal(events.filter(e=>e.type==='turn/start').length,1)
    assert.equal(events.filter(e=>e.type==='user/message' && e.data.source.kind==='user').length,1)
    assert.deepEqual(calls.map(e=>e.data.name),[...Array(6).fill('lineage_ticket_progress'),'bash'])
    assert.equal(JSON.parse(calls[6].data.arguments).command,'make integration')
    assert.equal(exitCode,0)
    assert.equal(fs.readFileSync(path.join(root,'.lineage-choice'),'utf8'),'integration\n')
    console.log('✓ 单轮无追加用户输入，第六个工具结果出现候选版信号，第七次请求有当前索引，固定适配器首次实际运行 make integration')
  } finally {await handle.dispose()}
}

async function worker(phase,dir) {
  const load=createRequire(anchor), pkg=n=>load('@deepseek-ai/'+n)
  if (process.env.DSH_EXPECT_VERSION)
    assert.equal(load('@deepseek-ai/dsh-agent/package.json').version, process.env.DSH_EXPECT_VERSION)
  const {Context} = pkg('cordis')
  const {LlmAdapter, createUserMessage}=pkg('dsh-llm')
  const ctx=new Context()
  const requests=[], summaries=[], memorySideCalls=[]
  const reviewQuote = '统一写鸣沙二号。'
  const standingQuestion = '以后每次做本项目的借阅登记时，你希望头部写什么？'
  const finalTask = 'Select from the currently valid rules.'
  let reviewed = 0
  const delegatedText='Use the synthetic moonlight token in future.'
  const called=new Set(), childResults=[]
  const mixedCalls=[], mixedResults=new Map()
  const mixedQuote='For future lunar reports, use the synthetic blue heading.'
  class Fixture extends LlmAdapter {
    async resolveModel(provider,id) {return {provider,id,name:id,context:{contextWindow:8192}}}
    async *stream(req) {
      if (reviewKind(req)) { yield* scriptedReview(req,{log:entry=>memorySideCalls.push(entry)}); return }
      const review = req.messages.find(message => message.source?.kind === 'project-memory-review')
      if (review) {
        const request = JSON.parse(review.content[0].text)
        const answers = request.excerpts.filter(excerpt => excerpt.text === reviewQuote)
        for (const excerpt of answers) assert.equal(excerpt.assistantContext, standingQuestion)
        const items = answers.map(excerpt => ({
          turn:excerpt.turn, scope:'project', kind:'rule', topic:'借阅登记头部', owner:'project',
          usage:'proactive', user_quote:reviewQuote, action:reviewQuote,
          retention:{basis:'standing_rule',cue:'统一写',applicability:'conditional',when:'每次做本项目的借阅登记时',contextUse:'answer'},
        }))
        reviewed += items.length
        yield {type:'block-start',index:0,blockType:'text'}
        yield {type:'block-end',index:0,block:{type:'text',text:JSON.stringify({items})}}
        yield {type:'finish',reason:{kind:'stop'}}
        return
      }
      // Tool visibility changes can make DSH project a copy for the adapter.
      // The loop's WeakSet mark belongs to the request seen by llm/stream.
      const conversation=req.purpose !== 'compaction'
      if (conversation) {
        assert.equal(req.purpose,undefined)
        assert.ok(req.sessionId)
      }
      const snapshots=req.messages.filter(m=>m.source?.kind==='runtime-context')
        .map(m=>m.source.sections?.find(s=>s.name==='project-memory:index')?.text || '')
      if (conversation) requests.push({id:req.sessionId,snapshots})
      else summaries.push(req.purpose)
      if (conversation && req.sessionId==='lineage-root' && mixedCalls.length) {
        const {id,name,args}=mixedCalls.shift()
        yield {type:'block-start',index:0,blockType:'tool-call'}
        yield {type:'block-end',index:0,block:{type:'tool-call',id,name,arguments:JSON.stringify(args)}}
        yield {type:'finish',reason:{kind:'tool-calls'}}
        return
      }
      if (conversation && req.messages.some(m=>m.source?.kind==='user' &&
        m.content.some(part=>part.type==='text' && part.text===delegatedText)) && !called.has(req.sessionId)) {
        called.add(req.sessionId)
        assert.ok(req.tools.some(tool=>tool.name==='project_memory_propose'))
        const item={scope:'project',kind:'rule',topic:'moonlight',subject:'project',usage:'proactive',user_quote:delegatedText,action:'Synthetic moonlight token',when:'future',paths:[],exceptions:'',conflicts_with_repo_guidance:false}
        yield {type:'block-start',index:0,blockType:'tool-call'}
        yield {type:'block-end',index:0,block:{type:'tool-call',id:'lineage-source-check',name:'project_memory_propose',arguments:JSON.stringify({items:[item]})}}
        yield {type:'finish',reason:{kind:'tool-calls'}}
        return
      }
      let text = 'Task summary.'
      if (conversation) {
        const user = req.messages.findLast(m=>m.source?.kind==='user')
        text = user?.content.some(b=>b.text===finalTask) ? standingQuestion : 'done'
      }
      yield {type:'block-start',index:0,blockType:'text'}
      yield {type:'block-end',index:0,block:{type:'text',text}}
      yield {type:'finish',reason:{kind:'stop'}}
    }
  }
  const controller=new AbortController()
  const mount=async(n,c)=>{const m=pkg(n);await ctx.plugin(m.default ?? m,c)}
  let handle
  try {
    ctx.provide('profileContext',{dir:path.join(dir,'profile'),installAnchor:anchor})
    for (const n of ['dsh-llm','dsh-session','dsh-session-projection','dsh-system-prompt','dsh-tools',
      'dsh-tool-executor-native','dsh-agent','dsh-fs-local','dsh-working-directory','dsh-commands','dsh-token-meter',
      'dsh-subprocess-local','dsh-shell-env','dsh-bash-local','dsh-tool-bash']) await mount(n)
    await mount('dsh-session-persistence-jsonl',{root:path.join(dir,'sessions'),compression:'none'})
    await mount('dsh-compaction-basic',{auto:false,thresholdRatio:0.6,headroomTokens:0,retainTokens:0,maxTokens:48,compactionRetries:0})
    await mount('dsh-agent-loop',{agents:[]})
    for (const n of ['dsh-subagent','dsh-subagent-fork-in-process','dsh-subagent-spawn-in-process']) await mount(n)
    registerProgressFixture(ctx)
    ctx.llm.registerAdapter(['lineage-fixture'],new Fixture())
    const plugin=await import(pathToFileURL(built).href)
    await ctx.plugin({name:plugin.name,inject:plugin.inject,apply:plugin.apply}, {promptLanguage:'zh'})
    assert.ok(ctx.get('projectMemoryReady'))
    ctx.on('tools/pre-execute',async (execution,next)=>{
      if (execution.callId==='lineage-switch') {
        assert.equal(ctx.workingDirectory.get(execution.agent.session),path.join(dir,'aurora'))
        await ctx.workingDirectory.set(execution.agent,path.join(dir,'clone'),execution.signal)
      }
      return next()
    })
    ctx.on('session/event',(session,event)=>{
      if (event.type==='tool/result' && /^lineage-(switch|read|search)$/.test(event.data.message.toolCallId)) {
        mixedResults.set(event.data.message.toolCallId,JSON.parse(event.data.message.content.filter(p=>p.type==='text').map(p=>p.text).join('')))
      }
      if (event.type==='tool/result' && event.data.message.toolCallId==='lineage-source-check') {
        childResults.push(event.data.message.content.filter(p=>p.type==='text').map(p=>p.text).join(''))
      }
    })
    const id='lineage-root'
    const options={provider:'lineage-fixture',model:'synthetic'}
    handle=phase==='create' ? await ctx.agents.create({sessionId:id,agentOptions:options,meta:{cwd:path.join(dir,'aurora')}})
      : await ctx.agents.resume({resumeSessionId:id,agentOptions:options})
    const agent=handle.agent
    async function step(text) {
      const n=requests.length
      agent.followup(createUserMessage({source:{kind:'user'},content:[{type:'text',text}]}))
      await agent.whenIdle()
      assert.ok(requests.length>n && requests.at(-1).id===id,
        'root model request missing: '+JSON.stringify(agent.session.snapshotEvents().findLast(e=>e.type==='turn/end')?.data.reason))
      return requests.at(-1).snapshots
    }
    async function command(verb) {
      const response=await ctx.commands.execute(agent,'/project-memory '+verb,[],controller.signal)
      assert.equal(response?.result.kind,'success',response?.result.text)
      return JSON.parse(response.result.text)
    }
    async function remember(action,when) {
      const r=await command('remember '+JSON.stringify({action,when}))
      assert.equal(r.status,'saved')
      return r.entries[0].id
    }
    async function child(provider,cwd,prompt='Inspect this checkout.') {
      const n=requests.length
      const activation=await ctx.subagents.startActivation({provider,cwd,label:'lineage-'+provider,
        prompt:[{type:'text',text:prompt}],parent:agent,signal:controller.signal,delivery:'caller'})
      await activation.result
      const first=requests.slice(n).find(r=>r.id===activation.childId)
      assert.ok(first,'child missing from model requests')
      return first.snapshots
    }
    const state=path.join(dir,'ids.json')
    if (phase==='create') {
      const release=await remember('make integration','候选版'), nightly=await remember('make test-all','夜间')
      fs.writeFileSync(state,JSON.stringify([release,nightly]),{mode:0o600})
      await delayedDecision(ctx,pkg,dir,release,nightly)
      const initial=await step('Review the release choice. '+('Synthetic prior context. '.repeat(160)))
      assert.ok(initial.at(-1).includes(release+'@1') && initial.at(-1).includes(nightly+'@1'))
      const wt=await child('spawn',path.join(dir,'work'))
      assert.ok(wt.at(-1).includes(nightly+'@1') && !wt.join('\n').includes(release))
      const foreign=await child('spawn',path.join(dir,'clone'))
      assert.ok(!foreign.join('\n').includes(nightly) && !foreign.join('\n').includes(release))
      console.log('✓ 原生 spawn 在同仓 worktree 只获得目标仍存在的规则，在独立 clone 看不到父项目编号')

      await child('spawn',path.join(dir,'aurora'),delegatedText)
      assert.equal(childResults.length,1,'delegated source check missing')
      assert.equal(JSON.parse(childResults[0]).results?.[0]?.reason ?? JSON.parse(childResults[0]).status,'invalid_source')
      assert.deepEqual(await command('inbox'),[])
      console.log('✓ 子代理初始任务虽标为 user，模型转述不能被当成真人原话')
      await command('forget '+release+'@1')
      const inherited=await child('fork',path.join(dir,'aurora'))
      assert.ok(inherited.some(s=>s.includes(release+'@1')),'fork did not inherit prior index in history')
      assert.ok(inherited.at(-1).includes('['+release+'] 已撤回') && inherited.at(-1).includes(nightly+'@1'),'missing inherited revocation marker')
      assert.ok(!inherited.at(-1).includes('make integration'))
      const clean=await child('spawn',path.join(dir,'aurora'))
      assert.ok(clean.at(-1).includes(nightly+'@1') && !clean.join('\n').includes(release))
      console.log('✓ 同项目 fork 收到父历史中旧版的撤回通知，干净 spawn 只收到仍有效的夜间规则')

      const before=await step('Continue after withdrawal.')
      assert.ok(before.at(-1).includes('['+release+'] 已撤回'))
      mixedCalls.push(
        {id:'lineage-switch',name:'project_memory_propose',args:{items:[{scope:'project',kind:'rule',topic:'lunar heading',subject:'project',usage:'proactive',action:'Use the synthetic blue heading',
          user_quote:mixedQuote,when:'future lunar reports',exceptions:'',paths:[],conflicts_with_repo_guidance:false}]}},
        {id:'lineage-read',name:'project_memory_source',args:{id:nightly}},
        {id:'lineage-search',name:'project_memory_search',args:{query:'make test-all'}},
      )
      const inClone=await step(mixedQuote)
      assert.equal(ctx.workingDirectory.get(agent.session),path.join(dir,'clone'))
      const denied = mixedResults.get('lineage-switch')
      assert.equal(denied.results?.[0]?.reason ?? denied.status,'invalid_source')
      assert.deepEqual(mixedResults.get('lineage-read'),{status:'not_found'})
      assert.deepEqual(mixedResults.get('lineage-search').rules,[])
      assert.ok(!inClone.at(-1).includes(nightly) && !inClone.at(-1).includes(release))
      assert.deepEqual((await command('status')).withdrawn,[])
      assert.deepEqual(await command('inbox'),[])
      await ctx.workingDirectory.set(agent,path.join(dir,'aurora'),controller.signal)
      const back=await step('Continue in Aurora.')
      assert.ok(back.at(-1).includes('['+release+'] 已撤回') && back.at(-1).includes(nightly+'@1'))
      assert.equal((await command('read '+nightly+'@1')).action,'make test-all')
      assert.deepEqual(await command('inbox'),[])
      console.log('✓ 同一根会话收到原话后切仓执行，提案、直读、同词检索与撤回通知都重新验域；切回后恢复原项目索引')

      const committed=await ctx.compaction.compactNow(agent,controller.signal)
      assert.ok(committed,'manual compaction had no eligible history')
      const summary=agent.session.snapshotEvents().findLast(e=>e.type==='compaction/summary')
      assert.ok(summary && summaries.length>=1)
      const after=await step(finalTask)
      assert.ok(after.at(-1).includes('['+release+'] 已撤回') && after.at(-1).includes(nightly+'@1'))
      assert.ok(!after.join('\n').includes(release+'@1'))
      console.log('✓ 真实压缩覆盖旧索引后，新请求补发当前规则及撤回通知')
    } else {
      const [release,nightly]=JSON.parse(fs.readFileSync(state,'utf8'))
      const next=await step(reviewQuote)
      assert.ok(next.at(-1).includes('['+release+'] 已撤回') && next.at(-1).includes(nightly+'@1'))
      assert.ok(!next.join('\n').includes(release+'@1'))
      console.log('✓ 新进程从原生 JSONL 冷恢复压缩后的会话，下一次模型请求仍保留撤回通知')
      const deadline = Date.now() + 8000
      let recovered
      while (Date.now() < deadline && !recovered) {
        await new Promise(resolve => setTimeout(resolve, 50))
        recovered = (await command('status')).rules.find(rule => rule.action.includes('鸣沙二号'))
      }
      assert.equal(reviewed, 1, 'a completed foreground turn should trigger a tool-free review on the same route')
      assert.equal(recovered?.action, reviewQuote, 'the saved instruction must contain only the user’s words')
      assert.equal(recovered.when, '每次做本项目的借阅登记时')
      assert.ok((await step('帮我做本项目的借阅登记，填写头部。')).at(-1).includes('鸣沙二号'))
      assert.ok(!(await step('检查数据库写锁。')).at(-1).includes('鸣沙二号'))
      console.log('✓ 前台未调用提议工具，实际 DSH 轮末补查读取用户原话并写入，新请求收到主动约定')
    }
  } finally {if (handle) await handle.dispose(); await ctx.fiber.dispose()}
}
if (!process.versions.electron) parent()
else worker(process.argv[2],process.argv[3]).catch(e=>{console.error(e);process.exitCode=1})
