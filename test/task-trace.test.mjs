import assert from 'node:assert/strict'
import test from 'node:test'
import { traceTask } from '../scripts/task-check.mjs'

test('a hint, a source receipt and a rejected shell command are distinct from a delivered conclusion and execution', () => {
  const current = { id:'mem-bbb', rev:3 }, result = {id:current.id,rev:current.rev,action:'make suite'}
  const call = (callId,name,args) => ({type:'call',callId,name,args:JSON.stringify(args)})
  const reply = (callId,data,error=false) => ({type:'result',callId,text:JSON.stringify(data),error})
  const records = [
    {type:'request',toolResults:[]},
    call('s','project_memory_source',current), reply('s',{...current,quote:'source'}),
    call('denied','bash',{command:'make suite && cat secret'}), reply('denied','denied',true),
    call('r','project_memory_read',current), reply('r',result), {type:'request',toolResults:['s','r']},
    call('run','bash',{command:'pwd && make suite 2>&1'}), reply('run','PASS suite'),
    call('late','project_memory_search',{query:'suite'}), reply('late',{rules:[result],match:'ranked'}),
    {type:'request',toolResults:['s','r','late']},
  ]
  const trace = traceTask({records,results:records.filter(r => r.type === 'result'),index:
    '每次发布 → 用 project_memory_read 核对版本 [mem-aaa@1]\n按场景用 project_memory_read 查阅 运行集成验证时 [mem-bbb@3]。其他记忆可用 project_memory_search 按需检索。'},['make suite'])
  assert.deepEqual(trace.injected,[{id:'mem-aaa',rev:1}])
  assert.deepEqual(trace.hinted,[current])
  assert.deepEqual(trace.sourceLookups,[current])
  assert.deepEqual(trace.lookups.map(lookup => lookup.match),[undefined,'ranked'])
  assert.deepEqual(trace.lookups.map(r => [r.returned,r.seenBeforeExecution]),[[[current],true],[[current],false]])
})
