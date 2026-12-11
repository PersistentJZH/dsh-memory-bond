import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { digest } from '../src/domain.ts'
import type { Host, HostEvent, Session } from '../src/host.ts'
import { semanticSlot } from '../src/personal.ts'
import { reviewProposals } from '../src/proposal-review.ts'
import { ProjectMemory } from '../src/service.ts'
import type { DraftItem, Ref } from '../src/store.ts'
import { ReviewLedger } from '../src/turn-review-store.ts'
import { registerTurnReview } from '../src/turn-review.ts'
import { fixtureRetention } from './scripted-memory-review.cjs'

type Excerpt = { turn: string; assistantContext?: string; text: string; actionFormat: 'verbatim' | 'whole_or_verbatim'; question?: string; submittedOptions?: {question:string; label:string}[] }
type Topic = Ref & { scope: string; topic: string; kind: string; subject?: string }
type Answer = (input: Excerpt[], topics: Topic[], system: string) => Promise<unknown[]> | unknown[]

function fixture(t: TestContext, answer: Answer, budget = 10) {
  const dir = mkdtempSync(join(tmpdir(), 'turn-review-'))
  const repo = join(dir, 'repo')
  mkdirSync(repo)
  const records: HostEvent[] = []
  const session: Session = { id: 'root', header: { cwd: repo, createdAt: 1 }, inheritedEventCount: 0, snapshotEvents: () => records }
  const route = { provider: 'fixture', model: 'stub' }
  const agent = { id: session.id, session, model: { current: () => route } }
  let handler: (session: Session, event: HostEvent) => void
  let readOnly = false
  const calls: Excerpt[][] = []
  const topicCalls: Topic[][] = []
  const llm = { async *stream(request: { messages: {content: {text: string}[]}[]; system: string; provider: string; model: string }) {
    assert.equal(request.provider, route.provider)
    assert.equal(request.model, route.model)
    const { excerpts, existingTopics } = JSON.parse(request.messages[0].content[0].text)
    calls.push(excerpts)
    topicCalls.push(existingTopics)
    const items = (await answer(excerpts, existingTopics, request.system)).map(value => {
      if (!value || typeof value !== 'object') return value
      const row = value as {kind:string; user_quote:string; when?:string}
      return { retention: fixtureRetention(row.kind, row.user_quote, row.when), ...row }
    })
    yield { type: 'block-end', index: 0, block: { type: 'text', text: JSON.stringify({ items }) } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }}
  const host = {
    agents: { get: () => agent }, workingDirectory: { get: () => repo },
    get: (name: string) => name === 'llm' ? llm : name === 'sandboxPolicy' ? { resolve: () => ({ mode: readOnly ? 'read-only' : 'write' }) } : undefined,
    on: (_: string, fn: typeof handler) => { handler = fn },
    logger: { warn() {} }, emit() {},
  } as unknown as Host
  const memory = new ProjectMemory(host, dir, { nonGitRoots: [repo], turnReviewBudget: budget }, (_, type, data) => {
    const seq = records.length
    records.push({ type, seq, data })
    return seq
  })
  const sdk = { createUserMessage: (v: unknown) => v, BlockAssembler: class {
    received: {type: string; text?: string}[] = []
    push(chunk: {block?: {type: string; text?: string}}) { if (chunk.block) this.received.push(chunk.block) }
    blocks() { return this.received }
  }}
  const stop = registerTurnReview(memory, sdk, 5)
  t.after(() => { stop(); memory.retrieval.close(); memory.store.close(); rmSync(dir, { recursive: true, force: true }) })
  const publish = (type: string, data: HostEvent['data'], surface: Pick<HostEvent, 'surfaceOp' | 'sourceEventSeqs'> = {}) => {
    const rec = { type, seq: records.length, time: Date.now(), data, ...surface }
    records.push(rec)
    handler?.(session, rec)
    memory.capture(session, rec)
    return rec.seq
  }
  let turn = 0
  const start = async (text: string, source = 'user') => {
    publish('turn/start', { turn: ++turn })
    publish('user/message', { source: { kind: source }, content: [{ type: 'text', text }] })
    await Promise.resolve()
  }
  const end = (kind = 'completed') => publish('turn/end', { turn, reason: {kind} })
  const say = async (text: string, result?: string) => { await start(text); end(result) }
  const ask = async (id: string, question: string, custom: string, choice?: string) => {
    const step = 5, callId = 'call-' + records.length
    const callSeq = publish('tool/call', {
      turn, step, callId, name: 'ask_user_question',
      arguments: JSON.stringify({ questions: [{ id, header: '补充信息', question, ...(choice && {options:[{label:choice}]}) }] }),
    })
    const reply = JSON.stringify({ answers: [{ id, selected: choice ? [choice] : [], custom }] })
    publish('tool/result', {
      turn, step, message: {
        id: callId + '-result', role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId, isError: false,
        content: [{ type: 'text', text: reply }],
      },
    }, { surfaceOp: 'append', sourceEventSeqs: [callSeq] })
    await Promise.resolve()
  }
  const completed = () => records.filter(event => event.type === 'plugin:project-memory/turn-review' && event.data.status === 'completed').length
  const reply = (text: string) => publish('assistant/message', {turn, step:1, message:{role:'assistant', content:[{type:'text',text}]}})
  return { memory, agent, say, start, ask, end, reply, calls, topicCalls, completed, setReadOnly: (value: boolean) => { readOnly = value } }
}
function row(entry: Excerpt, topic: string) {
  return { scope: 'global', kind: 'fact', owner:'unspecified', topic, action: entry.text, user_quote: entry.text, turn: entry.turn }
}

test('batched turn review keeps an answer to a recurring question scoped and its assistant context out of user evidence', async t => {
  const once = '这篇介绍要怎么改？'
  const recurring = '以后每次写项目介绍时，你希望用什么风格？'
  const when = '每次写项目介绍时'
  const answer = '简单一点的就行，不要 AI 味太重的'
  const statement = '每次写项目介绍时，我偏好简单、自然的表达，少一点 AI 味。'
  const f = fixture(t, entries => entries.flatMap(entry => {
    if (entry.text !== answer || entry.assistantContext === once) return []
    const item = {...row(entry, '项目介绍文风'), kind:'preference', owner:'speaker', usage:'proactive', action:true,
      retention:{basis:'standing_preference', cue:'简单一点', applicability:'conditional', when, contextUse:'answer'}}
    return [{...item, statement}, {...item, topic:'伪造引文', action:'你希望用什么风格', user_quote:'你希望用什么风格'}]
  }))
  await f.start('我正在写项目介绍')
  f.reply(once)
  f.end()
  await f.start(answer)
  const questionSeq = f.reply(recurring)
  f.end()
  await f.say(answer)
  await f.say(answer)
  await until(() => f.completed() === 1)
  assert.deepEqual(f.calls[0].filter(entry => entry.text === answer).map(entry => entry.assistantContext), [once, recurring, undefined])
  const [rule] = f.memory.store.list(f.memory.personal.id)
  assert.deepEqual([rule.user_quote,rule.action,rule.when,rule.source.assistantContextSeq], [answer,answer,when,questionSeq])
  assert.equal(rule.statement, statement)
  assert.ok(f.memory.store.keywordMatches([f.memory.personal.id], '自然', '').some(hit => hit.id === rule.id))
  assert.equal(rule.generalAcrossTasks, undefined)
  const report = f.agent.session.snapshotEvents().findLast(e => e.type === 'plugin:project-memory/turn-review')!.data
  assert.equal(report.saved, 1)
  assert.deepEqual(report.filtered, {invalid_source:2, insufficient_evidence:1})
})

test('turn review skips unsupported project edits and saves the stated recurring audience and a stable personal fact', async t => {
  const scene = '每个非技术用户入门视频'
  const policy = '本项目的' + scene + '都用生活例子。'
  const birth = '我的生日是1999年1月9日。'
  const instructions = [
    '开始不要变吧', '能不能以例子的形式来，到时候用户通过视频看到例子就明白了',
    '不要举代码的例子呢，因为用这个的不一定是程序员', '这个可以扩充一下么，说明这个插件可以让你的 dsh 更聪明',
    '要以视频旁白的形式给我', '后面我会把这个文档做成视频',
  ]
  const f = fixture(t, entries => entries.map(entry => {
    if (entry.text === birth) return {...row(entry, '出生日期'), owner:'speaker', action:'1999年1月9日',
      retention:{basis:'stable_fact', cue:'我的生日', applicability:'general'}}
    const rule = {...row(entry, '视频内容'), kind:'rule', owner:'project', scope:'project', usage:'proactive', action:true}
    if (entry.text === policy) return {...rule, retention:{basis:'standing_rule', cue:'每个', applicability:'conditional', when:scene}}
    // Model proposes even the task-local items. Neither an absent lifetime verdict
    // nor real evidence lifted from another message can authorize those writes.
    return {...rule, retention:entry.text === instructions[0] ? undefined :
      {basis:'standing_rule', cue:'每个', applicability:'conditional', when:scene}}
  }))
  for (const text of [...instructions, policy, birth]) await f.say(text)
  await until(() => f.completed() === 1)
  const report = f.agent.session.snapshotEvents().findLast(e => e.type === 'plugin:project-memory/turn-review')!.data
  assert.deepEqual(report.filtered, {insufficient_evidence:6})
  assert.deepEqual(f.memory.store.list(f.memory.domain(f.agent)!.id).map(r => [r.action, r.when, r.generalAcrossTasks]), [[policy, scene, undefined]])
  assert.deepEqual(f.memory.store.list(f.memory.personal.id).map(r => [r.action, r.usage, r.generalAcrossTasks]), [['1999年1月9日','on_demand', undefined]])
})

test('turn review marks unqualified proactive agreements within their reviewed project or profile scope', async t => {
  const rows = [
    {scope:'project',usage:'proactive',text:'本项目所有输出默认用中文。'},
    {scope:'project',usage:'on_demand',text:'本项目可查中文资料。'},
    {scope:'global',usage:'proactive',text:'我喜欢简洁的回答。'},
  ]
  const f = fixture(t, entries => entries.map((entry, index) => ({
    ...row(entry, '说明 ' + index), kind:'preference', owner:index === 2 ? 'speaker' : 'project', action:true,
    scope:rows[index].scope, usage:rows[index].usage,
    retention:{basis:'standing_preference',cue:entry.text,applicability:'general'},
  })))
  for (const item of rows) await f.say(item.text)
  await until(() => f.completed() === 1)
  const project = f.memory.store.list(f.memory.domain(f.agent)!.id)
  assert.equal(project.length, 2)
  assert.equal(project.find(item => item.action === rows[0].text)!.generalAcrossTasks, true)
  assert.equal(project.find(item => item.action === rows[1].text)!.generalAcrossTasks, undefined)
  assert.equal(f.memory.store.list(f.memory.personal.id)[0].generalAcrossTasks, true)
})

async function exhaustForeground(f: ReturnType<typeof fixture>, quote: string) {
  const item = { scope:'global', kind:'fact', topic:'missing target', user_quote:quote, action:quote, replaces:{id:'absent', rev:1} }
  for (let attempt = 1; attempt <= 3; attempt++) {
    const receipt = await reviewProposals(f.memory, f.agent, {items:[item]})
    assert.equal(receipt.results[0].status, 'skipped')
    assert.equal(receipt.results[0].reason, attempt < 3 ? 'target_not_found' : 'retry_limit_reached')
  }
}
async function until(ok: () => boolean, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (ok()) return
    await delay(10)
  }
  assert.ok(ok())
}

test('review separates an empty extraction from filtered candidates without logging their contents', async t => {
  const f = fixture(t, ([entry]) => entry.turn === '1' ? [] : [
    row(entry, 'paper choice'), { ...row(entry, 'fictional'), user_quote:'unspoken' },
    { ...row(entry, 'bad turn'), turn:4 }, { ...row(entry, 'bad owner'), owner:'invented' },
  ])
  await f.say('Just a thought.')
  await until(() => f.completed() === 1)
  await f.say('I choose plain paper.')
  await until(() => f.completed() === 2)
  const reviews = f.agent.session.snapshotEvents().filter(e => e.type === 'plugin:project-memory/turn-review').map(e => e.data)
  assert.equal(reviews[0].modelCandidates, 0)
  assert.deepEqual(reviews[0].filtered, {})
  assert.equal(reviews[1].modelCandidates, 4)
  assert.deepEqual(reviews[1].filtered, { invalid_source:1, invalid_turn:1, invalid_model_result:1 })
  assert.equal(reviews[1].proposed, 1)
  assert.equal(reviews[1].saved, 1)
  assert.deepEqual(reviews[1].writeFailures, {})
  assert.doesNotMatch(JSON.stringify(reviews), /plain paper|unspoken|fictional|invented/)
})

test('an explicit whole-excerpt preference keeps its qualifiers and cannot bind a narrower quote or a fact', async t => {
  const text = 'I travel light on foot, except when camping.'
  const f = fixture(t, ([entry]) => {
    const base = { ...row(entry, 'packing'), kind:'preference', owner:'speaker', usage:'proactive', action:true }
    return [base, { ...base, topic:'partial', user_quote:'I travel light' },
      { ...base, topic:'unverified selection', selectedOption:0 }, { ...base, topic:'as fact', kind:'fact' }]
  })
  await f.say(text)
  await until(() => f.completed() === 1)
  assert.deepEqual(f.memory.store.list(f.memory.personal.id).map(r => [r.action, r.user_quote]), [[text, text]])
  const review = f.agent.session.snapshotEvents().findLast(e => e.type === 'plugin:project-memory/turn-review')!.data
  assert.deepEqual(review.filtered, { invalid_quoted_action:3 })
  assert.equal(review.saved, 1)
  await f.say('Change the layout. Only for the current draft.')
  await until(() => f.completed() === 2)
  const next = f.agent.session.snapshotEvents().findLast(e => e.type === 'plugin:project-memory/turn-review')!.data
  assert.equal(next.saved, 0)
  assert.equal(next.filtered.invalid_quoted_action, 4)
})

function seed(memory: ProjectMemory, domain: string, topic: string, fields: Partial<DraftItem> = {}) {
  const source = { storeId: 'previous-store', sessionId: 'previous-session', turnId: '1', seq: 1, time: 1 }
  const item: DraftItem = {
    slot: semanticSlot(domain === memory.personal.id ? 'global' : 'project', topic), semanticTopic: topic,
    kind: 'fact', action: topic, user_quote: 'private previous quote', when: '', exceptions: '',
    paths: [], conflicts_with_repo_guidance: false, ...fields,
  }
  return memory.store.saveAutomatic(domain, source.sessionId, source, [item]).entries[0]
}

test('ambiguous periods cannot authorize an automatic whole-excerpt preference', async t => {
  const f = fixture(t, entries => entries.map(e => ({
    ...row(e, e.turn), kind:'preference', owner:'speaker', usage:'proactive', action:true,
  })))
  await f.say('Ship to the U.S. Only for this order.')
  await f.say('Use bullets. only for this draft.')
  await until(() => f.completed() === 1)
  assert.deepEqual(f.memory.store.list(f.memory.personal.id), [])
  const review = f.agent.session.snapshotEvents().findLast(e => e.type === 'plugin:project-memory/turn-review')!.data
  assert.deepEqual(review.filtered, {invalid_quoted_action:2})
})

test('review requests a verbatim action for abbreviations and preserves established preferences with all qualifiers', async t => {
  let instructions = ''
  const f = fixture(t, (entries, _topics, system) => {
    instructions = system
    return entries.map(e => ({...row(e, e.turn), kind:'preference', owner:'speaker', usage:'proactive',
      action:e.actionFormat === 'verbatim' ? e.text : true}))
  })
  const preferences = ['I prefer U.S. English.', 'I use Markdown for notes, lists, etc. whenever I can.',
    'I prefer tea with 1 tsp. sugar.']
  for (const preference of preferences) await f.say(preference)
  await until(() => f.completed() === 1)
  assert.match(instructions, /actionFormat/)
  assert.deepEqual(f.calls[0].map(e => e.actionFormat), ['verbatim','verbatim','verbatim'])
  const saved = f.memory.store.list(f.memory.personal.id).map(r => [r.action, r.user_quote])
  assert.deepEqual(saved.sort(), preferences.map(p => [p,p]).sort())
})

test('an unrelated multi-sentence excerpt keeps three long preferences in compact form', async t => {
  const topics = ['出行清单','课程笔记','读书摘记']
  const columns = Array.from({length:22}, (_, i) => `第${i+1}项的日期、来源和备注`).join('，')
  const preferences = topics.map(topic => `我习惯在整理${topic}时依次标明${columns}，每一项都要保留原有顺序。`)
  const f = fixture(t, entries => entries.slice(0, 3).map((e, i) => ({
    ...row(e, topics[i]), kind:'preference', owner:'speaker', usage:'proactive',
    action:e.actionFormat === 'verbatim' ? e.text : true,
  })))
  for (const text of [...preferences, 'Thanks. All done.']) await f.say(text)
  await until(() => f.completed() === 1)
  assert.deepEqual(f.calls.map(entries => entries.map(e => e.actionFormat)), [['whole_or_verbatim','whole_or_verbatim','whole_or_verbatim','verbatim']])
  assert.deepEqual(f.memory.store.list(f.memory.personal.id).map(r => r.action).sort(), [...preferences].sort())
})

for (const copySeparator of [true, false])
test(`a whole-excerpt preference copied ${copySeparator ? 'with' : 'without'} its separator retains its exact source range`, async t => {
  const first = 'I prefer short reports. '
  const second = 'My editor is Vim.'
  const quote = copySeparator ? first : first.trimEnd()
  const f = fixture(t, ([entry]) => [
    {...row(entry, 'report length'), kind:'preference', owner:'speaker', action:true, user_quote:quote},
    {...row(entry, 'changed spacing'), kind:'preference', owner:'speaker', action:true, user_quote:'I prefer  short reports. '},
    {...row(entry, 'invented separator'), kind:'preference', owner:'speaker', action:true, user_quote:first+' '},
  ])
  await f.start(first + second)
  const foreground = {scope:'global', kind:'fact', topic:'editor', user_quote:second, action:'Vim'}
  assert.equal(f.memory.propose(f.agent, {items:[foreground]}).status, 'saved')
  f.end()
  await until(() => f.completed() === 1)
  assert.deepEqual(f.calls[0].map(e => e.text), [first])
  const rules = f.memory.store.list(f.memory.personal.id)
  assert.equal(rules.length, 2)
  const saved = rules.find(r => r.semanticTopic === 'report length')!
  assert.equal(saved.action, first.trim())
  assert.equal(saved.user_quote, quote)
  assert.deepEqual([saved.evidence?.start, saved.evidence?.end], [0, quote.length])
})

test('batched review skips the one-time request while retaining a preference from another turn', async t => {
  const f = fixture(t, (entries, _topics, system) => {
    assert.match(system, /empty items array only if the entire batch/i)
    assert.deepEqual(entries.map(e => e.text), ['我平时用美式拼写。','这次用表格。'])
    return [{...row(entries[0], '拼写'), kind:'preference', owner:'speaker', action:true}]
  })
  await f.say('我平时用美式拼写。')
  await f.say('这次用表格。')
  await until(() => f.completed() === 1)
  assert.equal(f.calls.length, 1)
  assert.deepEqual(f.memory.store.list(f.memory.personal.id).map(r => r.action), ['我平时用美式拼写。'])
})

test('review finds an older topic through a form question and shows its current conclusion without source text', async t => {
  const f = fixture(t, () => [])
  const project = f.memory.domain(f.agent)!.id
  const target = seed(f.memory, f.memory.personal.id, 'Paper format', { keywords: ['blueprint'], action: 'A3' })
  for (let i = 0; i < 42; i++) seed(f.memory, project, 'Cabinet ' + i)
  seed(f.memory, project, 'Personal health', { keywords: ['blueprint'], sensitive: true })
  seed(f.memory, 'other-project', 'Other project', { keywords: ['blueprint'] })
  seed(f.memory, project, 'Archived directory', { keywords: ['blueprint'], paths: ['missing-directory'] })
  seed(f.memory, project, 'Old format', { keywords: ['blueprint'], slot: undefined })
  const scan = t.mock.method(f.memory.store, 'list')

  await f.start('好的')
  await f.ask('paper', 'Blueprint?', 'A4')
  f.end()
  await until(() => f.calls.length === 1)
  assert.deepEqual(f.topicCalls, [[{ scope: 'global', topic: 'Paper format', kind: 'fact', ...target, action: 'A3', usage: 'on_demand' }]])
  assert.equal(scan.mock.callCount(), 0)
})

test('review uses the offered topic name and revision for an explicit correction found by an alias', async t => {
  const quote = '更正一下，我的绘图单位改为厘米。'
  const f = fixture(t, ([entry], [target]) => [{
    ...row(entry, target.topic), action: '厘米',
    replaces: { id: target.id, rev: target.rev },
  }])
  const id = seed(f.memory, f.memory.personal.id, '制图计量单位', {
    action: '绘图单位为毫米', keywords: ['绘图单位'],
  }).id
  const propose = t.mock.method(f.memory, 'proposeFromTurn')
  await f.say(quote)
  await until(() => propose.mock.callCount() > 0)
  const result = propose.mock.calls[0].result!
  assert.equal(result.status, 'saved', JSON.stringify(result.results))
  const head = () => f.memory.store.read(f.memory.personal.id, id)
  assert.equal(head()?.rev, 2)
  assert.equal(head()?.semanticTopic, '制图计量单位')
  assert.equal(head()?.user_quote, quote)
  assert.equal(head()?.action, '厘米')
  assert.equal(f.memory.store.list(f.memory.personal.id).length, 1)
})

test('an unaliased regression-command correction finds an older integration topic in a 100+ entry project', async t => {
  const text = '回归命令现在是 just check。'
  const topic = '集成测试入口'
  const f = fixture(t, ([entry], topics) => {
    const target = topics.find(candidate => candidate.topic === topic)
    return target ? [{ ...row(entry, target.topic), scope:'project', kind:'rule', owner:'project', subject:target.subject, action:'just check',
      replaces:{ id:target.id, rev:target.rev } }] : []
  })
  const domain = f.memory.rootDomain(f.agent)
  writeFileSync(join(domain.root, 'justfile'), 'check:\n    echo ok\n')
  const original = seed(f.memory, domain.id, topic, { kind:'rule', action:'运行 make ci', subject:'project',
    slot:semanticSlot('project', topic, 'project'),
    guidance:{status:'clear', files:[], origin:'.'} })
  const cabinets = Array.from({length:105}, (_, i) => seed(f.memory, domain.id, '归档柜编号 ' + i))
  const distraction = seed(f.memory, domain.id, '文书保管', {action:'小组文档资料放在共享文件夹'})
  const privateRef = seed(f.memory, domain.id, '保密事项', {action:'回归命令', sensitive:true})
  const foreign = seed(f.memory, 'foreign', '回归命令')
  for (const [owner, ref] of [[domain.id, original], [domain.id, distraction], [domain.id, privateRef], ['foreign', foreign]] as const)
    await f.memory.retrieval.vectors.indexRule({domain:owner, rule:f.memory.store.read(owner, ref.id, ref.rev)!})
  for (const cabinet of cabinets)
    await f.memory.retrieval.vectors.indexRule({domain:domain.id, rule:f.memory.store.read(domain.id, cabinet.id, cabinet.rev)!})
  const lexical = f.memory.store.keywordMatches([domain.id], text, '', 'review_topics')
  assert.ok(!lexical.some(hit => hit.id === original.id), 'the correction genuinely requires the semantic path')
  const scan = t.mock.method(f.memory.store, 'list')
  const propose = t.mock.method(f.memory, 'proposeFromTurn')
  await f.say(text)
  await until(() => f.calls.length === 1, 15_000)
  assert.ok(f.topicCalls[0].some(t => t.id === original.id), 'the old integration topic must reach the reviewer')
  assert.ok(f.topicCalls[0].length <= 6)
  assert.ok(!f.topicCalls[0].some(t => t.id === privateRef.id || t.id === foreign.id))
  await until(() => propose.mock.callCount() > 0, 15_000)
  assert.equal(scan.mock.callCount(), 0)
  assert.deepEqual(propose.mock.calls[0].result!.entries, [{id:original.id, rev:original.rev + 1}])
  assert.equal(f.memory.store.read(domain.id, original.id)!.action, 'just check')
})

test('a search keyword in another attribute cannot authorize a background replacement', async t => {
  const f = fixture(t, ([entry], [target]) => [{
    ...row(entry, 'height'), action:'60', replaces:{id:target.id, rev:target.rev},
  }])
  const scope = f.memory.personal.id
  const original = seed(f.memory, scope, 'width', {keywords:['height'], action:'80'})
  await f.say('The height is 60.')
  await until(() => f.completed() > 0)
  assert.ok(f.topicCalls[0].some(target => target.id === original.id))
  assert.equal(f.memory.store.read(scope, original.id)?.action, '80')
  assert.equal(f.memory.store.read(scope, original.id)?.rev, 1)
})

test('a shown same-topic ref cannot override a different subject than the correction names', async t => {
  let select: string | undefined = '蓝组'
  const topic = '归档单位'
  const f = fixture(t, ([entry], topics) => {
    const target = topics.find(t => t.subject === select)!
    return [{ ...row(entry, topic), owner:'named', subject:'红组', action:'厘米',
      replaces:{id:target.id, rev:target.rev} }]
  })
  const domain = f.memory.personal.id
  const save = (subject: string) => seed(f.memory, domain, topic, {
    subject, slot:semanticSlot('global', topic, subject), action:subject + '归档单位是毫米',
  })
  const red = save('红组'), blue = save('蓝组')
  const generic = seed(f.memory, domain, topic, {action:'毫米'})
  const propose = t.mock.method(f.memory, 'proposeFromTurn')
  await f.say('更正一下，红组的归档单位改为厘米。')
  await until(() => f.completed() === 1)
  assert.ok(f.topicCalls[0].some(t => t.id === blue.id))
  assert.equal(propose.mock.callCount(), 0)
  select = undefined
  await f.say('归档单位，红组的改为厘米。')
  await until(() => f.completed() === 2)
  assert.equal(propose.mock.callCount(), 0)
  assert.equal(f.memory.store.read(domain, generic.id)!.rev, generic.rev)
  select = '红组'
  await f.say('红组的归档单位改为厘米。')
  await until(() => f.completed() === 3)
  assert.deepEqual(propose.mock.calls[0].result!.entries, [{id:red.id, rev:red.rev + 1}])
  assert.equal(f.memory.store.read(domain, blue.id)!.rev, blue.rev)
})

test('a ref found for another excerpt in the same batch cannot authorize a correction', async t => {
  const f = fixture(t, ([entry], topics) => {
    const other = topics.find(item => item.topic === '装订材质')!
    return [{ ...row(entry, other.topic), correction:true, action:'横版',
      replaces:{id:other.id, rev:other.rev} }]
  })
  const domain = f.memory.personal.id
  seed(f.memory, domain, '图纸方向')
  const other = seed(f.memory, domain, '装订材质')
  const propose = t.mock.method(f.memory, 'proposeFromTurn')
  await f.say('更正一下，图纸方向改为横版。')
  await f.say('装订材质采用牛皮纸。')
  await until(() => f.completed() === 1)
  assert.equal(f.calls[0].length, 2)
  assert.equal(propose.mock.callCount(), 0)
  assert.equal(f.memory.store.read(domain, other.id)!.rev, other.rev)
  const report = f.agent.session.snapshotEvents().findLast(e => e.type === 'plugin:project-memory/turn-review')!.data
  assert.deepEqual(report.filtered, { target_mismatch:1 })
  assert.deepEqual(report.writeFailures, {})
})

test('review shows a mentioned condition and cannot use its sibling revision for the correction', async t => {
  const topic = '归档格式'
  const when = '纸本归档时'
  const other = '为外部客户保密归档时'
  const f = fixture(t, ([entry], topics) => {
    const sibling = topics.find(t => t.id !== paper.id)!
    return [{ ...row(entry, topic), when, action: '归档格式为横版', correction: true,
      replaces: { id: sibling.id, rev: sibling.rev } }]
  })
  const save = (condition: string) => seed(f.memory, f.memory.personal.id, topic, {
    when: condition, slot: semanticSlot('global', topic, undefined, { when: condition, paths: [] }),
    action: '归档格式为竖版', usage: 'on_demand',
  })
  const paper = save(when), external = save(other)
  const propose = t.mock.method(f.memory, 'proposeFromTurn')
  await f.say('更正一下，纸本归档时，归档格式改为横版。')
  await until(() => propose.mock.callCount() > 0)
  assert.deepEqual(f.topicCalls[0].find(t => t.id === paper.id),
    { scope: 'global', topic, kind: 'fact', ...paper, when, action: '归档格式为竖版', usage: 'on_demand' })
  assert.deepEqual(f.topicCalls[0].find(t => t.id === external.id),
    { scope: 'global', topic, kind: 'fact', ...external, when: other, action: '归档格式为竖版', usage: 'on_demand' })
  assert.equal(propose.mock.calls[0].result?.status, 'skipped')
  assert.equal(f.memory.store.read(f.memory.personal.id, external.id)?.rev, external.rev)
})

test('late review cannot revive a forgotten topic, guess a hidden ref or correct without a shown revision', async t => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let hidden: Ref
  const f = fixture(t, async ([entry, independent], topics) => {
    await gate
    const shown = topics.find(t => t.topic === 'Blueprint')!
    return [
      { ...row(entry, 'Blueprint'), correction: true, replaces: { id: shown.id, rev: shown.rev } },
      row(entry, 'Blueprint'),
      { ...row(entry, 'Pencil'), scope: 'project', correction: true, replaces: hidden },
      { ...row(entry, 'Stationery'), scope: 'project', correction: true },
      { ...row(independent, 'Archive schedule'), scope: 'project' },
    ]
  })
  const target = seed(f.memory, f.memory.personal.id, 'Blueprint')
  const project = f.memory.domain(f.agent)!.id
  seed(f.memory, project, 'Stationery')
  hidden = seed(f.memory, project, 'Pencil', { sensitive: true })
  const propose = t.mock.method(f.memory, 'proposeFromTurn')
  await f.say('Correction: blueprint and stationery are red.')
  await f.say('我每周整理一次旧图纸。')
  await until(() => f.calls.length === 1)
  f.memory.store.revoke(f.memory.personal.id, target.id, target.rev)
  release()
  await until(() => f.memory.store.list(project).some(head => head.semanticTopic === 'Archive schedule'))
  const results = propose.mock.calls.flatMap(call => call.result?.results ?? [])
  assert.equal(results.filter(row => row.status === 'saved').length, 1)
  assert.equal(f.memory.store.read(project, hidden.id)?.rev, 1)
  assert.equal(f.memory.store.list(project).find(head => head.semanticTopic === 'Stationery')?.rev, 1)
  assert.equal(f.memory.store.read(f.memory.personal.id, target.id), undefined)
})

test('one review can save independent topics from consecutive turns in the same scope', async t => {
  const f = fixture(t, ([units, language]) => [row(units, '绘图单位'), row(language, '文档语言')])
  await f.say('我画图时使用毫米。')
  await f.say('我写文档时使用中文。')
  await until(() => f.memory.store.list(f.memory.personal.id).length === 2)
  assert.equal(f.calls.length, 1)
})

test('speaker identity stays stable across renames, even when the extraction uses a name as its subject', async t => {
  const f = fixture(t, ([entry], topics) => {
    const target = topics.find(item => item.topic === '姓名')
    return [{ ...row(entry, '姓名'), owner:'speaker', subject:'wzz', usage:'proactive', action:target ? 'zzz' : 'wzz',
      ...(target && {replaces:{id:target.id, rev:target.rev}}) }]
  })
  await f.say('我的姓名是 wzz')
  const heads = () => f.memory.store.list(f.memory.personal.id)
  await until(() => heads().length === 1)
  const original = heads()[0]
  assert.equal(original.subject, 'self')
  assert.equal(original.usage, 'on_demand')
  await f.say('我的姓名其实是 zzz')
  await until(() => heads()[0]?.rev === 2)
  assert.deepEqual(heads().map(({id, subject, action}) => ({id, subject, action})),
    [{id:original.id, subject:'self', action:'zzz'}])
  const recalled = await f.memory.search(f.agent, '姓名', undefined, {scope:'profile', subject:'self', topic:'姓名'})
  assert.deepEqual(recalled.map(hit => hit.action), ['zzz'])
})

test('a new background claim requires a recognized owner classification', async t => {
  const f = fixture(t, ([entry]) => [
    { ...row(entry, 'Unknown'), owner:undefined }, { ...row(entry, 'Other'), owner:'bad' },
    { ...row(entry, 'Unnamed'), owner:'named' }, { ...row(entry, 'Locale'), owner:'speaker' },
  ])
  await f.say('我的常用语言是中文。')
  const heads = () => f.memory.store.list(f.memory.personal.id)
  await until(() => heads().length > 0)
  assert.deepEqual(heads().map(({semanticTopic, subject}) => [semanticTopic, subject]), [['Locale','self']])
})

test('a speaker correction cannot absorb a named record even when the proposed subject repeats its old value', async t => {
  const f = fixture(t, ([entry], [offered]) => [{ ...row(entry, '姓名'), subject:'wzz', owner:'speaker',
    action:'zzz', replaces:{id:offered.id, rev:offered.rev} }])
  const target = seed(f.memory, f.memory.personal.id, '姓名', {
    subject:'wzz', action:'wzz', slot:semanticSlot('global', '姓名', 'wzz'),
  })
  await f.say('我的姓名其实是 zzz')
  await until(() => f.completed() === 1)
  assert.equal(f.memory.store.read(f.memory.personal.id, target.id)?.rev, target.rev)
})

test('turn-end extraction saves the most precise birthday from adjacent turns with no confirmation card', async (t) => {
  const f = fixture(t, entries => [row(entries.at(-1)!, '出生日期')])
  await f.say('我出生于1999年')
  await f.say('我出生于1999年1月2日')
  const facts = () => f.memory.store.list(f.memory.personal.id)
  await until(() => facts().length === 1)
  assert.deepEqual(f.calls, [[{actionFormat:'whole_or_verbatim', turn:'1',text:'我出生于1999年'},{actionFormat:'whole_or_verbatim', turn:'2',text:'我出生于1999年1月2日'}]])
  assert.equal(facts()[0].source.turnId, '2')
  assert.equal(facts()[0].user_quote, '我出生于1999年1月2日')
  assert.equal(facts()[0].channel, 'automatic')
  assert.deepEqual(f.memory.view(f.agent).proposals, [])
})

test('skip sources already handled in the foreground, failed or read-only turns, refusals, secrets and injected text', async (t) => {
  const f = fixture(t, () => [])
  const quote = '我的名字叫小林'
  await f.start(quote)
  f.memory.propose(f.agent, { items: [{ scope: 'global', kind: 'preference', topic: '称呼', action: quote, user_quote: quote }] })
  f.end()
  await f.say('我住在纽约','aborted')
  f.setReadOnly(true)
  await f.start('我的常驻时区是东京')
  f.setReadOnly(false)
  f.end()
  await f.say('我的密码是1234')
  await f.say('Authorization: Example fixture-value')
  await f.say('不要记下我出生于2001年')
  await f.start('我住在纽约', 'runtime-context')
  f.end()
  await f.say('我的常驻时区是上海')
  await until(() => f.calls.length > 0)
  assert.deepEqual(f.calls, [[{actionFormat:'whole_or_verbatim', turn:'8',text:'我的常驻时区是上海'}]])
})

test('the review model can interpret a typed form answer and can only quote the answer', async (t) => {
  const question = '你的出生日期是哪一天？'
  const birthday = '2002年4月6日'
  const f = fixture(t, entries => {
    const reply = entries.find(entry => entry.question === question)!
    return [
      { ...row(reply, '出生日期'), user_quote: question },
      { ...row(reply, '出生日期'), sensitive: true },
    ]
  })
  await f.start('我今年几岁？')
  await f.ask('birth_date', question, birthday)
  f.end()
  const facts = () => f.memory.store.list(f.memory.personal.id)
  await until(() => facts().length === 1)
  assert.deepEqual(f.calls, [[{actionFormat:'whole_or_verbatim', turn: '1', text: '我今年几岁？' }, {actionFormat:'whole_or_verbatim', turn: '1', text: birthday, question }]])
  assert.deepEqual(facts().map(item => item.user_quote), [birthday])
  assert.equal(facts()[0].channel, 'automatic')
  assert.deepEqual(f.memory.view(f.agent).proposals, [])
})

test('turn-end skips competing dates and malformed items while saving an independent fact', async t => {
  const f = fixture(t, entries => [
    ...entries.filter(e => e.question).reverse().map(e => row(e, '生日')),
    { ...row(entries[1], '年份'), user_quote: '200', action: '200' },
    { ...row(entries[0], '错误提议'), keywords: 123 },
    row(entries[0], '常驻时区'),
  ])
  await f.start('我的常驻时区是北京时间')
  await f.ask('birthday', '你的生日是哪一天？', '2002年4月6日')
  await f.ask('birthday_again', '你的生日是哪一天？', '2004年5月9日')
  f.end()
  const facts = () => f.memory.store.list(f.memory.personal.id)
  await until(() => facts().some(fact => fact.semanticTopic === '常驻时区'))
  assert.deepEqual(facts().map(fact => fact.semanticTopic), ['常驻时区'])
  assert.deepEqual(f.memory.view(f.agent).proposals, [])
})

test('an opt-out in a form cancels queued review and a credential answer stays out of review input', async (t) => {
  const f = fixture(t, () => [])
  await f.say('我住在杭州')
  await f.start('我今年几岁？')
  await f.ask('birth_date', '你的出生日期是哪一天？', '不要记录这次的回答')
  f.end()
  await f.start('帮我验证登录')
  await f.ask('password', '请输入密码', 'private-fixture-value')
  f.end()
  await until(() => f.calls.length === 1)
  assert.deepEqual(f.calls, [[{actionFormat:'whole_or_verbatim', turn: '3', text: '帮我验证登录' }]])
})

test('a later opt out aborts an in-flight extraction even when the provider still returns a result', async (t) => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const f = fixture(t, async entries => { await gate; return [row(entries[0],'常驻时区')] })
  await f.say('我的常驻时区是上海')
  await until(() => f.calls.length === 1)
  await f.say('刚才的资料不要记')
  release()
  await delay(20)
  assert.deepEqual(f.memory.store.list(f.memory.personal.id), [])
})

test('turning off memory while the model is extracting a fact suppresses its write', async t => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const f = fixture(t, async entries => {
    await gate
    return entries.map(entry => entry.turn === '1' ? { ...row(entry, '出生日期'), sensitive: true } :
      { ...row(entry, '例会时间'), scope: 'project' })
  })
  await f.say('我出生于1987年4月12日')
  await until(() => f.calls.length === 1)
  f.memory.store.setMemoryEnabled(false)
  release()
  await f.say('本项目每周二开例会')
  await delay(20)
  assert.equal(f.calls.length, 1)
  assert.deepEqual(f.memory.store.list(f.memory.domain(f.agent)!.id), [])
  f.memory.store.setMemoryEnabled(true)
  await f.say('本项目每周三开例会')
  await until(() => f.memory.store.list(f.memory.domain(f.agent)!.id).length === 1)
  assert.deepEqual(f.memory.store.list(f.memory.personal.id), [])
  assert.deepEqual(f.memory.view(f.agent).proposals, [])
})

test('turn-end excludes all messages entered while memory was off', async t => {
  const f = fixture(t, entries => entries.map(entry => ({
    ...row(entry, entry.turn === '1' ? '出生日期' : '常驻时区'), sensitive: entry.turn === '1',
  })))
  f.memory.store.setMemoryEnabled(false)
  await f.start('我出生于1987年4月12日')
  f.memory.store.setMemoryEnabled(true)
  f.end()
  await f.say('我的常驻时区是北京时间')
  const facts = () => f.memory.store.list(f.memory.personal.id)
  await until(() => facts().some(rule => rule.semanticTopic === '常驻时区'))
  assert.deepEqual(facts().map(rule => rule.semanticTopic), ['常驻时区'])
  assert.deepEqual(f.memory.view(f.agent).proposals, [])
})

test('foreground and background can handle independent claims in one user message without sending stored text twice', async (t) => {
  const f = fixture(t, () => [])
  const quote = '我的名字叫小林'
  await f.start(quote + '。我的常驻时区是上海。')
  assert.equal(f.memory.propose(f.agent, { items: [{ scope: 'global', kind: 'fact', subject: '本人',
    topic: '姓名', action: '小林', user_quote: quote }] }).status, 'saved')
  f.end()
  await until(() => f.calls.length === 1)
  const text = f.calls[0].map(row => row.text).join('')
  assert.ok(text.includes('我的常驻时区是上海'))
  assert.ok(!text.includes('小林'))
})

test('turn-end skips exhausted evidence before charging the daily budget', async t => {
  const stopped = 'My release alias is Cedar.'
  const fresh = 'Our default city is Lima.'
  const f = fixture(t, entries => entries.map(entry => row(entry, 'city')), 1)
  await f.start(stopped)
  await exhaustForeground(f, stopped)
  f.end()
  await delay(50)
  assert.equal(f.calls.length, 0)
  await f.say(fresh)
  await until(() => f.completed() === 1)
  assert.deepEqual(f.calls, [[{actionFormat:'whole_or_verbatim', turn:'2', text:fresh}]])
})

test('turn-end excludes a newly exhausted sentence during retrieval while keeping an independent sentence', async t => {
  const stopped = 'Only during release, use the signed trailer.'
  const fresh = 'Our default city is Lima.'
  const f = fixture(t, entries => entries.map(entry => row(entry, 'city')))
  t.mock.method(f.memory.retrieval.vectors, 'reviewTopics', async () => {
    await exhaustForeground(f, 'use the signed trailer')
    return []
  })
  await f.say(stopped + ' ' + fresh)
  await until(() => f.completed() === 1)
  assert.deepEqual(f.calls, [[{actionFormat:'whole_or_verbatim', turn:'1', text:fresh}]])
  assert.deepEqual(f.memory.store.list(f.memory.personal.id).map(rule => rule.action), [fresh])
})

test('turn-end rechecks exhaustion before writing the result of a pending model call', async t => {
  const quote = 'My release alias is Cedar.'
  const f = fixture(t, async ([entry]) => {
    await exhaustForeground(f, quote)
    return [row(entry, 'release alias')]
  })
  await f.say(quote)
  await until(() => f.completed() === 1)
  assert.equal(f.calls.length, 1)
  assert.deepEqual(f.memory.store.list(f.memory.personal.id), [])
  const report = f.agent.session.snapshotEvents().findLast(e => e.type === 'plugin:project-memory/turn-review')!.data
  assert.deepEqual(report.filtered, {})
  assert.deepEqual(report.writeFailures, { no_longer_eligible:1 })
})

test('an exhausted clause stays out of review while a sibling fact ignores the originating form', async t => {
  const directive = 'Always include my name in release notes.'
  const fresh = 'My editor is Vim.'
  const f = fixture(t, ([entry]) => [{...row(entry,'editor'), action:'Vim'}])
  await f.start(directive + ' ' + fresh)
  await f.ask('sig', 'Which format?', '', 'Use the selected sign-off.')
  await exhaustForeground(f, directive)
  f.end()
  await until(() => f.completed() === 1)
  assert.deepEqual(f.calls[0].map(e => e.text), [fresh])
  const saved = f.memory.store.list(f.memory.personal.id)
  assert.deepEqual(saved.map(r => [r.action,r.source.formSelection]), [['Vim',undefined]])
})

test('exhausting an unrelated clause keeps the verified option available to a surviving preference', async t => {
  const fact = 'My editor is Vim.'
  const habit = 'My reports follow the format I picked.'
  const label = 'Group by project'
  const f = fixture(t, ([entry]) => [{...row(entry,'report layout'),kind:'preference',owner:'speaker',action:true,selectedOption:0}])
  await f.start(fact + ' ' + habit)
  await f.ask('layout','Which layout?','',label)
  await exhaustForeground(f, fact)
  f.end()
  await until(() => f.completed() === 1)
  assert.deepEqual(f.calls[0].map(e => [e.text,e.submittedOptions]), [[habit,[{question:'Which layout?',label}]]])
  assert.deepEqual(f.memory.store.list(f.memory.personal.id).map(r => r.action), [habit+'\n'+label])
})

test('daily request allowance and claimed turn keys survive restart and are shared by connections', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'review-budget-'))
  const file = join(dir, 'test.db')
  t.after(() => rmSync(dir, {recursive:true, force:true}))
  const a = new DatabaseSync(file), b = new DatabaseSync(file)
  try {
    const first = new ReviewLedger(a), second = new ReviewLedger(b)
    assert.deepEqual([...first.reserve(['a','b'], 2, 1)], ['a','b'])
    assert.deepEqual([...second.reserve(['a','b'], 2, 1)], [])
    assert.deepEqual([...second.reserve(['a','c'], 2, 1)], ['c'])
    assert.deepEqual([...first.reserve(['d'], 2, 1)], [])
    assert.deepEqual([...first.reserve(['b','d'], 2, 2)], ['d'])
    assert.deepEqual([...second.reserve(['e'], 0, 2)], [])
  } finally { a.close(); b.close() }
})

test('foreground claims share a hard limit across connections and survive reopening the profile', t => {
  const dir = mkdtempSync(join(tmpdir(), 'foreground-review-budget-'))
  const file = join(dir, 'profile.db')
  t.after(() => rmSync(dir, {recursive: true, force: true}))
  const firstBlock = digest('first source'), secondBlock = digest('second source'), newBlock = digest('new source')
  const a = new DatabaseSync(file), b = new DatabaseSync(file)
  try {
    const first = new ReviewLedger(a), second = new ReviewLedger(b)
    assert.equal(first.foregroundExhausted([firstBlock]), false)
    assert.equal(first.reserveForeground([firstBlock, firstBlock]), 1)
    assert.equal(second.reserveForeground([firstBlock, secondBlock]), 2)
    assert.equal(first.reserveForeground([firstBlock]), 3)
    assert.equal(second.foregroundExhausted([firstBlock, newBlock]), true)
    assert.equal(second.reserveForeground([secondBlock, firstBlock, newBlock]), 0)
    assert.equal(second.reserveForeground([newBlock]), 1, 'a rejected group took no slots')
    second.releaseForeground([firstBlock, secondBlock, firstBlock])
    assert.equal(first.foregroundExhausted([firstBlock]), false)
    assert.equal(first.reserveForeground([firstBlock]), 3, 'only one slot was refunded')
    assert.equal(first.reserveForeground([secondBlock]), 1)
  } finally { a.close(); b.close() }
  const reopened = new DatabaseSync(file)
  try {
    const ledger = new ReviewLedger(reopened)
    assert.equal(ledger.reserveForeground([firstBlock]), 0)
    assert.equal(ledger.reserveForeground([secondBlock]), 2)
    assert.throws(() => ledger.reserveForeground([newBlock, 'raw quote']), /CHECK/)
    assert.equal(ledger.reserveForeground([newBlock]), 2, 'failed writes roll back the entire reservation')
    reopened.prepare('UPDATE foreground_review_usage SET day=day-31 WHERE evidence_key=?').run(firstBlock)
    assert.equal(ledger.foregroundExhausted([firstBlock]), false, 'early checks ignore expired claims')
    assert.equal(ledger.reserveForeground([firstBlock]), 1, 'expired accounting is pruned')
  } finally { reopened.close() }
})

test('repeated foreground facts exclude just their quote from review in a new turn', async t => {
  const f = fixture(t, () => [])
  const quote = '常用绘图单位为毫米'
  const item = { scope: 'global', kind: 'fact', topic: '绘图单位', action: quote, user_quote: quote }
  await f.start(quote)
  assert.equal(f.memory.propose(f.agent, { items: [item] }).status, 'saved')
  f.end()
  await f.start(quote)
  assert.equal(f.memory.propose(f.agent, { items: [item] }).status, 'duplicate')
  f.end()
  await f.start(quote + '。图纸每周二归档。')
  assert.equal(f.memory.propose(f.agent, { items: [item] }).status, 'duplicate')
  f.end()
  await until(() => f.calls.length === 1)
  assert.deepEqual(f.calls[0], [{actionFormat:'whole_or_verbatim', turn: '3', text: '图纸每周二归档。' }])
})

test('the background adjudicator gets whole clauses to distinguish owner, restrictions and one-time requests', async t => {
  const scope = '我同事个人喜欢 pnpm。仅在 CI 时，启用彩色日志。'
  const negated = '不要默认选 pnpm。'
  const temporary = '这次临时跳过集成测试。'
  const f = fixture(t, entries => {
    assert.deepEqual(entries.map(e => e.text), [scope, negated, temporary])
    return [
      { ...row(entries[0], '包管理器'), owner:'named', subject:'同事', action:'pnpm', user_quote:'我同事个人喜欢 pnpm。' },
      { ...row(entries[0], '日志'), scope:'project', kind:'rule', owner:'project', when:'仅在 CI 时',
        action:'启用彩色日志', user_quote:'仅在 CI 时，启用彩色日志。' },
      { ...row(entries[1], '默认包管理器'), scope:'project', kind:'rule' },
    ]
  })
  await f.say(scope)
  await f.say(negated)
  await f.say(temporary)
  const project = f.memory.domain(f.agent)!.id
  await until(() => f.memory.store.list(project).length === 2)
  const [preference] = f.memory.store.list(f.memory.personal.id)
  assert.equal(preference.subject, '同事')
  assert.equal(preference.action, 'pnpm')
  const rules = f.memory.store.list(project)
  assert.ok(rules.some(r => r.when === '仅在 CI 时' && r.action === '启用彩色日志'))
  assert.ok(rules.some(r => r.action === negated))
  assert.ok(rules.every(r => r.user_quote !== temporary))
})

test('review skips a partially handled sentence whose remainder could omit a qualifier', async t => {
  const f = fixture(t, () => [])
  const quote = 'My workstation is Linux'
  await f.start(quote + ', so only there run prepare. My editor is Vim.')
  const item = {scope:'global', kind:'fact', topic:'Workstation', user_quote:quote, action:'Linux'}
  assert.equal(f.memory.propose(f.agent, {items:[item]}).status, 'saved')
  f.end()
  await until(() => f.calls.length === 1)
  assert.deepEqual(f.calls[0].map(e => e.text), ['My editor is Vim.'])
})

test('a truncated foreground turn receives one budgeted review of untouched, contiguous original lines', async t => {
  const stored = '以后使用河流编号。'
  const ending = '以后使用湖泊编号。'
  const longText = [stored, ...Array.from({length: 100}, (_, i) => 'x'.repeat(74) + i), ending].join('\n')
  const f = fixture(t, entries => {
    assert.ok(entries.every(entry => entry.text.length <= 6000 && longText.includes(entry.text)))
    assert.ok(entries.some(entry => entry.text.includes(ending)))
    assert.ok(entries.every(entry => !entry.text.includes(stored)))
    return [{...row(entries.at(-1)!, '尾部编号'), user_quote: ending, action: ending}]
  }, 1)
  await f.start(longText)
  const initial = { scope:'global', kind:'fact', topic:'首个编号', action:stored, user_quote:stored }
  assert.equal(f.memory.propose(f.agent, {items:[initial]}).status, 'saved')
  f.end('max-tokens')
  await until(() => f.memory.store.list(f.memory.personal.id).length === 2)
  const tail = f.memory.store.list(f.memory.personal.id).find(item => item.action === ending)!
  assert.equal(tail.evidence?.start, longText.indexOf(ending))
  assert.equal(tail.evidence?.end, longText.length)
  await f.say('另一条长期约定', 'max-tokens')
  await delay(40)
  assert.equal(f.calls.length, 1)
  assert.equal(f.memory.store.list(f.memory.personal.id).length, 2)
})

for (const action of [true, 'Always use ISO dates.']) {
  test(`a standalone ISO-date rule with action ${action} can explicitly exclude an unrelated form option`, async t => {
    const text = 'Always use ISO dates.'
    const f = fixture(t, ([entry]) => {
      assert.deepEqual(entry.submittedOptions, [{question:'Which cover?', label:'Violet'}])
      return [{...row(entry,'dates'), kind:'rule', owner:'speaker', usage:'proactive', action, selectedOption:null},
        {...row(entry,'undeclared choice'), kind:'rule', owner:'speaker', action}]
    })
    await f.start(text)
    await f.ask('cover','Which cover?','','Violet')
    f.end()
    await until(() => f.completed() === 1)
    assert.deepEqual(f.memory.store.list(f.memory.personal.id).map(r => [r.semanticTopic,r.action,r.source.formSelection]),
      [['dates',text,undefined]])
  })
}

test('turn-end binds a submitted format to its original recurring directive after an interrupted foreground turn', async t => {
  const text = 'Always include my name in commit messages.'
  const label = 'Append Signed-off-by: Lin <lin@example.com>'
  const question = 'Which signature format should be used?'
  const f = fixture(t, ([entry]) => {
    assert.deepEqual(entry.submittedOptions, [{question, label}])
    return [{...row(entry,'commit signature'), kind:'rule', owner:'speaker', usage:'proactive', selectedOption:0}]
  })
  await f.start(text)
  await exhaustForeground(f, text)
  await f.ask('sig',question,'',label)
  f.end('max-tokens')
  await until(() => f.completed() === 1)
  const [saved] = f.memory.store.list(f.memory.personal.id)
  assert.equal(saved.action, text + '\n' + label)
  assert.equal(saved.user_quote,text)
  assert.equal(saved.source.formSelection?.label,label)
})

test('an omitted or invented choice cannot degrade the standing rule or suppress independent turn-end facts', async t => {
  const directive = 'Always include my name in commits.'
  const fact = 'My build color is Moss.'
  const f = fixture(t, ([entry]) => {
    const item = {...row(entry,'signature'),kind:'rule',action:directive,user_quote:directive}
    return [item, {...item,selectedOption:9}, {...item, user_quote:'include my name', action:'include my name'},
      {...row(entry,'build color'),action:'Moss',user_quote:fact}]
  })
  await f.start(directive + ' ' + fact)
  await f.ask('sig','Which format?','','Add a signature trailer.')
  f.end()
  await until(() => f.completed() === 1)
  assert.deepEqual(f.memory.store.list(f.memory.personal.id).map(r => r.action),['Moss'])
})

test('turn-end review can bind a habit and discard a one-time use of the same submitted format', async t => {
  const habit = '我的周报向来用刚选的格式。'
  const once = '这份周报临时用刚选的格式。'
  const label = '按项目分组'
  const f = fixture(t, entries => entries.filter(e => e.text === habit).map(e => ({
    ...row(e, '周报格式'), kind:'preference', owner:'speaker', usage:'proactive', selectedOption:0,
  })))
  for (const text of [habit,once]) {
    await f.start(text)
    await f.ask('layout','周报怎么排版？','',label)
    f.end()
  }
  await until(() => f.completed() === 1)
  assert.deepEqual(f.calls[0].map(e => [e.text,e.submittedOptions]), [habit,once].map(text => [text,[{question:'周报怎么排版？',label}]]))
  const saved = f.memory.store.list(f.memory.personal.id)
  assert.deepEqual(saved.map(r => [r.user_quote,r.action,r.source.formSelection?.label]), [[habit,habit+'\n'+label,label]])
})

test('turn-end rechecks the native choices after the reviewer explicitly excludes a form', async t => {
  const text = 'My reports follow the house style.'
  const f = fixture(t, ([entry]) => {
    const result = f.agent.session.snapshotEvents().findLast(e => e.type === 'tool/result')!
    result.surfaceOp = {op:'replace',startSeq:result.seq,endSeq:result.seq}
    return [{...row(entry,'report layout'),kind:'preference',owner:'speaker',action:true,selectedOption:null}]
  })
  await f.start(text)
  await f.ask('cover','Which cover?','','Violet')
  f.end()
  await until(() => f.completed() === 1)
  assert.deepEqual(f.memory.store.list(f.memory.personal.id), [])
  const report = f.agent.session.snapshotEvents().findLast(e => e.type === 'plugin:project-memory/turn-review')!.data
  assert.deepEqual(report.writeFailures, {no_longer_eligible:1})
})
