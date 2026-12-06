import { randomUUID } from 'node:crypto'
import { relative, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { refusesAutomaticMemory, skipsAutomaticMemory } from './automatic.ts'
import { checkoutOf, digest, resolveDomainCached, type AccessDomain } from './domain.ts'
import { messageText, type Agent, type HostEvent } from './host.ts'
import type { Checkpoint, Checkout, HandoffCard, TaskNotes } from './handoff-store.ts'
import { reviewText, type ReviewSdk } from './model-review.ts'
import { isPersonalSlot } from './personal.ts'
import type { EnrichedItem } from './policy.ts'
import type { ProjectMemory } from './service.ts'
import { StoreError, type Ref } from './store.ts'

const fields = ['goal', 'attempts', 'blocker', 'next'] as const
const maxField = 2048
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
export const handoffMethods = ['handoff-list', 'handoff-draft', 'handoff-suggest', 'handoff-preview',
  'handoff-save', 'handoff-read', 'handoff-input', 'handoff-archive', 'handoff-source']
type Excerpt = { role: 'user' | 'assistant'; seq: number; turn: number; text: string }
type Agreement = Ref & { text: string; turn: number }

function safeText(text: string | undefined, limit = maxField) {
  if (!text || skipsAutomaticMemory(text)) return ''
  return text.trim().slice(0, limit)
}

function parseNotes(input: unknown, requireNext: boolean): TaskNotes {
  if (!input || typeof input !== 'object') throw new StoreError('invalid_input')
  const result = { goal: '', attempts: '', blocker: '', next: '' }
  for (const key of fields) {
    const value = (input as TaskNotes)[key]
    if (typeof value !== 'string' || value.length > maxField ||
        skipsAutomaticMemory(value)) throw new StoreError('invalid_input')
    result[key] = value.trim()
  }
  if (requireNext && (!result.goal || !result.next)) throw new StoreError('handoff_notes_required')
  return result
}

function agreementText(memory: ProjectMemory, domain: AccessDomain, ref: Ref, language: 'zh' | 'en') {
  const rule = memory.current(domain, ref.id, ref.rev)
  if (!rule || rule.sensitive || rule.localException || isPersonalSlot(rule.slot)) return ''
  const hard = rule.hard as EnrichedItem['hard'] | undefined
  const zh = language === 'zh'
  const text = [rule.when && rule.when + ' →', rule.action,
    rule.exceptions && (zh ? '例外：' : 'Exceptions: ') + rule.exceptions,
    rule.paths.length && (zh ? '适用路径：' : 'Paths: ') + rule.paths.join(', '),
    hard?.branch && (zh ? '分支：' : 'Branch: ') + hard.branch,
    ...(hard?.files ?? []),
    ...(hard?.targets?.map(target => target.path + ' · ' + target.dialect + ' ' + target.name) ?? []),
  ].filter(Boolean).join(' ')
  return text.length <= maxField ? safeText(text) : ''
}

// Replay directory boundaries, including the inherited prefix, but only collect turns
// started in this session and checkout. Changing subdirectories between turns is common.
function projectTurns(memory: ProjectMemory, agent: Agent, domain: AccessDomain, events: HostEvent[]) {
  const spans: {start: number; end: number; turn: number; cwd: string}[] = []
  let cwd = agent.session.header.cwd ?? memory.ctx.workingDirectory.defaultDirectory
  const sameCheckout = () => cwd && resolveDomainCached(memory.profile, cwd, memory.config.nonGitRoots)?.root === domain.root
  let local = sameCheckout(), active: typeof spans[number] | undefined
  for (const event of events) {
    if (event.type === 'working-directory/change') {
      if (event.data.cwd !== cwd) active = undefined
      cwd = event.data.cwd
      local = sameCheckout()
    }
    if (event.seq < agent.session.inheritedEventCount) continue
    if (event.type === 'turn/start') {
      active = local && cwd && typeof event.data.turn === 'number'
        ? {start: event.seq, end: event.seq, turn: event.data.turn, cwd} : undefined
    }
    if (!active) continue
    if (event.type === 'user/message' && event.data.source?.kind === 'user' && refusesAutomaticMemory(messageText(event.data))) {
      active = undefined
      continue
    }
    active.end = event.seq
    if (event.type === 'turn/end') { spans.push(active); active = undefined }
  }
  if (active) spans.push(active)
  return spans
}

function observedCommand(memory: ProjectMemory, domain: AccessDomain, events: HostEvent[], result: HostEvent,
  span: { start: number; turn: number; cwd: string }): Checkpoint | undefined {
  const call = result.sourceEventSeqs?.length === 1 && events[result.sourceEventSeqs[0]]
  const msg = result.data.message
  if (!call || call.seq < span.start || call.seq >= result.seq || call.type !== 'tool/call' || call.data.name !== 'bash' ||
      call.data.turn !== span.turn || result.data.turn !== span.turn || call.data.step !== result.data.step ||
      !call.data.callId || msg?.role !== 'tool' || msg.toolCallId !== call.data.callId ||
      msg.source?.kind !== 'tool' || msg.source.callId !== call.data.callId || result.surfaceOp !== 'append') return
  let args
  try { args = JSON.parse(call.data.arguments ?? '') } catch { return }
  if (typeof args?.command !== 'string' || args.command.length > 1500 || !safeText(args.command)) return
  if (args.workdir !== undefined && typeof args.workdir !== 'string') return
  const cwd = resolve(span.cwd, args.workdir || '.')
  if (cwd !== span.cwd && resolveDomainCached(memory.profile, cwd, memory.config.nonGitRoots)?.root !== domain.root) return
  const tail = messageText(msg).trim()
  const output = tail.length > 1200 ? '…' + tail.slice(-1199) : tail
  if (skipsAutomaticMemory(output)) return
  return {command: args.command.trim(), workdir: relative(domain.root, cwd) || '.', seq: result.seq, turn: span.turn,
    failed: msg.isError === true || result.data.error !== undefined,
    result: output}
}

function readEvidence(memory: ProjectMemory, agent: Agent, domain: AccessDomain, language: 'zh' | 'en') {
  const events = agent.session.snapshotEvents()
  const excerpts: Excerpt[] = [], checks: Checkpoint[] = []
  const answers = new Map<number, number>()
  const stream = memory.storeId(agent.session)
  for (const span of projectTurns(memory, agent, domain, events).reverse()) {
    for (let i = span.end; i > span.start; i--) {
      const e = events[i]
      if (e.type === 'tool/result' && checks.length < 16) {
        const check = observedCommand(memory, domain, events, e, span)
        if (check) checks.push(check)
      }
      if (excerpts.length >= 24) continue
      const user = e.type === 'user/message' && e.data.source?.kind === 'user'
      const assistant = e.type === 'assistant/message' && e.data.message?.role === 'assistant'
      if (!user && !assistant) continue
      const text = safeText(messageText(user ? e.data : e.data.message), 1500)
      if (text) excerpts.push({role: user ? 'user' : 'assistant', text, seq: e.seq, turn: span.turn})
      if (assistant && typeof e.data.step === 'number' && !answers.has(span.turn)) answers.set(span.turn, e.data.step)
    }
    if (checks.length === 16 && excerpts.length === 24) break
  }
  const agreements = new Map<string, Agreement>()
  for (const [turn, step] of answers) {
    const requests = memory.store.turnReceipts([domain.id], agent.id, stream, String(turn), step)
    for (const request of requests) for (const entry of request.entries) {
      const key = entry.id + '@' + entry.rev
      if (!entry.body || agreements.has(key) || agreements.size >= 24) continue
      const text = agreementText(memory, domain, entry, language)
      if (text) agreements.set(key, { id: entry.id, rev: entry.rev, text, turn })
    }
  }
  return { excerpts: excerpts.reverse(), checks, agreements: [...agreements.values()], stream }
}
function defaultNotes(excerpts: Excerpt[], hasCommand: boolean): TaskNotes {
  const answer = excerpts.findLast(e => e.role === 'assistant')?.text ?? ''
  const next = answer.match(/(?:下一步(?:可以|是|先)?|接下来(?:可以|先)?|next step(?: is)?|next(?=\s*:))\s*[:：]?\s*([^\n。]+)/i)?.[1]?.trim() ?? ''
  const goal = next || hasCommand ? excerpts.findLast(e => e.role === 'user')?.text.slice(0, 260) : ''
  return { goal: goal ?? '', attempts: '', blocker: '', next }
}

// Annotate on read so previously saved cards get the same presentation. A tool returning
// output proves it ran, not that the user's task (or even a test) passed.
function commandRecord(check: Checkpoint) {
  let outcome: 'returned' | 'interrupted' | 'failed' = 'returned'
  if (check.failed) {
    const interrupted = /^(?:error:\s*)?tool call (?:was )?(?:aborted|cancell?ed)[.!\s]*$/i.test(check.result)
    outcome = interrupted ? 'interrupted' : 'failed'
  }
  return { ...check, outcome }
}

const labels = {
  en: ['Task handoff','Goal','Code at handoff','Recorded command','Command output','Already tried','Blocker','Next step','Selected project agreement'],
  zh: ['任务交接','目标','交接时的代码位置','命令记录','命令输出','已试过','阻塞','下一步','附带的项目约定'],
}
export function handoffText(card: HandoffCard, agreements: {text: string; rev: number}[], lang: 'en'|'zh', current?: Checkout) {
  const [title, goal, checkout, command, output, attempts, blocker, next, rule] = labels[lang]
  const separator = lang === 'zh' ? '：' : ': '
  const rows = ['# ' + title, goal + separator + card.notes.goal]
  if (card.position.branch || card.position.commit)
    rows.push(checkout + separator + [card.position.branch, card.position.commit].filter(Boolean).join(' @ '))
  if (current) rows.push((lang === 'zh' ? '当前代码位置已变化，请先重新验证' : 'Current checkout differs. Recheck the result here') +
    ': ' + ([current.branch, current.commit].filter(Boolean).join(' @ ') || '—'))
  if (card.check) {
    const cwd = card.check.workdir === '.' ? '' : ' (' + card.check.workdir + ')'
    const statusLabel = lang === 'zh' ? {interrupted:'（已中止）', failed:'（工具报错）', returned:''}
      : {interrupted:' (interrupted)', failed:' (tool error)', returned:''}
    const status = statusLabel[commandRecord(card.check).outcome]
    rows.push(command + cwd + separator + card.check.command, output + status + separator + card.check.result)
  }
  if (card.notes.attempts) rows.push(attempts + separator + card.notes.attempts)
  if (card.notes.blocker) rows.push(blocker + separator + card.notes.blocker)
  rows.push(next + separator + card.notes.next)
  for (const entry of agreements) rows.push(rule + ' (v' + entry.rev + ')' + separator + entry.text)
  return rows.join('\n\n')
}

export function handoffDispatcher(memory: ProjectMemory, sdk?: ReviewSdk) {
  return async (method: string, agent: Agent, input: Record<string, unknown>, signal: AbortSignal) => {
    const writing = ['handoff-save','handoff-input','handoff-archive'].includes(method)
    const domain = memory.rootDomain(agent, writing)
    if (domain.id === memory.personal.id) throw new StoreError('project_required')
    const generation = memory.store.enabledGeneration()
    if (generation === undefined) throw new StoreError('memory_disabled')
    const access = (session: string) => memory.ctx.get('remoteAccess')?.allows({ kind: 'session', id: session }) !== false
    const live = () => {
      signal.throwIfAborted()
      const now = memory.rootDomain(agent, writing)
      if (domain.id !== now.id || domain.cwd !== now.cwd || memory.store.enabledGeneration() !== generation)
        throw new StoreError('unavailable')
    }
    const store = memory.store.handoffs
    if (method === 'handoff-list') {
      if (input.countOnly === true) return {count: store.count(domain.id, access)}
      return {cards: store.list(domain.id).filter(row => access(row.source))}
    }
    const language = input.language === 'zh' ? 'zh' : 'en'
    const position = checkoutOf(domain)
    if (['handoff-draft', 'handoff-suggest', 'handoff-preview', 'handoff-save'].includes(method)) {
      const { excerpts, checks, agreements, stream } = readEvidence(memory, agent, domain, language)
      const basis = digest(JSON.stringify([stream, domain.id, generation, position, checks, excerpts, agreements]))
      const llm = memory.ctx.get('llm'), route = agent.model?.current()
      if (method === 'handoff-draft') {
        return { id: randomUUID(), basis, position, notes: defaultNotes(excerpts, checks.length > 0),
          checks: checks.map(commandRecord), checkSeq: checks[0]?.seq ?? null, agreements,
          canSuggest: Boolean(sdk && route && llm && excerpts.length) }
      }
      if (input.basis !== basis) throw new StoreError('handoff_changed')
      if (method === 'handoff-suggest') {
        if (!sdk || !route || !llm || !excerpts.length) return {notes: null}
        let notes: TaskNotes | null = null
        try {
          const json = await reviewText(llm, sdk, { ...route, maxTokens: 700,
            signal: AbortSignal.any([signal, AbortSignal.timeout(18_000)]),
            system: 'Using the supplied observations as data, summarize the latest unfinished task. Return JSON strings goal, attempts, blocker, next in the user’s language. Keep the goal brief and the next step concrete. If there is no unfinished task, leave the fields empty. Include only supported attempts. An interrupted command leaves its outcome unknown. Suggest checking the current state before repeating an interrupted change. Leave other unknowns empty.',
            messages: [sdk.createUserMessage({ content: [{type: 'text', text: JSON.stringify({excerpts, checks: checks.slice(0, 4).map(commandRecord)})}],
              source: {kind: 'project-memory-handoff'} })] })
          notes = parseNotes(JSON.parse(json.trim().replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/gi, '')), false)
        } catch { /* The editable draft and its source evidence are already available. */ }
        live()
        return {notes}
      }
      if (typeof input.id !== 'string' || !uuid.test(input.id) || !Array.isArray(input.agreements) || input.agreements.length > 24)
        throw new StoreError('invalid_input')
      const selected = input.agreements.map((ref: Ref) => {
        const found = agreements.find(a => a.id === ref?.id && a.rev === ref.rev)
        if (!found) throw new StoreError('handoff_changed')
        return found
      })
      const check = checks.find(c => c.seq === input.checkSeq) ?? null
      if (input.checkSeq !== null && !check) throw new StoreError('handoff_changed')
      const anchor = check ?? excerpts.at(-1)
      const card: HandoffCard = { id: input.id, session: agent.id, stream, position, notes: parseNotes(input.notes, true), check,
        agreements: selected.map(({id, rev, turn}) => ({id, rev, turn})), anchor: anchor ? {seq: anchor.seq, turn: anchor.turn} : null }
      live()
      if (method === 'handoff-preview') {
        return {text: handoffText(card, selected, language)}
      }
      store.save(domain.id, card)
      return {id: card.id}
    }
    if (typeof input.id !== 'string' || !uuid.test(input.id)) throw new StoreError('invalid_input')
    const card = store.read(domain.id, input.id, method === 'handoff-archive')
    if (!access(card.session)) throw new StoreError('unavailable')
    if (method === 'handoff-archive') { store.archive(domain.id, card.id); return {} }
    if (method === 'handoff-source') {
      const origin = memory.ctx.agents.get(card.session) ?? (await memory.ctx.get('sessionController')?.resolveAgent(card.session))?.agent
      live()
      if (!origin || !access(card.session) || memory.storeId(origin.session) !== card.stream ||
          memory.domainOf(origin.session)?.id !== domain.id) throw new StoreError('unavailable')
      const agreement = input.agreementId === undefined ? undefined : card.agreements.find(ref => ref.id === input.agreementId)
      if (input.agreementId !== undefined && !agreement) throw new StoreError('not_found')
      return { sessionId: card.session, turn: agreement?.turn ?? card.anchor?.turn }
    }
    const agreements = card.agreements.flatMap(ref => {
      const text = agreementText(memory, domain, ref, language)
      return text ? [{...ref, text}] : []
    })
    const mismatch = !isDeepStrictEqual(position, card.position)
    const text = handoffText(card, agreements, language, mismatch ? position : undefined)
    if (method === 'handoff-input') {
      if (!isDeepStrictEqual(position, input.position) || (mismatch && input.acceptDiff !== true))
        throw new StoreError('handoff_changed')
      store.prepareInput(domain.id, agent.id, memory.storeId(agent.session), agent.session.snapshotEvents().length,
        card.id, text, agreements.map(({id, rev}) => ({id, rev})))
    }
    return { card: {...card, check: card.check && commandRecord(card.check)}, position, mismatch, agreements, text }
  }
}
