import { hasProtectedContent, isHandoffMessage, refusesAutomaticMemory, skipsAutomaticMemory } from './automatic.ts'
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

export interface SubmittedAnswer { question: string; selected: string[]; custom?: string }
interface QuestionForm { custom: QuestionAnswer[]; selected: SubmittedOption[]; submitted: SubmittedAnswer[]; refusedBy?: number }

/** Both reviewers use the same reference into the native form. Unrelated
 * options require an explicit null decision before saving a standing rule. */
export function resolveSelectedDirective(action: string, index: unknown, choices: SubmittedOption[] | undefined,
  canSelect: boolean): {action: string; selection?: SelectionEvidence} | undefined {
  if (index == null) {
    if (choices?.length && canSelect && index !== null) return
    return { action }
  }
  if (!canSelect || !Number.isSafeInteger(index) || !action.trim()) return
  const option = choices?.[Number(index)]
  if (!option) return
  const combined = selectedAction(action, option.label)
  if (combined.length > 480) return
  return { action: combined, selection: { directive: action, option } }
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function eligiblePrompt(text: string, allowHandoff = false) {
  // Unlabelled answers like "123456" cannot identify an OTP by themselves.
  const excluded = allowHandoff && isHandoffMessage(text) ? hasProtectedContent(text) : skipsAutomaticMemory(text)
  return !excluded && !/\b(?:otp|pin|one[- ]time (?:code|password)|token)\b|令牌|密码/iu.test(text)
}

/** Keep user-typed text and submitted option labels distinct. */
function submittedForm(args: unknown, result: unknown, userSeq: number, callSeq: number, resultSeq: number): QuestionForm | undefined {
  if (!record(args) || !Array.isArray(args.questions) || !record(result) ||
      Object.keys(result).some(key => key !== 'answers') || !Array.isArray(result.answers) ||
      !args.questions.length || result.answers.length !== args.questions.length) return undefined
  const questions = new Map<string, { text: string; eligible: boolean; options: unknown; multi: boolean }>()
  for (const field of args.questions) {
    if (!record(field) || typeof field.id !== 'string' || !field.id.trim() || questions.has(field.id) ||
        typeof field.question !== 'string' || !field.question.trim() ||
        (field.header !== undefined && typeof field.header !== 'string')) return undefined
    const fieldName = field.id.replace(/([a-z])([A-Z])/gu, '$1 $2').replace(/[_-]/gu, ' ')
    questions.set(field.id, {
      text: field.question, options: field.options, multi: field.multi_select === true,
      eligible: field.question.length <= 1024 && eligiblePrompt([fieldName, field.header, field.question].join(' ')),
    })
  }
  let offset = 0
  const answers: QuestionAnswer[] = []
  const selected: SubmittedOption[] = []
  const submitted: SubmittedAnswer[] = []
  let refusedBy: number | undefined
  for (const [block, answer] of result.answers.entries()) {
    if (!record(answer) || typeof answer.id !== 'string' || !Array.isArray(answer.selected) ||
        !answer.selected.every(label => typeof label === 'string') ||
        (answer.custom !== undefined && typeof answer.custom !== 'string') ||
        Object.keys(answer).some(key => !['id', 'selected', 'custom'].includes(key))) return undefined
    const question = questions.get(answer.id)
    if (!question) return undefined
    questions.delete(answer.id)
    const custom = typeof answer.custom === 'string' && answer.custom.trim() ? answer.custom : undefined
    const options = question.options
    const labels: string[] = answer.selected
    const valid = (question.multi || labels.length <= 1 && !(labels.length && custom)) &&
      new Set(labels).size === labels.length && labels.every(label => label.trim() && label.length <= 480 &&
        Array.isArray(options) && options.filter(option => record(option) && option.label === label).length === 1)
    if (valid && labels.some(refusesAutomaticMemory)) refusedBy = userSeq
    if (question.eligible && valid && (labels.length || custom) &&
        !labels.some(skipsAutomaticMemory) && !(custom && skipsAutomaticMemory(custom))) {
      submitted.push({ question: question.text, selected: labels, ...(custom && {custom}) })
      // Long-term memory only attaches an unambiguous single choice to the original directive.
      if (labels.length === 1 && !custom)
        selected.push({ userSeq, callSeq, resultSeq, questionId: answer.id, question: question.text, label:labels[0] })
    }
    if (!custom) continue
    // Offsets refer to the decoded custom answers joined by newlines, so escaped
    // characters and surrogate pairs have the same UTF-16 positions during rechecking.
    if (question.eligible || refusesAutomaticMemory(custom))
      answers.push({ question: question.text, text:custom, block, offset, userSeq })
    offset += custom.length + 1
  }
  return { custom: answers, selected, submitted, refusedBy }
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
export function verifiedQuestionForm(events: readonly HostEvent[], cut: number, published: HostEvent,
  handoffCheckout?: (cwd: string | undefined) => boolean): QuestionForm | undefined {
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
    if (e.seq <= event.seq && e.type === 'working-directory/change' && userSeq !== undefined && !handoffCheckout?.(e.data.cwd)) return undefined
    if (e.seq > callSeq && e.seq < event.seq && (e.type === 'step/start' || e.type === 'step/end')) return undefined
    if (e.seq < event.seq && e.type === 'user/message' && e.data.source?.kind === 'user') {
      if ((e.surfaceOp && e.surfaceOp !== 'append') || !eligiblePrompt(messageText(e.data), !!handoffCheckout)) return undefined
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
