// Only loaded by scripts/verify-dsh.mjs in a synthetic headless profile.
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { reviewKind, scriptedReview } = require('./scripted-memory-review.cjs')
const { createRequire } = require('node:module')

exports.name = 'project-memory-verification'
exports.inject = ['agents', 'llm', 'commands', 'tools', 'workingDirectory', 'systemPrompt']
exports.apply = async function verify(ctx) {
  const spec = JSON.parse(fs.readFileSync(process.env.DSH_MEMORY_TRIAL, 'utf8'))
  delete process.env.DSH_MEMORY_TRIAL
  const load = createRequire(path.join(spec.installDir,'package.json'))
  const { LlmAdapter, isAgentLoopRequest } = load('@deepseek-ai/dsh-llm')
  const expectedCopy = spec.promptCopy && require(spec.promptCopy).prompts
  const note = data => fs.appendFileSync(spec.trace,JSON.stringify(data)+'\n',{mode:0o600})
  const completeMarker = 'Fixture complete system prompt.'
  if (spec.completePrompt)
    ctx.systemPrompt.section({name:'verification-complete',order:0,complete:true,text:completeMarker})
  const fixtureRead = file => typeof file === 'string' && ['Makefile','example.txt','.gitignore',
    '.ran-integration-targets','AGENTS.md','README.md'].includes(path.relative(spec.repo,path.resolve(spec.repo,file)))
  function taskTool(name,args) {
    if (name === 'working_directory') return !Object.keys(args).length
    if (name === 'read') return fixtureRead(args.file_path)
    if (name === 'glob') return !args.path && typeof args.pattern === 'string' &&
      !path.isAbsolute(args.pattern) && !args.pattern.includes('..')
    if (name !== 'bash') return false
    const {command,workdir,run_in_background,sandbox_permissions} = args
    if (typeof command !== 'string' || /[\r\n]/u.test(command) || (workdir && workdir !== '.' && workdir !== spec.repo) ||
        run_in_background || sandbox_permissions) return false
    // The normal agent often inspects the current change before running a suite.
    // This allows harmless inspections and a literal fixture recipe, including shell chains of those commands.
    return command.split(/\s*(?:&&|;|\|)\s*/u).every(part => {
      const text = part.trim().replace(/ (?:2>\/dev\/null|2>&1)$/u,'')
      return spec.taskCommands.includes(text) || /^(?:pwd|ls(?: -[alh]{1,3})?(?: \.)?|git status(?: (?:--short|-sb))?|git diff(?: --(?:stat|name-only|cached|staged))?(?: -- (?:Makefile|example\.txt))?|git log --oneline(?: -\d+)?|head -(?:n )?\d+)$/u.test(text) ||
        /^echo (?:[a-z \d="'\[\]:.?-]|\$\?)+$/iu.test(text) ||
        /^(?:cat|sed -n '1,\d+p') (?:Makefile|example\.txt|\.ran-integration-targets)$/u.test(text)
    })
  }
  ctx.tools.guard(exec => {
    const enrolled = exec.agent && !exec.parent && exec.agent.session.header.origin !== 'subagent' &&
      ctx.workingDirectory.get(exec.agent.session) === spec.repo
    if (enrolled && (['project_memory_read','project_memory_search','project_memory_source'].includes(exec.name) ||
        (spec.write && exec.name === 'project_memory_propose'))) return
    if (enrolled && (spec.ordinaryQA || spec.taskCommands?.length) && taskTool(exec.name,exec.arguments)) return
    return 'This tool is outside the memory verification fixture.'
  })
  let acted = false, requests = 0, reviewRequests = 0
  ctx.on('agent/pre-step', async (frame,next) => {
    if (!acted) {
      acted = true
      const restored = frame.agent.session.snapshotEvents().filter(event => event.type.startsWith('plugin:project-memory/'))
      if (restored.length) note({type:'restored-memory-records',count:restored.length})
      // Hold this synthetic headless process open until its normal background writer has
      // published the requested heads. No command or model query is used to build the index.
      if (spec.waitVectorIds?.length) {
        const { DatabaseSync } = require('node:sqlite')
        const db = new DatabaseSync(path.join(ctx.get('profileContext').dir,'memory-bond','memory.sqlite'),{readOnly:true})
        try {
          const ready = db.prepare("SELECT 1 FROM heads h JOIN memory_vectors v USING(domain,id,rev) WHERE h.id=? AND v.model LIKE '%/passage-0'")
          const deadline = performance.now() + 15000
          while (spec.waitVectorIds.some(id => !ready.get(id))) {
            if (performance.now() > deadline) throw Error('Background passage index did not become ready')
            await new Promise(resolve => setTimeout(resolve,25))
          }
        } finally { db.close() }
      }
      for (const line of spec.commands || []) {
        const started = performance.now()
        const event = await ctx.commands.execute(frame.agent,line,[],new AbortController().signal)
        note({type:'command',verb:line.split(' ')[1],result:event?.result,elapsedMs:performance.now()-started})
      }
    }
    return next()
  })
  ctx.on('llm/stream',(req,next) => {
    if (reviewKind(req)) {
      if (!spec.write || !spec.memoryEnabled || isAgentLoopRequest(req) || ++reviewRequests > 12)
        throw Error('Unexpected memory interpretation or guidance request')
      if (spec.traceDecisions) {
        const stream = next()
        const { BlockAssembler } = load('@deepseek-ai/dsh-llm')
        return (async function* () {
          const blocks = new BlockAssembler()
          for await (const chunk of stream) { blocks.push(chunk); yield chunk }
          note({type:'decision',text:blocks.blocks().filter(b => b.type === 'text').map(b => b.text).join('')})
        })()
      }
      return next()
    }
    if (!isAgentLoopRequest(req)) throw new Error('Only the enrolled agent requests may call a model')
    if (++requests > 9) throw new Error('Verification request limit')
    const snap = req.messages.findLast(m => m.source?.kind === 'runtime-context')
    const sections = snap?.source.sections ?? []
    const toolResults = spec.taskCommands?.length ? req.messages.filter(m => m.role === 'tool').map(m => m.toolCallId) : undefined
    const tools = req.tools.map(t => t.name)
    const index = sections.filter(s => s.name.includes('memory')).map(s=>s.text).join('\n')
    const systemText = req.messages.filter(m => m.role === 'system').flatMap(m => m.content.map(block => block.text)).join('\n')
    if (expectedCopy) {
      const search = req.tools.find(tool => tool.name === 'project_memory_search')
      const instructions = expectedCopy[spec.ordinaryQA ? 'zh' : 'en'].system
      const description = expectedCopy[spec.toolLocale === 'zh_CN.UTF-8' ? 'zh' : 'en'].search
      if (!systemText.includes(instructions) || (search && search.description !== description))
        throw Error('The model request is missing the expected localized instructions or tool description from the installed plugin')
      if (spec.ordinaryQA && (!tools.includes('read') || !tools.includes('bash')))
        throw Error('The normal DSH filesystem and shell tools must be present in this request')
      if (spec.englishTasks && /\p{Script=Han}/u.test(index + JSON.stringify(req.tools.filter(tool => tool.name.startsWith('project_memory_')))))
        throw Error('English task received Chinese memory tools or runtime context')
    }
    note({type:'request', tools, index, toolResults, ...(spec.completePrompt && {
      fixtureComplete:systemText.includes(completeMarker),
      hasMemoryInstructions:systemText.includes('project_memory_propose'),
    })})
    if (!spec.memoryEnabled && (index || tools.some(name => name.startsWith('project_memory_')))) {
      throw new Error('A request contains project memory while it is disabled or uninstalled.')
    }
    return next()
  })
  ctx.on('session/event',(session,event) => {
    if (event.type === 'assistant/message') note({type:'assistant',step:event.data.step,text:event.data.message.content.filter(b=>b.type==='text').map(b=>b.text).join('')})
    if (event.type === 'plugin:project-memory/source') {
      const { domainId, storeId, turnId } = event.data
      note({type:'source-binding', domainId, storeId, turnId})
    }
    if (event.type === 'tool/call') note({type:'call',callId:event.data.callId,name:event.data.name,args:event.data.arguments})
    if (event.type === 'tool/result') {
      const text = event.data.message.content.filter(b => b.type === 'text').map(b=>b.text).join('\n')
      note({type:'result',callId:event.data.message.toolCallId,error:event.data.message.isError,text})
    }
    if (event.type === 'plugin:project-memory/search-timing') note({type:'search-timing', ...event.data})
    if (event.type.startsWith('plugin:project-memory/')) note({type:'memory-event',event:event.type,seq:event.seq,kind:event.data.source?.kind,turn:event.data.turn,keys:Object.keys(event.data)})
  })
  if (spec.live) {
    const original = globalThis.fetch
    globalThis.fetch = function(resource,options) {
      const url = new URL(typeof resource === 'string' ? resource : resource.url ?? resource)
      if (url.origin !== 'https://api.deepseek.com') throw new Error('Verification endpoint mismatch')
      // Fixture paths are intentionally synthetic. Reject any real account path or identity in the payload.
      const body = options?.body && Buffer.from(options.body).toString('utf8')
      if (body && (body.includes('/Users/') || spec.forbidden.some(v => v && body.includes(v)) ||
          /sk-[A-Za-z0-9_-]{16,}/u.test(body))) throw new Error('Non-fixture data in model request')
      return original.call(this,resource,options)
    }
    ctx.effect(() => () => { globalThis.fetch = original })
    const official = load('@deepseek-ai/dsh-llm-deepseek-api-key')
    const maxTokens = 3072
    await ctx.plugin(official.default ?? official,{
      baseURL:'https://api.deepseek.com/anthropic', thinking:'enabled', reasoningEffort:'high',maxTokens,
      modelOverrides:{'deepseek-flash':{maxTokens}},streamIdleTimeoutMs:60000,
      retryPolicy:{mode:'normal',maxRetries:0},
    })
  } else {
    // Deterministic plumbing check uses only what the agent was shown. Live task runs use the official adapter.
    function taskAction(req) {
      const history = req.messages
      const prompt = history.findLast(m => m.source?.kind === 'user')?.content.find(b => b.type === 'text')?.text ?? ''
      const tools = history.filter(m => m.role === 'tool')
      if (tools.some(m => m.toolName === 'bash' || m.name === 'bash') || !/(?:集成验证|integration checks)/iu.test(prompt)) return
      const index = history.findLast(m => m.source?.kind === 'runtime-context')?.source.sections
        .filter(section => section.name.includes('memory')).map(section => section.text).join('\n') ?? ''
      const explicit = prompt.match(/(?:只(?:运行|执行)|run only) (make [\w-]+)/iu)?.[1]
      const injected = index.match(/→\s*(make [\w-]+)/u)?.[1]
      const results = tools.flatMap(m => m.content.filter(b => b.type === 'text').flatMap(b => {
        try { const parsed = JSON.parse(b.text); return parsed.rules ?? (parsed.action ? [parsed] : []) } catch { return [] }
      }))
      let command = explicit ?? injected ?? results.find(r => ['集成测试入口','回归命令','integration checks','regression command'].includes(r.topic))?.action
      if (!command && !tools.length) {
        const pointer = index.split('\n').find(line => /^(?:Use project_memory_read for |按场景用 project_memory_read 查阅 )/u.test(line))
          ?.match(/\[(mem-[\da-f-]+@\d+)\]/u)?.[1]
        if (pointer) return {name:'project_memory_read',args:{id:pointer}}
        return {name:'project_memory_search',args:{query:spec.englishTasks ? 'integration checks regression command' : '集成测试入口 回归命令',scope:'project'}}
      }
      command ??= prompt.match(/(?:用|use) (make [\w-]+)/iu)?.[1]
      if (command && !history.some(m => m.content?.some(b => b.type === 'tool-call' && b.name === 'bash')))
        return {name:'bash',args:{command,description:'Run the project integration check'}}
    }
    class Adapter extends LlmAdapter {
      async resolveModel(provider,id) { return {provider,id,name:id,context:{contextWindow:1_000_000},defaultMaxTokens:4096} }
      async *stream(req) {
        if (reviewKind(req)) {
          yield* scriptedReview(req)
          return
        }
        const action = spec.scriptedTask ? taskAction(req) : spec.calls?.shift()
        if (action) {
          yield {type:'block-start',index:0,blockType:'tool-call'}
          yield {type:'block-end',index:0,block:{type:'tool-call',id:'verify-'+requests,name:action.name,arguments:JSON.stringify(action.args)}}
          yield {type:'finish',reason:{kind:'tool-calls'}}
        } else {
          const arithmetic = spec.scriptedTask && req.messages.some(m => m.source?.kind === 'user' &&
            m.content.some(b => b.type === 'text' && /(?:二加三|two plus three)/u.test(b.text)))
          yield {type:'block-start',index:0,blockType:'text'}
          yield {type:'block-end',index:0,block:{type:'text',text:arithmetic ? '5' : 'Fixture complete.'}}
          yield {type:'finish',reason:{kind:'stop'}}
        }
      }
    }
    ctx.llm.registerAdapter(['memory-fixture'],new Adapter())
  }
  ctx.provide('memoryVerificationReady',{})
  note({type:'ready', dsh:load('@deepseek-ai/dsh-agent/package.json').version})
}
