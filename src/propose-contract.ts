import { prompts, type PromptLanguage } from './prompt-copy.ts'

export function proposalContract(language: PromptLanguage) {
  const copy = prompts[language]
  return {
    description: copy.propose,
    parameters: {
      type: 'object', additionalProperties: false, required: ['items'],
      properties: {
        items: {
          type: 'array', minItems: 1, maxItems: 32,
          items: {
            type: 'object', additionalProperties: false, required: ['scope', 'action'],
            anyOf: [{ required: ['replaces'] }, { required: ['kind', 'topic'] }],
            properties: {
              user_quote: { type: 'string', minLength: 1, maxLength: 480, description: copy.user_quote },
              action: { type: 'string', minLength: 1, maxLength: 480, description: copy.action },
              scope: { type: 'string', enum: ['global', 'project'], description: copy.scope },
              kind: { type: 'string', enum: ['fact', 'preference', 'rule'] },
              topic: { type: 'string', minLength: 1, maxLength: 80, description: copy.topic },
              subject: { type: 'string', minLength: 1, maxLength: 80, description: copy.subject },
              usage: { type: 'string', enum: ['proactive', 'on_demand'], description: copy.usage },
              keywords: { type: 'array', maxItems: 8, items: { type: 'string', minLength: 1, maxLength: 40 }, description: copy.keywords },
              sensitive: { type: 'boolean', description: copy.sensitive },
              replaces: {
                type: 'object', additionalProperties: false, required: ['id', 'rev'],
                description: copy.replaces,
                properties: { id: { type: 'string' }, rev: { type: 'integer', minimum: 1 } },
              },
              when: { type: 'string', maxLength: 480, description: copy.when },
              exceptions: { type: 'string', maxLength: 480, description: copy.exceptions },
              paths: { type: 'array', maxItems: 64, items: { type: 'string', maxLength: 1024 }, description: copy.paths },
            },
          },
        },
      },
    },
  }
}

/** Include the host's verdict in the tool result seen immediately before the assistant replies. */
export function proposalReply(result: object, language: PromptLanguage) {
  const copy = prompts[language]
  const skipped = 'results' in result && Array.isArray(result.results) && result.results.some(item => item?.status === 'skipped')
  const confirmed = 'confirmedIndices' in result && Array.isArray(result.confirmedIndices) && result.confirmedIndices.length > 0
  if (confirmed && !skipped) return result
  return { ...result, ...(!confirmed && {notice:copy.unconfirmed}), ...(skipped && {guidance:copy.write}) }
}
