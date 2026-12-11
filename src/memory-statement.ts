import type { PromptLanguage } from './prompt-copy.ts'

/** Display a reviewed claim using only the fields on its current revision. Also
 * embedded in the browser bundle, so this function must be self-contained. */
export function memoryStatement(row: {
  action?: string; statement?: string; topic?: string; subject?: string; kind?: string; when?: string; exceptions?: string; knowledge?: unknown
}, language: PromptLanguage, forAssistant = false): string {
  const action = row.action?.trim() ?? ''
  if (!action) return ''
  // Runbooks and guards have separately managed conditions and verification.
  // Editing the body must not fold either of those fields into the instruction.
  if (row.knowledge && !forAssistant) return action
  const zh = language === 'zh'
  const statement = row.statement?.trim()
  if (statement) {
    if (forAssistant && row.subject === 'self' && /我|\b(?:I|my|me)\b/iu.test(statement))
      return zh ? '用户的记忆：「' + statement + '」' : 'The user’s memory: “' + statement + '”'
    return statement
  }
  const rawTopic = row.topic?.trim() ?? ''
  const key = rawTopic.toLowerCase().replace(/[_-]+/gu, ' ')
  let topic = rawTopic
  if (/^(?:name|full name|姓名|名字)$/u.test(key)) topic = zh ? '姓名' : 'name'
  else if (/^(?:birth date|date of birth|出生日期)$/u.test(key)) topic = zh ? '出生日期' : 'date of birth'
  else if (/^(?:birthday|生日)$/u.test(key)) topic = zh ? '生日' : 'birthday'
  else if (/^(?:preferred name|称呼)$/u.test(key)) topic = zh ? '称呼' : 'preferred name'
  else if (/^[a-z]+(?:_[a-z]+)+$/u.test(rawTopic)) topic = key

  const self = row.subject === 'self'
  const subject = self ? (zh ? (forAssistant ? '用户' : '你') : (forAssistant ? 'the user' : 'you'))
    : row.subject === 'project' ? (zh ? '本项目' : 'this project') : row.subject?.trim()
  const possessive = self && !zh && !forAssistant ? 'your' : subject && (zh ? subject + '的' : subject + '’s')
  const attribute = possessive && topic ? possessive + (zh ? '' : ' ') + topic : topic
  const joinValue = (lead: string) => lead + (zh && !/^[\p{Script=Latin}\d]/u.test(action) ? '' : ' ') + action
  const sentenceStart = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)
  const wording = action.normalize('NFKC').toLowerCase()
  const selfReport = self && ((row.kind === 'preference' && action.startsWith('我')) ||
    /^(?:我(?:的.+?[是叫为]|叫|是|出生|偏好|喜欢|习惯|希望)|my\s.+?\b(?:is|are|was|were)\b|i(?:\s|['’]))/iu.test(action))
  const mentionsTopic = rawTopic && wording.includes(rawTopic.normalize('NFKC').toLowerCase())
  const attributeStated = mentionsTopic && /\b(?:is|are|was|changed to)\b|是|为|叫|用/iu.test(action)
  const preferredNameValue = self && /^(?:preferred name|称呼)$/u.test(key) &&
    !/\b(?:call|name|address|refer)\b|称呼|叫我|名[字称]/iu.test(action)
  let body = action
  if (selfReport) {
    // Keep an already complete personal statement intact. The model needs to
    // distinguish the speaker's original first person from its own.
    const identifiesAttribute = (/^(?:name|full name|姓名|名字)$/u.test(key) && /^(?:我叫|my name is)/iu.test(action))
      || (/^(?:birthday|birth date|date of birth|生日|出生日期)$/u.test(key) && /^(?:我出生|i was born)/iu.test(action))
    const statement = forAssistant ? (zh ? '用户说「' + action + '」' : 'the user says “' + action + '”') : action
    body = topic && !mentionsTopic && !identifiesAttribute
      ? (zh ? '关于' + topic + '，' : 'Regarding ' + topic + ', ') + statement
      : forAssistant && !zh ? sentenceStart(statement) : statement
  } else if (attribute && !attributeStated && (row.kind === 'fact' || preferredNameValue)) {
    body = joinValue(zh ? attribute + '是' : sentenceStart(attribute) + ' is')
  } else if (topic && !mentionsTopic) {
    if (self && row.kind === 'preference') {
      if (zh && /\p{Script=Han}/u.test(action)) {
        // Older profiles may only have a conversational answer. Keep negations
        // and qualifiers while dropping trailing conversational particles.
        const preference = action.replace(/(一点|一些)(?:的)?就(?:行|好)(?=[，,。.!！?？]|$)/gu, '$1')
          .replace(/(不要[^，,。.!！?？]{1,20}太\p{Script=Han}{1,2})的(?=[，,。.!！?？]|$)/gu, '$1')
        body = '在' + topic + '上，' + (forAssistant ? '用户' : '我') + '希望' + preference
        if (!/[。！？.!?]$/u.test(body)) body += '。'
      } else {
        body = zh ? '关于' + topic + '，' + subject + '的偏好是「' + action + '」'
          : (forAssistant ? 'The user’s' : 'My') + ' preference for ' + topic + ': ' + action
      }
    } else {
      const context = subject && !self && row.subject !== 'project' ? attribute : topic
      body = zh ? '关于' + context + '，' + action : 'For ' + context + ', ' + action
    }
  } else if (subject && !self && row.subject !== 'project' && !wording.includes(subject.toLowerCase())) {
    body = zh ? '关于' + subject + '，' + action : 'For ' + subject + ', ' + action
  }

  const when = row.when?.trim()
  if (when) {
    // A noun appearing in the action (e.g. "release notes") does not establish
    // the trigger ("release"). Only elide an explicit temporal clause.
    const trigger = /^(?:when|while|before|after|during|if|unless)\b|(?:时|前|后|期间)$/iu.test(when)
    if (!trigger || !wording.includes(when.normalize('NFKC').toLowerCase())) {
      const condition = trigger ? sentenceStart(when) : zh ? '在' + when + '时' : 'For ' + when
      body = condition + (zh ? '，' : ', ') + body
    }
  }
  const exception = row.exceptions?.trim()
  if (exception && !(/except|unless|例外|除非|除外/iu.test(action) && wording.includes(exception.toLowerCase()))) {
    body += (zh ? '（例外：' : ' (exception: ') + exception + (zh ? '）' : ')')
  }
  return body
}
