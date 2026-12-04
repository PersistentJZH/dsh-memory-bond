import { skipsAutomaticMemory } from './automatic.ts'
import { bashScope } from './command-scope.ts'
import type { AccessDomain } from './domain.ts'
import type { Agent, HostEvent } from './host.ts'
import type { Source } from './store.ts'

interface Observation {
  generation: number
  storeId: string
  domain: AccessDomain
  command: string
  cwd: string
  workdir: string
  exitCode: number
  callSeq: number
  turnStart: number
}

function currentTurn(agent: Agent) {
  const events = agent.session.snapshotEvents()
  const start = events.findLast(e => e.type === 'turn/start' || e.type === 'turn/end')
  if (start?.type !== 'turn/start' || start.seq < agent.session.inheritedEventCount ||
      !Number.isSafeInteger(start.data.turn)) return
  return { start, events: events.slice(start.seq + 1) }
}

export function originalBashCall(agent: Agent, callId: string) {
  const turn = currentTurn(agent)
  if (!turn) return
  const calls = turn.events.filter(e => e.type === 'tool/call' && e.data.callId === callId)
  const call = calls[0]
  if (calls.length === 1 && call.data.name === 'bash' && call.data.turn === turn.start.data.turn &&
      Number.isSafeInteger(call.data.step)) return { callSeq: call.seq, turnStart: turn.start.seq }
}

// The session log can locate a call, but only the native execution hooks can attest its exit status.
export class ToolExperienceEvidence {
  private readonly byAgent = new WeakMap<Agent, Map<string, Observation>>()

  hasObservations(agent: Agent) { return !!this.byAgent.get(agent)?.size }
  endTurn(agent: Agent) { this.byAgent.delete(agent) }

  observe(agent: Agent, callId: string, item: Observation) {
    if (agent.session.header.origin === 'subagent' || !callId || callId.length > 128 || item.workdir.length > 512 ||
        item.command.length > 512 || skipsAutomaticMemory([callId, item.command, item.workdir].join('\n'))) return
    const turn = currentTurn(agent)
    const call = turn?.events.find(e => e.seq === item.callSeq)
    if (!call || turn?.start.seq !== item.turnStart) return
    try {
      const args = JSON.parse(call.data.arguments ?? '')
      const scope = bashScope(item.domain, args.command, args.workdir)
      if (scope?.command !== item.command || scope.cwd !== item.cwd) return
    } catch { return }
    let table = this.byAgent.get(agent)
    if (!table) this.byAgent.set(agent, table = new Map())
    table.set(callId, item)
    if (table.size > 64) table.delete(table.keys().next().value!)
  }

  source(agent: Agent, domain: AccessDomain, generation: number, storeId: string, callId?: string): Source | undefined {
    const table = this.byAgent.get(agent)
    if (!table?.size) return
    const turn = currentTurn(agent)
    if (!turn) return
    for (const [id, item] of table) {
      if (item.turnStart !== turn.start.seq || item.generation !== generation || storeId !== item.storeId || domain.id !== item.domain.id ||
          domain.root !== item.domain.root || domain.cwd !== item.domain.cwd) {
        table.delete(id)
        continue
      }
      if (callId !== undefined && id !== callId) continue
      const call = turn.events.find(e => e.seq === item.callSeq)
      if (!call || turn.events.some(e => e.seq > call.seq &&
          (e.type === 'working-directory/change' || (e.type === 'tool/call' && e.data.callId === id)))) continue
      const results = turn.events.filter(e => e.type === 'tool/result' && e.data.message?.toolCallId === id)
      if (results.length !== 1 || !originalResult(results[0], call, id)) continue
      const result = results[0]
      return {
        origin: 'tool', storeId, sessionId: agent.session.id, turnId: String(turn.start.data.turn), seq: result.seq,
        toolResult: { callId: id, callSeq: call.seq, resultSeq: result.seq, command: item.command,
          workdir: item.workdir, exitCode: item.exitCode },
      }
    }
  }
}

function originalResult(result: HostEvent, call: HostEvent, callId: string) {
  const message = result.data.message
  return result.seq > call.seq && result.surfaceOp === 'append' && result.sourceEventSeqs?.length === 1 &&
    result.sourceEventSeqs[0] === call.seq && result.data.turn === call.data.turn && result.data.step === call.data.step &&
    result.data.error === undefined && message?.role === 'tool' && !message.isError &&
    message.source?.kind === 'tool' && message.source.callId === callId
}
