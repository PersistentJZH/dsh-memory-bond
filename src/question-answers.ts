import { refusesAutomaticMemory, skipsAutomaticMemory } from './automatic.ts'
import { messageText, type HostEvent, type Session } from './host.ts'

interface QuestionAnswer {
  question: string
  text: string
  block: number
  offset: number
  userSeq: number
}

export interface SubmittedOption {
  userSeq: number
  callSeq: number
  resultSeq: number
  questionId: string
  question: string
  label: string
}
export interface SelectionEvidence { option: SubmittedOption; directive: string }

/** Keep the user's directive and the submitted format intact. Strip only the
 * recommendation marker that DSH forms display as part of an option label. */
export function selectedAction(directive: string, label: string) {
  return directive + '\n' + label.replace(/\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)\s*$/iu, '').trim()
}

interface QuestionForm { custom: QuestionAnswer[]; selected: SubmittedOption[]; refusedBy?: number }

// A submitted choice can supply the implementation of a standing request. The
// user must express its continuing applicability in their own cited words.
export function standingRequest(text: string) {
  return /以后|今后|往后|后续|每次|每当|一律|始终|总是|长期|默认|记住|记下|之[后後]都|\b(?:always|each|every|whenever|henceforth|remember|by default|from now on|in future|in the future|going forward)\b/iu.test(text)
}

const sentences = new Intl.Segmenter(undefined, { granularity: 'sentence' })

/** Include submitted formats only for claims in a standing-request sentence.
 * A cropped quote must not turn that same instruction back into a bare rule. */
export function choicesForQuote(text: string, quote: string, choices?: SubmittedOption[]) {
  if (!choices?.length) return
  const start = text.indexOf(quote)
  if (start < 0) return
  const end = start + quote.length
  for (const sentence of sentences.segment(text)) {
    if (sentence.index < end && sentence.index + sentence.segment.length > start && standingRequest(sentence.segment))
      return choices
  }
}

/** Both reviewers use the same reference into the native form. Unrelated
 * options require an explicit null decision before saving a standing rule. */
export function resolveSelectedDirective(action: string, index: unknown, choices: SubmittedOption[] | undefined,
  canSelect: boolean): {action: string; selection?: SelectionEvidence} | undefined {
  if (index == null) {
    if (choices?.length && canSelect && index !== null) return
    return { action }
  }
  if (!canSelect || !Number.isSafeInteger(index) || !standingRequest(action)) return
  const option = choices?.[Number(index)]
  if (!option) return
  const combined = selectedAction(action, option.label)
  if (combined.length > 480) return
  return { action: combined, selection: { directive: action, option } }
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function eligiblePrompt(text: string) {
  // Unlabelled answers like "123456" cannot identify an OTP by themselves.
  return !skipsAutomaticMemory(text) && !/\b(?:otp|pin|one[- ]time (?:code|password)|token)\b|令牌|密码/iu.test(text)
}

/** Keep user-typed text and submitted option labels distinct. */
function submittedForm(args: unknown, result: unknown, userSeq: number, callSeq: number, resultSeq: number): QuestionForm | undefined {
  if (!record(args) || !Array.isArray(args.questions) || !record(result) ||
      Object.keys(result).some(key => key !== 'answers') || !Array.isArray(result.answers) ||
      !args.questions.length || result.answers.length !== args.questions.length) return undefined
  const questions = new Map<string, { text: string; eligible: boolean; options: unknown }>()
  for (const field of args.questions) {
    if (!record(field) || typeof field.id !== 'string' || !field.id.trim() || questions.has(field.id) ||
        typeof field.question !== 'string' || !field.question.trim() ||
        (field.header !== undefined && typeof field.header !== 'string')) return undefined
    const fieldName = field.id.replace(/([a-z])([A-Z])/gu, '$1 $2').replace(/[_-]/gu, ' ')
    questions.set(field.id, {
      text: field.question, options: field.options,
      eligible: field.question.length <= 1024 && eligiblePrompt([fieldName, field.header, field.question].join(' ')),
    })
  }
  let offset = 0
  const answers: QuestionAnswer[] = []
  const selected: SubmittedOption[] = []
  let refusedBy: number | undefined
  for (const [block, answer] of result.answers.entries()) {
    if (!record(answer) || typeof answer.id !== 'string' || !Array.isArray(answer.selected) ||
        !answer.selected.every(label => typeof label === 'string') ||
        (answer.custom !== undefined && typeof answer.custom !== 'string') ||
        Object.keys(answer).some(key => !['id', 'selected', 'custom'].includes(key))) return undefined
    const question = questions.get(answer.id)
    if (!question) return undefined
    questions.delete(answer.id)
    if (typeof answer.custom !== 'string' || !answer.custom.trim()) {
      const label = answer.selected.length === 1 ? answer.selected[0] : undefined
      if (typeof label === 'string' && label.trim() && label.length <= 480 && Array.isArray(question.options) &&
          question.options.filter(option => record(option) && option.label === label).length === 1) {
        if (refusesAutomaticMemory(label)) refusedBy = userSeq
        else if (question.eligible && !skipsAutomaticMemory(label))
          selected.push({ userSeq, callSeq, resultSeq, questionId: answer.id, question: question.text, label })
      }
      continue
    }
    // Offsets refer to the decoded custom answers joined by newlines, so escaped
    // characters and surrogate pairs have the same UTF-16 positions during rechecking.
    if (question.eligible || refusesAutomaticMemory(answer.custom))
      answers.push({ question: question.text, text: answer.custom, block, offset, userSeq })
    offset += answer.custom.length + 1
  }
  return { custom: answers, selected, refusedBy }
}

/** Only a native submitted result can supply a custom answer or an option selection. */
export function questionForm(session: Session, published: HostEvent) {
  if (session.header.origin === 'subagent') return
  return verifiedQuestionForm(session.snapshotEvents(), session.inheritedEventCount, published)
}

export function questionAnswers(session: Session, published: HostEvent): QuestionAnswer[] {
  return questionForm(session, published)?.custom ?? []
}

/** Accepts a full session snapshot or a contiguous slice of its original event sequence. */
export function verifiedQuestionForm(events: readonly HostEvent[], cut: number, published: HostEvent): QuestionForm | undefined {
  if (published.type !== 'tool/result') return undefined
  const offset = events[0]?.seq ?? 0
  const at = (seq: number) => events[seq - offset]
  const event = at(published.seq)
  if (event?.type !== 'tool/result' || event.surfaceOp !== 'append' ||
      event.sourceEventSeqs?.length !== 1 || event.data.error !== undefined) return undefined
  const { message, step, turn } = event.data
  const callId = message?.toolCallId
  if (!callId || message.role !== 'tool' || message.isError || message.source?.kind !== 'tool' ||
      message.source.callId !== callId || !Number.isSafeInteger(step) || !Number.isSafeInteger(turn)) return undefined
  const [callSeq] = event.sourceEventSeqs
  const call = at(callSeq)
  if (callSeq < cut || callSeq >= event.seq || call?.seq !== callSeq ||
      call.type !== 'tool/call' || call.data.name !== 'ask_user_question' || call.data.callId !== callId ||
      call.data.turn !== turn || call.data.step !== step) return undefined

  // Replay only the local turn. A call or an opening user prompt inherited at
  // a fork, or a change of project between prompt, question and answer, breaks attribution.
  let start = callSeq
  while (start >= cut && at(start).type !== 'turn/start') start--
  if (start < cut || at(start).data.turn !== turn) return undefined
  let userSeq: number | undefined
  let calls = 0, results = 0
  for (let index = start + 1; index < offset + events.length; index++) {
    const e = at(index)
    if (e.type === 'turn/start' || e.type === 'turn/end') {
      if (e.seq < event.seq) return undefined
      break
    }
    if (e.seq <= event.seq && e.type === 'working-directory/change' && userSeq !== undefined) return undefined
    if (e.seq > callSeq && e.seq < event.seq && (e.type === 'step/start' || e.type === 'step/end')) return undefined
    if (e.seq < event.seq && e.type === 'user/message' && e.data.source?.kind === 'user') {
      if ((e.surfaceOp && e.surfaceOp !== 'append') || !eligiblePrompt(messageText(e.data))) return undefined
      if (e.seq < callSeq) userSeq = e.seq
    }
    if (e.data.turn !== turn || e.data.step !== step) continue
    if (e.type === 'tool/call' && e.data.callId === callId) calls++
    if (e.type === 'tool/result' && e.surfaceOp === 'append' && e.data.message?.toolCallId === callId) results++
  }
  if (userSeq === undefined || calls !== 1 || results !== 1 || message.content?.length !== 1) return undefined
  const [part] = message.content
  if (part.type !== 'text' || typeof part.text !== 'string' || typeof call.data.arguments !== 'string') return undefined
  try {
    return submittedForm(JSON.parse(call.data.arguments), JSON.parse(part.text), userSeq, callSeq, event.seq)
  } catch {
    return undefined
  }
}
