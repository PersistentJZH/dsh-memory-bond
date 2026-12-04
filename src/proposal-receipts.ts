import { messageText, type HostEvent } from './host.ts'

interface WriteFailure { attempt: number; item?: number; reason: string }

export function isNativeProposalResult(event: HostEvent, callSeq: number, callId: string, step: number | undefined) {
  const message = event.data.message
  return event.type === 'tool/result' && event.seq > callSeq && event.surfaceOp === 'append' &&
    event.sourceEventSeqs?.length === 1 && event.sourceEventSeqs[0] === callSeq &&
    event.data.step === step && message?.role === 'tool' && message.toolCallId === callId &&
    message.source?.kind === 'tool' && message.source.callId === callId
}

// Only project native tool results through known counters and translated reason codes.
// The call arguments, memory contents and provider error text stay in the session log.
export function proposalReceipts(events: HostEvent[], turn: number, domain: string, store: string,
  inDomain: (cwd: string) => boolean, knownReason: (code: string) => boolean) {
  const bindings = new Map(events.filter(({ type, data }) => type === 'plugin:project-memory/source' &&
    data.storeId === store && data.turnId === String(turn)).map(e => [e.data.sourceSeq, e.data.domainId]))
  const calls = new Map<number, { callId: string; attempt: number; step?: number }>()
  const failures: WriteFailure[] = []
  let authorized = false, interpretation = 0, repositoryGuidance = 0, measured = 0, attempts = 0
  function failure(attempt: number, code: unknown, item?: number) {
    failures.push({ attempt, item, reason: typeof code === 'string' && knownReason(code) ? code : 'unspecified' })
  }
  for (const event of events) {
    const { type, data } = event
    if (type === 'working-directory/change') authorized = bindings.size > 0 && !!data.cwd && inDomain(data.cwd)
    if (bindings.has(event.seq)) authorized = bindings.get(event.seq) === domain
    if (data.turn !== turn) continue
    if (type === 'tool/call' && authorized && data.name === 'project_memory_propose' && data.callId) {
      calls.set(event.seq, { callId: data.callId, attempt: ++attempts, step: data.step })
      continue
    }
    if (type !== 'tool/result' || !event.sourceEventSeqs?.length) continue
    const [callSeq] = event.sourceEventSeqs
    const call = calls.get(callSeq)
    const message = data.message
    if (!call || !message || !isNativeProposalResult(event, callSeq, call.callId, call.step)) continue
    calls.delete(callSeq)
    if (data.error !== undefined || message.isError) { failure(call.attempt, 'tool_failed'); continue }
    let reply
    try { reply = JSON.parse(messageText(message)) } catch { continue }
    if (!reply || typeof reply !== 'object') continue
    const counts = reply.reviewRequests
    if (Number.isSafeInteger(counts?.interpretation) && counts.interpretation >= 0 &&
        Number.isSafeInteger(counts.repositoryGuidance) && counts.repositoryGuidance >= 0) {
      interpretation += counts.interpretation
      repositoryGuidance += counts.repositoryGuidance
      measured++
    }
    if (Array.isArray(reply.results) && reply.results.length) {
      for (const [index, row] of reply.results.entries())
        if (row?.status === 'skipped') failure(call.attempt, row.reason, index + 1)
    } else if (typeof reply.status === 'string' && !['saved', 'duplicate'].includes(reply.status)) {
      failure(call.attempt, reply.reason ?? reply.status)
    }
  }
  return attempts ? { attempts, measured, interpretation, repositoryGuidance, failures } : undefined
}
