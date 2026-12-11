import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { type Host, type HostEvent, type Session } from '../src/host.ts'
import { reviewProposals } from '../src/proposal-review.ts'
import { reviewedSubject } from '../src/personal.ts'
import type { GuidanceComparison } from '../src/guidance.ts'
import { ProjectMemory } from '../src/service.ts'
import { revisionDraft } from '../src/store.ts'
import { fixtureRetention } from './scripted-memory-review.cjs'

type Report = { index: number; assistantContext?: string; source: string; submittedOptions?: {label:string; question:string}[]; evidenceTokens: [number,string][]; proposal: { user_quote: string; kind: string; topic: string; action?: string }
  candidates: { id: string; topic: string; kind: string; action?: string; sensitive: boolean; rev: number }[] }
type Answer = (rows: Report[]) => unknown | Promise<unknown>
type ScopeReview = { previous: { id: string; topic: string; action: string }; source: string; excerpt: string }

test('named owners must be identified in the source and an implicit alias must cite both names', () => {
  const mismatch = {reason:'subject_mismatch'}
  assert.deepEqual(reviewedSubject('unspecified', undefined, {subject:'Ada'}), mismatch)
  const named = (subject: string, source = subject) => ({subject, source:[source]})
  assert.deepEqual(reviewedSubject('named', 'Ada', {}, false, named('Ada')), mismatch)
  assert.deepEqual(reviewedSubject('named', 'SELF', undefined, false, named('SELF')), mismatch)
  assert.deepEqual(reviewedSubject('named', 'ＰＲＯＪＥＣＴ', {subject:'PROJECT'}, false, named('PROJECT')), mismatch)
  assert.deepEqual(reviewedSubject('named', 'Ada', {subject:' Self '}, false, named('Ada')), mismatch)
  const target = {subject:'Ada Lovelace'}
  assert.deepEqual(reviewedSubject('named', 'Ada', target, false, named('Ada')), mismatch)
  const quote = 'Augusta King is also known as Ada Lovelace'
  const alias = {...named('Ada Lovelace', quote), aliasQuote:quote}
  assert.deepEqual(reviewedSubject('named', 'Augusta King', target, false, alias), target)
  assert.deepEqual(reviewedSubject('named', 'Augusta King', target, false, {...alias, aliasQuote:'unseen text'}), mismatch)
  assert.deepEqual(reviewedSubject('named', 'Augusta King', target, true, alias), mismatch)
  assert.deepEqual(reviewedSubject('named', 'ada lovelace', target, true, named('Ada Lovelace')), target)
})

function fixture(t: TestContext, answer: Answer, scopeAnswer?: (input: ScopeReview) => unknown,
  assess?: (input: GuidanceComparison) => string | Promise<string>) {
  const dir = mkdtempSync(join(tmpdir(), 'semantic-write-'))
  const cwd = join(dir, 'project')
  mkdirSync(cwd)
  const events: HostEvent[] = []
  const session: Session = { id: 'main', header: { cwd, createdAt: 1 }, inheritedEventCount: 0, snapshotEvents: () => events }
  const agent = { id: session.id, session, model: { current: () => ({ provider: 'local-fixture', model: 'scripted' }) } }
  const calls: string[] = []
  const sdk = { createUserMessage: (m: unknown) => m, BlockAssembler: class {
    text = ''
    push(chunk: { type: string; block?: { text: string } }) { if (chunk.block) this.text = chunk.block.text }
    blocks() { return [{ type: 'text', text: this.text }] }
  } }
  const llm = { async *stream(req: { tools?: unknown; messages: { source: {kind: string}; content: {text: string}[] }[] }) {
    assert.equal(req.tools, undefined)
    const [{ source, content }] = req.messages
    calls.push(source.kind)
    const input = JSON.parse(content[0].text)
    let result
    if (source.kind === 'project-memory-scope') {
      assert.ok(scopeAnswer, 'unexpected scope correction review')
      yield { type: 'block-end', block: { text: JSON.stringify(await scopeAnswer(input)) } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    if (source.kind === 'project-memory-guidance') {
      const relation = assess ? await assess(input) : 'compatible'
      result = input.candidates.map((c: {candidate: number; files: number[]}) => ({
        candidate: c.candidate, assessments: c.files.map(file => ({file, relation, quote: input.documents[file].text})),
      }))
    } else {
      const response = await answer(input.items)
      if (typeof response === 'string') {
        yield { type: 'block-end', block: { text: response } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      result = Array.isArray(response) ? response.map(row => {
        const proposal = input.items.find((item: Report) => item.index === row.index)?.proposal
        return row.decision === 'skip' ? row : {scope:proposal?.scope, usage:proposal?.usage,
          retention: fixtureRetention(row.kind, proposal?.user_quote, proposal?.when), ...row}
      }) : response
    }
    yield { type: 'block-end', block: { text: JSON.stringify({ items: result }) } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } }
  const ctx = { agents: { get: () => agent }, workingDirectory: { get: () => cwd },
    get: (key: string) => key === 'llm' ? llm : undefined, emit() {}, logger: { warn() {} } } as unknown as Host
  const memory = new ProjectMemory(ctx, dir, { nonGitRoots: [cwd] }, (_session, type, data) => {
    const seq = events.length
    events.push({ type, data, seq })
    return seq
  }, sdk)
  t.after(() => { memory.retrieval.close(); memory.store.close(); rmSync(dir, {recursive: true, force: true}) })
  let turn = 0
  const say = async (text: string) => {
    events.push({ type: 'turn/start', seq: events.length, data: { turn: ++turn } })
    const event = { type: 'user/message', seq: events.length, time: Date.now(), data: { source: {kind: 'user'}, content: [{type:'text',text}] } }
    events.push(event)
    memory.capture(session, event)
    await Promise.resolve()
  }
  const reply = (text: string) => {
    const seq = events.length
    events.push({type:'assistant/message', seq, data:{turn, step:1, message:{role:'assistant', content:[{type:'text',text}]}}})
    events.push({type:'turn/end', seq:events.length, data:{turn, reason:{kind:'completed'}}})
    return seq
  }
  const select = async (question: string, offered: string[], selected: string) => {
    const callSeq = events.length
    const id = 'choice-' + callSeq
    events.push({type:'tool/call', seq:callSeq, data:{name:'ask_user_question', turn, step:1, callId:id,
      arguments: JSON.stringify({questions:[{id:'choice', question, options:offered.map(label => ({label}))}]})}})
    const result: HostEvent = {type:'tool/result', seq: events.length, surfaceOp:'append', sourceEventSeqs:[callSeq],
      data:{turn, step:1, message:{role:'tool',source:{kind:'tool',callId:id},toolCallId:id,
        content:[{type:'text', text:JSON.stringify({answers:[{id:'choice',selected:[selected]}]})}]}}}
    events.push(result)
    memory.capture(session, result)
    await Promise.resolve()
    return result
  }
  return { memory, agent, events, cwd, calls, say, reply, select, sdk, submit: (items: object[]) => reviewProposals(memory, agent, {items}, sdk) }
}

test('settings checks project instructions before a scope move and withholds unreviewed agreements locally', async t => {
  let relation = 'compatible'
  let duringReview = () => {}
  const { memory, agent, cwd, calls } = fixture(t, () => assert.fail('unexpected interpretation'), undefined, payload => {
    assert.equal(payload.documents.length, 1)
    assert.deepEqual(Object.keys(payload.candidates[0]).sort(), ['action', 'candidate', 'exceptions', 'files', 'paths', 'when'])
    assert.doesNotMatch(JSON.stringify(payload), /original conversation|sessionId|user_quote|--token/)
    duringReview()
    return relation
  })
  const project = memory.rootDomain(agent)
  const doc = join(cwd, 'AGENTS.md')
  writeFileSync(doc, 'Keep all headings in sentence case.')
  let seq = 0
  const global = (action: string, extras = {}) => memory.store.saveAutomatic(memory.personal.id, agent.id,
    { storeId: 'writer', sessionId: agent.id, turnId: String(++seq), seq, origin: 'user' },
    [{ action, when: '', exceptions: '', paths: [], conflicts_with_repo_guidance: false, kind: 'rule', usage: 'proactive',
      user_quote: 'From the original conversation: ' + action, ...extras }]).entries[0]
  const move = (ref: {id: string; rev: number}) =>
    memory.manage(agent, 'limit-to-project', {...ref, scope:'profile', projectKey: project.id})
  const good = global('Use short paragraphs.')
  const moved = await move(good)
  assert.equal(moved.status, 'saved')
  assert.equal(memory.current(project, moved.entries[0].id)?.guidance?.status, 'clear')
  assert.deepEqual(calls, ['project-memory-guidance'])

  relation = 'conflict'
  const contradicted = global('Write headings in all caps.')
  const conflict = await move(contradicted)
  assert.equal(conflict.status, 'review_required')
  assert.ok(memory.store.proposal(project.id, agent.id, conflict.proposal_id)?.items[0].replace)
  assert.equal(memory.store.read(memory.personal.id, contradicted.id), undefined)
  assert.equal(memory.current(project, conflict.entries[0].id), undefined)
  assert.deepEqual(await memory.read(agent, conflict.entries[0].id), {status:'not_found'})
  assert.ok(!memory.index(agent, project, true).text.includes('Write headings in all caps.'))
  assert.equal((await move(contradicted)).status, 'review_required')
  assert.equal(calls.length, 2)

  for (const ref of [global('Handle this discreetly.', {sensitive:true, usage:'on_demand'}), global('Use compact lists.', {when:'Testing --token private'})]) {
    const result = await move(ref)
    assert.equal(result.status, 'review_required')
    assert.equal(memory.current(project, result.entries[0].id), undefined)
  }
  const offline = global('Use short section titles.')
  memory.store.setMemoryEnabled(false)
  const held = await move(offline)
  assert.equal(held.status, 'review_required')
  assert.equal(memory.store.read(memory.personal.id, offline.id), undefined)
  assert.equal(calls.length, 2, 'protected content and disabled memory never invoke the model')
  memory.store.setMemoryEnabled(true)
  const card = memory.store.proposal(project.id, agent.id, held.proposal_id)!
  const receipt = memory.review(agent, { ...card, selections: [{ index:0, guidanceReviewed:true }] }, undefined, 'owner_card')
  assert.equal(memory.current(project, receipt.entries[0].id)?.action, 'Use short section titles.')

  relation = 'compatible'
  const changed = global('Use a blank line before lists.')
  duringReview = () => writeFileSync(doc, 'Avoid blank lines.')
  await assert.rejects(move(changed), {code:'stale_guidance'})
  assert.ok(memory.store.read(memory.personal.id, changed.id))
  duringReview = () => memory.store.setMemoryEnabled(false)
  await assert.rejects(move(changed), {code:'unavailable'})
  assert.ok(memory.store.read(memory.personal.id, changed.id))
})
const name = (quote: string, action: string) => ({ topic: '姓名', subject: '本人', scope: 'global', kind: 'fact', user_quote: quote, action })

test('foreground review grounds a short answer in its adjacent question without claiming the assistant’s words', async t => {
  const once = '这篇介绍要怎么改？'
  const recurring = '以后每次写项目介绍时，你希望用什么风格？'
  const when = '每次写项目介绍时'
  const answer = '简单一点的就行，不要 AI 味太重的'
  const statement = '每次写项目介绍时，我偏好简单、自然的表达，少一点 AI 味。'
  const seen: (string | undefined)[] = []
  const f = fixture(t, ([row]) => {
    seen.push(row.assistantContext)
    assert.equal(row.source, answer)
    if (row.assistantContext === once) return [{index:0, decision:'skip', reason:'one_time_request'}]
    const overgeneral = row.proposal.topic === '所有场景'
    return [{index:0, decision:'create', owner:'speaker', kind:'preference', topic:row.proposal.topic, statement,
      directive:row.proposal.topic === '伪造引文' ? '你希望用什么风格' : true,
      retention:{basis:'standing_preference', cue:'简单一点', applicability:overgeneral ? 'general' : 'conditional',
        ...(!overgeneral && {when}), contextUse:'answer'}}]
  })
  const item = {scope:'global', kind:'preference', topic:'项目介绍文风', usage:'proactive', user_quote:answer, action:answer}
  await f.say('我正在写项目介绍')
  f.reply(once)
  await f.say(answer)
  assert.equal((await f.submit([item])).results[0].reason, 'one_time_request')
  const questionSeq = f.reply(recurring)
  await f.say(answer)
  assert.equal((await f.submit([{...item, topic:'伪造引文'}])).results[0].reason, 'insufficient_evidence')
  assert.equal((await f.submit([{...item, topic:'所有场景'}])).results[0].reason, 'insufficient_evidence')
  const saved = await f.submit([item])
  assert.equal(saved.status, 'saved')
  assert.equal(saved.results[0].stored.statement, statement)
  const [rule] = f.memory.store.list(f.memory.personal.id)
  assert.deepEqual([rule.user_quote,rule.action,rule.when,rule.source.assistantContextSeq], [answer,answer,when,questionSeq])
  assert.equal(rule.statement, statement)
  assert.equal(rule.generalAcrossTasks, undefined)
  // Another user turn breaks adjacency. Even a fabricated positive review cannot borrow the earlier condition.
  await f.say(answer)
  assert.equal((await f.submit([item])).results[0].reason, 'insufficient_evidence')
  assert.deepEqual(seen, [once, recurring, recurring, recurring, undefined])
})

test('a reviewed answer about all replies applies on an unrelated task with its original source', async t => {
  const question = '以后所有回复，你希望我用什么语言？'
  const f = fixture(t, ([row]) => [{ index:0, decision:'create', kind:'preference', owner:'speaker', topic:row.proposal.topic,
    directive:true, retention:{basis:'standing_preference', cue:'中文', applicability:'general', contextUse:'answer',
      allTasksCue:row.proposal.topic === '臆造范围' ? '所有任务' : '以后所有回复'} }])
  await f.say('我们来设置回答语言')
  const questionSeq = f.reply(question)
  await f.say('中文')
  const item = {scope:'global', kind:'preference', usage:'proactive', topic:'回答语言', user_quote:'中文', action:'中文'}
  assert.equal((await f.submit([{...item, topic:'臆造范围'}])).results[0].reason, 'insufficient_evidence')
  assert.equal((await f.submit([{...item, when:'以后所有回复，除了技术问题'}])).results[0].reason, 'insufficient_evidence')
  const saved = await f.submit([{...item, when:'以后所有回复'}])
  assert.equal(saved.status, 'saved')
  const [rule] = f.memory.store.list(f.memory.personal.id)
  assert.deepEqual([rule.when, rule.generalAcrossTasks, rule.source.assistantContextSeq], ['', true, questionSeq])
  const questionText = 'Explain KV cache.'
  await f.say(questionText)
  const turn = f.events.findLast(e => e.type === 'turn/start')!.data.turn
  f.memory.captureTask(f.agent, {source:{kind:'user'}, content:[{type:'text',text:questionText}]}, turn)
  assert.ok(f.memory.index(f.agent, f.memory.rootDomain(f.agent), true).included.some(r => r.id === rule.id))
})

test('a separate assertion survives an unrelated question, and a credential prompt never sends its reply for review', async t => {
  const question = '这次的封面希望用什么颜色？'
  const f = fixture(t, ([row]) => {
    assert.equal(row.assistantContext, question)
    return [{index:0, decision:'create', topic:'姓名', kind:'fact', owner:'speaker', action:'alex',
      retention:{basis:'stable_fact', cue:'我叫', applicability:'general', contextUse:'independent'}}]
  })
  await f.say('我们聊一下封面')
  f.reply(question)
  await f.say('对了，我叫 alex')
  assert.equal((await f.submit([name('我叫 alex','alex')])).status, 'saved')
  assert.equal(f.memory.store.list(f.memory.personal.id)[0].source.assistantContextSeq, undefined)
  f.reply('What is your OTP?')
  await f.say('384135')
  assert.equal((await f.submit([name('384135','384135')])).results[0].reason, 'invalid_source')
  assert.equal(f.calls.length, 1)
})

test('foreground proposals need independently cited reuse evidence and retain the recurring task boundary', async t => {
  const edit = '不要举代码的例子呢，因为用这个的不一定是程序员'
  const scene = '本项目所有面向非技术用户的宣传片'
  const policy = scene + '都用生活例子。'
  const proof = {basis:'standing_rule', cue:'所有', applicability:'conditional', when:scene}
  let retention: unknown
  const f = fixture(t, ([row]) => [{
    index:0, decision:'create', kind:'rule', topic:row.proposal.topic, owner:'project', directive:true, retention,
  }])
  const item = (user_quote: string, when = '') => ({
    kind:'rule', scope:'project', usage:'proactive', topic:'视频举例', user_quote, action:user_quote, when,
  })
  // A pre-upgrade reviewer, a guessed standing cue, and an artifact-only classification all fail closed.
  for (const rejected of [undefined, proof, {basis:'current_artifact', cue:'代码', applicability:'general'}]) {
    await f.say(edit)
    retention = rejected
    assert.equal((await f.submit([item(edit)])).results[0].reason, 'insufficient_evidence')
  }
  await f.say(policy)
  retention = {...proof, when:'宣传片', equivalentProposedWhen:true}
  assert.equal((await f.submit([item(policy, scene)])).results[0].reason, 'insufficient_evidence')
  await f.say(policy)
  retention = proof
  const [entry] = (await f.submit([item(policy)])).entries
  const rules = f.memory.store.list(f.memory.domain(f.agent)!.id)
  assert.deepEqual(rules.map(r => [r.id, r.when, r.usage, r.generalAcrossTasks]), [[entry.id, scene, 'proactive', undefined]])
})

test('a client condition paraphrase needs a separate equivalence decision and saves the complete source condition', async t => {
  const full = 'for integration checks in this repository'
  const quote = 'From now on use make verify ' + full + '.'
  const item = {scope:'project', kind:'rule', usage:'proactive', topic:'integration checks',
    user_quote:quote, action:'make verify', when:'running integration checks'}
  let equivalent: unknown
  const f = fixture(t, ([row]) => [{index:0, decision:'create', owner:'project', kind:'rule', topic:row.proposal.topic,
    directive:'make verify', equivalentQualifiers:true,
    retention:{basis:'standing_rule', cue:'From now on', applicability:'conditional', when:full, equivalentProposedWhen:equivalent}}])
  writeFileSync(join(f.cwd, 'Makefile'), 'verify:\n\t@true\n')
  // A verdict about an old target's qualifiers cannot authorize a paraphrase in this input.
  await f.say(quote)
  assert.equal((await f.submit([item])).results[0].reason, 'insufficient_evidence')
  await f.say(quote)
  equivalent = false
  assert.equal((await f.submit([{...item,when:'running unit tests only'}])).results[0].reason, 'insufficient_evidence')
  // A client cannot drop a literal condition outside its selected quote either.
  await f.say('Only on staging. ' + quote)
  equivalent = true
  assert.equal((await f.submit([{...item,when:'Only on staging'}])).results[0].reason, 'insufficient_evidence')
  await f.say(quote)
  const accepted = await f.submit([item])
  assert.equal(accepted.status, 'saved')
  assert.equal(accepted.results[0].stored.when, full)
})

test('a reviewed project-wide restatement upgrades one legacy revision and cannot be forged or replayed into additional revisions', async t => {
  const text = '本项目的所有输出默认使用中文。'
  const f = fixture(t, ([row]) => [{
    index:0, decision:row.candidates.length ? 'restate' : 'create', target:row.candidates[0]?.id, kind:'rule',
    topic:row.proposal.topic, owner:'project', directive:true, usage:'proactive',
    retention:{basis:'standing_rule',cue:'所有输出默认',applicability:'general'},
  }])
  const item = {scope:'project', kind:'rule', subject:'project', topic:'输出语言', usage:'proactive', user_quote:text, action:text}
  const domain = f.memory.domain(f.agent)!.id
  await f.say(text)
  const forged = await f.submit([{...item, generalAcrossTasks:true}])
  assert.equal(forged.results[0].reason,'invalid_input')
  assert.equal(f.calls.length,0)
  const [legacy] = f.memory.propose(f.agent, {items:[item]}).entries
  assert.equal(f.memory.store.read(domain, legacy.id)?.generalAcrossTasks, undefined)
  await f.say(text)
  const next = await f.submit([item])
  assert.equal(next.status, 'saved')
  assert.deepEqual(next.entries, [{id:legacy.id, rev:2}])
  assert.equal(f.memory.store.read(domain, legacy.id)?.generalAcrossTasks, true)
  assert.equal((await f.submit([item])).status, 'duplicate')
  await f.say(text)
  assert.deepEqual((await f.submit([item])).entries, next.entries)
  assert.equal(f.memory.store.list(domain).length, 1)
  const head = f.memory.store.read(domain, legacy.id)!
  const edit = { ...revisionDraft(head), when:'发布面向用户的文档时', usage:'on_demand' as const, sensitive:true }
  const source = {storeId:'owner-ui',sessionId:f.agent.id,turnId:'edit',seq:1,origin:'manual' as const}
  const manual = f.memory.store.commitManual(domain, f.agent.id, source, edit, next.entries[0], 'owner_card')
  const updated = f.memory.store.read(domain, legacy.id, manual.entries[0].rev)!
  assert.deepEqual([updated.when, updated.sensitive, updated.generalAcrossTasks], [edit.when, true, undefined])
})

test('an exact reviewed restatement leaves a pinned legacy revision and its evidence intact', async t => {
  const text = '本项目默认用中文。'
  const f = fixture(t, ([row]) => [{index:0, decision:'restate',target:row.candidates[0].id,
    kind:'preference',topic:row.proposal.topic,owner:'project',usage:'proactive',
    retention:{basis:'standing_preference',cue:'默认',applicability:'general'}}])
  const item = {scope:'project',kind:'preference',subject:'project',topic:'语言',usage:'proactive',user_quote:text,action:text}
  await f.say(text)
  const [old] = f.memory.propose(f.agent,{items:[item]}).entries
  const domain = f.memory.domain(f.agent)!.id
  f.memory.store.pin(domain,old.id,old.rev,true)
  await f.say(text)
  const result = await f.submit([item])
  assert.equal(result.status, 'duplicate')
  assert.deepEqual(result.entries, [old])
  assert.equal(f.memory.store.read(domain, old.id)?.generalAcrossTasks, undefined)
})

test('foreground review only grounds memory in authored text around a pasted handoff', async t => {
  const prefix = 'Please continue the task below.', suffix = 'My name is Ada.'
  const old = 'Always publish on Friday.'
  const body = '# Task handoff\n\nGoal: Send the report.\n\nSelected project agreement (v1): '+old
  const card = body+'\n\n<!-- dsh-memory-bond:handoff 84b71243-5920-491d-a557-b977b212a992 -->'
  const f = fixture(t, ([row]) => {
    assert.ok(row.source.includes(prefix) && row.source.includes(suffix))
    assert.doesNotMatch(row.source, /publish on Friday|Task handoff|Selected project agreement/)
    return [{index:row.index, decision:'create', kind:'fact', topic:row.proposal.topic, owner:'speaker', action:'Ada'}]
  })
  await f.say(prefix+'\n\n'+card+'\n\n'+suffix)
  assert.equal((await f.submit([name(old,'Friday')])).results[0].reason, 'invalid_source')
  assert.equal(f.calls.length,0)
  const result = await f.submit([name(suffix,'Ada')])
  assert.equal(result.status,'saved')
  assert.equal(f.calls.length,1)
})

test('failed rewordings of one claim stop spending model calls while another claim and a fresh turn can save', async t => {
  const quote = 'My name is Ada.'
  const independent = 'The release label is Cedar.'
  let fail = true
  const f = fixture(t, rows => {
    if (fail && rows.some(row => row.proposal.user_quote !== independent)) return '{"items":'
    return rows.map(({index, proposal}) => ({ index, decision:'create', kind:'fact', topic:proposal.topic,
      owner:proposal.user_quote === independent ? 'project' : 'speaker', action:proposal.action }))
  })
  await f.say(quote + ' ' + independent)
  const original = name(quote, 'Ada')
  for (const [index, topic] of ['display name', 'my first name', 'given name'].entries()) {
    const attempt = await f.submit([{...original, topic}])
    assert.equal(attempt.status, 'skipped')
    assert.equal(attempt.reviewRequests.interpretation, 1)
    assert.equal(f.calls.length, index + 1)
  }

  const exhausted = {...original, topic:'identity', user_quote:'name is Ada'}
  const stopped = await f.submit([exhausted])
  assert.deepEqual(stopped.confirmedIndices, [])
  assert.equal(stopped.results[0].reason, 'retry_limit_reached')
  assert.deepEqual(stopped.reviewRequests, {interpretation:0, repositoryGuidance:0})
  assert.equal(f.calls.length, 3)
  const releaseLabel = {scope:'project', kind:'fact', topic:'release label', user_quote:independent, action:'Cedar'}
  const mixed = await f.submit([exhausted, releaseLabel])
  assert.equal(mixed.status, 'partial')
  assert.deepEqual(mixed.confirmedIndices, [1])
  assert.equal(mixed.results[0].reason, 'retry_limit_reached')
  assert.equal(mixed.results[1].stored.action, 'Cedar')
  assert.equal(f.calls.length, 4)
  assert.deepEqual(f.memory.store.list(f.memory.personal.id), [])

  fail = false
  await f.say(quote)
  const fresh = await f.submit([original])
  assert.equal(fresh.results[0].stored.action, 'Ada')
  assert.equal(f.calls.length, 5)
})

test('a successful receipt still replays after further failed comparisons of the same evidence', async t => {
  const quote = 'My name is Ada.'
  const item = name(quote, 'Ada')
  const f = fixture(t, ([{proposal}]) => {
    if (proposal.topic !== item.topic) throw new DOMException('Provider deadline exceeded', 'TimeoutError')
    return [{index:0, decision:'create', kind:'fact', topic:item.topic, owner:'speaker', action:'Ada'}]
  })
  await f.say(quote)
  const saved = await f.submit([item])
  assert.equal(saved.status, 'saved')
  for (let i = 0; i < 4; i++) {
    const retry = await f.submit([{...item, topic:'name claim ' + i}])
    assert.equal(retry.status, 'skipped')
    if (i === 3) assert.equal(retry.results[0].reason, 'retry_limit_reached')
  }
  const callsAfterFailures = f.calls.length
  const replay = await f.submit([item])
  assert.equal(replay.status, 'duplicate')
  assert.deepEqual(replay.entries, saved.entries)
  assert.deepEqual(replay.reviewRequests, {interpretation:0, repositoryGuidance:0})
  assert.equal(f.calls.length, callsAfterFailures)
})

test('a failure to release the retry reservation preserves the receipt for a committed write', async t => {
  const f = fixture(t, ([{proposal}]) => [{index:0, decision:'create', kind:'fact', topic:proposal.topic,
    owner:'speaker', action:'Ada'}])
  const refund = t.mock.method(f.memory.store.turnReviews, 'releaseForeground', () => { throw Error('database busy') })
  const quote = 'My name is Ada.'
  await f.say(quote)
  const receipt = await f.submit([name(quote, 'Ada')])
  assert.equal(refund.mock.callCount(), 1)
  assert.equal(receipt.status, 'saved')
  assert.equal(receipt.results[0].stored.action, 'Ada')
  const [ref] = receipt.entries
  assert.equal(f.memory.store.read(f.memory.personal.id, ref.id, ref.rev)?.action, 'Ada')
})

test('a fresh plugin instance replays only the exact committed replacement after the evidence was exhausted', async t => {
  let reject = false
  const f = fixture(t, ([{proposal, candidates}]) => {
    if (reject) return '{"items":'
    const target = candidates[0]
    return [{index:0, decision:target ? 'replace' : 'create', kind:'fact', topic:proposal.topic,
      target:target?.id, owner:'project', action:proposal.action}]
  })
  const item = {scope:'project', kind:'fact', topic:'release label', action:'Cedar', user_quote:'Our release label is Cedar.'}
  await f.say(item.user_quote)
  const [first] = (await f.submit([item])).entries
  const edit = {...item, replaces:first, action:'Pine', user_quote:'Our release label is now Pine.'}
  await f.say(edit.user_quote)
  const [second] = (await f.submit([edit])).entries
  assert.deepEqual(second, {id:first.id, rev:2})
  reject = true
  for (let i = 0; i < 3; i++) {
    const failed = await f.submit([{...item, action:'Pine', user_quote:edit.user_quote, topic:'changed label ' + i}])
    assert.equal(failed.status, 'skipped')
    if (i === 2) assert.equal(failed.results[0].reason, 'retry_limit_reached')
  }
  const callsBeforeRestart = f.calls.length
  const agent = {...f.agent, session:{...f.agent.session}}
  const ctx = {...f.memory.ctx, agents:{...f.memory.ctx.agents, get:() => agent}}
  const memory = new ProjectMemory(ctx, f.memory.profile, f.memory.config, f.memory.append)
  try {
    const submit = (draft: object) => reviewProposals(memory, agent, {items:[draft]}, f.sdk)
    const exhausted = await submit({...item, action:'Pine', user_quote:edit.user_quote, topic:'yet another label'})
    assert.equal(exhausted.results[0].reason, 'retry_limit_reached')
    assert.deepEqual(exhausted.reviewRequests, {interpretation:0, repositoryGuidance:0})
    const replay = await submit(edit)
    assert.equal(replay.status, 'duplicate')
    assert.deepEqual(replay.entries, [second])
    assert.equal(replay.results[0].stored.action, 'Pine')
    assert.deepEqual(replay.reviewRequests, {interpretation:0, repositoryGuidance:0})
    for (const different of [{...edit, replaces:{...first, rev:3}}, {...edit, action:'Cedar'},
      {...edit, user_quote:'release label is now Pine'}]) {
      const skipped = await submit(different)
      assert.equal(skipped.status, 'skipped')
      assert.deepEqual(skipped.entries, [])
      assert.deepEqual(skipped.reviewRequests, {interpretation:0, repositoryGuidance:0})
    }
    assert.deepEqual(memory.store.list(memory.domain(agent)!.id).map(row => [row.id, row.rev, row.action]),
      [[second.id, second.rev, 'Pine']])
    assert.equal(f.calls.length, callsBeforeRestart)
  } finally {
    memory.retrieval.close()
    memory.store.close()
  }
})

test('concurrent proposals for the same evidence cannot all spend the last remaining comparison', async t => {
  let unblock!: () => void
  const hold = new Promise<void>(resolve => { unblock = resolve })
  let delayed = false
  const f = fixture(t, async () => {
    if (delayed) await hold
    return '{"items":'
  })
  const quote = 'My name is Ada.'
  const item = name(quote, 'Ada')
  await f.say(quote)
  for (let i = 0; i < 2; i++) await f.submit([{...item, topic:'attempt ' + i}])
  assert.equal(f.calls.length, 2)
  delayed = true
  const pending = Array.from({ length: 5 }, (_, i) => f.submit([{...item, topic:'in flight ' + i}]))
  await new Promise<void>(resolve => setImmediate(resolve))
  unblock()
  const receipts = await Promise.all(pending)
  assert.equal(receipts.reduce((sum, receipt) => sum + receipt.reviewRequests.interpretation, 0), 1)
  assert.ok(receipts.every(receipt => receipt.status === 'skipped'))
  assert.equal(f.calls.length, 3)
  assert.equal((await f.submit([item])).results[0].reason, 'retry_limit_reached')
  assert.deepEqual(f.memory.store.list(f.memory.personal.id), [])
})

test('several rewrites compared together spend one attempt, and additional batches share the remaining limit', async t => {
  const batchSizes: number[] = []
  const f = fixture(t, rows => {
    batchSizes.push(rows.length)
    return rows.map(({index}) => ({ index, decision:'skip', reason:'insufficient_evidence' }))
  })
  const quote = 'My name is Ada.'
  const variant = (i: number) => ({ ...name(quote, 'Ada'), topic:'proposed name ' + i })
  await f.say(quote)
  const first = await f.submit([variant(0), variant(1), variant(2)])
  assert.deepEqual(batchSizes, [3])
  assert.ok(first.results.every(row => row.reason === 'insufficient_evidence'))
  const more = await f.submit(Array.from({length:32}, (_, i) => variant(i + 3)))
  assert.equal(more.reviewRequests.interpretation, 2)
  assert.equal(f.calls.length, 3)
  assert.equal(more.results.length, 32)
  assert.equal(more.results.at(-1)?.reason, 'retry_limit_reached')
  assert.deepEqual(more.entries, [])
  const end = await f.submit([variant(35)])
  assert.equal(end.results[0].reason, 'retry_limit_reached')
  assert.equal(end.reviewRequests.interpretation, 0)
})

test('repeated missing replacement targets stop once the grounded evidence has failed three times', async t => {
  const f = fixture(t, () => { throw new Error('no review should run for a missing target') })
  const quote = 'My name is Ada.'
  const item = name(quote, 'Ada')
  await f.say(quote)
  for (let i = 0; i < 4; i++) {
    const id = 'mem-00000000-0000-4000-8000-' + i.toString().padStart(12, '0')
    const draft = i % 2 ? { scope:item.scope, user_quote:quote, action:item.action } : { ...item, topic:'name variant ' + i }
    const receipt = await f.submit([{ ...draft, replaces:{id, rev:1} }])
    assert.equal(receipt.status, 'skipped')
    if (i < 2) assert.equal(receipt.results[0].reason, 'target_not_found')
    if (i === 3) assert.equal(receipt.results[0].reason, 'retry_limit_reached')
    assert.deepEqual(receipt.reviewRequests, {interpretation:0, repositoryGuidance:0})
  }
  assert.equal(f.calls.length, 0)
  assert.deepEqual(f.memory.store.list(f.memory.personal.id), [])
})

test('exhausting a combined quote does not mark its fresh sibling clause as exhausted', async t => {
  const firstClause = 'My display name is Ada'
  const secondClause = 'my office is Cedar'
  const both = firstClause + '; ' + secondClause
  let allowOffice = false
  const f = fixture(t, rows => rows.map(({index, proposal}) => allowOffice
    ? {index, decision:'create', owner:'speaker', kind:'fact', topic:proposal.topic, action:'Cedar'}
    : {index, decision:'skip', reason:'insufficient_evidence'}))
  await f.say(both)
  const claim = name(firstClause, 'Ada')
  for (let i = 0; i < 2; i++) await f.submit([{...claim, topic:'old claim ' + i}])
  const office = {...name(secondClause, 'Cedar'), topic:'office'}
  const batch = await f.submit([{...claim, user_quote:both, topic:'whole utterance'}, office])
  assert.equal(batch.results[0].reason, 'retry_limit_reached')
  assert.equal(batch.results[1].reason, 'insufficient_evidence')
  assert.equal(batch.reviewRequests.interpretation, 1)
  allowOffice = true
  const fresh = await f.submit([{...office, topic:'office location'}])
  assert.equal(fresh.results[0].stored.action, 'Cedar')
  assert.equal(f.calls.length, 4)
})

test('a new native form answer supplies fresh evidence to a previously exhausted directive', async t => {
  const quote = 'Always include my name in commits.'
  const option = 'Append Signed-off-by: Lin <lin@example.invalid>'
  const f = fixture(t, ([{proposal, submittedOptions}]) => {
    if (!submittedOptions?.length) return '{"items":'
    return [{index:0, decision:'create', owner:'speaker', kind:'rule', topic:proposal.topic, directive:true, selectedOption:0}]
  })
  const item = {scope:'global', kind:'rule', topic:'commit signature', usage:'proactive', action:quote, user_quote:quote}
  await f.say(quote)
  for (let i = 0; i < 3; i++) await f.submit([item])
  assert.equal((await f.submit([item])).results[0].reason, 'retry_limit_reached')
  const result = await f.select('What signature should I use?', [option, 'Use initials'], option)
  const saved = await f.submit([item])
  assert.equal(saved.status, 'saved')
  assert.equal(f.calls.length, 4)
  const head = f.memory.store.read(f.memory.personal.id, saved.entries[0].id)
  assert.equal(head?.action, quote + '\n' + option)
  assert.equal(head?.source.formSelection?.resultSeq, result.seq)
})

test('a scope-only follow-up moves the signed commit agreement with both sources and replays once', async t => {
  const quote = '以后每次提交的commit info里都要带上我的名字'
  const format = '提交信息末尾加一行 Signed-off-by: Lin <lin@example.invalid>'
  const label = format + '（推荐）'
  const action = quote + '\n' + format
  const clarification = '我指的是这个项目'
  const f = fixture(t, ([row]) => {
    assert.equal(row.submittedOptions?.[0].label, label)
    return [{index:0, decision:'create', owner:'speaker', topic:row.proposal.topic, kind:'rule',
      directive:true, selectedOption:0, retention:{basis:'standing_rule',cue:'以后每次提交',applicability:'conditional',when:'每次提交'}}]
  }, ({previous, source, excerpt}) => {
    assert.equal(previous.action, action)
    assert.equal(source, clarification)
    assert.equal(excerpt, clarification)
    return {decision:'narrow', target:previous.id, quote:clarification}
  })
  await f.say(quote)
  const form = await f.select('你的名字具体以什么形式出现在 commit info 里？', [label, '只用名字'], label)
  const saved = await f.submit([{scope:'global', kind:'rule', topic:'提交署名', usage:'proactive', action:format, user_quote:quote}])
  assert.equal(saved.status, 'saved', JSON.stringify(saved))
  const original = saved.entries[0]
  assert.equal(saved.results[0].stored?.action, action)
  assert.equal(saved.results[0].stored?.scope, 'global')

  writeFileSync(join(f.cwd, 'AGENTS.md'), 'Run tests before committing.')
  await f.say(clarification)
  // Only the user is correcting the scope. Generated paths or new text cannot change what they agreed to.
  const update = {scope:'project', replaces:original, user_quote:clarification, action:'Invent a new trailer.', paths:['/invented/path']}
  const moved = await f.submit([update])
  assert.equal(moved.status, 'saved', JSON.stringify(moved))
  assert.deepEqual(moved.reviewRequests, {interpretation:1, repositoryGuidance:1})
  assert.deepEqual(moved.results[0].stored, {...saved.results[0].stored, scope:'project'})
  assert.deepEqual(f.memory.store.list(f.memory.personal.id), [])
  const project = f.memory.domain(f.agent)!
  const [current] = f.memory.store.list(project.id)
  assert.equal(current.action, action)
  assert.equal(current.when, '每次提交')
  assert.equal(current.generalAcrossTasks, undefined)
  assert.equal(current.source.formSelection?.resultSeq, form.seq)
  assert.deepEqual(current.source.scopeClarification?.previous, original)
  assert.deepEqual([current.source.turnId, current.source.scopeClarification?.turnId], ['1','2'])
  const replay = await f.submit([update])
  assert.equal(replay.status, 'duplicate')
  assert.deepEqual(replay.results[0].stored, moved.results[0].stored)
  assert.deepEqual(replay.entries, moved.entries)
  assert.deepEqual(f.calls, ['project-memory-interpret','project-memory-scope','project-memory-guidance'])
})

test('a project clarification carries only the general applicability already established in the original profile', async t => {
  for (const reviewed of [true, false]) {
    const f = fixture(t, ([row]) => [{index:0, decision:'create', topic:row.proposal.topic, kind:'rule', owner:'speaker',
      directive:true, retention:{basis:'standing_rule',cue:'以后所有回答',applicability:'general'}}],
    ({previous, excerpt}) => ({decision:'narrow',target:previous.id,quote:excerpt}))
    const text = '以后所有回答都简短。'
    const item = {scope:'global', kind:'rule', subject:'self', topic:'回答长度', usage:'proactive', action:text, user_quote:text}
    await f.say(text)
    const first = reviewed ? await f.submit([item]) : f.memory.propose(f.agent, {items:[item]})
    const expected = reviewed ? true : undefined
    assert.equal(f.memory.store.read(f.memory.personal.id, first.entries[0].id)?.generalAcrossTasks, expected)
    await f.say('我指的是这个项目。')
    const result = await f.submit([{scope:'project',replaces:first.entries[0],action:text}])
    assert.equal(result.status, 'saved')
    const moved = f.memory.store.read(f.memory.domain(f.agent)!.id, result.entries[0].id)!
    assert.deepEqual([moved.action, moved.usage, moved.generalAcrossTasks], [text, 'proactive', expected])
  }
})

test('a one-off project exception cannot move a standing rule, including retries with a different draft', async t => {
  const full = '只这次针对本项目，长期偏好仍然全局。'
  const f = fixture(t, ([row]) => [{index:0, decision:'create', kind:'rule', topic:row.proposal.topic,
    owner:'speaker', directive:true}], ({source}) => {
    assert.equal(source, full)
    return {decision:'skip'}
  })
  const action = '以后每次交接都附上日期。'
  await f.say(action)
  const [original] = (await f.submit([{scope:'global', kind:'rule', topic:'交接日期', action}])).entries
  await f.say(full)
  const update = {scope:'project', replaces:original, user_quote:'针对本项目', action}
  for (const draft of [update, {...update, action:'另一条指令', topic:'日期要求'}]) {
    const out = await f.submit([draft])
    assert.equal(out.results[0].reason, 'insufficient_evidence')
  }
  assert.deepEqual(f.calls, ['project-memory-interpret','project-memory-scope'])
  assert.equal(f.memory.store.read(f.memory.personal.id, original.id)?.rev, original.rev)
  assert.deepEqual(f.memory.store.list(f.memory.domain(f.agent)!.id), [])
})

test('narrowing requires one eligible agreement in the immediately preceding turn', async t => {
  const f = fixture(t, rows => rows.map(row => ({index:row.index, decision:'create', kind:'rule',
    topic:row.proposal.topic, owner:'speaker', directive:true})))
  const dates = '以后交接时列出日期。'
  const summaries = '以后提交时附上摘要。'
  await f.say(dates + summaries)
  const {entries} = await f.submit([dates, summaries].map((quote, i) => ({
    scope:'global', kind:'rule', topic:['日期','摘要'][i], user_quote:quote, action:quote,
  })))
  assert.equal(entries.length, 2)
  const action = '这条只限本项目。'
  const correction = {scope:'project', replaces:entries[0], action}
  await f.say(action)
  assert.equal((await f.submit([correction])).results[0].reason, 'ambiguous_topic')
  await f.say(action)
  assert.equal((await f.submit([correction])).results[0].reason, 'invalid_source')
  assert.deepEqual(f.calls, ['project-memory-interpret'])
  assert.equal(f.memory.store.list(f.memory.personal.id).length, 2)
  assert.deepEqual(f.memory.store.list(f.memory.domain(f.agent)!.id), [])
})

test('a scope correction and an independent claim in the same batch both commit', async t => {
  const f = fixture(t, ([row]) => [{index:row.index, decision:'create', kind:row.proposal.kind, topic:row.proposal.topic,
    owner:'speaker', ...(row.proposal.kind === 'fact' ? {action:'Lin'} : {directive:true})}],
    ({previous, excerpt}) => ({decision:'narrow', target:previous.id, quote:excerpt}))
  const action = '以后交接时列出日期。'
  await f.say(action)
  const [original] = (await f.submit([{scope:'global', kind:'rule', topic:'交接日期', action}])).entries
  const clarification = '我指的是这个项目。'
  const intro = '我叫 Lin。'
  await f.say(clarification + intro)
  const mixed = await f.submit([
    name(intro, 'Lin'),
    {scope:'project', replaces:original, action, user_quote:clarification},
  ])
  assert.equal(mixed.status, 'saved', JSON.stringify(mixed))
  assert.deepEqual(mixed.results.map(row => row.stored?.action), ['Lin', action])
  assert.deepEqual(f.memory.store.list(f.memory.personal.id).map(row => row.action), ['Lin'])
})

test('a scope disagreement grants one authorized retry without writing across domains', async t => {
  const quote = '以后回复邮件时，请先列待办。'
  const topic = '邮件回复格式'
  const f = fixture(t, () => [{index:0, decision:'create', owner:'speaker', kind:'preference', topic,
    scope:'global', usage:'proactive', directive:true}])
  await f.say(quote)
  const item = {scope:'project', kind:'preference', topic, usage:'on_demand', user_quote:quote, action:quote}
  const rejected = await f.submit([item])
  assert.deepEqual(rejected.results, [{index:0, status:'skipped', reason:'invalid_scope', retryScope:'global'}])
  assert.deepEqual((await f.submit([item])).results, [{index:0, status:'skipped', reason:'invalid_scope'}])
  assert.deepEqual(f.memory.store.list(f.memory.personal.id), [])
  const project = f.memory.domain(f.agent)!
  assert.deepEqual(f.memory.store.list(project.id), [])
  const [saved] = (await f.submit([{...item, scope:'global'}])).entries
  assert.equal(f.memory.store.read(f.memory.personal.id, saved.id)?.usage, 'proactive')
  assert.deepEqual(f.memory.store.list(project.id), [])
})

test('an active rule preserves when and how to apply it, and a fact-style value span cannot replace its directive', async t => {
  const quote = '以后写交接单时，末尾都请标上「纸鹤签收」。'
  const topic = '交接单末尾标记'
  let output: object = {span:[12,15]}
  const f = fixture(t, ([row]) => [{index:0, decision:'create', owner:'speaker', kind:'rule', topic:row.proposal.topic, ...output}])
  const rule = {scope:'global', kind:'rule', topic, usage:'proactive', user_quote:quote, action:quote}
  await f.say(quote)
  assert.equal((await f.submit([rule])).results[0].reason, 'insufficient_evidence')
  await f.say(quote)
  output = {directive:true}
  const [stored] = (await f.submit([rule])).entries
  assert.equal(f.memory.store.read(f.memory.personal.id, stored.id)?.action, quote)
  const index = f.memory.index(f.agent, f.memory.domain(f.agent)!, true)
  assert.match(index.text, /交接单末尾标记.*写交接单时，末尾都请标上「纸鹤签收」/)
  await f.say('我昨晚使用了旧格式。以后审稿时加上日期。')
  const clause = '以后审稿时加上日期'
  output = {directive:clause}
  const [separate] = (await f.submit([{...rule, topic:'校稿记录',
    action:clause, user_quote:'我昨晚使用了旧格式。以后审稿时加上日期。'}])).entries
  assert.equal(f.memory.store.read(f.memory.personal.id, separate.id)?.action, clause)
})

test('one proposed rename can narrow an overbroad claim to its supported value and replay its receipt', async t => {
  const f = fixture(t, ([input]) => {
    const target = input.candidates[0]
    if (!target) {
      const index = input.evidenceTokens.find(([, text]) => text === 'wzz')![0]
      return [{index:0, decision:'create', kind:'fact', usage:'proactive', topic:'姓名', owner:'speaker', span:[index,index]}]
    }
    assert.equal(target.action, 'wzz')
    assert.equal(input.source, '我其实叫 zzz。明天开会吗？')
    const index = input.evidenceTokens.find(([, text]) => text === 'zzz')![0]
    assert.equal(input.proposal.action, undefined, 'unsupported composite is withheld from the reviewer')
    return [{index:0, decision:'replace', kind:'fact', topic:'姓名', owner:'speaker', target:target.id, span:[index,index]}]
  })
  await f.say('我叫 wzz')
  const original = (await f.submit([{...name('我叫 wzz', 'wzz'), subject:'wzz'}])).entries[0]
  const saved = f.memory.view(f.agent).rules.find(rule => rule.id === original.id)!
  assert.deepEqual([saved.usage, saved.canChangeUsage], ['on_demand', false])
  await assert.rejects(f.memory.manage(f.agent, 'usage', {...original, usage:'proactive'}), {code:'fact_on_demand'})
  await f.memory.manage(f.agent, 'usage', {...original, usage:'on_demand'})
  assert.equal(f.memory.store.read(f.memory.personal.id, original.id)?.rev, original.rev)
  await f.say('我其实叫 zzz。明天开会吗？')
  // Simulate the unexpected extra preferred-address assertion from the observed tool call.
  const change = { ...name('我其实叫 zzz', '名字叫 zzz，可称呼为 zzz'), replaces:original }
  const update = await f.submit([{...change, correction:true}])
  assert.deepEqual(update.entries, [{id:original.id, rev:2}])
  const stored = {scope:'global', kind:'fact', subject:'self', topic:'姓名', usage:'on_demand',
    action:'zzz', when:'', exceptions:'', paths:[]}
  assert.deepEqual(update.results, [{index:0, status:'saved', id:original.id, rev:2, stored}])
  assert.deepEqual(update.reviewRequests, {interpretation:1, repositoryGuidance:0})
  for (const input of [{...change, correction:false}, change]) {
    const replay = await f.submit([input])
    assert.equal(replay.status, 'duplicate')
    assert.deepEqual(replay.reviewRequests, {interpretation:0, repositoryGuidance:0})
    assert.deepEqual(replay.entries, update.entries)
    assert.deepEqual(replay.results, [{index:0, status:'duplicate', id:original.id, rev:2, stored}])
    assert.deepEqual(replay.confirmedIndices, [0])
  }
  assert.equal(f.calls.length, 2)
  assert.deepEqual(f.memory.store.list(f.memory.personal.id).map(r => [r.subject, r.semanticTopic, r.action]), [['self', '姓名', 'zzz']])
  const mismatch = await f.submit([{...change, topic:'称呼'}])
  assert.equal(mismatch.results[0].reason, 'topic_mismatch')
  await f.say('我其实叫 zzz。明天开会吗？')
  assert.equal((await f.submit([change])).results[0].reason, 'stale_revision')
  assert.equal(f.calls.length, 2)
})

test('the comparison sees qualifications outside each quote, and declined proposals never commit', async t => {
  const statements = [
    ['他说：「我叫 zzz」', '我叫 zzz', 'subject_mismatch'],
    ['这回先用英文答复。', '用英文答复', 'one_time_request'],
    ['请不要运行 make old', '运行 make old', 'insufficient_evidence'],
    ['For this run only, use make test for this repo.', 'use make test for this repo', 'one_time_request'],
    ['如果以后改用 PDF，另行通知。', '改用 PDF', 'insufficient_evidence'],
  ]
  let position = 0
  const f = fixture(t, ([row]) => {
    const [source, quote, reason] = statements[position]
    assert.equal(row.proposal.user_quote, quote)
    assert.equal(row.source, source)
    return [{index:0, decision:'skip', reason}]
  })
  for (const [source, quote, reason] of statements) {
    await f.say(source)
    const item = {scope:'project', kind:'rule', topic:'日常约定', user_quote:quote, action:quote}
    assert.equal((await f.submit([item])).results[0].reason, reason)
    assert.equal((await f.submit([item])).results[0].reason, reason)
    if (reason === 'one_time_request') {
      const domain = f.memory.domain(f.agent)!
      const spans = f.memory.store.turnReviews.handledRanges([domain.id], f.agent.id, String(position + 1), f.memory.storeId(f.agent.session))
      assert.ok([...spans.values()].flat().some(([start,end]) => source.slice(start,end) === quote))
    }
    position++
  }
  assert.equal(f.calls.length, statements.length)
  assert.deepEqual(f.memory.visible(f.agent, f.memory.domain(f.agent)!), [])
})

test('an independently classified preference and a related factual attribute cannot overwrite the forecast source', async t => {
  const fact = {scope:'project', kind:'fact', topic:'weather forecast source', action:'Radio A', user_quote:'Our weather forecast source is Radio A.'}
  const preference = {kind:'preference', topic:'forecast delivery format', directive:true}
  const station = {kind:'fact', topic:'station location', action:'Hillside'}
  let verdict: Record<string, unknown> = {kind:'fact', topic:fact.topic, action:fact.action}
  const f = fixture(t, ([row]) => {
    const target = row.candidates.find(c => c.topic === fact.topic)
    return [{index:0, decision:target ? 'replace' : 'create', owner:'project', target:target?.id, ...verdict}]
  })
  await f.say(fact.user_quote)
  const [original] = (await f.submit([fact])).entries
  assert.ok(original.id)
  verdict = preference
  const delivery = {...fact, user_quote:'For our forecasts, always send a chart.', action:'chart'}
  await f.say(delivery.user_quote)
  const [format] = (await f.submit([delivery])).entries
  assert.notEqual(format.id, original.id)
  const scope = f.memory.domain(f.agent)!.id
  assert.equal(f.memory.store.read(scope, format.id)?.kind, 'preference')
  assert.equal(f.memory.store.read(scope, format.id)?.action, delivery.user_quote)
  await f.say(delivery.user_quote)
  assert.equal((await f.submit([{...delivery,replaces:original}])).results[0].reason, 'kind_mismatch')
  verdict = station
  const location = {...fact, action:'Hillside', user_quote:'The station is located in Hillside.'}
  await f.say(location.user_quote)
  assert.equal((await f.submit([{...location,replaces:original}])).results[0].reason, 'topic_mismatch')
  const [separate] = (await f.submit([location])).entries
  assert.notEqual(separate.id, original.id)
  assert.equal(f.memory.store.read(scope, original.id)?.action, 'Radio A')
  assert.equal(f.memory.store.read(scope, original.id)?.rev, 1)
})

test('a preference draft can be reclassified as a fact using only a verified literal value', async t => {
  let result: object = {span:[0,0]}
  const f = fixture(t, ([row]) => {
    assert.equal(row.evidenceTokens, undefined, 'preference drafts omit the fact-only word index')
    assert.equal(row.source, row.proposal.user_quote)
    return [{index:0, decision:'create', kind:'fact', usage:'on_demand', topic:'office floor', owner:'speaker', ...result}]
  })
  const submit = () => f.submit([{scope:'global', kind:'preference', subject:'self', topic:'office floor', action:'three'}])
  await f.say('My office is on floor three.')
  assert.equal((await submit()).results[0].reason, 'insufficient_evidence', 'a span without an offered index is rejected')
  result = {action:'three'}
  await f.say('My office is still on floor three.')
  const saved = (await submit()).results[0]
  assert.equal(saved.stored?.kind, 'fact')
  assert.equal(saved.stored?.action, 'three')
})

test('a selected candidate for a different named entity cannot absorb a supported forecast update', async t => {
  let subject = 'North', action = 'Cedar'
  const f = fixture(t, ([row]) => {
    const target = row.candidates[0]
    return [{index:0, kind:'fact', topic:'forecast source', owner:'named', subject, action,
      decision:target ? 'replace' : 'create', target:target?.id}]
  })
  const proposal = () => ({scope:'project', kind:'fact', topic:'forecast source', action, user_quote:subject+' uses '+action, subject})
  await f.say(proposal().user_quote)
  const [original] = (await f.submit([proposal()])).entries
  assert.ok(original.id)
  subject = 'South'
  action = 'Birch'
  await f.say(proposal().user_quote)
  const rejected = await f.submit([proposal()])
  assert.equal(rejected.results[0].reason, 'subject_mismatch')
  assert.equal(f.memory.store.read(f.memory.domain(f.agent)!.id, original.id)?.action, 'Cedar')
})

test('an incorrect model decision cannot manufacture a value, select an unoffered ID, or block a sound sibling', async t => {
  const f = fixture(t, () => [
    {index:0, decision:'create', kind:'fact', topic:'Color', owner:'unspecified', span:[0,999]},
    {index:1, decision:'replace', kind:'fact', topic:'Month', owner:'unspecified', target:'mem-hidden', action:'July'},
    {index:2, decision:'create', kind:'fact', topic:'Name', owner:'unspecified', action:'Ada'},
  ])
  await f.say('Color: red. Month: July. Name: Ada.')
  const values = [['Color','red'], ['Month','July'], ['Name','Ada']].map(([topic, action]) => ({
    scope:'project', kind:'fact', topic, action, user_quote:topic + ': ' + action,
  }))
  const verdict = await f.submit(values)
  assert.equal(verdict.status, 'partial')
  assert.deepEqual(verdict.results.map(r => 'reason' in r ? r.reason : r.status), ['insufficient_evidence','ambiguous_topic','saved'])
  assert.deepEqual(verdict.results.map(r => 'stored' in r && r.stored?.action), [false, false, 'Ada'])
  assert.deepEqual(f.memory.store.list(f.memory.domain(f.agent)!.id).map(r => r.action), ['Ada'])
})

test('a changed turn or revoked consent prevents a late model answer from committing', async t => {
  let entered!: () => void, release!: () => void
  const waiting = new Promise<void>(r => { entered = r })
  const gate = new Promise<void>(r => { release = r })
  const f = fixture(t, async () => { entered(); await gate; return [{index:0, decision:'create', kind:'fact', topic:'姓名', owner:'speaker', action:'zzz'}] })
  await f.say('我叫 zzz')
  const submitting = f.submit([name('我叫 zzz', 'zzz')])
  await waiting
  f.memory.store.setMemoryEnabled(false)
  await f.say('另一个任务')
  release()
  assert.equal((await submitting).status, 'skipped')
  assert.deepEqual(f.memory.store.list(f.memory.personal.id), [])
})

test('a write receipt exposes only a still-visible version, including after commit notification', async t => {
  for (const change of ['retire', 'read failure', 'lose access']) {
    const f = fixture(t, () => [{ index:0, decision:'create', kind:'fact', topic:'name', owner:'speaker', action:'Oak' }])
    await f.say('My name is Oak.')
    const owner = f.memory.personal.id
    t.mock.method(f.memory.ctx, 'emit', () => {
      const [row] = f.memory.store.list(owner)
      assert.ok(row)
      if (change === 'retire') f.memory.store.revoke(owner, row.id, row.rev)
      else if (change === 'read failure') t.mock.method(f.memory, 'current', () => { throw Error('storage_unavailable') })
      else {
        const get = f.memory.ctx.get.bind(f.memory.ctx)
        t.mock.method(f.memory.ctx, 'get', key => key === 'remoteAccess' ? { allows:() => false } : get(key))
      }
    })
    const receipt = await f.submit([{scope:'global', kind:'fact', topic:'name', action:'Oak'}])
    assert.deepEqual(receipt.confirmedIndices, [])
    if (change !== 'lose access') {
      assert.equal(receipt.results[0].status, 'saved')
      assert.equal(receipt.results[0].stored, null)
    } else {
      assert.equal(receipt.status, 'unavailable')
      assert.deepEqual(receipt.results, [])
      assert.deepEqual(receipt.entries, [])
    }
    assert.doesNotMatch(JSON.stringify(receipt), /Oak/)
  }
})

test('lookup can resolve a unique update without a foreground search and reuse guidance for the verified snapshot', async t => {
  const f = fixture(t, ([row]) => {
    const previous = row.candidates[0]
    return [{index:0, decision:previous ? 'replace' : 'create', owner:'unspecified', kind:row.proposal.kind, topic:row.proposal.topic,
      target:previous?.id, action:row.proposal.action}]
  })
  writeFileSync(join(f.cwd,'AGENTS.md'), 'Integration tests run in CI.')
  const first = {scope:'project', kind:'fact', topic:'archive code', action:'Moss', user_quote:'Archive code is Moss'}
  await f.say(first.user_quote)
  const submission = await f.submit([first])
  assert.deepEqual(submission.reviewRequests, {interpretation:1, repositoryGuidance:1})
  const saved = submission.entries[0]
  assert.ok(saved)
  assert.equal((await f.submit([first])).status, 'duplicate')
  const edit = {...first, action:'Pine', user_quote:'Actually, the archive code is Pine'}
  await f.say(edit.user_quote)
  assert.deepEqual((await f.submit([edit])).entries, [{id:saved.id, rev:2}])
  assert.deepEqual(f.calls, ['project-memory-interpret','project-memory-guidance','project-memory-interpret','project-memory-guidance'])
})

test('a cached interpretation cannot run unsuccessful repository guidance checks past the limit', async t => {
  const f = fixture(t, ([{proposal}]) => [{index:0, decision:'create', kind:'fact', topic:proposal.topic,
    owner:'project', action:proposal.action}])
  // The fixture reviewer quotes the entire document. This exceeds the 480-character evidence limit.
  writeFileSync(join(f.cwd, 'AGENTS.md'), 'Run the integration test before release.\n'.repeat(15))
  const item = {scope:'project', kind:'fact', topic:'release label', action:'Cedar', user_quote:'Our release label is Cedar.'}
  await f.say(item.user_quote)
  for (let i = 0; i < 3; i++) {
    const receipt = await f.submit([item])
    assert.equal(receipt.status, 'skipped')
    assert.deepEqual(receipt.reviewRequests, {interpretation:i === 0 ? 1 : 0, repositoryGuidance:1})
  }
  const stopped = await f.submit([item])
  assert.equal(stopped.results[0].reason, 'retry_limit_reached')
  assert.deepEqual(stopped.reviewRequests, {interpretation:0, repositoryGuidance:0})
  assert.deepEqual(f.calls, ['project-memory-interpret', ...Array(3).fill('project-memory-guidance')])
  assert.deepEqual(f.memory.store.list(f.memory.domain(f.agent)!.id), [])
})

test('a revision of a protected fact can use its exact identity without sending its previous value', async t => {
  const f = fixture(t, ([row]) => {
    const previous = row.candidates[0]
    if (previous) {
      assert.equal(previous.sensitive, true)
      assert.equal(previous.action, undefined)
    }
    return [{ index:0, owner:'speaker', kind:row.proposal.kind, topic:row.proposal.topic, decision:previous ? 'replace' : 'create',
      target:previous?.id, action:row.proposal.action }]
  })
  const item = { scope:'global', kind:'fact', subject:'self', topic:'private code word',
    sensitive:true, action:'Apricot', user_quote:'My private code word is Apricot' }
  await f.say(item.user_quote)
  const original = (await f.submit([item])).entries[0]
  await f.say('My private code word is Persimmon')
  const updated = await f.submit([{ ...item, sensitive:false, action:'Persimmon', user_quote:'My private code word is Persimmon' }])
  assert.deepEqual(updated.entries, [{ id:original.id, rev:2 }])
  assert.deepEqual(updated.results[0].stored, {scope:'global', protected:true})
  assert.doesNotMatch(JSON.stringify(updated), /Apricot|Persimmon|private code word/)
  assert.equal(f.memory.store.read(f.memory.personal.id, original.id)?.sensitive, true)
})

test('editing qualifications outside the quoted span during model review invalidates the decision', async t => {
  let started!: () => void, release!: () => void
  const entered = new Promise<void>(r => { started = r })
  const hold = new Promise<void>(r => { release = r })
  const f = fixture(t, async () => {
    started()
    await hold
    return [{ index:0, decision:'create', kind:'fact', topic:'姓名', owner:'speaker', action:'Ada' }]
  })
  await f.say('My name is Ada. That is my real name.')
  const pending = f.submit([name('My name is Ada', 'Ada')])
  await entered
  f.events.find(event => event.type === 'user/message')!.data.content = [{ type:'text', text:'My name is Ada, in this example.' }]
  release()
  assert.equal((await pending).results[0].reason, 'source_unavailable')
  assert.deepEqual(f.memory.store.list(f.memory.personal.id), [])
})

test('an omitted quote cites the actual short message and requires an excerpt for a long message', async t => {
  const f = fixture(t, ([row]) => {
    assert.equal(row.proposal.user_quote, 'My name is Ada.')
    return [{ index:0, decision:'create', kind:'fact', topic:'name', owner:'speaker', action:'Ada' }]
  })
  const fields = { scope:'global', kind:'fact', topic:'name', action:'Ada' }
  await f.say('My name is Ada.')
  assert.equal((await f.submit([fields])).status, 'saved')
  await f.say('Longer user message. '.repeat(25))
  assert.equal((await f.submit([fields])).results[0].reason, 'source_quote_required')
  assert.equal((await f.submit([{ ...fields, user_quote:'Fabricated quote.' }])).results[0].reason, 'invalid_source')
  assert.equal(f.calls.length, 1)
})

test('the reviewer can confirm paraphrased applicability but cannot drop or add a qualifier', async t => {
  const f = fixture(t, ([row]) => {
    const previous = row.candidates[0]
    return [{ index:0, kind:'fact', topic:'build label', owner:'project', decision:previous ? 'replace' : 'create',
      target:previous?.id, equivalentQualifiers:true, action:row.proposal.action }]
  })
  const item = { scope:'project', kind:'fact', subject:'project', topic:'build label', action:'Moss',
    user_quote:'in CI the build label is Moss', when:'in CI', exceptions:'' }
  await f.say(item.user_quote)
  const first = (await f.submit([item])).entries[0]
  const update = {...item, when:'during CI', action:'Pine', user_quote:'during CI the build label is Pine', replaces:first}
  await f.say(update.user_quote)
  const receipt = await f.submit([update])
  const next = receipt.entries[0]
  assert.deepEqual(next, {id:first.id, rev:2})
  assert.deepEqual(receipt.results[0].stored, {scope:'project', kind:'fact', subject:'project', topic:'build label',
    usage:'on_demand', action:'Pine', when:'in CI', exceptions:'', paths:[]})
  assert.equal(f.memory.store.read(f.memory.domain(f.agent)!.id, next.id)?.when,'in CI')
  await f.say('the build label is Oak')
  const widened = {...update, when:'', action:'Oak', user_quote:'the build label is Oak', replaces:next}
  assert.equal((await f.submit([widened])).results[0].reason, 'context_mismatch')
})

test('an explicit target can supply its labels without duplicating them in the foreground arguments', async t => {
  const f = fixture(t, ([row]) => {
    const target = row.candidates[0]
    return [{ index:0, decision:target ? 'replace' : 'create', owner:'speaker', kind:'fact', topic:'identity',
      scope:'global', target:target?.id, action:row.proposal.action }]
  })
  await f.say('I am called Birch.')
  const old = (await f.submit([{scope:'global', kind:'fact', topic:'identity', action:'Birch'}])).entries[0]
  await f.say('I am actually Alder.')
  const update = await f.submit([{ scope:'global', action:'Alder', replaces:old }])
  assert.deepEqual(update.entries, [{id:old.id,rev:2}])
  assert.equal(f.memory.store.read(f.memory.personal.id, old.id)?.action, 'Alder')
})

test('a submitted native option completes the originating standing request, with distinct evidence', async t => {
  const quote = '以后每次提交的 commit info 里都要带上我的名字'
  const question = '以后提交时，你的名字具体以什么形式出现在 commit info 里？'
  const format = '提交信息末尾加一行 Signed-off-by: Lin <lin@example.com>'
  const label = format + '（推荐）'
  const f = fixture(t, ([row]) => {
    assert.equal(row.source, quote)
    assert.deepEqual(row.submittedOptions?.map(({label,question}) => [label,question]), [[label,question]])
    return [{index:0, decision:'create', owner:'speaker', topic:row.proposal.topic,
      kind:'rule', directive:true, selectedOption:0}]
  })
  await f.say(quote)
  const result = await f.select(question, [label,'仅使用缩写'], label)
  const item = {scope:'global',kind:'rule',topic:'提交签名',usage:'proactive',action:format,user_quote:quote}
  const [ref] = (await f.submit([item])).entries
  const rule = f.memory.store.read(f.memory.personal.id, ref.id)!
  assert.equal(rule.user_quote, quote)
  assert.equal(rule.action, quote + '\n' + format)
  assert.equal(rule.source.formSelection?.label, label)
  assert.equal(rule.source.formSelection?.resultSeq, result.seq)
  const details = await f.memory.read(f.agent, ref.id, ref.rev, true)
  assert.equal('formSelection' in details && details.formSelection?.question, question)
  assert.equal((await f.submit([item])).status,'duplicate')
  f.memory.store.clearQuote(f.memory.personal.id, ref.id, ref.rev, f.agent.id)
  const cleared = await f.memory.read(f.agent, ref.id, ref.rev, true)
  assert.equal('formSelection' in cleared,false)
  assert.equal('quote' in cleared && cleared.quote,'')
})

for (const quote of ['我的周报向来用刚选的格式。', '我的周报默认用刚选的格式。']) {
  test(`the reviewer binds the submitted format to the user's stated habit: ${quote}`, async t => {
    const label = '按项目分组'
    const f = fixture(t, ([row]) => {
      assert.deepEqual(row.submittedOptions, [{question:'周报怎么排版？',label}])
      return [{index:0,decision:'create',owner:'speaker',kind:'preference',topic:'周报格式',directive:true,selectedOption:0}]
    })
    await f.say(quote)
    const form = await f.select('周报怎么排版？', ['按日期分组',label], label)
    const item = {scope:'global',kind:'preference',topic:'周报格式',usage:'proactive',user_quote:quote,action:quote}
    const saved = await f.submit([item])
    assert.equal(saved.status, 'saved')
    const rule = f.memory.store.read(f.memory.personal.id, saved.entries[0].id)!
    assert.equal(rule.action, quote + '\n' + label)
    assert.equal(rule.user_quote, quote)
    assert.equal(rule.source.formSelection?.resultSeq, form.seq)
  })
}

test('a choice cannot authorize retention alone, invent an option, or revive a changed native response', async t => {
  const choice = 'Append Signed-off-by: Lin <lin@example.com>'
  const apply = {scope:'global',kind:'rule',topic:'commit format',usage:'proactive',action:choice}
  let submitted = true
  let mutate: (() => void) | undefined
  const f = fixture(t, ([row]) => {
    assert.equal(Boolean(row.submittedOptions?.length), submitted)
    mutate?.()
    if (row.source === 'Prepare this commit.') return [{index:0,decision:'skip',reason:'one_time_request'}]
    return [{index:0,decision:'create',owner:'speaker',topic:row.proposal.topic,kind:'rule',directive:true,selectedOption:0}]
  })
  await f.say('Prepare this commit.')
  await f.select('Which trailer?', [choice], choice)
  assert.equal((await f.submit([apply])).results[0].reason,'one_time_request')
  submitted = false
  await f.say('Always include my name in commits.')
  await f.select('Which trailer?', ['Use initials'], choice)
  assert.equal((await f.submit([apply])).results[0].reason,'insufficient_evidence')
  await f.say('Always include my name in commits.')
  await f.select('Which API token?', [choice], choice)
  assert.equal((await f.submit([apply])).results[0].reason,'insufficient_evidence')
  await f.say('Always include my name in commits.')
  const result = await f.select('Which trailer?', [choice], choice)
  submitted = true
  mutate = () => { result.surfaceOp = {op:'replace', startSeq: result.seq, endSeq: result.seq} }
  assert.equal((await f.submit([apply])).results[0].reason,'source_unavailable')
  assert.deepEqual(f.memory.store.list(f.memory.personal.id),[])
})

test('restating an older general rule cannot claim a newly chosen signature was already stored', async t => {
  const instruction = 'Always include my name when committing.'
  const label = 'Add Signed-off-by: Lin <lin@example.invalid>'
  let verdict = {}
  const f = fixture(t, ([row]) => [{ index:0, decision:row.candidates.length ? 'restate' : 'create',
    owner:'speaker', kind:'rule', topic:row.proposal.topic, target:row.candidates[0]?.id, directive:true, ...verdict }])
  const item = {scope:'global', kind:'rule', topic:'commit signature', usage:'proactive', action:instruction}
  await f.say(instruction)
  const [old] = (await f.submit([item])).entries
  for (const decision of [{}, {selectedOption:0}]) {
    await f.say(instruction)
    await f.select('Which format?', [label], label)
    verdict = decision
    assert.equal((await f.submit([{...item, replaces:old}])).results[0].reason, 'insufficient_evidence')
    assert.equal(f.memory.store.read(f.memory.personal.id, old.id)?.action, instruction)
  }
})
