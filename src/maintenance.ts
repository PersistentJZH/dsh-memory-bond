import { createHash } from 'node:crypto'
import { importable, verifyImported } from './maintenance-import.ts'
import { parseCandidates, skipsCandidate, semanticDraft } from './semantic.ts'
import { refusesAutomaticMemory, skipsAutomaticMemory } from './automatic.ts'
import type { AccessDomain } from './domain.ts'
import type { Agent, Host, HostEvent, Session } from './host.ts'
import { messageText } from './host.ts'
import type { HistoryInput } from './maintenance-store.ts'
import { prepareItems, type UserSource } from './policy.ts'
import { type ProjectMemory, ruleFields } from './service.ts'
import { loadedGuidance, sourceStore } from './sources.ts'
import { isNativeProposalResult } from './proposal-receipts.ts'
import { verifiedQuestionForm } from './question-answers.ts'
import { StoreError, type DraftItem, type Source } from './store.ts'
import { notifyUI } from './ui.ts'

export interface StoredHandle {
  id: string
  header: Session['header'] & { id: string }
  inheritedEventCount: number
  read(offset: number, length: number): Promise<{ events: HostEvent[] }>
  close(): Promise<void>
}
const marker = 'plugin:project-memory/source'
function binding(event: HostEvent, id: string, domain: AccessDomain, stream: string, cut: number) {
  const seq = event.data.sourceSeq,
    turn = event.data.turnId
  if (
    event.type !== marker ||
    typeof event.data.memoryGeneration !== 'number' ||
    event.data.domainId !== domain.id ||
    event.data.storeId !== stream ||
    typeof seq !== 'number' ||
    !Number.isSafeInteger(seq) ||
    seq < cut ||
    seq >= event.seq ||
    !turn
  )
    return
  return { storeId: stream, sessionId: id, seq, turnId: turn, origin: 'user' } satisfies Source
}
function proof(source: Source, event: HostEvent, tag: HostEvent) {
  return (
    tag.seq +
    ':' +
    createHash('sha256')
      .update(JSON.stringify([source, event, tag]))
      .digest('hex')
  )
}
async function open(memory: ProjectMemory, id: string) {
  const persistence = memory.ctx.get('sessionPersistence')
  if (!persistence?.open) throw new StoreError('history_unavailable')
  let h: StoredHandle
  try {
    h = await persistence.open(id, 'read')
  } catch {
    throw new StoreError('not_found')
  }
  if (
    h.id !== id ||
    h.header.id !== id ||
    h.header.origin === 'subagent' ||
    !Number.isSafeInteger(h.inheritedEventCount) ||
    h.inheritedEventCount < 0
  ) {
    await h.close()
    throw new StoreError('not_found')
  }
  return h
}
function assertDomain(memory: ProjectMemory, agent: Agent, domain: AccessDomain, generation: number) {
  if (memory.store.enabledGeneration() !== generation) throw new StoreError('memory_disabled')
  if (memory.rootDomain(agent, true).id !== domain.id) throw new StoreError('unavailable')
}
function userMessage(e: HostEvent | undefined, seq: number): e is HostEvent & { type: 'user/message' } {
  return !!e && e.seq === seq && e.type === 'user/message' && e.data.source?.kind === 'user'
}
async function enqueue(
  memory: ProjectMemory,
  agent: Agent,
  d: AccessDomain,
  id: string,
  background: boolean,
  generation: number,
) {
  const m = memory.store.maintenance,
    h = await open(memory, id)
  try {
    const stream = sourceStore(memory.ctx, memory.profile, h.header.createdAt),
      cut = h.inheritedEventCount
    let next = Math.max(cut, m.cursor(d.id, stream, id) + 1),
      added = 0,
      authorized = false
    const available = next > cut
    for (let page = 0; !background || page < 2 || !(available || authorized); page++) {
      const { events } = await h.read(next, 256)
      if (!events.length) break
      const jobs: HistoryInput[] = []
      for (const tag of events) {
        const s = binding(tag, id, d, stream, cut)
        if (!s) continue
        const current = events[s.seq - next] ?? (await h.read(s.seq, 1)).events[0]
        if (!userMessage(current, s.seq)) continue
        const source = { ...s, time: current.time }
        jobs.push({ source, proof: proof(source, current, tag) })
        authorized = true
      }
      assertDomain(memory, agent, d, generation)
      // Advance a domain's persisted cursor only after positive project authority. An
      // arbitrary foreign session ID leaves no observable job, count, or cursor.
      if (available || authorized) added += m.enqueue(d.id, stream, id, jobs, events.at(-1)!.seq, agent.id)
      next = events.at(-1)!.seq + 1
      if (events.length < 256) break
    }
    if (!available && !authorized) throw new StoreError('not_found')
    return { stream, added }
  } finally {
    await h.close()
  }
}
// Read the originating turn, including user steering and form answers before or after the proposal.
async function historyTurn(handle: StoredHandle, source: Source) {
  let start = source.seq
  while (start > handle.inheritedEventCount) {
    const offset = Math.max(handle.inheritedEventCount, start - 64)
    const page = (await handle.read(offset, start - offset)).events
    const boundary = page.findLast(event => event.type === 'turn/start' || event.type === 'turn/end')
    if (boundary) {
      if (boundary.type !== 'turn/start' || String(boundary.data.turn) !== source.turnId) return []
      start = boundary.seq
      break
    }
    start = offset
  }
  const turn: HostEvent[] = []
  for (let next = start; ; next += 64) {
    const page = (await handle.read(next, 64)).events
    for (const entry of page) {
      if (entry.type === 'turn/end' || (entry.type === 'turn/start' && entry.seq > start)) return turn
      turn.push(entry)
    }
    // The source can still be steered. Release this lease for the next completed checkpoint.
    if (page.length < 64) return undefined
  }
}

// Reconstruct candidates from the model's actual tool call within this user turn.
async function extract(memory: ProjectMemory, agent: Agent, d: AccessDomain, source: Source, event: HostEvent, h: StoredHandle) {
  if (skipsAutomaticMemory(messageText(event.data))) return []
  const turn = await historyTurn(h, source)
  if (!turn) return undefined
  const cut = Math.max(h.inheritedEventCount, turn[0]?.seq ?? 0)
  if (turn.some(entry => {
    if (userMessage(entry, entry.seq)) return refusesAutomaticMemory(messageText(entry.data))
    const form = entry.type === 'tool/result' ? verifiedQuestionForm(turn, cut, entry) : undefined
    return form?.refusedBy !== undefined || form?.custom.some(answer => refusesAutomaticMemory(answer.text))
  })) return []
  const blocks: UserSource[] = []
  let offset = 0
  for (const [block, part] of (event.data.content ?? []).entries()) {
    if (part.type !== 'text') continue
    const text = part.text ?? ''
    blocks.push({ domainId: d.id, storeId: source.storeId, sessionId: source.sessionId,
      seq: source.seq, text, offset, block })
    offset += text.length + 1
  }
  // A completed write already has an authoritative decision for every proposed
  // item. Its draft labels and wording can differ from the normalized revision.
  // Reconstruct only calls which never received a write decision.
  const calls = new Map(turn.filter(e => e.type === 'tool/call' && e.data.name === 'project_memory_propose')
    .map(e => [e.seq, e]))
  const settled = new Set<string>()
  for (const entry of turn) {
    const message = entry.data.message
    const call = calls.get(entry.sourceEventSeqs?.[0] ?? -1)
    if (!call?.data.callId || !message?.toolCallId || message.isError || entry.data.error !== undefined ||
        call.data.turn !== entry.data.turn || !isNativeProposalResult(entry, call.seq, call.data.callId, call.data.step)) continue
    try {
      const reply = JSON.parse(messageText(message))
      if (['saved', 'partial', 'duplicate', 'skipped'].includes(reply?.status)) settled.add(message.toolCallId)
    } catch { /* An interrupted or unrecognized result is not a completed write. */ }
  }
  const result: DraftItem[] = []
  const guidance = loadedGuidance(agent.session, d, memory.ctx)
  for (const entry of turn) {
    if (entry.seq <= event.seq) continue
    if (entry.type === 'working-directory/change' || userMessage(entry, entry.seq)) break
    if (entry.type !== 'tool/call' || entry.data.name !== 'project_memory_propose' || settled.has(entry.data.callId ?? '') ||
        String(entry.data.turn) !== source.turnId) continue
    try {
      for (const row of parseCandidates(JSON.parse(entry.data.arguments ?? ''))) {
        if (row.scope !== 'project' || row.replaces || skipsCandidate(row) || !row.user_quote.includes(row.action)) continue
        const [draft] = prepareItems(d, { items: [ruleFields(row)] }, blocks, guidance)
        result.push(semanticDraft(row, draft))
        if (result.length === 32) return result
      }
    } catch { /* Malformed proposals and unbound quotes supply no evidence. */ }
  }
  return result
}
async function runHistory(
  memory: ProjectMemory,
  agent: Agent,
  d: AccessDomain,
  id: string,
  budget?: number,
  explicitImport = false,
) {
  if (d.id === memory.personal.id) throw new StoreError('project_required')
  const generation = memory.store.enabledGeneration()
  if (generation === undefined) throw new StoreError('memory_disabled')
  const { ctx } = memory
  const persistence = ctx.get('sessionPersistence')
  if (!persistence?.flush) throw new StoreError('history_unavailable')
  await persistence.flush()
  assertDomain(memory, agent, d, generation)
  let stream: string,
    added = 0
  let importOnly = false
  const task = 'native-import-v1'
  if (explicitImport) {
    const h = await open(memory, id)
    try {
      stream = sourceStore(ctx, memory.profile, h.header.createdAt)
      const rows = await importable(h, d, stream, memory.config.nonGitRoots ?? [], time => memory.store.memoryEnabledAt(time))
      assertDomain(memory, agent, d, generation)
      if (rows.found.size) {
        importOnly = true
        added = memory.store.maintenance.enqueue(
          d.id,
          stream,
          id,
          [...rows.found.values()],
          rows.last,
          agent.id,
          task,
        )
      }
    } finally {
      await h.close()
    }
  }
  // Explicit import also processes authoritative live bindings from a mixed log.
  try {
    const result = await enqueue(memory, agent, d, id, budget !== undefined, generation)
    stream = result.stream
    added += result.added
  } catch (error) {
    if (!importOnly || !(error instanceof StoreError && error.code === 'not_found')) throw error
  }
  let cachedImport: Awaited<ReturnType<typeof importable>> | undefined, cachedRevision: unknown
  let processed = 0
  const proposals: string[] = []
  while (true) {
    assertDomain(memory, agent, d, generation)
    const m = memory.store.maintenance
    const lease =
      m.claim(d.id, stream!, id, agent.id, budget) ??
      (importOnly ? m.claim(d.id, stream!, id, agent.id, undefined, Date.now(), task) : undefined)
    if (!lease) break
    const h = await open(memory, id)
    let verified: string | undefined,
      candidates: DraftItem[] | undefined = []
    try {
      const src = lease.source,
        tagSeq = Number(lease.proof.split(':', 1)[0])
      if (lease.task === task && sourceStore(ctx, memory.profile, h.header.createdAt) === stream!) {
        const revision = (await persistence.stat?.(id))?.revision
        if (!cachedImport || !revision || revision !== cachedRevision) {
          cachedImport = await importable(h, d, stream!, memory.config.nonGitRoots ?? [], time => memory.store.memoryEnabledAt(time))
          cachedRevision = revision
        }
        const result = cachedImport.found.get(src.seq),
          event = (await h.read(src.seq, 1)).events[0]
        if (
          result &&
          userMessage(event, src.seq) &&
          result.proof === lease.proof &&
          verifyImported(result, event, d, memory.config.nonGitRoots ?? [])
        ) {
          verified = result.proof
          candidates = (await extract(memory, agent, d, src, event, h))?.map((item) => ({
            ...item,
            historyAuthority: 'reconstructed_cwd',
          }))
        }
      } else if (
        sourceStore(ctx, memory.profile, h.header.createdAt) === stream! &&
        src.seq >= h.inheritedEventCount
      ) {
        const event = (await h.read(src.seq, 1)).events[0],
          tag = (await h.read(tagSeq, 1)).events[0]
        const bound = tag && binding(tag, id, d, stream!, h.inheritedEventCount)
        if (userMessage(event, src.seq) && bound?.seq === src.seq && bound.turnId === src.turnId) {
          verified = proof({ ...bound, time: event.time }, event, tag)
          if (verified === lease.proof) candidates = await extract(memory, agent, d, src, event, h)
        }
      }
    } finally {
      await h.close()
    }
    if (memory.store.enabledGeneration() !== generation) {
      m.defer(lease)
      throw new StoreError('memory_disabled')
    }
    assertDomain(memory, agent, d, generation)
    if (!candidates) {
      m.defer(lease)
      break
    }
    const result = m.complete(lease, verified, candidates)
    if (result.id) proposals.push(result.id)
    processed++
  }
  if (proposals.length) notifyUI(ctx, agent.id)
  return { queued: added, processed, proposals }
}
export function registerMaintenance(ctx: Host, memory: ProjectMemory) {
  const budget = memory.config.historyBudget ?? 0
  if (!Number.isSafeInteger(budget) || budget < 0) throw new StoreError('invalid_history_budget')
  if (!budget) return async () => {}
  const running = new Map<Session, Promise<void>>()
  let closed = false
  function checkpoint(session: Session) {
    const active = running.get(session)
    if (active) return active
    if (closed || !memory.store.memoryEnabled() || session.header.origin === 'subagent' ||
        session.snapshotEvents().findLast(e => e.type === 'turn/start' || e.type === 'turn/end')?.type !== 'turn/end') return
    const agent = ctx.agents.get(session.id)
    if (!agent || agent.session !== session) return
    const work = Promise.resolve().then(async () => {
      if (closed) return
      try {
        const d = memory.rootDomain(agent, true)
        if (d.id !== memory.personal.id) await runHistory(memory, agent, d, session.id, budget)
      } catch (error) {
        if (!closed && !(error instanceof StoreError && ['not_found', 'read_only', 'unavailable', 'project_required', 'memory_disabled'].includes(error.code)))
          ctx.logger.warn('本轮历史整理暂缓；后续持久化检查点可重试。')
      }
    }).finally(() => running.delete(session))
    running.set(session, work)
    return work
  }
  ctx.on('session/event', (session: Session, event: HostEvent) => {
    if (event.type === 'turn/end') void checkpoint(session)
  })
  ctx.on('session/flush', checkpoint)
  return async () => {
    closed = true
    await Promise.all(running.values())
  }
}
export async function maintenanceCommand(memory: ProjectMemory, agent: Agent, verb: string, query: string) {
  let d = memory.rootDomain(agent, true)
  if (verb === 'history') {
    const explicitImport = /^import\s+/u.test(query)
    const id = explicitImport ? query.slice(6).trim() : query.trim() || agent.id
    if (!/^[\w.-]{1,160}$/u.test(id)) throw new StoreError('not_found')
    return runHistory(memory, agent, d, id, undefined, explicitImport)
  }
  if ((verb === 'backup' || verb === 'restore') && /^(?:personal)(?:\s|$)/u.test(query)) {
    d = memory.personal
    query = query.slice('personal'.length).trim()
  }
  if (verb === 'backup' && !query.trim()) return memory.store.maintenance.backup(d.id)
  if (verb === 'restore' && /^backup-[a-f0-9-]{36}$/u.test(query)) {
    const result = memory.store.maintenance.restore(d.id, query, agent.id)
    notifyUI(memory.ctx, agent.id)
    return result
  }
  const ref = /^(mem-[a-z0-9-]+)@([1-9]\d*)$/iu.exec(query)
  if (verb === 'clear' && ref) {
    d = memory.owner(agent, d, ref[1]) ?? d
    const result = memory.store.clear(d.id, ref[1], Number(ref[2]), agent.id)
    notifyUI(memory.ctx, agent.id)
    return { state: 'cleared', ...result }
  }
  throw new StoreError('invalid_command')
}
