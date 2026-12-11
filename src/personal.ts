import { createHash } from 'node:crypto'

export type PersonalSlot = `profile.topic.${string}`
export type MemorySlot = PersonalSlot | `project.topic.${string}`

export function normalizeLabel(label: string) {
  return label.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase()
}

export function validLabel(label: unknown): label is string {
  return typeof label === 'string' && label.length <= 80 && !/[\p{Cc}\p{Cf}]/u.test(label) && !!normalizeLabel(label)
}

export const subjectOwners = ['speaker', 'project', 'named', 'unspecified'] as const
export type SubjectOwner = typeof subjectOwners[number]
/** Canonical roles are selected by the model from the utterance. They survive a rename. */
export function subjectForOwner(owner: SubjectOwner, proposed?: string) {
  if (owner === 'speaker') return 'self'
  if (owner === 'project') return 'project'
  return owner === 'named' ? proposed : undefined
}

export function reviewedSubject(owner: unknown, proposed?: string, target?: { subject?: string }, explicit = false,
  named?: { subject: unknown; source: string[]; answerContext?: string; aliasQuote?: unknown }):
  { subject: string | undefined } | { reason: 'invalid_model_result' | 'subject_mismatch' } {
  const role = owner as SubjectOwner
  if (!subjectOwners.includes(role)) return { reason: 'invalid_model_result' }
  let subject = subjectForOwner(role, proposed)
  if (role === 'named') {
    if (!named || !validLabel(named.subject)) return { reason: 'invalid_model_result' }
    subject = named.subject.trim()
    const label = normalizeLabel(subject)
    if (label === 'self' || label === 'project' || !(named.source.some(text => normalizeLabel(text).includes(label)) ||
        normalizeLabel(named.answerContext ?? '').includes(label)))
      return { reason: 'subject_mismatch' }
    if (target && proposed && normalizeLabel(proposed) !== label) {
      // A candidate's name and the first model's label can differ. The user's own
      // wording must support the alias and the reviewer must cite that wording.
      const quote = named.aliasQuote
      if (explicit || typeof quote !== 'string' || !quote.trim() || !named.source.some(text => text.includes(quote)) ||
          ![label, normalizeLabel(proposed)].every(name => normalizeLabel(quote).includes(name)))
        return { reason: 'subject_mismatch' }
    }
  }
  if (!target) return { subject }
  const retained = normalizeLabel(target.subject ?? '')
  if (normalizeLabel(subject ?? '') === retained) return { subject: target.subject }
  return { reason: 'subject_mismatch' }
}

/** Subjects and topics are model-provided labels. Hash a tuple to avoid separator collisions. */
export function semanticSlot(scope: 'global' | 'project', topic: string, subject?: string,
  context?: { when: string; paths: string[] }): MemorySlot | undefined {
  if (!validLabel(topic) || (subject !== undefined && !validLabel(subject))) return
  const identity = JSON.stringify([subject === undefined ? null : normalizeLabel(subject), normalizeLabel(topic),
    ...(context && (context.when || context.paths.length) ? [context.when, [...context.paths].sort()] : [])])
  const key = createHash('sha256').update(identity).digest('hex')
  return scope === 'global' ? `profile.topic.${key}` : `project.topic.${key}`
}

export function isSemanticSlot(slot: unknown): slot is MemorySlot {
  return typeof slot === 'string' && /^(?:profile|project)\.topic\.[a-f0-9]{64}$/u.test(slot)
}

export function isPersonalSlot(slot: unknown): slot is PersonalSlot {
  return isSemanticSlot(slot) && slot.startsWith('profile.')
}

export const isMemorySlot = isSemanticSlot
