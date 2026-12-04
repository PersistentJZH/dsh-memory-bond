import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readSync, statSync } from 'node:fs'
import { bashScope, literalBashCommand } from './command-scope.ts'
import { cleanRelative, projectPath, scopedPath, projectRelative, type AccessDomain } from './domain.ts'
import type { Agent } from './host.ts'
import type { ProjectMemory } from './service.ts'
import { StoreError, type DraftItem, type Ref, type Rule } from './store.ts'
import { isSemanticSlot } from './personal.ts'
import { notifyUI } from './ui.ts'

export { readTicket, registerKnowledge } from './knowledge-hooks.ts'

export const knowledgeKinds = ['fact', 'episode', 'reference', 'runbook', 'guard'] as const
type Kind = (typeof knowledgeKinds)[number]
type Obj = Record<string, unknown>
interface Anchor {
  path: string
  symbol?: string
  digest: string
}
export interface CommandMatch {
  tool: 'bash'
  command: string
  workdir: string
}
export interface RunProof {
  callId: string
  sessionId: string
  storeId: string
  timestamp: number
  command: string
  workdir: string
  exitCode: 0
  verifiedRevision: Ref
}
interface Knowledge {
  verification:
    'anchored' | 'unverified' | 'pointer' | 'observed_success' | 'user_reported' | 'user_confirmed'
  anchors: Anchor[]
  source?: string
  steps?: {
    locate?: string
    diagnose: string
    repair: string
    verify: string
    workdir: string
    basis: string
  }
  proof?: RunProof
  match?: CommandMatch
  failure?: CommandMatch
  trigger?: { command?: string; workdir?: string; text?: string }
}
type KnowledgeRow = DraftItem & { kind: Kind; knowledge: Knowledge }
export function isKnowledge(item: Pick<DraftItem, 'kind' | 'slot'>): item is KnowledgeRow {
  return !isSemanticSlot(item.slot) && knowledgeKinds.some((kind) => kind === item.kind)
}
export const knowledgeDetails = (row: DraftItem) => (isKnowledge(row) ? { knowledge: row.knowledge } : {})
const invalid = (reason = 'invalid_knowledge'): never => {
  throw new StoreError(reason)
}

function object(value: unknown, keys: string[]): Obj {
  if (
    !value ||
    Array.isArray(value) ||
    typeof value !== 'object' ||
    Object.keys(value).some((key) => !keys.includes(key))
  )
    invalid()
  return value as Obj
}
function field(value: unknown, max = 1500): string {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > max ||
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(value)
  )
    throw new StoreError('invalid_knowledge')
  return value.trim()
}

const maxFile = 2 * 1024 * 1024
interface AnchorContents {
  digest: string
  symbols?: ReadonlySet<string>
}
// A validation pass is synchronous. Discard its file observations before an await or a
// second authority check, and bound retained symbol sets for searches across many files.
export type AnchorCache = Map<string, AnchorContents>

/** Bound both the initial open and the bytes read, including a concurrently growing file. */
function readAnchor(file: string, withSymbols: boolean): AnchorContents {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
  try {
    const stats = fstatSync(fd)
    if (!stats.isFile() || stats.size > maxFile) invalid('invalid_anchor')
    const bytes = Buffer.alloc(stats.size + 1)
    let n = 0
    while (n < bytes.length) {
      const read = readSync(fd, bytes, n, bytes.length - n, n)
      if (!read) break
      n += read
    }
    const data = bytes.subarray(0, n)
    if (n !== stats.size || data.includes(0)) invalid('invalid_anchor')
    return {
      digest: createHash('sha256').update(data).digest('hex'),
      symbols: withSymbols ? new Set(data.toString('utf8').match(/[$\p{L}_][$\p{L}\p{N}_]*/gu)) : undefined,
    }
  } finally {
    closeSync(fd)
  }
}

function anchor(domain: AccessDomain, spec: unknown, cache?: AnchorCache): Anchor {
  const a = object(spec, ['path', 'symbol', 'digest'])
  const path = cleanRelative(field(a.path, 768))
  const symbol = a.symbol === undefined ? undefined : field(a.symbol, 160)
  if (symbol && !/^[$\p{L}_][$\p{L}\p{N}_]*$/u.test(symbol)) invalid('invalid_symbol')
  const file = projectPath(domain, path)
  let entry = cache?.get(file)
  if (!entry || (symbol && !entry.symbols)) {
    entry = readAnchor(file, !!symbol)
    if (cache && cache.size >= 32 && !cache.has(file)) cache.delete(cache.keys().next().value!)
    cache?.set(file, entry)
  }
  if (symbol && !entry.symbols?.has(symbol)) invalid('symbol_missing')
  if (a.digest !== undefined && a.digest !== entry.digest) invalid('anchor_changed')
  return { path, ...(symbol ? { symbol } : {}), digest: entry.digest }
}

/** A live bash call resolves an omitted/relative workdir against the session's current
 *  directory (scopedPath's own default base), not the project root, so a freshly drafted
 *  match/steps/trigger must anchor to that same base to ever compare equal later. `base`
 *  lets knowledgeValid() re-check an already-stored (always root-relative) value against
 *  the root instead, since that string is no longer "here", it is a fixed location. */
function workdir(domain: AccessDomain, value: unknown, base: string): string {
  try {
    const path = scopedPath(domain, cleanRelative(field(value ?? '.', 768)), base)
    if (!statSync(path).isDirectory()) invalid('invalid_workdir')
    return projectRelative(domain.root, path) || '.'
  } catch {
    return invalid('invalid_workdir')
  }
}

function commandMatch(domain: AccessDomain, input: unknown, base = domain.cwd): CommandMatch {
  const m = object(input, ['tool', 'command', 'workdir'])
  if (m.tool !== undefined && m.tool !== 'bash') invalid('invalid_match')
  const directory = workdir(domain, m.workdir, base)
  const command = field(m.command, 512)
  if (command !== literalBashCommand(command) || !bashScope(domain, command, projectPath(domain, directory)))
    invalid('invalid_match')
  return { tool: 'bash', command, workdir: directory }
}

function sourcePointer(domain: AccessDomain, input: unknown) {
  const source = field(input, 1500)
  if (/^[a-z][\w+.-]*:/i.test(source)) {
    let url: URL
    try {
      url = new URL(source)
    } catch {
      return invalid('invalid_reference')
    }
    if (url.protocol !== 'https:' || url.username || url.password || !url.hostname)
      invalid('invalid_reference')
    return url.href
  }
  const path = cleanRelative(source)
  if (!statSync(projectPath(domain, path)).isFile()) invalid('invalid_reference')
  return path
}

function steps(domain: AccessDomain, input: unknown, base = domain.cwd): NonNullable<Knowledge['steps']> {
  const s = object(input, ['locate', 'diagnose', 'repair', 'verify', 'workdir', 'basis'])
  return {
    ...(s.locate !== undefined ? { locate: field(s.locate) } : {}),
    diagnose: field(s.diagnose),
    repair: field(s.repair),
    verify: field(s.verify),
    workdir: workdir(domain, s.workdir, base),
    basis: field(s.basis),
  }
}

export function knowledgeValid(domain: AccessDomain, row: DraftItem, cache?: AnchorCache): { ok: boolean; reason?: string } {
  if (!isKnowledge(row)) return { ok: true }
  try {
    const k = row.knowledge
    if (
      !k ||
      !Array.isArray(k.anchors) ||
      k.anchors.length > 12 ||
      (['fact', 'runbook'].includes(row.kind) && !k.anchors.length)
    )
      invalid('invalid_anchors')
    for (const a of k.anchors) {
      if (!a.digest || !/^[a-f0-9]{64}$/u.test(a.digest)) invalid('invalid_anchor')
      anchor(domain, a, cache)
    }
    if (row.kind === 'reference') sourcePointer(domain, k.source)
    // These fields are already stored root-relative; re-check them against the root,
    // not wherever this call happens to be, since that is unrelated to where the row lives.
    if (row.kind === 'episode' && k.failure) commandMatch(domain, k.failure, domain.root)
    if (row.kind === 'guard') {
      if (k.verification !== 'user_confirmed') invalid('unconfirmed_guard')
      commandMatch(domain, k.match, domain.root)
    }
    if (row.kind === 'runbook') {
      const s = steps(domain, k.steps, domain.root)
      if (
        k.verification === 'observed_success' &&
        (!k.proof ||
          k.proof.exitCode !== 0 ||
          s.verify !== k.proof.command ||
          s.workdir !== k.proof.workdir ||
          !k.proof.storeId ||
          !k.proof.callId ||
          !k.proof.verifiedRevision?.id ||
          !Number.isSafeInteger(k.proof.verifiedRevision.rev))
      )
        invalid('invalid_runbook_proof')
    }
    return { ok: true }
  } catch (e) {
    return { ok: false, reason: e instanceof StoreError ? e.code : 'anchor_unavailable' }
  }
}

/** These receipts originate only in the native tools/result hook; stdin and model output are never proof. */
interface Observed {
  domain: string
  root: string
  data: Omit<RunProof, 'verifiedRevision'>
  revisions: { ref: Ref; basis: string }[]
}
export function runbookBasis(row: KnowledgeRow) {
  return JSON.stringify([row.action, row.when, row.knowledge.anchors, row.knowledge.steps])
}
const receipts = new WeakMap<Agent, Map<string, Observed>>()
export function recordSuccess(
  agent: Agent,
  d: AccessDomain,
  data: Observed['data'],
  revisions: Observed['revisions'],
) {
  let entries = receipts.get(agent)
  if (!entries) receipts.set(agent, (entries = new Map()))
  entries.set(data.callId, { domain: d.id, root: d.root, data, revisions })
  if (entries.size > 128) entries.delete(entries.keys().next().value!)
}

export function buildKnowledgeDraft(
  domain: AccessDomain,
  kind: Kind,
  query: Obj,
  agent: Agent,
  storeId: string,
  replace?: Ref,
): KnowledgeRow {
  const allowed = [
    'action',
    'when',
    'anchors',
    'replace',
    ...(kind === 'reference' ? ['source'] : []),
    ...(kind === 'episode' ? ['failure'] : []),
    ...(kind === 'runbook' ? ['steps', 'verificationCallId'] : []),
    ...(kind === 'guard' ? ['match', 'confirm'] : []),
    ...(['runbook', 'fact', 'reference'].includes(kind) ? ['trigger'] : []),
  ]
  object(query, allowed)
  const action = field(query.action),
    when = query.when === undefined ? '' : field(query.when, 500)
  const anchorSpecs = query.anchors ?? []
  if (!Array.isArray(anchorSpecs) || anchorSpecs.length > 12) throw new StoreError('invalid_anchors')
  let anchors: Anchor[]
  try {
    anchors = anchorSpecs.map((a) => anchor(domain, a))
  } catch (e) {
    throw e instanceof StoreError ? e : new StoreError('anchor_unavailable')
  }
  const k: Knowledge = { anchors, verification: 'unverified' }
  if (kind === 'fact') k.verification = 'anchored'
  if (kind === 'episode' && query.failure !== undefined) k.failure = commandMatch(domain, query.failure)
  if (kind === 'reference') {
    try {
      k.source = sourcePointer(domain, query.source)
    } catch (e) {
      throw e instanceof StoreError ? e : new StoreError('invalid_reference')
    }
    k.verification = 'pointer'
  }
  if (kind === 'guard') {
    if (query.confirm !== true || when) invalid('explicit_guard_confirmation_required')
    k.match = commandMatch(domain, query.match)
    k.verification = 'user_confirmed'
  }
  if (kind === 'runbook') {
    k.steps = steps(domain, query.steps)
    k.verification = 'user_reported'
    if (query.verificationCallId !== undefined) {
      const callId = field(query.verificationCallId, 250)
      const observation = receipts.get(agent)?.get(callId)
      if (
        !observation ||
        observation.domain !== domain.id ||
        observation.root !== domain.root ||
        observation.data.storeId !== storeId ||
        observation.data.command !== k.steps.verify ||
        observation.data.timestamp < Date.now() - 30 * 60_000
      )
        throw new StoreError('verification_missing')
      const bound = observation.revisions.some(
        ({ ref, basis }) =>
          replace?.id === ref.id &&
          replace.rev === ref.rev &&
          basis === JSON.stringify([action, when, anchors, k.steps]),
      )
      if (!replace || !bound) invalid('verification_missing')
      // A receipt proves one real run, for the one revision it is redeemed against.
      // An unrelated row that merely shares the same (verify, workdir) signature
      // must not also be able to cash it in as its own observed_success.
      receipts.get(agent)?.delete(callId)
      k.verification = 'observed_success'
      k.proof = { ...observation.data, verifiedRevision: replace! }
    }
  }
  if (query.trigger !== undefined) {
    const t = object(query.trigger, ['command', 'workdir', 'text'])
    if ((!t.command && !t.text) || (t.workdir !== undefined && !t.command)) invalid('invalid_trigger')
    k.trigger = {}
    if (t.command !== undefined) {
      const { command, workdir } = commandMatch(domain, { command: t.command, workdir: t.workdir })
      Object.assign(k.trigger, { command, workdir })
    }
    if (t.text !== undefined) {
      const text = field(t.text, 160)
      if (text.length < 3) invalid('invalid_trigger')
      k.trigger.text = text
    }
  }
  const row: KnowledgeRow = {
    kind,
    knowledge: k,
    action,
    when,
    user_quote: '',
    exceptions: '',
    conflicts_with_repo_guidance: false,
    paths: [...new Set(anchors.map((a) => a.path))],
  }
  const status = knowledgeValid(domain, row)
  if (!status.ok) invalid(status.reason)
  return row
}

export function reviseKnowledge(domain: AccessDomain, old: Rule, action: string): DraftItem {
  if (!isKnowledge(old)) throw new StoreError('invalid_knowledge')
  const status = knowledgeValid(domain, old)
  if (!status.ok) invalid(status.reason)
  let k = old.knowledge
  if (old.kind === 'runbook' && k.proof && old.action !== field(action)) {
    const { proof: _prior, ...rest } = k
    k = { ...rest, verification: 'user_reported' }
  }
  return {
    kind: old.kind,
    knowledge: k,
    action: field(action),
    when: old.when,
    paths: [...old.paths],
    user_quote: '',
    exceptions: old.exceptions,
    conflicts_with_repo_guidance: false,
  }
}

export function knowledgeCommand(
  memory: ProjectMemory,
  agent: Agent,
  verb: string,
  input: string,
  commandId: string,
) {
  const d = memory.rootDomain(agent, verb !== 'episode-stats')
  if (d.id === memory.personal.id) invalid('project_required')
  if (verb === 'episode-stats') {
    if (!/^mem-[a-f\d-]{36}$/iu.test(input)) invalid('invalid_id')
    return memory.store.episodeStats(d.id, input)
  }
  if (!knowledgeKinds.some((kind) => kind === verb) || !commandId || input.length > 24_000) invalid()
  let json: Obj
  try {
    json = JSON.parse(input)
  } catch {
    return invalid('expected_knowledge_json')
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) invalid()
  const events = agent.session.snapshotEvents().slice(agent.session.inheritedEventCount)
  const event = events.findLast(
    (e) =>
      e.type === 'command/run' &&
      (e.data as { commandId?: string }).commandId === commandId &&
      e.data.name === 'project-memory' &&
      e.data.source?.kind === 'user',
  )
  if (!event) throw new StoreError('invalid_source')
  let replace: Ref | undefined
  if (json.replace !== undefined) {
    const ref = /^(mem-[a-f\d-]+)@([1-9]\d*)$/iu.exec(field(json.replace, 100))
    if (!ref || !Number.isSafeInteger(+ref[2])) throw new StoreError('expected_revision')
    replace = { id: ref[1], rev: +ref[2] }
    if (memory.store.read(d.id, replace.id, replace.rev)?.kind !== verb) throw new StoreError('conflict')
  }
  const storeId = memory.storeId(agent.session)
  const item = buildKnowledgeDraft(d, verb as Kind, json, agent, storeId, replace)
  const turnId = String(events.findLast((e) => e.seq <= event.seq && e.type === 'turn/start')?.data.turn ?? 0)
  const receipt = memory.store.commitManual(
    d.id,
    agent.id,
    { storeId, sessionId: agent.id, turnId, seq: event.seq, origin: 'manual' },
    item,
    replace,
    'user_command',
  )
  notifyUI(memory.ctx, agent.id)
  return receipt
}
