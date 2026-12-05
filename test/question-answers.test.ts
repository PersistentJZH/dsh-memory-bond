import assert from 'node:assert/strict'
import test from 'node:test'
import type { AccessDomain } from '../src/domain.ts'
import type { HostEvent, Session } from '../src/host.ts'
import { questionAnswers } from '../src/question-answers.ts'
import { sources } from '../src/sources.ts'

const domain = { id: 'repo' } as AccessDomain
function fixture() {
  const callId = 'question-call'
  const events: HostEvent[] = []
  const session: Session = { id: 'one', header: { createdAt: 1 }, inheritedEventCount: 0, snapshotEvents: () => events }
  const append = (type: string, data: HostEvent['data']) => {
    const event: HostEvent = { seq: events.length, type, data }
    events.push(event)
    return event
  }
  const bind = (seq: number, domainId = domain.id, storeId = 'store') =>
    append('plugin:project-memory/source', { memoryGeneration: 0, sourceSeq: seq, turnId: '1', domainId, storeId })
  append('turn/start', { turn: 1 })
  const user = append('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '我今年多大？' }] })
  const beforeCall = append('step/start', { step: 1, turn: 1 })
  const call = append('tool/call', { turn: 1, step: 1, name: 'ask_user_question', callId })
  const between = append('plugin:unrelated', {})
  const result = append('tool/result', {
    turn: 1, step: 1, message: { role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId, content: [] },
  })
  result.surfaceOp = 'append'
  result.sourceEventSeqs = [call.seq]
  const form = (questions: unknown[], answers: unknown[]) => {
    call.data.arguments = JSON.stringify({ questions })
    result.data.message!.content = [{ type: 'text', text: JSON.stringify({ answers }) }]
  }
  form([{ id: 'detail', question: '你的出生日期？' }], [{ id: 'detail', selected: [], custom: '2001 年 2 月 3 日' }])
  return { events, session, form, append, bind, user, beforeCall, between, call, result }
}

test('form sources expose only submitted custom answers with their own coordinates', () => {
  const { session, form, bind, user, result } = fixture()
  const custom = '😀两行\n含"引号"'
  form([
    { id: 'choice', question: '选择一个', options: [{ label: '推荐项' }] },
    { id: 'note', question: '补充说明？' }, { id: 'date', question: '出生日期？' },
  ], [
    { id: 'choice', selected: ['推荐项'] },
    { id: 'note', selected: [], custom }, { id: 'date', selected: [], custom: '2001-02-03' },
  ])
  bind(result.seq)
  bind(user.seq, 'elsewhere')
  bind(user.seq, domain.id, 'different-store')
  assert.deepEqual(sources(session, domain, 'store', '1'), [])
  bind(user.seq)
  const answers = sources(session, domain, 'store', '1').filter(block => block.seq === result.seq)
  assert.deepEqual(answers.map(({ text, question, block, offset }) => ({ text, question, block, offset })), [
    { text: custom, question: '补充说明？', block: 1, offset: 0 },
    { text: '2001-02-03', question: '出生日期？', block: 2, offset: custom.length + 1 },
  ])
  assert.deepEqual(sources(session, domain, 'store', '2'), [])
})

test('form sources reject replay, redirection, repair, replacement and fork history', () => {
  const cases: Record<string, (f: ReturnType<typeof fixture>) => void> = {
    'foreign tool': f => { f.call.data.name = 'read_file' },
    'other step': f => { f.result.data.step = 2 },
    'other turn': f => { f.result.data.turn = 2 },
    'forged reference': f => { f.result.sourceEventSeqs = [f.user.seq] },
    'misattributed message': f => { f.result.data.message!.source!.callId = 'other' },
    'unknown outcome': f => { f.result.data.error = { code: 'UNKNOWN' } },
    'failed tool': f => { f.result.data.message!.isError = true },
    'replacement': f => { f.result.surfaceOp = { op: 'replace', startSeq: 1, endSeq: 1 } },
    'duplicate call': f => { f.append('tool/call', f.call.data) },
    'duplicate result': f => { f.append('tool/result', f.result.data).surfaceOp = 'append' },
    'cwd changed after prompt': f => { f.beforeCall.type = 'working-directory/change' },
    'cwd changed after call': f => { f.between.type = 'working-directory/change' },
    'turn closed': f => { f.between.type = 'turn/end' },
    'step closed': f => { f.between.type = 'step/end' },
    'inherited prompt': f => { f.session.inheritedEventCount = f.user.seq + 1 },
    'inherited call': f => { f.session.inheritedEventCount = f.call.seq + 1 },
    'subagent': f => { f.session.header.origin = 'subagent' },
    'synthetic opener': f => { f.user.data.source!.kind = 'runtime-context' },
  }
  for (const [name, change] of Object.entries(cases)) {
    const f = fixture()
    change(f)
    assert.deepEqual(questionAnswers(f.session, f.result), [], name)
  }
})

test('question IDs, the answer batch and requests for credentials are checked before disclosure', () => {
  const { session, form, result, bind, user } = fixture()
  const first = { id: 'first', question: '你的出生日期？' }
  const second = { id: 'second', question: 'Enter your OTP' }
  const answer = { id: first.id, selected: [], custom: '2001-02-03' }
  form([first], [{ ...answer, id: 'different' }])
  assert.deepEqual(questionAnswers(session, result), [])
  form([first, first], [answer, answer])
  assert.deepEqual(questionAnswers(session, result), [])
  form([first, second], [answer, answer])
  assert.deepEqual(questionAnswers(session, result), [])
  form([first, second], [answer, { id: second.id, selected: [], custom: '923617' }])
  assert.deepEqual(questionAnswers(session, result).map(a => a.text), [answer.custom])
  bind(user.seq)
  bind(result.seq)
  form([first, second], [answer, { id: second.id, selected: [], custom: '不要保存 923617' }])
  assert.deepEqual(sources(session, domain, 'store', '1').filter(b => b.seq === result.seq),
    [{ domainId: domain.id, sessionId: session.id, storeId: 'store', seq: result.seq, memoryGeneration: 0, refused: true, text: '' }])
  result.data.message!.content![0].text = JSON.stringify({ pending: true })
  assert.deepEqual(questionAnswers(session, result), [])
})

test('a submitted native refusal vetoes the request without exposing an option as a quote', () => {
  const f = fixture()
  f.user.data.content = [{type:'text',text:'Always include my signature.'}]
  const label = 'Do not remember this'
  f.form([{id:'choice',question:'Save this signature?',options:[{label}]}], [{id:'choice',selected:[label]}])
  f.bind(f.user.seq)
  f.bind(f.result.seq)
  const blocks = sources(f.session, domain, 'store', '1')
  assert.ok(blocks.some(b => b.refused && !b.text))
  assert.ok(blocks.every(b => !b.formSelections))
})

test('a verified option belongs only to the originating user message and never becomes a typed answer', () => {
  const f = fixture()
  const label = '按项目分组'
  const quote = '我的周报向来用刚选的格式。'
  f.user.data.content = [{type:'text',text:quote}]
  f.form([{id:'layout',question:'怎么排版？',options:[{label},{label:'按日期分组'}]}], [{id:'layout',selected:[label]}])
  const later = f.append('user/message', {source:{kind:'user'},content:[{type:'text',text:'我的月报也有固定格式。'}]})
  for (const event of [f.user,f.result,later]) f.bind(event.seq)
  const blocks = sources(f.session, domain, 'store', '1')
  assert.deepEqual(blocks.map(b => [b.seq,b.text,b.formSelections?.map(o => o.label)]), [
    [f.user.seq,quote,[label]], [later.seq,'我的月报也有固定格式。',undefined],
  ])
})
