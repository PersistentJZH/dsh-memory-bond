const { reviewKind, scriptedReview } = require('./scripted-memory-review.cjs')
// Runs only in a throwaway profile created by verify.mjs.
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs')
const { createRequire } = require('node:module')
const { randomUUID } = require('node:crypto')
const path = require('node:path')
exports.name = 'project-memory-ui-fixture'
exports.inject = ['llm', 'agents', 'appReady', 'workspaceRegistry', 'sessionController', 'settings', 'commands']
exports.apply = (ctx, config) => {
  const spec = JSON.parse(readFileSync(config.spec, 'utf8'))
  // The original desktop wrote an unlabelled expand receipt and a retained
  // global quote. Recreate those two old shapes in this throwaway profile.
  ctx.on('tools/post-execute', async (execution, result, next) => {
    const decision = await next()
    if (execution.callId !== 'ui-pre-inline-source' || decision.kind !== 'accept') return decision
    const value = JSON.parse(result.value)
    const {DatabaseSync} = require('node:sqlite')
    const store = new DatabaseSync(path.join(ctx.get('profileContext').dir, 'memory-bond', 'memory.sqlite'))
    try {
      const receipt = store.prepare("UPDATE audit SET meta=json_remove(meta,'$.outcome') WHERE event='expand' AND session=? AND memory=? AND json_extract(meta,'$.call')=? AND json_extract(meta,'$.outcome')='lookup'")
      if (receipt.run(execution.agent.id, value.id, execution.callId).changes !== 1)
        throw Error('Missing ordinary source lookup for the historical fixture')
    } finally { store.close() }
    const {id, rev, scope, quote} = value
    return {...decision, value:JSON.stringify({id, rev, scope, quote, evidence:'retained_quote'})}
  })
  const releaseNotes = spec.settingsDemo?.find(entry => entry.scope === 'project')
  const load = createRequire(path.join(spec.runtime, 'package.json'))
  const { LlmAdapter } = load('@deepseek-ai/dsh-llm')
  // Exercise explicit project-exception review using the real operator command.
  const requested = new Set()
  const revised = new Set()
  const pendingPrompts = new Map()
  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const decision = await next()
    const session = agent?.session
    if (session && !requested.has(session.id)) {
      const user = session.snapshotEvents().findLast(e => e.type === 'user/message' && e.data.source?.kind === 'user')
      const message = decision.messages?.findLast(m => m.source?.kind === 'user')
      const text = message?.content.map(b => b.text).join('') ?? user?.data.content.map(b => b.text).join('') ?? pendingPrompts.get(session.id)
      if (text === spec.importPrompt) {
        requested.add(session.id)
        const result = await ctx.commands.execute(agent, '/project-memory import claude', [], signal)
        if (result?.result.kind !== 'success' || JSON.parse(result.result.text).proposals.length !== 1)
          throw Error('Expected one pending file import: ' + result?.result.text)
      }
      const target = text === spec.reviseCode ? spec.projectCode : text === spec.reviseDocs ? spec.docsRule : undefined
      const revisionKey = session.id + '/' + text
      if (target && !revised.has(revisionKey)) {
        revised.add(revisionKey)
        const status = await ctx.commands.execute(agent, '/project-memory status', [], signal)
        const rule = JSON.parse(status.result.text).rules.find(row => row.action === target)
        const result = await ctx.commands.execute(agent, '/project-memory revise ' + rule.id + '@' + rule.rev + ' ' + text, [], signal)
        if (result?.result.kind !== 'success') throw Error('Failed to create the project revision card')
      }
      const item = text === spec.items.map(x => x.user_quote).join('。') ? spec.items[1] :
        text === spec.heldItem.user_quote ? spec.heldItem : undefined
      if (item) {
        requested.add(session.id)
        const { when, action } = item
        const command = '/project-memory remember ' + JSON.stringify({ when, action })
        const event = await ctx.commands.execute(agent, command, [], signal ?? new AbortController().signal)
        if (event?.result.kind !== 'success') throw Error('Manual project review fixture failed: ' + event?.result.text)
      }
    }
    return decision
  })
  class Offline extends LlmAdapter {
    async listModels(provider) { return [await this.resolveModel(provider, 'fixture')] }
    async resolveModel(provider, id) { return { provider, id, name: id } }
    async *stream(req) {
      const kind = req.messages[0]?.source?.kind
      if (kind === 'project-memory-handoff' || kind === 'project-memory-handoff-notes') {
        if (spec.handoffHold && existsSync(spec.handoffHold) && readFileSync(spec.handoffHold, 'utf8') === 'fail')
          throw Error('The fixture model is unavailable')
        while (spec.handoffHold && existsSync(spec.handoffHold)) {
          req.signal?.throwIfAborted()
          await new Promise(resolve => setTimeout(resolve, 40))
        }
        req.signal?.throwIfAborted()
        const evidence = JSON.parse(req.messages[0].content[0].text)
        const zh = evidence.language === 'zh'
        const request = evidence.excerpts.find(e => e.role === 'user' && e.text === spec.handoffRequest)
        const pending = evidence.excerpts.find(e => e.role === 'assistant' && e.text === 'The comparison is still pending.')
        const userStates = evidence.excerpts.filter(e => e.role === 'user')
          .map(e => ({seq:e.seq, state:e === request && pending ? 'open' : 'settled'}))
        const decision = request && pending ? {userStates, status:'task',
          request:{seq:request.seq, quote:request.text}, pending:{seq:pending.seq, quote:pending.text}} : {userStates, status:'no_task'}
        const reply = kind === 'project-memory-handoff' ? decision : {
          goal:zh ? '核对两轮会话中的导出检查' : 'Review the export checks across both turns',
          progress:[{text:zh ? '两轮导出检查均已返回结果。' : 'Both export checks returned a result.',
            checkSeqs:evidence.checks.filter(c => [spec.receiptCommand,'echo handoff-second-check'].includes(c.command)).map(c => c.seq)}],
          blocker:'', next:zh ? '比对两轮的导出结果。' : 'Compare the two export results.',
        }
        yield { type:'block-start', blockType:'text', index:0 }
        yield { type:'block-end', index:0, block:{type:'text', text:JSON.stringify(reply)} }
        yield { type:'finish', reason:{kind:'stop'} }
        return
      }
      if (reviewKind(req)) {
        const cases = new Map([
          ...(spec.settingsDemo ?? []).map(({quote, scope, action}) => [quote, {owner:scope === 'global' ? 'speaker' : 'project', action}]),
          [spec.nameMessage, {owner:'speaker', action:spec.displayName}],
          [spec.preferenceMessage, {owner:'speaker'}],
          [spec.birthday, {owner:'speaker'}],
          [spec.onceOnly, {reason:'one_time_request'}],
          [spec.projectCode, {owner:'project'}],
          [spec.docsRule, {owner:'project'}],
          ...spec.duplicateFacts.map(f => [f.quote, {owner:'named',create:true,action:f.quote.split('，')[1].replace(/。$/u,'')}]),
        ])
        yield* scriptedReview(req,{cases, log:entry=>appendFileSync(spec.sideTrace,JSON.stringify(entry)+'\n')})
        return
      }
      if (req.messages[0]?.source?.kind === 'project-memory-consolidation') {
        const pair = JSON.parse(req.messages[0].content[0].text)
        appendFileSync(spec.consolidationTrace, JSON.stringify(pair) + '\n')
        const duplicates = [pair.left, pair.right].every(record => record.subject === '制图组')
        yield { type:'block-start', blockType:'text', index:0 }
        yield { type:'block-end', index:0, block:{type:'text', text:JSON.stringify({decision: duplicates ? 'duplicate' : 'distinct'})} }
        yield { type:'finish', reason:{kind:'stop'} }
        return
      }
      const user = req.messages.findLast(m => m.role === 'user' && m.source?.kind === 'user')
      const message = user?.content.map(b => b.text).join('')
      if (message && message === spec.copiedTargetQuestion) {
        const prior = req.messages.filter(m => m.role === 'tool' && !m.isError)
          .map(m => JSON.parse(m.content[0].text)).find(r => r.citation_target)
        if (!prior) throw Error('Missing previously issued target for the replay fixture')
        const text = '这是[重复的文字](' + prior.citation_target + ')。'
        yield {type:'block-start', blockType:'text', index:0}
        yield {type:'block-end', index:0, block:{type:'text', text}}
        yield {type:'finish', reason:{kind:'stop'}}
        return
      }
      if (message && [spec.birthdayQuestion, spec.birthdaySourceQuestion, spec.birthdayHistoryQuestion, spec.birthdayOmittedQuestion].includes(message)) {
        const results = req.messages.filter(m => m.role === 'tool' && !m.isError)
          .map(m => JSON.parse(m.content.filter(b => b.type === 'text').map(b => b.text).join('')))
        const fact = results.flatMap(r => r.rules ?? []).find(r => r.topic === '生日')
        const turnResults = req.messages.slice(req.messages.lastIndexOf(user) + 1).filter(m => m.role === 'tool' && !m.isError)
        const origin = turnResults.map(m => JSON.parse(m.content[0].text)).find(r => fact && r.id === fact.id && r.evidence)
        const wantsSource = message !== spec.birthdayQuestion
        if (!fact || (wantsSource && !origin)) {
          const name = fact ? 'project_memory_source' : 'project_memory_search'
          const args = fact ? {id:fact.id, rev:fact.rev,
            ...(message !== spec.birthdayHistoryQuestion && {intent:'user_requested_provenance'})}
            : {query:'生日', subject:'self', topic:'生日', scope:'global'}
          yield {type:'block-start', blockType:'tool-call', index:0}
          const id = fact && message === spec.birthdayHistoryQuestion ? 'ui-pre-inline-source' : randomUUID()
          yield {type:'block-end', index:0, block:{type:'tool-call', id, name, arguments:JSON.stringify(args)}}
          yield {type:'finish', reason:{kind:'tool-calls'}}
          return
        }
        if (fact.action !== spec.birthday || (wantsSource && origin.quote !== spec.birthday) ||
            (message === spec.birthdaySourceQuestion && !Number.isFinite(origin.time)))
          throw Error('The saved birthday or verified original time was not delivered')
        let answer = '你的生日是 1987 年 4 月 12 日。'
        if (message === spec.birthdayHistoryQuestion) {
          if ('citation_target' in origin) throw Error('Expected a pre-inline native source result')
          answer = '你当时说的是“' + origin.quote + '”。'
        } else if (wantsSource) {
          if (!/^about:blank#dsh-memory-source-[a-f0-9]{10}$/u.test(origin.citation_target))
            throw Error('The model did not receive a verified citation target')
          if (!origin.citation_template?.includes('](' + origin.citation_target + ')'))
            throw Error('The citation template did not include the issued destination')
          if (message === spec.birthdayOmittedQuestion) answer = '当时的记录里有你的出生日期。'
          else answer = '你在' + new Intl.DateTimeFormat('zh-CN', {
            dateStyle:'long', timeStyle:'short', timeZone:'Asia/Shanghai',
          }).format(origin.time) + '（北京时间）的[' + spec.birthdayLinkText + '](' + origin.citation_target + ')里告诉过我。'
        }
        yield {type:'block-start', blockType:'text', index:0}
        yield {type:'block-end', index:0, block:{type:'text', text:answer}}
        yield {type:'finish', reason:{kind:'stop'}}
        return
      }
      if (spec.handoffRequest && message === spec.handoffRequest) {
        const count = req.messages.slice(req.messages.lastIndexOf(user) + 1).filter(m => m.role === 'tool').length
        const command = ['echo handoff-second-check', 'pwd'][count]
        if (command) {
          yield {type:'block-start', blockType:'tool-call', index:0}
          yield {type:'block-end', index:0, block:{type:'tool-call', id:'handoff-observation-' + count, name:'bash',
            arguments:JSON.stringify({description:'Inspect the export fixture', command})}}
          yield {type:'finish', reason:{kind:'tool-calls'}}
          return
        }
      }
      if (message === spec.receiptRun) {
        const results = req.messages.slice(req.messages.lastIndexOf(user) + 1).filter(m => m.role === 'tool')
        const body = results.length && JSON.parse(results[0].content[0].text)
        if (results.length < 2) {
          const index = req.messages.findLast(m => m.source?.kind === 'runtime-context')?.source.sections
            ?.find(s => s.name === 'project-memory:index')?.text ?? ''
          const ref = index.match(/receiptprobe\s+\[(mem-[a-f0-9-]+@\d+)\]/i)?.[1]
          if (!ref || (body && body.action !== spec.receiptCommand)) throw Error('Missing expected receipt probe')
          const name = body ? 'bash' : 'project_memory_read'
          const args = body ? { description: 'Verify the local receipt fixture', command: body.action } : { id: ref }
          yield { type: 'block-start', blockType: 'tool-call', index: 0 }
          yield { type: 'block-end', index: 0, block: {
            type: 'tool-call', id: 'ui-receipt-' + name, name, arguments: JSON.stringify(args),
          } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        if (results[1].isError) throw Error('Receipt probe command failed')
        yield { type: 'block-start', blockType: 'text', index: 0 }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Verified ' + body.id + '@' + body.rev } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const held = message === spec.heldItem.user_quote
      const cases = [
        ...(spec.settingsDemo ?? []).map(({quote, scope, topic, action}) => [quote,
          {scope, kind:scope === 'global' ? 'preference' : 'rule', topic, action, usage:'proactive'}]),
        [spec.receiptSeed, {scope:'project', kind:'rule', topic:'receiptprobe', usage:'on_demand', action:spec.receiptCommand}],
        ...spec.duplicateFacts.map(({topic,quote}) => [quote, {scope:'project', kind:'fact', subject:'制图组',
          topic, keywords:['图稿尺寸'], action:'使用毫米标注图稿尺寸', usage:'on_demand'}]),
        [spec.nameMessage, { scope: 'global', kind: 'preference', topic: '称呼', subject: '本人', action: '称呼用户为 ' + spec.displayName, usage: 'proactive' }],
        [spec.onceOnly, { scope: 'global', kind: 'preference', topic: '报告署名', subject: '本人', action: '署名青禾' }],
        [spec.preferenceMessage, { scope: 'global', kind: 'preference', topic: '书写语言', subject: '本人', action: '使用简体中文', usage: 'proactive' }],
        [spec.birthday, { scope: 'global', kind: 'fact', topic: '生日', subject: '本人', sensitive: true, usage: 'on_demand' }],
        [spec.birthdayDocument, {scope:'global', kind:'fact', topic:'生日', subject:'本人', sensitive:true,
          usage:'on_demand', user_quote:spec.birthday, action:spec.birthday}],
        [spec.docsRule, { scope: 'project', kind: 'rule', topic: '发布记录', when: '提交前', usage: 'proactive' }],
        [spec.projectCode, { scope: 'project', kind: 'fact', topic: '归档代号', usage: 'on_demand' }],
        ['以后提交前先更新变更日志', { scope: 'project', kind: 'rule', topic: '变更日志', usage: 'proactive' }],
      ]
      const decision = cases.find(([quote]) => message === quote)?.[1]
      if (decision && !req.messages.slice(req.messages.lastIndexOf(user) + 1).some(m => m.role === 'tool')) {
        const propose = req.tools?.find(tool => tool.name === 'project_memory_propose')
        if (message === spec.nameMessage && propose) {
          const system = JSON.stringify([req.system, ...req.messages.filter(m => m.role === 'system')])
          writeFileSync(spec.guidanceEvidence, JSON.stringify({
            quietReadsAndWrites: /日常读写由界面回执说明|UI handles routine receipts/u.test(system),
            askAboutUnknownIdentity: /个人细节未知或适用条件不明时询问用户|clarify unknown personal details/u.test(system) &&
              /勿从系统或 Git 账号推断身份|Never infer identity from OS or Git accounts/u.test(system),
            answerDirectly: /普通回忆直接回答|Answer ordinary recall directly/u.test(system),
            perItemSaveStatus: /confirmedIndices.{1,60}stored/u.test(system),
          }))
        }
        const args = { items: [{ user_quote: message, action: message, ...decision }] }
        yield { type: 'block-start', blockType: 'tool-call', index: 0 }
        yield { type: 'block-end', index: 0, block: {
          type: 'tool-call', id: 'ui-offline-propose', name: 'project_memory_propose', arguments: JSON.stringify(args),
        } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      } else {
        if (held) {
          const deadline = Date.now() + 120_000
          while (!existsSync(spec.release)) {
            if (Date.now() > deadline) throw Error('verification did not release the in-flight turn')
            await new Promise(r => setTimeout(r, 100))
          }
        }
        let text = 'UI fixture completed.'
        if (spec.handoffRequest && message === spec.handoffRequest) text = 'The comparison is still pending.'
        if (/^# (Task handoff|任务交接)\n/.test(message ?? '') && message.includes(spec.receiptCommand) &&
            (message.includes('Compare temporary directory cleanup.') || message.includes('核对临时目录的清理顺序')) &&
            req.messages.filter(m => m.source?.kind === 'user').length === 1) text = 'Resumed from verified handoff.'
        if (releaseNotes && message === releaseNotes.quote) text = releaseNotes.savedReply
        if (releaseNotes && message === releaseNotes.recallPrompt) {
          const sections = req.messages.findLast(m => m.source?.kind === 'runtime-context')?.source.sections ?? []
          const index = sections.find(s => s.name === 'project-memory:index')?.text ?? ''
          if (req.messages.filter(m => m.source?.kind === 'user').length !== 1 || !index.includes(releaseNotes.action))
            throw Error('The new release-notes chat did not receive the saved convention')
          text = releaseNotes.recallReply
        }
        if (message === spec.receiptHint) text = 'Checked the index.'
        if (message === spec.nameMessage) text = '很高兴认识你。'
        if (message === spec.preferenceMessage) text = '我会使用简体中文。'
        if (message === spec.recallMessage) {
          const sections = req.messages.findLast(m => m.source?.kind === 'runtime-context')?.source.sections ?? []
          const index = sections.find(s => s.name === 'project-memory:index')?.text ?? ''
          const userPrompts = req.messages.filter(m => m.source?.kind === 'user')
          if (userPrompts.length !== 1 || !index.includes(spec.displayName) || !index.includes('简体中文'))
            throw Error('fresh conversation did not receive the saved name and language preference in the memory index')
          if (index.includes('列出包名与版本') || index.includes('记录所有未决问题'))
            throw Error('project rules appeared in a separate, non-Git workspace')
          text = '你叫' + spec.displayName + '。'
        }
        yield { type: 'block-start', blockType: 'text', index: 0 }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
  }
  ctx.llm.registerAdapter(['ui-offline'], new Offline())
  ctx.appReady.onReady(() => {
    void seed().catch(e => writeFileSync(spec.marker, JSON.stringify({ error: String(e.stack) })))
  })
  async function seed() {
    await ctx.settings.mutate('ui-settings-general', [{
      op: 'set', path: ['welcomeNoticeVersion'], value: '2026-09-28.1',
    }])
    await ctx.workspaceRegistry.create(spec.otherWorkspace, 'Non-Git notes')
    await ctx.workspaceRegistry.create(spec.secondRepo, 'Docs project')
    const workspace = await ctx.workspaceRegistry.create(spec.repo, 'Memory UI example')
    async function conversation(title, prompt) {
      const { sessionId } = await ctx.sessionController.create({ workspaceId: workspace.id })
      await ctx.sessionController.rename({ sessionId, title })
      ctx.agents.get(sessionId).model.select({ provider: 'ui-offline', model: 'fixture' })
      if (prompt) pendingPrompts.set(sessionId, prompt)
      if (prompt) await ctx.sessionController.prompt({ sessionId, requestId: randomUUID(), mode: 'queue',
        content: [{ type: 'text', text: prompt }] }, new AbortController().signal)
      return sessionId
    }
    if (spec.settingsDemo) {
      const sessionId = await conversation('Memory review example', 'Open the demo workspace.')
      writeFileSync(spec.marker, JSON.stringify({ sessionId }))
      return
    }
    const sessionId = await conversation('Memory review example', spec.items.map(x => x.user_quote).join('。'))
    const heldSession = await conversation('In-flight memory review', spec.heldItem.user_quote)
    const readOnly = await conversation('Read-only memory example', 'Read-only workspace example.')
    load('@deepseek-ai/dsh-sandbox-policy').setSandboxMode(ctx.agents.get(readOnly).session, 'read-only')
    writeFileSync(spec.marker, JSON.stringify({ sessionId, heldSession }))
  }
}
