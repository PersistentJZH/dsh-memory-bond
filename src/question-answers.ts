import { authoredRanges, hasProtectedContent, isHandoffMessage, refusesAutomaticMemory, skipsAutomaticMemory } from './automatic.ts'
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

export interface SubmittedAnswer { question: string; selected: {label:string; description?:string}[]; custom?: string; skipped?: true }
export interface PendingQuestion { callId: string; userSeq: number; callSeq: number; args: unknown; eligible: boolean }
interface QuestionForm {
  userSeq: number; custom: QuestionAnswer[]; selected: SubmittedOption[]; submitted: SubmittedAnswer[]
  refusedBy?: number; pending?: PendingQuestion
}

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

export function eligiblePrompt(text: string, allowHandoff = false) {
  if (allowHandoff && isHandoffMessage(text)) {
    if (hasProtectedContent(text)) return false
    text = authoredRanges(text).map(({start,end}) => text.slice(start,end)).join('\n')
  }
  // Unlabelled answers like "123456" cannot identify an OTP by themselves.
  return !skipsAutomaticMemory(text) && !/\b(?:otp|pin|one[- ]time (?:code|password)|token)\b|令牌|密码/iu.test(text)
}

/** Keep user-typed text and submitted option labels distinct. */
function submittedForm(args: unknown, result: unknown, userSeq: number, callSeq: number, resultSeq: number, eligible: boolean): QuestionForm | undefined {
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
    const choices = labels.flatMap(label => {
      if (!label.trim() || label.length > 480 || !Array.isArray(options)) return []
      const matches = options.filter(option => record(option) && option.label === label)
      if (matches.length !== 1) return []
      const description = matches[0].description
      return [{label, description:typeof description === 'string' ? description.trim() : ''}]
    })
    const valid = (question.multi || labels.length <= 1 && !(labels.length && custom)) &&
      new Set(labels).size === labels.length && choices.length === labels.length
    if ((valid && choices.some(choice => refusesAutomaticMemory(choice.label) || refusesAutomaticMemory(choice.description))) ||
        (custom && refusesAutomaticMemory(custom))) refusedBy = userSeq
    if (!eligible) continue
    if (question.eligible && valid &&
        !labels.some(skipsAutomaticMemory) && !(custom && skipsAutomaticMemory(custom))) {
      const selectedOptions = choices.map(({label,description}) => description && eligiblePrompt(description)
        ? {label, description:description.slice(0, 1024)} : {label})
      submitted.push({question:question.text, selected:selectedOptions, ...(custom && {custom}),
        ...(!labels.length && !custom && {skipped:true})})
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
  return { userSeq, custom:answers, selected, submitted, refusedBy }
}

/** DSH admits a late submission as a user message, possibly in a later turn.
 * Interpret its answers against the original tool call, not the echoed option text. */
export function submittedQuestionReply(event: HostEvent, pending: PendingQuestion) {
  const {source, content, role} = event.data
  if (event.type !== 'user/message' || source?.kind !== 'user-question-reply' || source.outcome !== 'answered' ||
      source.callId !== pending.callId || (role && role !== 'user') || (event.surfaceOp && event.surfaceOp !== 'append') ||
      content?.length !== 1 || content[0].type !== 'text' || typeof content[0].text !== 'string') return
  try {
    const reply: unknown = JSON.parse(content[0].text)
    if (!record(reply) || reply.kind !== 'answer_to_pending_question' || reply.tool !== 'ask_user_question' ||
        reply.callId !== pending.callId || !Array.isArray(reply.questions)) return
    const fields = record(pending.args) && pending.args.questions
    if (!Array.isArray(fields) || fields.length !== reply.questions.length || !reply.questions.every((field, i) =>
      record(field) && record(fields[i]) && field.id === fields[i].id && field.question === fields[i].question)) return
    return submittedForm(pending.args, {answers:reply.answers}, pending.userSeq, pending.callSeq, event.seq, pending.eligible)
  } catch { return }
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
  handoff?: {sameCheckout(cwd: string | undefined): boolean; replyRequest(seq: number): number | undefined}): QuestionForm | undefined {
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
  let eligible = true
  let calls = 0, results = 0
  for (let index = start + 1; index < offset + events.length; index++) {
    const e = at(index)
    if (e.type === 'turn/start' || e.type === 'turn/end') {
      if (e.seq < event.seq) return undefined
      break
    }
    if (e.seq <= event.seq && e.type === 'working-directory/change' && userSeq !== undefined && !handoff?.sameCheckout(e.data.cwd)) return undefined
    if (e.seq > callSeq && e.seq < event.seq && (e.type === 'step/start' || e.type === 'step/end')) return undefined
    if (e.seq < event.seq && e.type === 'user/message' && e.data.source?.kind === 'user') {
      if (e.surfaceOp && e.surfaceOp !== 'append') return undefined
      // A protected opener forbids quoting the answers. It cannot invalidate a verified refusal.
      if (!eligiblePrompt(messageText(e.data), !!handoff)) eligible = false
      if (e.seq < callSeq) userSeq = e.seq
    } else if (e.seq < callSeq && handoff && e.type === 'user/message' && e.data.source?.kind === 'user-question-reply') {
      userSeq = handoff.replyRequest(e.seq) ?? userSeq
    }
    if (e.data.turn !== turn || e.data.step !== step) continue
    if (e.type === 'tool/call' && e.data.callId === callId) calls++
    if (e.type === 'tool/result' && e.surfaceOp === 'append' && e.data.message?.toolCallId === callId) results++
  }
  if (userSeq === undefined || calls !== 1 || results !== 1 || message.content?.length !== 1) return undefined
  const [part] = message.content
  if (part.type !== 'text' || typeof part.text !== 'string' || typeof call.data.arguments !== 'string') return undefined
  try {
    const args: unknown = JSON.parse(call.data.arguments), result: unknown = JSON.parse(part.text)
    if (handoff && record(result) && result.pending === true && (result.callId === undefined || result.callId === callId) && !('answers' in result))
      return {userSeq, custom:[], selected:[], submitted:[], pending:{callId,userSeq,callSeq,args,eligible}}
    return submittedForm(args, result, userSeq, callSeq, event.seq, eligible)
  } catch {
    return undefined
  }
}
