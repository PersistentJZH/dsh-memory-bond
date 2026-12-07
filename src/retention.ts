import { isSemanticSlot } from './personal.ts'

type ClaimKind = 'rule' | 'preference' | 'fact'

const basisFor = { rule: 'standing_rule', preference: 'standing_preference', fact: 'stable_fact' }
// This attestation travels with in-process reviewer results. A JSON tool call
// cannot supply it, including when a client submits its own retention verdict.
export const reviewedGeneral = Symbol('reviewed general agreement')

export function validGeneralApplicability(item: Record<string, unknown>) {
  if (item.generalAcrossTasks === undefined) return true
  return item.generalAcrossTasks === true && item.usage === 'proactive' && item.when === '' &&
    (item.kind === 'rule' || item.kind === 'preference') && isSemanticSlot(item.slot)
}

/** Only the internal reviewer can authorize reuse. The public proposal, a form
 * label and an existing memory are never evidence of the new claim's lifetime. */
export function reviewedRetention(value: unknown,
  claim: {kind: ClaimKind; usage: string; user_quote: string; when: string}, source: string) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const { basis, cue, applicability, when, equivalentProposedWhen } = value as Record<string, unknown>
  const { kind, user_quote: quote, when: proposedWhen } = claim
  if (basis !== basisFor[kind] && basis !== 'explicit_memory') return
  if (typeof cue !== 'string' || !/[\p{L}\p{N}]/u.test(cue) || !quote.includes(cue)) return
  if (applicability === 'general' && !proposedWhen && (when === undefined || when === ''))
    return { when: '', ...(claim.usage === 'proactive' && kind !== 'fact' && { [reviewedGeneral]: true as const }) }
  if (applicability !== 'conditional' || typeof when !== 'string' || when !== when.trim() ||
      !/[\p{L}\p{N}]/u.test(when) || !quote.includes(when)) return
  // An existing verbatim restriction cannot be shortened, even if the reviewer
  // asserts equivalence. For a client paraphrase, require a separate comparison.
  if (when.includes(proposedWhen) || (!source.includes(proposedWhen) && equivalentProposedWhen === true)) return { when }
}

export const retentionInstructions = `Would the user's own words still establish this claim for a DIFFERENT deliverable in a future chat? Skip choices for this draft, its audience, format, later revisions or next steps, even if repeated. Skip ambiguous referents, examples, speculation, quoted speech, credentials and opt-outs. A project directory, existing memory, assistant suggestion or selected form label cannot establish lasting intent. Someone else's private details need explicit permission.
Every positive item needs retention:{basis,cue,applicability}. Choose stable_fact (enduring attribute or settled project fact), standing_preference (own lasting taste, aversion or recurring choice), standing_rule (recurring instruction), or explicit_memory (asked to retain). Copy a meaningful cue verbatim from user_quote: the assertion, words showing recurrence/preference, or typed answer to a verified factual question. Otherwise skip.
Choose usage separately. Durable personal tastes are searchable on_demand even without asking the assistant to act: “我一直喜欢靠窗的座位”. With no stated condition, use applicability:"general". Proactive means the assistant should act on the preference: use "conditional" for a recurring scene the user states (“每次替我订机票时”); use "general" only for assistant behavior across unrelated tasks (“无论我问什么，回答都简短”). Never turn the topic itself into an application trigger.
For conditional, copy the COMPLETE condition verbatim from user_quote to retention.when. Preserve every restriction and exception. When the proposed when is paraphrased, set retention.equivalentProposedWhen:true only if it is fully equivalent to that quote. Skip a conflicting or uncertain limit. “Use narration for this video” is one-off; “use narration for every tutorial video in this project” is conditional on “every tutorial video in this project”.`
