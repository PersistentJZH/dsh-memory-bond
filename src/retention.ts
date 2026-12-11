import type { UserSource } from './policy.ts'
import { isSemanticSlot } from './personal.ts'

type ClaimKind = 'rule' | 'preference' | 'fact'

const basisFor = { rule: 'standing_rule', preference: 'standing_preference', fact: 'stable_fact' }
// This attestation travels with in-process reviewer results. A JSON tool call
// cannot supply it, including when a client submits its own retention verdict.
export const reviewedContext = Symbol('reviewed conversational answer')
export const reviewedGeneral = Symbol('reviewed general agreement')

export function validGeneralApplicability(item: Record<string, unknown>) {
  if (item.generalAcrossTasks === undefined) return true
  return item.generalAcrossTasks === true && item.usage === 'proactive' && item.when === '' &&
    (item.kind === 'rule' || item.kind === 'preference') && isSemanticSlot(item.slot)
}

/** Only the internal reviewer can authorize reuse. The public proposal, a form
 * label and an existing memory are never evidence of the new claim's lifetime. */
export function reviewedRetention(value: unknown,
  claim: {kind: ClaimKind; usage: string; user_quote: string; when: string}, source: string, assistantContext?: UserSource['assistantContext']) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const { basis, cue, applicability, when, equivalentProposedWhen, contextUse, allTasksCue } = value as Record<string, unknown>
  const { kind, user_quote: quote, when: proposedWhen } = claim
  if (basis !== basisFor[kind] && basis !== 'explicit_memory') return
  if (typeof cue !== 'string' || !/[\p{L}\p{N}]/u.test(cue) || !quote.includes(cue)) return
  if (assistantContext && contextUse !== 'answer' && contextUse !== 'independent') return
  if (contextUse === 'answer' && !assistantContext) return
  const contextual = contextUse === 'answer' ? assistantContext : undefined
  const evidence = contextual ? { [reviewedContext]: contextual } : {}
  if (applicability === 'general' && (when === undefined || when === '')) {
    const proactive = claim.usage === 'proactive' && kind !== 'fact'
    if (contextual && proactive) {
      // A short answer supplies the choice. The reviewed exchange must also supply its all-task scope.
      if (typeof allTasksCue !== 'string' || !/[\p{L}\p{N}]/u.test(allTasksCue) ||
          (!contextual.text.includes(allTasksCue) && !quote.includes(allTasksCue)) ||
          (proposedWhen && proposedWhen !== allTasksCue)) return
    } else if (proposedWhen) return
    return { ...evidence, when: '', ...(proactive && { [reviewedGeneral]: true as const }) }
  }
  if (applicability !== 'conditional' || typeof when !== 'string' || when !== when.trim() ||
      !/[\p{L}\p{N}]/u.test(when) || (!quote.includes(when) && !contextual?.text.includes(when))) return
  // An existing verbatim restriction cannot be shortened, even if the reviewer
  // asserts equivalence. For a client paraphrase, require a separate comparison.
  if (when.includes(proposedWhen) ||
      (!source.includes(proposedWhen) && !contextual?.text.includes(proposedWhen) && equivalentProposedWhen === true))
    return { ...evidence, when }
}

export const assistantContextInstructions = `assistantContext is the immediately preceding assistant message. Use it to resolve what this reply is about. Name the supported object or task in topic (for example, 发布说明措辞). For every positive claim with assistantContext set retention.contextUse to "independent" if the user's words establish it alone, or "answer" if the user directly supplies the substantive value or choice in response to a question about an enduring attribute or recurring occasion. An answer about this draft, product copy, a handoff, or a proposed feature does not establish a standing user rule. Skip a bare agreement ("yes", "可以"), an ambiguous reply, or a choice merely suggested by the assistant. Never quote the assistant as user_quote, action, or retention.cue. For a proactive "answer" about a recurring occasion use applicability:"conditional" and quote the complete occasion in retention.when. If the exchange explicitly covers replies across unrelated tasks, use applicability:"general", omit when and copy the words establishing this scope verbatim into retention.allTasksCue (e.g. "以后所有回复"). Include every qualifier when interpreting scope: "all replies to support tickets" is conditional on support tickets. For personal facts or tastes without an instruction to act, choose on_demand. Preserve all limitations; never broaden a question about one task into a general preference. Example: "短一点" answers "这篇介绍要怎么改？" for that draft only. After "以后每次写项目介绍时，你希望用什么风格？" it can establish a choice conditional on "每次写项目介绍时".`

export const retentionInstructions = `Would the user's own words still establish this claim for a DIFFERENT deliverable in a future chat? Skip choices for this draft, its audience, format, later revisions or next steps, even if repeated. Skip ambiguous referents, examples, speculation, quoted speech, credentials and opt-outs. A project directory, existing memory, assistant suggestion or selected form label cannot establish lasting intent. Someone else's private details need explicit permission.
Every positive item needs retention:{basis,cue,applicability}. Choose stable_fact (enduring attribute or settled project fact), standing_preference (own lasting taste, aversion or recurring choice), standing_rule (recurring instruction), or explicit_memory (asked to retain). Copy a meaningful cue verbatim from user_quote: the assertion, words showing recurrence/preference, or typed answer to a verified factual question. Otherwise skip.
Choose usage separately. Durable personal tastes are searchable on_demand even without asking the assistant to act: “我一直喜欢靠窗的座位”. With no stated condition, use applicability:"general". Proactive means the assistant should act on the preference: use "conditional" for a recurring scene the user states (“每次替我订机票时”); use "general" only for assistant behavior across unrelated tasks (“无论我问什么，回答都简短”). Never turn the topic itself into an application trigger.
For conditional, copy the COMPLETE condition verbatim from user_quote to retention.when. Preserve every restriction and exception. When the proposed when is paraphrased, set retention.equivalentProposedWhen:true only if it is fully equivalent to that quote. Skip a conflicting or uncertain limit. “Use narration for this video” is one-off; “use narration for every tutorial video in this project” is conditional on “every tutorial video in this project”.`
