import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { authoredRanges, hasProtectedContent, refusesAutomaticMemory, skipsAutomaticMemory } from './automatic.ts'
import { digest, projectPath, type AccessDomain } from './domain.ts'
import { messageText, type Host, type HostEvent, type Message, type Session, type RecordEvent } from './host.ts'
import type { LoadedGuidance, UserSource } from './policy.ts'
import { eligiblePrompt, questionForm, type SubmittedOption } from './question-answers.ts'

const BINDING = 'plugin:project-memory/source'
// At most one warning per process: sourceStore() runs on every captured message and every
// propose()/manual()/read() call, far too often to log on each occurrence.
let warnedNoPhysicalStoreId = false
export function sourceStore(ctx: Host, profileDir: string, created: number) {
  // The profile-local JSONL corpus can be replaced. Bind evidence to the physical store when
  // available and to this incarnation of its session. `root` is the concrete JSONL backend's own
  // storage directory, read defensively: it is NOT part of the public SessionPersistence contract
  // (only `identity`, create/open/flush/stat/list are). `identity` is not a substitute -- it is a
  // fresh, unserializable per-instance token that changes on every process restart even when the
  // physical store itself is untouched, which would break the read()-time verified-quote check
  // (service.ts) across every ordinary restart instead of only across an actual backend swap. A
  // backend without `root` degrades to one shared 'live' bucket rather than crashing or
  // mis-hashing; that degrade is logged once so it stays discoverable instead of silent.
  const persistence = ctx.get('sessionPersistence')
  const root = persistence?.root
  if (persistence && typeof root !== 'string' && !warnedNoPhysicalStoreId) {
    warnedNoPhysicalStoreId = true
    ctx.logger.warn('项目记忆无法识别当前会话持久化后端的物理存储位置，证据绑定按会话退化处理。')
  }
  return digest(JSON.stringify([profileDir, typeof root === 'string' ? root : 'live', created]))
}
export function bindSource(
  session: Session,
  seq: number,
  domain: AccessDomain,
  storeId: string,
  generation: number | undefined,
  append: RecordEvent,
  warn: () => void,
) {
  const turn = session.snapshotEvents().findLast((e) => e.seq <= seq && e.type === 'turn/start')?.data.turn
  if (turn === undefined) return
  const data = { sourceSeq: seq, storeId, domainId: domain.id, turnId: String(turn),
    memoryGeneration: generation ?? null }
  // Capture authority at publication, then append after DSH closes its event batch.
  queueMicrotask(() => {
    try {
      append(session, BINDING, data)
    } catch {
      warn()
    }
  })
}
export function boundSourceDomain(session: Session, storeId: string, turnId: string, seq: number) {
  const domains = new Set<string>()
  for (const { type, data } of session.snapshotEvents().slice(session.inheritedEventCount)) {
    if (type === BINDING && data.sourceSeq === seq && data.storeId === storeId && data.turnId === turnId && data.domainId)
      domains.add(data.domainId)
  }
  if (domains.size === 1) return { id: [...domains][0] }
}
// Intersect authored ranges with DSH's original text blocks so every quote keeps its UTF-16 offset.
export function authoredTextBlocks(message: Message) {
  const ranges = authoredRanges(messageText(message))
  const parts: {text:string; block:number; offset:number}[] = []
  let offset = 0, first = 0
  for (const [block, part] of (message.content ?? []).entries()) {
    if (part.type !== 'text') continue
    const text = part.text ?? '', limit = offset + text.length
    while (first < ranges.length && ranges[first].end <= offset) first++
    for (let i = first; i < ranges.length && ranges[i].start < limit; i++) {
      const start = Math.max(offset, ranges[i].start), end = Math.min(limit, ranges[i].end)
      if (end > start) parts.push({text:text.slice(start-offset,end-offset),block,offset:start})
    }
    offset += text.length + 1
  }
  return parts
}
// Only the immediately preceding completed exchange can qualify a conversational reply.
// Bind both user messages to the same memory generation and project. Never reuse a
// question across another user message, a tool interaction, a fork or a cwd change.
function adjacentContext(events: HostEvent[], index: number,
  reply: Pick<UserSource, 'domainId' | 'storeId' | 'memoryGeneration'>): UserSource['assistantContext'] | 'protectedQuestion' {
  if (reply.memoryGeneration == null) return
  let started = false
  let previousTurn: number | undefined
  let assistant: UserSource['assistantContext'] | 'protectedQuestion'
  for (let i = index - 1; i >= 0; i--) {
    const event = events[i]
    if (event.type === 'working-directory/change') return
    if (event.type === 'turn/start') {
      if (started || previousTurn !== undefined) return
      started = true
    }
    if (event.type === 'turn/end') {
      if (!started || previousTurn !== undefined || event.data.reason?.kind !== 'completed' || event.data.turn === undefined) return
      previousTurn = event.data.turn
    }
    if (event.type === 'user/message' && event.data.source?.kind === 'user') {
      if (!assistant || skipsAutomaticMemory(messageText(event.data))) return
      const bindings = events.filter(e => e.type === BINDING && e.data.sourceSeq === event.seq)
      if (bindings.length && bindings.every(({data}) => data.domainId === reply.domainId && data.storeId === reply.storeId &&
          data.turnId === String(previousTurn) && data.memoryGeneration === reply.memoryGeneration)) return assistant
      return
    }
    if (assistant) continue
    if (event.type === 'tool/call' || event.type === 'tool/result') return
    if (event.type !== 'assistant/message') continue
    const message = event.data.message
    if (previousTurn === undefined || event.data.turn !== previousTurn || message?.role !== 'assistant' ||
        (event.surfaceOp && event.surfaceOp !== 'append')) return
    const text = messageText(message).trim()
    // Do not clip off a limiting clause, or send hidden and protected content for interpretation.
    if (!text || text.length > 1024) return
    if (!eligiblePrompt(text)) {
      if (!/[?？]$/u.test(text)) return
      // The reply alone may look innocuous, e.g. six digits after an OTP question.
      assistant = 'protectedQuestion'
    } else assistant = {seq:event.seq, text}
  }
}
export function boundTurnSources(
  session: Session,
  domain: Pick<AccessDomain, 'id'>,
  storeId: string,
  turnId: string,
) {
  const events = session.snapshotEvents().slice(session.inheritedEventCount)
  const bindings = new Map<number, number | null>()
  for (const { type, data } of events) {
    if (type === BINDING && data.domainId === domain.id && data.storeId === storeId &&
        data.turnId === turnId && data.sourceSeq !== undefined) {
      // A replay observed across a settings change cannot grant new authority to the original event.
      const generation = data.memoryGeneration ?? null
      bindings.set(data.sourceSeq, bindings.has(data.sourceSeq) && bindings.get(data.sourceSeq) !== generation
        ? null : generation)
    }
  }
  const forms = new Map(events.filter(e => bindings.has(e.seq) && e.type === 'tool/result' && String(e.data.turn) === turnId)
    .map(e => [e.seq, questionForm(session, e)]))
  const choices = new Map<number, SubmittedOption[]>()
  for (const [seq, form] of forms) {
    for (const choice of form?.selected ?? []) {
      if (bindings.get(seq) == null || bindings.get(seq) !== bindings.get(choice.userSeq)) continue
      const selected = choices.get(choice.userSeq) ?? []
      selected.push(choice)
      choices.set(choice.userSeq, selected)
    }
  }
  const userGenerations = new Set<number>()
  const blocks = events.flatMap((e, index): UserSource[] => {
    if (!bindings.has(e.seq)) return []
    const identity = { domainId: domain.id, storeId, sessionId: session.id, seq: e.seq,
      memoryGeneration: bindings.get(e.seq) }
    if (e.type === 'tool/result' && String(e.data.turn) === turnId) {
      const form = forms.get(e.seq)
      if (form?.refusedBy !== undefined && bindings.has(form.refusedBy)) return [{ ...identity, refused: true, text: '' }]
      const answers = (form?.custom ?? []).filter(answer => bindings.has(answer.userSeq))
      if (answers.some(answer => refusesAutomaticMemory(answer.text))) return [{ ...identity, refused: true, text: '' }]
      return answers.filter(answer => !skipsAutomaticMemory(answer.text))
        .map(({ question, text, block, offset, userSeq }) => ({ ...identity, question, text, block, offset,
          memoryGeneration: bindings.get(userSeq) === identity.memoryGeneration ? identity.memoryGeneration : null }))
    }
    if (e.type !== 'user/message' || e.data.source?.kind !== 'user') return []
    const input = messageText(e.data)
    if (refusesAutomaticMemory(input)) return [{...identity, refused:true, text:''}]
    const formSelections = choices.get(e.seq)
    const assistantContext = !formSelections && adjacentContext(events, index, identity)
    if (assistantContext === 'protectedQuestion') return []
    // The native user event can authorize a new tool observation even when its
    // entire text was transferred and supplies no new user quote.
    if (input.trim() && typeof identity.memoryGeneration === 'number' && !hasProtectedContent(input))
      userGenerations.add(identity.memoryGeneration)
    const parts = authoredTextBlocks(e.data)
    return parts.map(part => ({...identity, ...part, ...(assistantContext && {assistantContext}), ...(formSelections && {formSelections})}))
  })
  return {blocks, userGenerations}
}
export function sources(session: Session, domain: Pick<AccessDomain, 'id'>, storeId: string, turnId: string) {
  return boundTurnSources(session, domain, storeId, turnId).blocks
}
export function loadedGuidance(session: Session, domain: AccessDomain, ctx: Host): LoadedGuidance[] {
  // DSH records paths and digests for the instructions actually admitted.
  // Discard the prior project's chain on a cwd change. Policy separately
  // checks the current on-disk ancestor chain for each proposed subtree.
  const entries = new Map<string, { path: string; digest?: string }>()
  for (const event of session.snapshotEvents().slice(session.inheritedEventCount)) {
    if (event.type === 'working-directory/change') entries.clear()
    if (event.type !== 'user/message' || event.data.source?.kind !== 'agent-instructions') continue
    for (const change of event.data.source.changes ?? []) {
      if (change.action === 'remove') entries.delete(change.scope)
      else entries.set(change.scope, change)
    }
  }
  return Array.from(entries.values(), (entry) => {
    try {
      let path: string
      if (['~/.dsh/AGENTS.md', '$DSH_HOME/AGENTS.md'].includes(entry.path)) {
        path = join(
          ctx.get('profileContext')?.home ?? process.env.DSH_HOME ?? join(homedir(), '.dsh'),
          'AGENTS.md',
        )
      } else if (['~/.agents/AGENTS.md', '$DSH_AGENTS_HOME/AGENTS.md'].includes(entry.path)) {
        path = join(process.env.DSH_AGENTS_HOME ?? join(homedir(), '.agents'), 'AGENTS.md')
      } else path = projectPath(domain, entry.path)
      if (statSync(path).size > 128 * 1024) throw new Error('too_large')
      const text = readFileSync(path, 'utf8')
      const hash = (s: string) => createHash('sha1').update(s).digest('hex')
      if (!entry.digest || ![hash(text), hash(text.trim())].includes(entry.digest)) throw new Error('changed')
      return { path: entry.path, absolutePath: path, text }
    } catch {
      return { path: entry.path, text: '', unverified: true }
    }
  })
}
