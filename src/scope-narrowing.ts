import { isDeepStrictEqual } from 'node:util'
import { skipsAutomaticMemory } from './automatic.ts'
import type { AccessDomain } from './domain.ts'
import type { Agent } from './host.ts'
import { isPersonalSlot } from './personal.ts'
import type { SemanticCandidate } from './semantic.ts'
import type { ProjectMemory } from './service.ts'
import { StoreError, type Ref, type Rule } from './store.ts'

type Agreement = Rule & { kind: 'rule' | 'preference'; semanticTopic: string }

function isAgreement(rule: Rule): rule is Agreement {
  return Boolean(rule.semanticTopic) && (rule.kind === 'rule' || rule.kind === 'preference')
}

/** Bind a follow-up such as "I meant this project" to the actual agreement from
 * the preceding turn. An assistant-supplied ID alone cannot authorize moving it. */
export function previousScopeAgreement(memory: ProjectMemory, agent: Agent, project: AccessDomain,
  ref: Ref, generation: number, turn: string): Agreement {
  const old = memory.current(memory.personal, ref.id)
  if (!old || old.source.sessionId !== agent.id || old.source.storeId !== memory.storeId(agent.session))
    throw new StoreError('target_not_found')
  if (old.rev !== ref.rev) throw new StoreError('stale_revision')
  if (!isPersonalSlot(old.slot) || !isAgreement(old) ||
      old.channel !== 'automatic' || old.pinned || old.usageOverride || old.sensitive || old.localException ||
      old.quoteType !== 'user_quote' || !old.evidence ||
      skipsAutomaticMemory([old.action, old.user_quote, old.when, old.exceptions, old.semanticTopic,
        old.subject, ...(old.keywords ?? [])].join('\n')))
    throw new StoreError('protected_revision')

  const starts = agent.session.snapshotEvents().slice(agent.session.inheritedEventCount)
    .filter(event => event.type === 'turn/start').slice(-2)
  if (starts.length !== 2 || String(starts[1].data.turn) !== turn || String(starts[0].data.turn) !== old.source.turnId)
    throw new StoreError('invalid_source')
  const prior = memory.proposalSources(agent, agent, project, old.source.turnId, generation)
  const span = old.evidence
  const block = prior.events.find(event => {
    const start = span.start - (event.offset ?? 0)
    return event.seq === old.source.seq && event.seq === span.seq && start >= 0 &&
      event.text.slice(start, start + span.end - span.start) === old.user_quote &&
      (!old.source.formSelection || event.formSelections?.some(option => isDeepStrictEqual(option, old.source.formSelection)))
  })
  if (prior.reason || !block) throw new StoreError(prior.reason ?? 'invalid_source')
  if (!memory.store.soleTurnAgreement([project.id, memory.personal.id], old.source, ref))
    throw new StoreError('ambiguous_topic')
  return old
}

/** Project the saved agreement. The second proposal supplies only a clarification,
 * never a new body, a new subject, or model-invented path restrictions. */
export function projectAgreement(old: Agreement): SemanticCandidate {
  return {
    scope: 'project', kind: old.kind, topic: old.semanticTopic,
    action: old.action, user_quote: old.user_quote, subject: old.subject, when: old.when,
    exceptions: old.exceptions, paths: old.paths, keywords: old.keywords ?? [],
    usage: old.usage ?? 'on_demand', sensitive: false, conflicts_with_repo_guidance: false,
  }
}
