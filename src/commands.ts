import { ProjectMemory, latestTurn, matches, publicRule, ruleFields } from './service.ts'
import { StoreError, type DraftItem } from './store.ts'
import { maintenanceCommand } from './maintenance.ts'
import { knowledgeCommand, isKnowledge } from './knowledge.ts'
import { exportCommand } from './sharing.ts'
import type { Agent, Host } from './host.ts'

const usage =
  'inbox · remember <动作或 JSON> · revise <ID@版本> <新动作或 JSON> · confirm <提案ID> <卡片版本> <摘要> all|选择数组 · reject <提案ID> <卡片版本> <摘要> · search [--hybrid|--semantic|--keyword] <查询> · read|source|why|forget|undo|clear-quote|pin|unpin <ID@版本> · usage <ID@版本> proactive|on_demand · status · fact|episode|reference|runbook|guard <JSON> · episode-stats <经历ID> · import [all|agents|claude|claude-memory] · import list · import undo <批次ID> · history [会话ID] · history import <旧会话ID> · backup [personal] · restore [personal] <备份ID> · clear <ID@版本> · export agents|skill <ID@版本> [名称] · export apply <预览凭据>'
export function parseRef(text: string) {
  const match = /^(mem-[a-z0-9-]+)(?:@([1-9]\d*))?$/i.exec(text)
  return match ? { id: match[1], rev: match[2] ? Number(match[2]) : undefined } : undefined
}
function manualFields(value: string, base?: DraftItem) {
  let updates: Partial<DraftItem> = { action: value.trim() }
  if (value.trim().startsWith('{')) updates = JSON.parse(value)
  const fields = base
    ? ruleFields(base)
    : { user_quote: '', when: '', action: '', paths: [], exceptions: '', conflicts_with_repo_guidance: false }
  return { ...fields, ...updates }
}
export function registerCommands(ctx: Host, memory: ProjectMemory, hostIssues: string[] = []) {
  ctx.commands!.register({
    name: 'project-memory',
    description: '查询和管理全局偏好、项目规则与知识',
    recordInput: false,
    input: { hint: usage },
    async handler({ agent, rawInput, commandId }) {
      try {
        const value = await run(memory, agent, rawInput.trim(), commandId, hostIssues)
        return { kind: 'success', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }
      } catch (error) {
        return { kind: 'error', text: error instanceof Error ? error.message : 'operation_failed' }
      }
    },
  })
}
async function run(memory: ProjectMemory, agent: Agent, input: string, commandId: string, hostIssues: string[]) {
  const [verb = '', ...rest] = input.split(/\s+/)
  const query = input.slice(verb.length).trim()
  const [identifier, revision, digest] = rest
  const mutate = [
    'confirm',
    'reject',
    'remember',
    'revise',
    'forget',
    'undo',
    'clear-quote',
    'pin',
    'unpin',
    'usage',
  ].includes(verb)
  let d = memory.rootDomain(agent, mutate)
  if (!verb || verb === 'help') return usage
  if (['history', 'backup', 'restore', 'clear'].includes(verb))
    return maintenanceCommand(memory, agent, verb, query)
  if (['fact', 'episode', 'episode-stats', 'reference', 'runbook', 'guard'].includes(verb))
    return knowledgeCommand(memory, agent, verb, query, commandId)
  if (verb === 'import') return memory.fileImport(agent, query, commandId)
  if (verb === 'export') return exportCommand(memory, agent, query)
  if (verb === 'inbox') return memory.view(agent).proposals.filter((p) => p.state === 'pending')
  if (verb === 'confirm' || verb === 'reject') {
    const p = memory.proposalOf(agent, identifier ?? '')?.p
    if (!p) throw new StoreError('not_found')
    // The render supplies the token. Never fill in a missing digest from the database.
    const choices = query.replace(/^\S+\s+\S+\s+\S+\s*/, '')
    const selections =
      verb === 'reject'
        ? []
        : choices === 'all'
          ? p.items.map((_, index) => ({ index }))
          : JSON.parse(choices)
    return memory.review(
      agent,
      { id: p.id, revision: Number(revision), digest, selections },
      verb === 'reject' ? 'reject' : choices === 'all' ? 'all' : undefined,
      'user_command',
    )
  }
  if (verb === 'search') {
    const flag = /^--(keyword|semantic|hybrid)(?:\s+|$)/.exec(query)
    return (
      await memory.search(
        agent,
        flag ? query.slice(flag[0].length) : query,
        flag?.[1] as 'hybrid' | 'keyword' | 'semantic' | undefined,
      )
    ).map(publicRule)
  }
  if (verb === 'status') {
    const { rules: status, proposals, needs_review } = memory.view(agent)
    return {
      memoryEnabled: memory.store.memoryEnabled(),
      hostIssues,
      embeddingLanguages: memory.retrieval.vectors.languages,
      rules: status,
      pending: proposals.filter((p) => p.state === 'pending').length,
      needs_review,
      withdrawn: memory.scopes(agent, d).flatMap((s) => memory.store.withdrawn(s.id, agent.id)),
    }
  }
  if (verb === 'remember')
    return memory.manual(agent, { turnId: Number(latestTurn(agent.session)), items: [manualFields(query)], userAuthored: true }, commandId)
  const ref = parseRef(identifier ?? '')
  // A query can locate a rule; mutations use the exact revision the person saw.
  if (!ref)
    return {
      matches: memory
        .visible(agent, d)
        .filter((r) => matches(r, query))
        .map((r) => ({ ...publicRule(r), ref: r.id + '@' + r.rev })),
      hint: usage,
    }
  d = memory.owner(agent, d, ref.id) ?? d
  if (verb === 'why' || verb === 'source') {
    const evidence = await memory.read(agent, ref.id, ref.rev, true)
    if (!memory.scopes(agent, memory.rootDomain(agent)).some(scope => scope.id === d.id))
      throw new StoreError('not_found')
    const rule = memory.current(d, ref.id, ref.rev)
    const visible = rule && 'quote' in evidence && evidence.rev === rule.rev && memory.canPublishEvidence(rule, evidence)
    if (verb === 'source') return visible ? evidence : { status: 'not_found' }
    const history = memory.store.history(d.id, ref.id)
    if (!history.length && !rule) throw new StoreError('not_found')
    return {
      rule: visible ? { ...publicRule(rule), ...evidence } : undefined,
      history,
    }
  }
  if (verb === 'read') return memory.read(agent, ref.id, ref.rev)
  if (ref.rev === undefined) throw new StoreError('expected_revision', '请使用卡片上显示的 ID@版本')
  if (verb === 'revise') {
    if (d.id === memory.personal.id)
      return '在管理记忆中编辑这条全局记忆，或在聊天里说明要更正的内容。'
    const old = memory.store.read(d.id, ref.id, ref.rev)
    if (!old) throw new StoreError('conflict')
    if (isKnowledge(old))
      return (
        '使用 /project-memory ' +
        old.kind +
        ' 并在 JSON 中传入 replace 字段 ' +
        identifier +
        ' 以更新结构化内容。'
      )
    const change = query.slice(identifier.length).trim()
    if (!change) throw new StoreError('invalid_item', '请在 ' + identifier + ' 之后写出新的动作，或一段 JSON。')
    const fields = manualFields(change, old)
    // The old quote authorized the old action. Default to a fresh manual receipt.
    fields.user_quote = ''
    return memory.manual(agent, { turnId: Number(latestTurn(agent.session)), items: [fields], userAuthored: true }, commandId, {
      id: ref.id,
      rev: ref.rev,
    })
  }
  if (verb === 'usage') return memory.manage(agent, verb, { ...ref, usage: rest[1] })
  if (['undo', 'forget', 'clear-quote', 'pin', 'unpin'].includes(verb))
    return memory.manage(agent, verb, ref)
  throw new StoreError('invalid_command', usage)
}
