// Implements the tool-free model protocols for synthetic host tests only.
// The decisions below describe fixture scenarios. They are never loaded by the memory plugin.
'use strict'
const kinds = new Set(['project-memory-interpret', 'project-memory-guidance', 'project-memory-scope'])
function reviewKind(req) {
  const [message] = req.messages
  if (!kinds.has(message?.source?.kind)) return
  if (req.messages.length !== 1 || message.role !== 'user' || req.tools?.length ||
      message.content.length !== 1 || message.content[0].type !== 'text')
    throw Error('Malformed synthetic memory review request')
  return message.source.kind
}

const fixtureAliases = [
  ['archive tag','归档代号','资料归档代号'],
  ['integration checks','regression command','集成测试入口','回归命令','集成测试命令'],
]
const fixtureOwners = new Map([
  ['本人','speaker'], ['self','speaker'],
  ['本项目','project'], ['本仓库','project'], ['this repository','project'], ['project','project'],
])
function selectedValue(action, quote, tokens) {
  if (!tokens) return {action}
  const start = quote.indexOf(action), end = start + action.length
  let offset = 0, first
  for (const [index, token] of tokens) {
    if (offset === start) first = index
    offset += token.length
    if (first !== undefined && offset === end) return {span:[first,index]}
  }
  return {action}
}

// The scripted adapter supplies protocol evidence for its pre-labelled positive decisions.
function fixtureRetention(kind, quote, when) {
  const basis = {fact:'stable_fact', preference:'standing_preference', rule:'standing_rule'}[kind]
  const quotedCondition = {
    'running integration checks':'for integration checks in this repository',
    '运行这个项目的集成验证时':'这个项目的集成验证',
  }[when]
  if (quotedCondition && quote.includes(quotedCondition))
    return {basis, cue:quote, applicability:'conditional', when:quotedCondition, equivalentProposedWhen:true}
  return {basis, cue:quote, applicability:when ? 'conditional' : 'general', ...(when && {when})}
}

function fixtureInterpretation({index, source, assistantContext, proposal, candidates, evidenceTokens}, cases) {
  const quote = proposal.user_quote
  if (!source.includes(quote)) throw Error('Fixture received unbound proposal evidence')
  const expected = cases.get(quote) ?? {}
  if (expected.reason) return {index, decision:'skip', reason:expected.reason}
  const action = expected.action ?? (quote.includes(proposal.action) ? proposal.action : quote)
  if (!quote.includes(action)) throw Error('Fixture action must be an excerpt from the bound utterance')
  const owner = expected.owner ?? fixtureOwners.get(proposal.subject) ?? (proposal.subject ? 'named' : 'unspecified')
  const subject = owner === 'speaker' ? 'self' : owner === 'project' ? 'project' : owner === 'named' ? proposal.subject : undefined
  const kind = expected.kind ?? proposal.kind
  const proposedTopic = expected.topic ?? proposal.topic
  const aliases = fixtureAliases.find(names => names.includes(proposedTopic)) ?? [proposedTopic]
  const relevant = candidates.filter(item => item.subject === subject && item.kind === kind &&
    item.when === proposal.when && JSON.stringify(item.paths) === JSON.stringify(proposal.paths) && aliases.includes(item.topic))
  const target = proposal.replaces ? candidates.find(item => item.id === proposal.replaces.id) :
    relevant.length === 1 ? relevant[0] : undefined
  if (proposal.replaces && !target) return {index,decision:'skip',reason:'ambiguous_topic'}
  const topic = target && aliases.includes(target.topic) ? target.topic : proposedTopic
  const retention = fixtureRetention(kind, quote, proposal.when)
  if (assistantContext) retention.contextUse = 'independent'
  const claim = {index,owner,kind,topic, scope:expected.scope ?? proposal.scope, usage:expected.usage ?? proposal.usage,
    retention, ...(owner === 'named' && {subject:expected.subject ?? subject})}
  const value = kind === 'fact' ? selectedValue(action, quote, evidenceTokens) : {directive:action === quote ? true : action}
  if (expected.create || !target) return {...claim,decision:'create',...value}
  if (target.action === action) return {...claim,decision:'restate',target:target.id}
  return {...claim,decision:'replace',...value,target:target.id}
}

// All repository scenarios in the default headless fixtures use either unrelated rules
// or a repository explicitly permitting a local alternative for a single named task.
// A test of another conflict can provide an explicit per-document assessment.
function fixtureGuidance({documents, candidates}, assess) {
  return candidates.map(({candidate, files, ...proposal}) => ({candidate,
    assessments:files.map(file => {
      const document = documents.find(doc => doc.file === file)
      if (!document?.text.trim()) throw Error('Missing fixture guidance document')
      const local = document.text.split('\n').find(line => proposal.when && line.startsWith(proposal.when) && line.endsWith('允许本机等效替代。'))
      const expected = assess?.(proposal, document) ?? (local ? {relation:'local_alternative', quote:local} :
        {relation:'compatible', quote:document.text.trim().split('\n')[0].slice(0,480)})
      return {file,...expected}
    })}))
}

function *scriptedReview(req, {cases = new Map(), assess, log} = {}) {
  const kind = reviewKind(req)
  if (!kind) throw Error('Unrecognized synthetic memory side request')
  const input = JSON.parse(req.messages[0].content[0].text)
  let response
  if (kind === 'project-memory-scope') {
    response = input.source === '我指的是这个项目' && input.excerpt === input.source ?
      {decision:'narrow', target:input.previous.id, quote:input.excerpt} : {decision:'skip'}
  } else {
    response = {items:kind === 'project-memory-interpret' ? input.items.map(row => fixtureInterpretation(row, cases)) :
      fixtureGuidance(input, assess)}
  }
  log?.({type:'memory-side-model',kind,items:response.items?.length ?? 1})
  yield {type:'block-start',blockType:'text',index:0}
  yield {type:'block-end',index:0,block:{type:'text',text:JSON.stringify(response)}}
  yield {type:'finish',reason:{kind:'stop'}}
}
module.exports = {reviewKind, scriptedReview, fixtureRetention}
