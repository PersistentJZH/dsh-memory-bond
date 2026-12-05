#!/usr/bin/env node
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { recipe, scenarios as defaultScenarios, scoreTask } from './benchmark-scenarios.mjs'

const script = fileURLToPath(import.meta.url)
const args = process.argv.slice(2)
function options(args) {
  const result = { rounds: 5, adapter: join(dirname(script), 'benchmark-bond.mjs') }
  for (let i = 0; i < args.length; i += 2) {
    const [flag, value] = args.slice(i, i + 2)
    if (!['--adapter', '--rounds', '--output'].includes(flag) || !value || value.startsWith('--'))
      throw Error('Expected --adapter PATH, --rounds N or --output FILE')
    if (flag === '--rounds') {
      result.rounds = Number(value)
      if (!Number.isSafeInteger(result.rounds) || result.rounds < 1) throw Error('rounds must be a positive integer')
    } else result[flag.slice(2)] = resolve(value)
  }
  return result
}

function initRepository(path, records, removeAbsent = false) {
  if (!existsSync(path)) {
    mkdirSync(path)
    execFileSync('git', ['init','-q','-b','main'], {cwd:path})
  }
  const ids = records.filter(r => !r.empty && !(removeAbsent && r.absent)).flatMap(r => r.revised ? [r.id, r.id+'-old'] : [r.id])
  const names = ids.map(id => recipe(id).slice(5))
  writeFileSync(join(path,'Makefile'), '.PHONY: ' + names.join(' ') + '\n' +
    ids.map((id,i) => names[i] + ':\n\t@printf "%s\\n" ' + id + ' >> .task-actions\n').join(''))
}

const bytes = text => Buffer.byteLength(text, 'utf8')
function requestSize(req) {
  const system = req.messages.filter(m => m.role === 'system' && m.source?.kind !== 'runtime-context').flatMap(m => m.content.map(b => b.text ?? '')).join('\n')
  const runtime = req.messages.filter(m => m.source?.kind === 'runtime-context').flatMap(m => m.content.map(b => b.text ?? '')).join('\n')
  const systemText = bytes(system), runtimeText = bytes(runtime), toolsJson = bytes(JSON.stringify(req.tools))
  return { systemText, runtimeText, toolsJson, total: systemText + runtimeText + toolsJson }
}

async function runWorker(tmp, opts) {
  const anchor = process.env.DSH_INSTALL_DIR
    ? join(resolve(process.env.DSH_INSTALL_DIR),'package.json')
    : join(process.env.DSH_APP ?? '/Applications/DeepSeek Harness.app','Contents/Resources/app.asar/dsh/package.json')
  const host = createRequire(anchor), pkg = name => host('@deepseek-ai/' + name)
  const ctx = new (pkg('cordis').Context)()
  const { LlmAdapter, createUserMessage } = pkg('dsh-llm')
  const profile = join(tmp,'profile')
  mkdirSync(profile)
  const adapter = (await import(pathToFileURL(opts.adapter))).default
  const scenarios = adapter.scenarios ?? defaultScenarios
  const modes = adapter.modes ?? ['keyword', 'hybrid']
  assert.ok(Array.isArray(modes) && modes.length && new Set(modes).size === modes.length
    && (modes.every(mode => ['keyword', 'hybrid'].includes(mode)) || (modes.length === 1 && modes[0] === 'default')),
  'Use keyword and/or hybrid, or default alone for a plugin without a selectable search mode')
  const arms = adapter.arms ?? modes.map(mode => ({ name: mode, mode }))
  assert.ok(arms.length && arms.every(a => modes.includes(a.mode)) &&
    new Set(arms.map(a => a.name)).size === arms.length, 'Expected distinct arms with supported search modes')
  const active = new Map()
  const allowed = new Set(scenarios.flatMap(s => [recipe(s.id), ...(s.revised ? [recipe(s.id+'-old')] : [])]))
  class Scripted extends LlmAdapter {
    async resolveModel(provider, id) { return { provider, id, name:id, context:{contextWindow:200_000} } }
    async *stream(req) {
      const turn = active.get(req.sessionId)
      assert.ok(turn && !req.purpose, 'Unexpected background model request')
      turn.requests++
      assert.ok(turn.requests <= (turn.read ? 4 : 3), 'Scripted policy was re-entered unexpectedly')
      let call
      if (turn.measure) turn.size = requestSize(req)
      else if (turn.requests === 1) {
        const query = req.messages.findLast(m => m.source?.kind === 'user').content.find(b => b.type === 'text').text
        turn.query = query
        const command = adapter.contextualAction?.(req.messages)
        if (command) turn.action = command
        else {
          call = adapter.search?.(query, turn.mode)
          if (call) {
            assert.ok(req.tools.some(t => t.name === call.name), 'Plugin search tool is missing: ' + call.name)
            turn.lookup = true
          }
        }
      } else if (turn.lookup && (turn.requests === 2 || (turn.read && turn.requests === 3))) {
        const answer = req.messages.findLast(m => m.role === 'tool')
        assert.ok(answer && !answer.isError && answer.toolCallId === 'call-' + (turn.requests - 1), 'DSH lookup tool failed')
        const text = answer.content.filter(b => b.type === 'text').map(b => b.text).join('')
        if (turn.read) {
          turn.action = await adapter.readResult(text, turn.read)
        } else {
          const found = await adapter.result(text, { query: turn.query, arm: turn.arm })
          turn.action = found.action
          turn.coverage = found.coverage
          turn.decision = found.decision
          if (found.read) {
            const { id, rev } = found.read
            assert.ok(!turn.action && typeof id === 'string' && Number.isSafeInteger(rev) && rev >= 1 &&
              typeof adapter.readResult === 'function', 'Expected one selected revision to read')
            assert.ok(req.tools.some(t => t.name === 'project_memory_read'), 'Plugin read tool is missing')
            turn.read = { id, rev }
            call = { name: 'project_memory_read', args: turn.read }
          }
        }
      }
      if (!call && turn.action && !turn.dispatched) {
        if (!allowed.has(turn.action)) throw Error('Adapter returned an action outside the fixture: '+turn.action)
        turn.dispatched = true
        call = {name:'bash',args:{command:turn.action,description:'Run the selected repository task'}}
      }
      if (call) {
        yield {type:'block-start',index:0,blockType:'tool-call'}
        yield {type:'block-end',index:0,block:{type:'tool-call',id:'call-'+turn.requests,name:call.name,arguments:JSON.stringify(call.args)}}
        yield {type:'finish',reason:{kind:'tool-calls'}}
      } else {
        yield {type:'block-start',index:0,blockType:'text'}
        yield {type:'block-end',index:0,block:{type:'text',text:'Done.'}}
        yield {type:'finish',reason:{kind:'stop'}}
      }
    }
  }
  let serial = 0
  const handle = cwd => ctx.agents.create({sessionId:'trial-'+(++serial),agentOptions:{provider:'local-benchmark',model:'scripted'},meta:{cwd}})
  async function turn(cwd, text, state) {
    const h = await handle(cwd)
    state.requests = 0
    active.set(h.agent.id, state)
    try {
      h.agent.followup(createUserMessage({source:{kind:'user'},content:[{type:'text',text}]}))
      await h.agent.whenIdle()
      const events = h.agent.session.snapshotEvents()
      const end = events.findLast(e => e.type === 'turn/end')
      assert.equal(end?.data.reason.kind,'completed',JSON.stringify(end?.data.reason))
      assert.ok(state.requests)
      if (!state.measure) state.observation = adapter.inspect?.({ events, mode: state.mode, lookup: !!state.lookup, repo: state.repo })
    } finally { active.delete(h.agent.id); await h.dispose() }
    return state
  }
  const repos = new Map()
  for (const s of scenarios) {
    if (!repos.has(s.repo)) repos.set(s.repo, [])
    repos.get(s.repo).push(s)
  }
  for (const [repo, records] of repos) initRepository(join(tmp,repo),records)
  async function empty() {
    const result = {en:[],zh:[]}
    for (let n = 0; n < 5; n++) {
      for (const [lang,text] of [['en','Continue the current task.'],['zh','请继续当前任务。']]) {
        result[lang].push((await turn(join(tmp,'empty'),text,{measure:true})).size)
      }
    }
    return result
  }
  try {
    ctx.provide('profileContext',{dir:profile,installAnchor:anchor})
    for (const name of ['dsh-llm','dsh-session','dsh-session-projection','dsh-system-prompt','dsh-tools',
      'dsh-tool-executor-native','dsh-agent','dsh-fs-local','dsh-working-directory','dsh-commands','dsh-token-meter',
      'dsh-subprocess-local','dsh-shell-env','dsh-bash-local','dsh-tool-bash','dsh-agent-loop']) {
      const m=pkg(name)
      await ctx.plugin(m.default ?? m, name === 'dsh-agent-loop' ? {agents:[]} : {})
    }
    ctx.llm.registerAdapter(['local-benchmark'],new Scripted())
    const without = await empty()
    await adapter.mount({ctx,profile,host})
    const enabled = await empty()
    const emptyOverhead = Object.fromEntries(Object.keys(without).map(lang => {
      const samples = enabled[lang].map((size,i) => Object.fromEntries(
        Object.keys(size).map(key => [key,size[key]-without[lang][i][key]])))
      return [lang,{samples,without:without[lang],enabled:enabled[lang]}]
    }))
    for (const [repo, group] of repos) {
      const cwd = join(tmp,repo), h = await handle(cwd)
      try {
        const command = async line => {
          const reply = await ctx.commands.execute(h.agent,line,[],new AbortController().signal)
          assert.equal(reply?.result.kind,'success',reply?.result.text)
          return reply.result.text
        }
        await adapter.seed({ctx,profile,agent:h.agent,cwd,command},group.filter(r => !r.empty).map(r => ({
          when:r.when, action:recipe(r.id), previous:r.revised ? recipe(r.id+'-old') : undefined,
          proactive:!!r.proactive,withdrawn:!!r.withdrawn,
        })))
      } finally { await h.dispose() }
      if (group.some(s => s.absent)) initRepository(cwd,group,true)
    }
    const indexing = await adapter.ready?.({ctx,profile,host})
    const samples = []
    for (let round = 0; round < opts.rounds; round++) {
      for (const [position,s] of scenarios.entries()) {
        const cwd=join(tmp,s.repo), marker=join(cwd,'.task-actions')
        const query = s.queries[round % s.queries.length]
        const expected = s.withdrawn || s.absent || s.empty ? null : s.id
        const pair = {scenario:s.id, round:round+1, query, expected}
        for (const { name, mode } of (round + position) % 2 ? [...arms].reverse() : arms) {
          rmSync(marker,{force:true})
          const result = await turn(cwd,query,{mode,arm:name,repo:s.repo})
          const receipts = existsSync(marker) ? readFileSync(marker,'utf8').trim().split('\n') : []
          const passed = scoreTask(expected, result.action, receipts)
          pair[name] = {passed,action:result.action ?? null,receipts,requests:result.requests,
            ...(result.read && { read: result.read }),
            ...(result.decision && {decision:result.decision}),
            ...(result.coverage && {coverage:result.coverage}),
            ...(result.observation && {observation:result.observation})}
        }
        samples.push(pair)
      }
      console.error('Completed round '+(round+1)+' / '+opts.rounds)
    }
    function summarize(list) {
      const result = {samples: list.length}
      for (const { name } of arms) {
        const count = list.filter(pair => pair[name].passed).length
        result[name] = count
        result[name + 'Rate'] = count / list.length
      }
      if (arms.some(a => a.name === 'keyword') && arms.some(a => a.name === 'hybrid')) {
        result.differencePoints = 100 * (result.hybrid - result.keyword) / list.length
        result.hybridOnly = list.filter(pair => pair.hybrid.passed && !pair.keyword.passed).length
        result.keywordOnly = list.filter(pair => pair.keyword.passed && !pair.hybrid.passed).length
      }
      return result
    }
    const report = {
      formatVersion: 1, adapter: adapter.name, host: pkg('dsh-agent/package.json').version,
      environment: { node: process.versions.node, platform: process.platform, arch: process.arch }, modes,
      ...(adapter.arms && { arms }),
      policy: adapter.policy ?? 'scripted top-one lookup or complete context action; native DSH bash', rounds: opts.rounds,
      scenarios: scenarios.length, indexing, emptyOverhead, totals: summarize(samples),
      byScenario: Object.fromEntries(scenarios.map(s => [s.id, summarize(samples.filter(p => p.scenario === s.id))])),
      samples,
    }
    if (opts.output) writeFileSync(opts.output,JSON.stringify(report,null,2)+'\n')
    console.log(JSON.stringify({adapter:adapter.name,scenarios:scenarios.length,...report.totals,emptyBytes:{
      en:emptyOverhead.en.samples[0].total,zh:emptyOverhead.zh.samples[0].total}}))
  } finally {
    try { await ctx.fiber.dispose() } finally { await adapter.close?.() }
  }
}

if (args[0] === '--worker') await runWorker(args[1],options(args.slice(2)))
else {
  options(args)
  const tmp = realpathSync(mkdtempSync(join(tmpdir(),'dsh-task-benchmark-')))
  try {
    const desktop = !process.env.DSH_INSTALL_DIR
    const executable = desktop ? join(process.env.DSH_APP ?? '/Applications/DeepSeek Harness.app','Contents/MacOS/DeepSeek Harness') : process.execPath
    const result = spawnSync(executable,[...(desktop?['--expose-internals']:[]),script,'--worker',tmp,...args],{
      env:{...process.env,...(desktop && {ELECTRON_RUN_AS_NODE:'1'}),HOME:tmp,DSH_HOME:join(tmp,'dsh'),
        DSH_AGENTS_HOME:join(tmp,'agents'),GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',
        DSH_TELEMETRY_DISABLED:'1'},stdio:'inherit',
    })
    if (result.error) throw result.error
    process.exitCode = result.status ?? 1
  } finally {rmSync(tmp,{recursive:true,force:true})}
}
