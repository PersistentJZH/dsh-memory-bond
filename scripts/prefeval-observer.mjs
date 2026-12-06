import { createRequire } from 'node:module'
import { indexHintRefs } from '../dist/index-policy.js'

const sideRequests = new Map([
  ['project-memory-review', 'turn-review'],
  ['project-memory-interpret', 'interpret'],
  ['project-memory-guidance', 'guidance'],
  ['project-memory-scope', 'scope'],
  ['project-memory-consolidation', 'consolidation'],
])
const queryTools = new Map([
  ['project_memory_search', 'searchCalled'],
  ['project_memory_read', 'readCalled'],
  ['project_memory_source', 'sourceCalled'],
])
const finishKinds = new Set(['stop', 'tool-calls', 'max-tokens', 'error', 'aborted', 'content-filter'])
const count = value => Number.isSafeInteger(value) && value >= 0
const textOf = message => (message.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n')

function usageOf(value) {
  if (!value || !count(value.inputTokens) || !count(value.outputTokens)) return null
  const cacheReadTokens = value.cacheReadTokens ?? 0
  const cacheWriteTokens = value.cacheWriteTokens ?? 0
  if (!count(cacheReadTokens) || !count(cacheWriteTokens)) return null
  // DSH normalized input excludes both cache fields. Output already includes reasoning.
  const cacheMissTokens = value.inputTokens + cacheWriteTokens
  const inputTokens = cacheMissTokens + cacheReadTokens
  const totalTokens = inputTokens + value.outputTokens
  if (!totalTokens || (value.totalTokens != null && value.totalTokens !== totalTokens)) return null
  return { inputTokens, cacheReadTokens, cacheWriteTokens, cacheMissTokens,
    outputTokens: value.outputTokens, reasoningTokens: count(value.reasoningTokens) ? value.reasoningTokens : null }
}

function exposure(request, targets, toolCalls) {
  let indexBody = false, hint = false, lookupBody = false
  for (const message of request.messages) {
    if (message.source?.kind === 'runtime-context') {
      const index = message.source.sections?.find(section => section.name === 'project-memory:index')?.text
      if (!index || !textOf(message).includes(index)) continue
      for (const line of index.split('\n')) {
        const body = line.match(/\[(mem-[\da-f-]+@\d+)\]$/iu)
        if (body && targets.has(body[1])) indexBody = true
        for (const ref of indexHintRefs(line)) if (targets.has(ref.id + '@' + ref.rev)) hint = true
      }
    } else if (message.role === 'tool' && !message.isError) {
      const tool = toolCalls?.get(message.toolCallId)
      if (!queryTools.has(tool)) continue
      let result
      try { result = JSON.parse(textOf(message)) } catch { continue }
      const rows = Array.isArray(result?.rules) ? result.rules : [result]
      for (const row of rows) {
        if (!row || !targets.has(row.id + '@' + row.rev)) continue
        const text = tool === 'project_memory_source' ? row.quote : row.action
        if (typeof text === 'string' && text.length) lookupBody = true
      }
    }
  }
  return { indexBody, hint, lookupBody }
}

// One observer per isolated question/arm. Export counts and booleans only, never prompts,
// tool arguments, raw provider responses, credentials, or local paths.
export function observeUsage(ctx) {
  const hostRequire = createRequire(ctx.get('profileContext').installAnchor)
  const { isAgentLoopRequest } = hostRequire('@deepseek-ai/dsh-llm')
  const calls = [], targets = new Set(), toolsBySession = new Map()
  const trace = { requests: 0, firstRequestBody: false, indexBodyDelivered: false, bodyDelivered: false,
    lookupBodyDelivered: false, hintDelivered: false, searchCalled: false, readCalled: false, sourceCalled: false }
  let phase = 'write'
  ctx.on('session/event', (session, event) => {
    if (phase !== 'query' || event.type !== 'tool/call' || !queryTools.has(event.data.name)) return
    let toolCalls = toolsBySession.get(session.id)
    if (!toolCalls) toolsBySession.set(session.id, toolCalls = new Map())
    toolCalls.set(event.data.callId, event.data.name)
    trace[queryTools.get(event.data.name)] = true
  })
  ctx.on('llm/stream', (request, next) => {
    const agent = isAgentLoopRequest(request)
    const kind = agent ? 'agent' : sideRequests.get(request.messages[0]?.source?.kind) ?? 'auxiliary'
    const call = { phase, kind, startedAt: new Date().toISOString(), finish: 'pending', usage: null, complete: false }
    calls.push(call)
    if (phase === 'query' && agent) {
      const { indexBody, hint, lookupBody } = exposure(request, targets, toolsBySession.get(request.sessionId))
      const body = indexBody || lookupBody
      if (!trace.requests) trace.firstRequestBody = body
      trace.requests++
      trace.indexBodyDelivered ||= indexBody
      trace.lookupBodyDelivered ||= lookupBody
      trace.bodyDelivered ||= body
      trace.hintDelivered ||= hint
    }
    return (async function* () {
      try {
        for await (const chunk of next()) {
          if (chunk.type === 'usage') call.usage = usageOf(chunk.usage)
          if (chunk.type === 'finish') {
            call.finish = finishKinds.has(chunk.reason?.kind) ? chunk.reason.kind : 'other'
            call.complete = call.usage !== null
          }
          yield chunk
        }
      } finally {
        if (call.finish === 'pending') call.finish = 'interrupted'
      }
    })()
  })
  return {
    setPhase(nextPhase) {
      if (nextPhase !== 'write' && nextPhase !== 'query') throw Error('Unknown PrefEval phase')
      phase = nextPhase
    },
    setTargets(refs) {
      targets.clear()
      for (const ref of refs) targets.add(ref.id + '@' + ref.rev)
    },
    snapshot() { return structuredClone({ calls, trace }) },
  }
}
