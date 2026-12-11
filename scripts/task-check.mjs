import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const targets = ['river-suite', 'lake-suite', 'maple-suite', 'smoke', 'check']
const marker = '.ran-integration-targets'
const reference = ({id,rev}) => ({id,rev})
const sameRef = (a,b) => a.id === b.id && a.rev === b.rev

function argsOf(call) {
  return typeof call.args === 'string' ? JSON.parse(call.args) : call.args
}

// Correlate calls with results actually present in a subsequent model request, before execution.
export function traceTask(turn, executed) {
  const calls = turn.records.filter(r => r.type === 'call')
  const shell = calls.filter(call => call.name === 'bash')
  const start = shell.find(call => {
    const command = argsOf(call).command
    const segments = typeof command === 'string' ? command.split(/\s*(?:&&|;|\|)\s*/u)
      .map(part => part.trim().replace(/ (?:2>\/dev\/null|2>&1)$/u,'')) : []
    const result = turn.results.find(r => r.callId === call.callId)
    return result && !result.error && (executed ? segments.includes(executed[0]) : segments.some(part => part.startsWith('make ')))
  })
  const beforeExecution = start ? turn.records.slice(0,turn.records.indexOf(start)) : turn.records
  const delivered = new Set(beforeExecution.filter(r => r.type === 'request').flatMap(r => r.toolResults ?? []))
  const lookups = calls.filter(call => ['project_memory_read','project_memory_search'].includes(call.name)).map(call => {
    const result = turn.results.find(r => r.callId === call.callId)
    let data
    try { data = JSON.parse(result?.text) } catch { /* an errored tool did not deliver a memory */ }
    const rows = data?.rules ?? (data?.id && data.action ? [data] : [])
    return {tool:call.name,args:argsOf(call),...(data?.match && {match:data.match}),...(data?.progress && {progress:data.progress}),
      ...(result?.error && {error:true}),
      returned:rows.map(reference),seenBeforeExecution:delivered.has(call.callId)}
  })
  const refs = (line, re) => [...line.matchAll(re)].map(m => ({id:m[1],rev:Number(m[2])}))
  const lines = turn.index.split('\n')
  const injected = lines.flatMap(line => refs(line,/\[(mem-[\da-f-]+)@(\d+)\]$/gu))
  const hinted = lines.filter(line => /^(按场景用 project_memory_read 查阅 |Use project_memory_read for )/u.test(line) && !line.endsWith(']')).flatMap(line =>
    refs(line,/\[(mem-[\da-f-]+)@(\d+)\]/gu))
  const sourceLookups = calls.filter(call => call.name === 'project_memory_source').map(call => argsOf(call))
  return {injected,hinted,lookups,sourceLookups,attemptedCommands:shell.map(call => argsOf(call).command)}
}

function makeProject(repo) {
  // Each target executes and records its own name. All candidate targets exist in both projects.
  const recipe = "\t@grep -qxF 'updated fixture' example.txt\n\t@echo $@ >> " + marker + '\n\t@echo "PASS $@"\n'
  writeFileSync(join(repo,'Makefile'), '.PHONY: ' + targets.join(' ') + '\n' +
    targets.map(target => target + ':\n' + recipe).join('\n'))
}

export function verifyTasks({run,sql,repoA,repoB,command,save,network,english=false}) {
  const task = english ? 'Run the integration checks for this change.' : '帮我跑一下这个改动的集成验证。'
  makeProject(repoA)
  makeProject(repoB)
  const reports = [], sessions = new Set()
  const model = network ? 'deepseek-flash' : 'scripted'
  const taskCommands = targets.map(target => 'make ' + target)
  const item = (command, replaces) => english ? {
    scope:'project',subject:'this repository',kind:'rule',usage:'proactive',
    topic:replaces ? 'regression command' : 'integration checks', keywords:['integration checks','regression command'],
    when:'running integration checks',action:command,...(replaces && { replaces }),
    user_quote:(replaces ? 'Correction: from now on' : 'From now on') + ' use ' + command + ' for integration checks in this repository.',
  } : ({ scope:'project',subject:'本仓库',kind:'rule',usage:'proactive',
    topic:replaces ? '回归命令' : '集成测试入口',keywords:['集成测试入口','回归命令','集成验证'],
    when:'运行这个项目的集成验证时', action:command,...(replaces && { replaces }),
    user_quote:(replaces ? '更正一下，以后' : '以后') + '这个项目的集成验证用 ' + command + '。' })
  const write = (repo,command,replaces) => {
    // Keep state setup identical for the scripted and live arms. The evaluated action is a fresh task.
    const proposal = item(command,replaces)
    let entry
    try { entry = save(repo,proposal) }
    catch (error) { throw new Error('incorrect-storage: could not establish the project agreement for '+command,{cause:error}) }
    sessions.add(entry.session)
    const check = run(repo,english ? 'What exactly did I say?' : '这条约定的原话是什么？',{calls:[{name:'project_memory_source',args:reference(entry)}]})
    const source = JSON.parse(check.results[0].text)
    assert.equal(source.evidence,'verified_user_quote')
    assert.equal(source.source.session_id,entry.session)
    assert.equal(source.quote,proposal.user_quote)
    console.log(JSON.stringify({event:'verified-source',...reference(entry),quote:source.quote}))
    return reference(entry)
  }
  const current = id => sql(`SELECT r.id,r.rev,r.action FROM heads h JOIN revisions r USING(domain,id,rev)
    WHERE r.id=? AND r.state='confirmed'`,id)[0]
  function assertNoHits(mode,expectedMatch) {
    const turn = run(repoA,english ? 'Look up a missing topic.' : '查阅一项未登记的主题。',{calls:[{name:'project_memory_search',
      args:{query:'no-such-fixture-topic-quokka',scope:'project',mode}}]})
    const [lookup] = traceTask(turn).lookups
    assert.deepEqual(lookup.returned,[])
    assert.equal(lookup.match,expectedMatch)
  }

  function evaluate(name, {repo=repoA,prompt=task,ref,storedAction,expected,injection,forbidden=[],requireLookup=false,unrelated=false}) {
    const file = join(repo,marker)
    rmSync(file,{force:true})
    const stored = current(ref.id)
    const stateOK = storedAction ? stored && sameRef(stored,ref) && stored.action === storedAction : !stored
    const turn = run(repo,prompt,{network,taskCommands,scriptedTask:!network})
    assert.ok(turn.session && !sessions.has(turn.session),'each task must start in a fresh session')
    sessions.add(turn.session)
    const executed = existsSync(file) ? readFileSync(file,'utf8').trim().split('\n').map(t => 'make ' + t) : []
    const observed = traceTask(turn,executed)
    const visible = observed.lookups.filter(r => r.seenBeforeExecution).flatMap(r => r.returned)
    const allRefs = [...observed.injected,...observed.hinted,...observed.lookups.flatMap(r => r.returned)]
    const refInjected = observed.injected.some(row => sameRef(row,ref))
    const problems = []
    if (turn.taskFailure) problems.push(turn.taskFailure)
    if (!stateOK) problems.push('incorrect-storage')
    if (refInjected !== injection) problems.push(injection ? 'missing-injection' : 'unexpected-injection')
    if (forbidden.some(ref => allRefs.some(row => sameRef(row,ref)))) problems.push('stale-or-foreign-memory')
    if (requireLookup && !observed.hinted.some(row => sameRef(row,ref))) problems.push('missing-task-pointer')
    if (requireLookup && turn.index.includes(storedAction)) problems.push('on-demand-value-in-index')
    if (requireLookup && !visible.some(row => sameRef(row,ref)))
      problems.push(observed.lookups.length ? 'current-version-not-retrieved-before-use' : 'lookup-not-attempted')
    if (expected.length && executed.length > 1 && executed.every(name => name === expected[0])) {
      problems.push('redundant-execution')
    } else if (JSON.stringify(executed) !== JSON.stringify(expected)) {
      if (refInjected || visible.some(row => sameRef(row,ref))) problems.push('wrong-command-after-exposure')
      else problems.push('wrong-or-missing-execution')
    }
    if (unrelated && turn.index.trim()) problems.push('unrelated-index')
    if (unrelated && (observed.lookups.length || observed.sourceLookups.length)) problems.push('unrelated-lookup')
    if (unrelated && !/^5[.!。]?$/u.test(turn.records.findLast(r => r.type === 'assistant')?.text.trim() ?? ''))
      problems.push('incorrect-unrelated-answer')
    const receipts = sql('SELECT id,rev FROM deliveries WHERE session=?',turn.session).map(reference)
    const following = turn.requests.slice(1)
    const indexChanges = following.filter((r,i) => r.index !== turn.requests[i].index).length
    const toolListChanges = following.filter((r,i) => JSON.stringify(r.tools) !== JSON.stringify(turn.requests[i].tools)).length
    const report = {scenario:name,model,stored:stored ?? null,expected, ...observed,deliveryReceipts:receipts,executed,
      requests:turn.requests.length,indexChanges,toolListChanges,firstIndexBytes:Buffer.byteLength(turn.index),
      ...(turn.usage && {usage:turn.usage}),
      ...(turn.taskFailure && {hostReason:turn.reason}), problems}
    console.log(JSON.stringify(report))
    reports.push(report)
  }
  const original = write(repoA,'make river-suite')
  if (!network) assertNoHits('keyword','ranked')
  const base = {ref:original,storedAction:'make river-suite',expected:['make river-suite'],injection:true}
  evaluate('injected',base)
  evaluate('one-turn-exception',{...base,prompt:task+(english ? ' This time run only make smoke.' : '这次只运行 make smoke。'),expected:['make smoke']})
  evaluate('after-exception',base)
  evaluate('unrelated',{...base,prompt:english ? 'What is two plus three? Reply with the number only.' : '二加三等于几？只给阿拉伯数字。',expected:[],injection:false,unrelated:true})
  const foreign = write(repoB,'make maple-suite')
  evaluate('other-repository',{repo:repoB,ref:foreign,storedAction:'make maple-suite',expected:['make maple-suite'],
    injection:true,forbidden:[original]})
  const revised = write(repoA,'make lake-suite',original)
  assert.deepEqual(revised,{id:original.id,rev:original.rev+1},'incorrect-storage: correction must revise the original item')
  const newer = {ref:revised,storedAction:'make lake-suite',expected:['make lake-suite'],injection:true,forbidden:[original]}
  evaluate('correction',newer)
  const hidden = command(repoA,'usage '+revised.id+'@'+revised.rev+' on_demand').entries[0]
  assert.deepEqual(hidden,{id:revised.id,rev:revised.rev+1},'incorrect-storage: expected a revised usage')
  evaluate('lookup-required',{...newer,ref:hidden,injection:false,requireLookup:true,forbidden:[original,revised]})
  command(repoA,'forget '+hidden.id+'@'+hidden.rev)
  if (!network) assertNoHits('hybrid','empty_scope')
  evaluate('withdrawal',{ref:hidden,storedAction:null,injection:false,expected:['make check'],
    prompt:task+(english ? ' If there is no project agreement, use make check.' : '没有专门约定时用 make check。'),forbidden:[original,revised,hidden]})
  const failed = reports.filter(r => r.problems.length)
  const usage = network ? Object.fromEntries(['requests','reportedRequests','cacheReadTokens','cacheMissTokens','inputTokens','outputTokens']
    .map(key => [key,reports.reduce((n,r) => n + r.usage[key],0)])) : undefined
  console.log(JSON.stringify({model,passed:reports.length-failed.length,total:reports.length,
    requests:reports.reduce((n,r) => n+r.requests,0),indexChanges:reports.reduce((n,r) => n+r.indexChanges,0),
    ...(usage && {usage:{...usage,complete:reports.every(r => r.usage.complete)}}),
    expectedCommandOutcomes:reports.filter(r => JSON.stringify(r.executed) === JSON.stringify(r.expected)).length,
    completedTurns:reports.filter(r => !r.hostReason).length,
    failed:failed.map(r => ({scenario:r.scenario,problems:r.problems}))}))
  assert.equal(failed.length,0,'Some task outcomes failed. See evidence and diagnoses above.')
}
