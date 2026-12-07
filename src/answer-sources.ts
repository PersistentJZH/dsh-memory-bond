import { randomBytes } from 'node:crypto'
import { messageText, type HostEvent, type Session } from './host.ts'
import { isNativeProposalResult } from './proposal-receipts.ts'
import { StoreError, type Ref } from './store.ts'

export const versionRefs = (text: string): Ref[] =>
  Array.from(text.matchAll(/\b(mem-[\da-f-]+)@(\d+)\b/gi), m => ({ id:m[1], rev:Number(m[2]) }))

const targetPrefix = 'about:blank#dsh-memory-source-'
export const newCitationTarget = () => targetPrefix + randomBytes(5).toString('hex')
export const validCitationTarget = (value: unknown): value is string =>
  typeof value === 'string' && /^about:blank#dsh-memory-source-[0-9a-f]{10}$/.test(value)

// Only a simple inline Markdown link in assistant text can claim an issued
// target. The client separately requires the native renderer's actual anchor.
export function answerCitations(text: string) {
  const targets = new Set<string>()
  const allowFallback = !text.includes('dsh-memory-source-') && !text.includes('about:blank#')
  if (allowFallback) return {targets, allowFallback}
  const prose: string[] = []
  let fence = ''
  for (const line of text.split(/\r?\n/)) {
    const content = line.replace(/^(?: {0,3}>[ \t]?)+/, '')
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(content)
    if (fence) {
      if (mark && mark[1].startsWith(fence) && !mark[2].trim()) fence = ''
    } else if (mark) fence = mark[1]
    else if (!/^(?: {4}|\t)/.test(content)) prose.push(content)
  }
  const body = prose.join('\n').replace(/(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, '\n')
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '\n')
  for (const match of body.matchAll(/(?<![!\\])\[([^\[\]\\\r\n]+)\]\((about:blank#dsh-memory-source-[0-9a-f]{10})\)/g))
    if (match[1].trim()) targets.add(match[2])
  return {targets, allowFallback}
}

/** Keep an older unmarked result, retained excerpt, verified inline target,
 * and plain-text fallback distinguishable in the per-answer receipt. */
export function citationOutcome(target: string | null | undefined, markup: ReturnType<typeof answerCitations>) {
  if (target === undefined) return undefined
  if (target === null) return 'retained_excerpt'
  if (markup.targets.has(target)) return target
  return markup.allowFallback ? 'fallback:' + target : false
}

/** A forked prefix or a detached assistant event cannot address this session's audit. */
export function answerWindow(session: Session, seq: number) {
  const events = session.snapshotEvents()
  const answer = events[seq]
  const { turn, step } = answer?.data ?? {}
  if (!Number.isSafeInteger(seq) || seq < session.inheritedEventCount || answer?.seq !== seq ||
      answer.type !== 'assistant/message' || answer.data.message?.role !== 'assistant' ||
      !messageText(answer.data.message).trim() || typeof turn !== 'number' || !Number.isSafeInteger(turn) ||
      typeof step !== 'number' || !Number.isSafeInteger(step)) throw new StoreError('unavailable')
  let start = seq - 1
  while (start >= session.inheritedEventCount && events[start].type !== 'turn/start' && events[start].type !== 'turn/end') start--
  if (start < session.inheritedEventCount || events[start].type !== 'turn/start' || events[start].data.turn !== turn)
    throw new StoreError('unavailable')
  return { answer, events, turn, step, start }
}

interface SourceLookup extends Ref {
  call: string
  scope: 'profile'|'project'
  quote: string
  lastExchange: boolean
  citationTarget?: string | null
}
/** Older replies sometimes quoted a source without a version marker. Only a
 * successful native source lookup in this exchange can support that attribution. */
export function sourceLookups(events: HostEvent[], from: number, until: number, turn: number): SourceLookup[] {
  const rows: SourceLookup[] = []
  let lastExchange = true
  for (let i = until - 1; i > from; i--) {
    const result = events[i]
    if (result.type === 'assistant/message' && messageText(result.data.message).trim()) lastExchange = false
    if (result.type !== 'tool/result' || result.data.turn !== turn || result.data.error !== undefined || result.data.message?.isError) continue
    const callSeq = result.sourceEventSeqs?.[0]
    if (callSeq === undefined || callSeq <= from || callSeq >= i) continue
    const call = events[callSeq]
    if (call?.type !== 'tool/call' || call.data.turn !== turn || call.data.name !== 'project_memory_source' ||
        !call.data.callId || !isNativeProposalResult(result, call.seq, call.data.callId, call.data.step)) continue
    try {
      const r = JSON.parse(messageText(result.data.message))
      if (typeof r?.id !== 'string' || !Number.isSafeInteger(r.rev) || r.rev < 1 ||
          !['global','profile','project'].includes(r.scope) || typeof r.quote !== 'string') continue
      const scope = r.scope === 'project' ? 'project' : 'profile'
      rows.push({id:r.id, rev:r.rev, call:call.data.callId, scope, quote:r.quote, lastExchange,
        ...('citation_target' in r && {citationTarget:validCitationTarget(r.citation_target) ? r.citation_target : null})})
    } catch { /* Non-JSON results and failed tools supply no source. */ }
  }
  return rows
}
