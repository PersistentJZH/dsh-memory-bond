import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { delimiter, dirname, join, posix } from 'node:path'
import { branchOfCached, cleanRelative, inside, projectPath, projectRelative, type AccessDomain } from './domain.ts'
import { actionInDomain, bashScope, literalActionCommand } from './command-scope.ts'
import { currentGuidance, inspectGuidance, type Guidance, type LoadedGuidance } from './guidance.ts'
import type { ImportFile } from './file-import.ts'
import type { SubmittedOption } from './question-answers.ts'
import { SignatureCache } from './cache.ts'

export * from './domain.ts'
export * from './command-scope.ts'
export * from './index-policy.ts'
export type { Guidance, LoadedGuidance } from './guidance.ts'
export interface ProposalFields {
  action: string
  when: string
  exceptions: string
  paths: string[]
  user_quote: string
  conflicts_with_repo_guidance: boolean
}
export interface UserSource {
  domainId: string
  storeId: string
  sessionId: string
  seq: number
  text: string
  block?: number
  offset?: number
  /** The host-verified form question labels the answer. Only text is quotable. */
  question?: string
  /** Neighboring assistant text is context, never a user quote. */
  assistantContext?: { seq: number; text: string }
  formSelections?: SubmittedOption[]
  /** Preserve the profile choice in effect when this message was received. */
  memoryGeneration?: number | null
  /** A bound answer vetoed memory for its turn. No part of that answer is exposed. */
  refused?: true
}
export interface MachineConditions {
  present: string[]
  absent: string[]
}
export interface LocalException {
  commands?: MachineConditions
  environment: string
  scope: string
  machine: string
}
interface Source {
  assistantContextSeq?: number
  formSelection?: SubmittedOption
  seq: number
  start: number
  end: number
  storeId: string
  sessionId: string
  block?: number
}
interface Target {
  path: string
  name: string
  dialect: 'make' | 'just'
}
interface HardConditions {
  files?: string[]
  targets?: Target[]
  branch?: string
}
interface Conditions extends ProposalFields {
  guidance?: Guidance
  hard?: HardConditions
  localException?: LocalException
  slot?: string
  source?: Source
  evidence?: { seq: number; start: number; end: number }
  actionInferred?: boolean
  provenance?: 'user_quote' | 'manual' | 'edited'
}
export interface EnrichedItem extends Conditions {
  guidance: Guidance
  hard: HardConditions
  actionInferred: boolean
  provenance: 'user_quote' | 'manual' | 'edited'
  [key: string]: unknown
}

const fields = [
  'action',
  'when',
  'exceptions',
  'paths',
  'user_quote',
  'conflicts_with_repo_guidance',
] as const
const record = (x: unknown): x is Record<string, unknown> =>
  Boolean(x) && typeof x === 'object' && !Array.isArray(x)

function fieldsOf(raw: unknown): ProposalFields {
  if (!record(raw) || Object.keys(raw).some((k) => !fields.some((f) => f === k)))
    throw new Error('invalid_input')
  for (const k of ['action', 'when', 'exceptions', 'user_quote'] as const) {
    if (typeof raw[k] !== 'string' || raw[k].length > 4096 || raw[k].includes('\0'))
      throw new Error('invalid_input')
  }
  if (
    typeof raw.conflicts_with_repo_guidance !== 'boolean' ||
    !Array.isArray(raw.paths) ||
    raw.paths.length > 64 ||
    raw.paths.some((p) => typeof p !== 'string' || p.length > 1024) ||
    !(raw.action as string).trim()
  )
    throw new Error('invalid_input')
  const clean = (k: string): string => (raw[k] as string).trim()
  return {
    action: clean('action'),
    when: clean('when'),
    exceptions: clean('exceptions'),
    user_quote: raw.user_quote as string,
    conflicts_with_repo_guidance: raw.conflicts_with_repo_guidance,
    paths: [...new Set(raw.paths.map(cleanRelative))].sort(),
  }
}

function redact(quote: string): string {
  return quote
    .replace(/-----BEGIN [^\n-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\n-]*PRIVATE KEY-----|$)/gu, '[已脱敏]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|AKIA[A-Z0-9]{16})\b/gu, '[已脱敏]')
    .replace(
      /(\b(?:password|passwd|api[_ -]?key|access[_ -]?token|authorization)\s*[:=]\s*)(?:Bearer\s+)?[^\s,，。;；]+/giu,
      '$1[已脱敏]',
    )
}

// Static anchors recognize literal single-target invocations. No command from a rule or Makefile is executed.
function simpleTarget(action: string): { dialect: 'make' | 'just'; name: string } | undefined {
  const literal = literalActionCommand(action)?.match(/^(make|just) ([a-zA-Z0-9][\w.-]*)$/u)
  return literal ? { dialect: literal[1] as 'make' | 'just', name: literal[2] } : undefined
}

function hardConditions(domain: AccessDomain, row: ProposalFields): HardConditions {
  const paths = row.paths.map((p) => projectPath(domain, p))
  const command = literalActionCommand(row.action)
  const call = command && bashScope(domain, command)
  if (!call) return {}
  const target = simpleTarget([call.program, ...call.operands].join(' '))
  if (!target) return {}
  const anchors = call.directory !== call.cwd ? [call.directory] : paths.length ? paths : [domain.cwd]
  const files: string[] = [],
    targets: Target[] = []
  for (const scope of anchors) {
    const dir = existsSync(scope) && statSync(scope).isFile() ? dirname(scope) : scope
    const filenames =
      target.dialect === 'make'
        ? ['GNUmakefile', 'makefile', 'Makefile']
        : ['justfile', 'Justfile', '.justfile']
    const names = existsSync(dir) ? readdirSync(dir) : []
    const filename =
      filenames
        .map((candidate) => {
          if (!existsSync(join(dir, candidate))) return undefined
          return (
            names.find((name) => name === candidate) ??
            names.find((name) => name.toLowerCase() === candidate.toLowerCase())
          )
        })
        .find(Boolean) ?? (target.dialect === 'make' ? 'Makefile' : 'justfile')
    const path = posix.join(projectRelative(domain.root, dir), filename)
    projectPath(domain, path)
    files.push(path)
    targets.push({ ...target, path })
  }
  return { files, targets }
}

function enrich(
  domain: AccessDomain,
  input: ProposalFields,
  loaded: readonly LoadedGuidance[],
  fileImport?: ImportFile,
  previous?: Guidance,
): EnrichedItem {
  // Freeze the physical scope selected through any local alias so retargeting a link
  // cannot silently move an approved rule to a different project subtree.
  const paths = [
    ...new Set(input.paths.map((p) => projectRelative(domain.root, projectPath(domain, p)) || '.')),
  ].sort()
  input = { ...input, paths }
  if (!actionInDomain(domain, input.action)) throw new Error('outside_command_scope')
  const hard = hardConditions(domain, input)
  const guidance = inspectGuidance(domain, input, loaded, undefined, fileImport, previous)
  const user_quote = redact(input.user_quote).slice(0, 480)
  const action = redact(input.action),
    when = redact(input.when),
    exceptions = redact(input.exceptions)
  return {
    ...input,
    action,
    when,
    exceptions,
    user_quote,
    hard,
    guidance,
    // Only the literal complete command can be marked verbatim. Polarity, quoted speech and command suffixes matter.
    actionInferred: true,
    provenance: 'manual',
  }
}

function hasVerbatimAction(source: string, quote: string, action: string): boolean {
  // Literal equality establishes provenance; quoted substrings can omit modality or negation.
  return source.trim() === quote.trim() && quote.trim() === action && !!literalActionCommand(action)
}

export function prepareItems(
  domain: AccessDomain,
  args: unknown,
  events: readonly UserSource[],
  guidance: readonly LoadedGuidance[] = [],
): EnrichedItem[] {
  if (
    !record(args) ||
    Object.keys(args).length !== 1 ||
    !Array.isArray(args.items) ||
    !args.items.length ||
    args.items.length > 64
  )
    throw new Error('invalid_input')
  const rows = args.items.map(fieldsOf)
  return rows.map((row) => {
    if (!row.user_quote.trim()) throw new Error('invalid_source')
    let source: Source | undefined,
      full = ''
    for (const e of events) {
      if (e.domainId !== domain.id || !Number.isSafeInteger(e.seq) || !e.storeId || !e.sessionId) continue
      const start = e.text.indexOf(row.user_quote)
      if (start < 0) continue
      if (source || e.text.indexOf(row.user_quote, start + 1) !== -1) throw new Error('invalid_source')
      const eventOffset = (e.offset ?? 0) + start
      source = {
        storeId: e.storeId,
        sessionId: e.sessionId,
        seq: e.seq,
        start: eventOffset,
        end: eventOffset + row.user_quote.length,
        ...(e.block !== undefined ? { block: e.block } : {}),
      }
      full = e.text
    }
    if (!source) throw new Error('invalid_source')
    const { seq, start, end } = source
    return {
      ...enrich(domain, row, guidance),
      source,
      evidence: { seq, start, end },
      provenance: 'user_quote',
      actionInferred: !hasVerbatimAction(full, row.user_quote, row.action),
    }
  })
}

export function manualItem(
  domain: AccessDomain,
  input: ProposalFields,
  guidance: readonly LoadedGuidance[] = [],
  fileImport?: ImportFile,
  previous?: Guidance,
): EnrichedItem {
  return { ...enrich(domain, fieldsOf(input), guidance, fileImport, previous), kind: 'rule', usage: 'proactive' }
}

// Collects every target/recipe name a Makefile or justfile defines, so one parse of the file
// (cached below, keyed on its own stat signature) serves every rule that references it.
function parsedTargets(file: string, dialect: 'make' | 'just'): Set<string> {
  const names = new Set<string>()
  let text: string
  try {
    if (!statSync(file).isFile() || statSync(file).size > 1024 * 1024) return names
    text = readFileSync(file, 'utf8')
  } catch {
    return names
  }
  let conditional = 0,
    definition = 0,
    continued = false
  for (const line of text.split(/\r?\n/u)) {
    // A recipe continuation, multi-line definition, or unevaluated conditional cannot
    // establish an unconditional make target. Dynamic make syntax is never evaluated.
    const continuation = continued
    continued = line.endsWith('\\')
    if (continuation || /^\t|^\s*#/u.test(line)) continue
    if (dialect === 'make') {
      const word = line.trimStart().split(/\s+/u, 1)[0]
      if (word === 'define') {
        definition++
        continue
      }
      if (word === 'endef') {
        definition = Math.max(0, definition - 1)
        continue
      }
      if (definition) continue
      if (['ifeq', 'ifneq', 'ifdef', 'ifndef'].includes(word)) {
        conditional++
        continue
      }
      if (word === 'endif') {
        conditional = Math.max(0, conditional - 1)
        continue
      }
      if (conditional) continue
    }
    if (/^\s/u.test(line)) continue
    const lhs = line.match(/^([^:#=]+)::?(?!=)/u)?.[1].trim()
    if (!lhs) continue
    if (dialect === 'just') names.add(lhs)
    else for (const name of lhs.split(/\s+/u)) names.add(name)
  }
  return names
}

const makefileCache = new SignatureCache<Set<string>>()
function targetExists(domain: AccessDomain, t: Target): boolean {
  const file = projectPath(domain, t.path)
  return makefileCache.get(file + '\u0000' + t.dialect, [file], () => parsedTargets(file, t.dialect)).has(t.name)
}

export function validateRule(
  domain: AccessDomain,
  row: Pick<Conditions, 'action' | 'paths' | 'guidance' | 'hard' | 'localException'>,
): { ok: boolean; reason?: string } {
  try {
    if (!actionInDomain(domain, row.action)) return { ok: false, reason: 'outside_command_scope' }
    const scopes = row.paths.map((p) => projectPath(domain, p))
    if (scopes.some((path) => !existsSync(path))) return { ok: false, reason: 'needs_review' }
    if (scopes.length && !scopes.some((s) => inside(s, domain.cwd) || inside(domain.cwd, s)))
      return { ok: false, reason: 'outside_path' }
    if (row.hard?.branch && branchOfCached(domain) !== row.hard.branch)
      return { ok: false, reason: 'outside_branch' }
    if (
      row.hard?.files?.some((f) => !statSync(projectPath(domain, f)).isFile()) ||
      row.hard?.targets?.some((t) => !targetExists(domain, t))
    )
      return { ok: false, reason: 'needs_review' }
    if (row.guidance && !currentGuidance(domain, row.paths, row.guidance))
      return { ok: false, reason: 'stale_guidance' }
    if (row.guidance?.status === 'review_required' || row.guidance?.status === 'ambiguous') return { ok: false, reason: 'repo_guidance_review_required' }
    if (row.guidance && row.guidance.status !== 'clear') {
      if (row.guidance.status !== 'permitted' || !row.localException)
        return { ok: false, reason: 'needs_clarification' }
    }
    if (row.localException) {
      if (!validCommands(row.localException.commands)) return { ok: false, reason: 'local_conditions_review_required' }
      if (row.localException.machine !== domain.machine || !environmentMatches(row.localException.commands))
        return { ok: false, reason: 'outside_environment' }
    }
    return { ok: true }
  } catch {
    return { ok: false, reason: 'needs_review' }
  }
}

function executable(name: string): boolean {
  const extensions = process.platform === 'win32'
    ? (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').toLowerCase().split(';').filter(ext => /^\.[a-z0-9]+$/u.test(ext))
    : ['']
  const candidates = extensions.some(ext => name.toLowerCase().endsWith(ext)) ? [name] : extensions.map(ext => name + ext)
  return (process.env.PATH ?? '').split(delimiter).filter(Boolean).some(dir => candidates.some(candidate => {
    try {
      const file = join(dir, candidate)
      accessSync(file, constants.X_OK)
      return statSync(file).isFile()
    } catch {
      return false
    }
  }))
}

function environmentMatches(commands: MachineConditions): boolean {
  // Per-machine overrides are exclusively local. Keep them out of a CI execution on the same host.
  const ci = [
    process.env.CI,
    process.env.GITHUB_ACTIONS,
    process.env.GITLAB_CI,
    process.env.BUILDKITE,
    process.env.JENKINS_URL,
  ]
  if (ci.some((value) => value && !/^(?:0|false|no)$/iu.test(value))) return false
  return commands.present.every(executable) && !commands.absent.some(executable)
}

// Only literal executable names are accepted. These checks inspect PATH and never run a command.
function validCommands(value: unknown): value is MachineConditions {
  if (!record(value) || Object.keys(value).some(k => k !== 'present' && k !== 'absent')) return false
  const names = (list: unknown): list is string[] => Array.isArray(list) && list.length <= 16 &&
    list.every(name => typeof name === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,79}$/u.test(name))
  return names(value.present) && names(value.absent) && !value.present.some(name => (value.absent as string[]).includes(name))
}

export function reviewItem(
  domain: AccessDomain,
  draft: Conditions,
  edits: Partial<ProposalFields> = {},
  exception?: { environment: string; scope: string; commands?: MachineConditions },
  loaded: readonly LoadedGuidance[] = [],
  branch?: string | null,
  fileImport?: ImportFile,
  guidanceReviewed = false,
): EnrichedItem {
  if (!record(edits) || Object.keys(edits).some((k) => !fields.some((f) => f === k)))
    throw new Error('invalid_input')
  if (draft.guidance && !currentGuidance(domain, draft.paths, draft.guidance))
    throw new Error('stale_guidance')
  const raw = Object.fromEntries(fields.map((k) => [k, draft[k]]))
  const input = fieldsOf({ ...raw, ...edits })
  const previousSources: LoadedGuidance[] = (draft.guidance?.files ?? []).map((f) => {
    const file = f.external ?? projectPath(domain, f.path)
    return { path: f.path, absolutePath: file, text: readFileSync(file, 'utf8') }
  })
  const unchanged = input.action === draft.action && input.when === draft.when && input.exceptions === draft.exceptions &&
    JSON.stringify(input.paths) === JSON.stringify(draft.paths) && !input.conflicts_with_repo_guidance
  const updated = enrich(domain, input, [...previousSources, ...loaded], unchanged ? fileImport : undefined,
    unchanged ? draft.guidance : undefined)
  if (updated.guidance.status === 'review_required' || updated.guidance.status === 'ambiguous') {
    // The authenticated owner reviewed this candidate and these exact file hashes. A local
    // alternative needs both an explicit human decision and machine-checkable scope below.
    if (guidanceReviewed !== true || input.conflicts_with_repo_guidance) throw new Error('repo_guidance_review_required')
    const displayed = new Map(draft.guidance?.files.map(file => [file.path, file.hash]))
    if (updated.guidance.files.some(file => displayed.get(file.path) !== file.hash)) throw new Error('stale_guidance')
    updated.guidance = { ...updated.guidance, status: exception ? 'permitted' : 'clear' }
  }
  if (['mandatory', 'unavailable'].includes(updated.guidance.status)) throw new Error('needs_clarification')
  if (updated.guidance.status === 'duplicate') throw new Error('duplicate')
  if (updated.guidance.status !== 'clear') {
    if (
      !exception ||
      typeof exception.environment !== 'string' ||
      typeof exception.scope !== 'string' ||
      !exception.environment.trim() ||
      !exception.scope.trim() ||
      exception.environment.length > 512 ||
      exception.scope.length > 512
    )
      throw new Error('needs_clarification')
    if (!validCommands(exception.commands)) throw new Error('needs_clarification')
    updated.localException = {
      environment: redact(exception.environment.trim()),
      scope: redact(exception.scope.trim()),
      commands: { present: [...new Set(exception.commands.present)], absent: [...new Set(exception.commands.absent)] },
      machine: domain.machine,
    }
  }
  updated.evidence = draft.evidence
  updated.source = draft.source
  updated.provenance = input.user_quote !== draft.user_quote ? 'edited' : (draft.provenance ?? 'manual')
  updated.actionInferred =
    input.action !== draft.action || updated.provenance !== 'user_quote' || (draft.actionInferred ?? true)
  const branchScope = branch === undefined ? draft.hard?.branch : branch
  if (branchScope != null) {
    if (
      typeof branchScope !== 'string' ||
      !branchScope ||
      branchScope.length > 255 ||
      /[\p{Cc}\s]/u.test(branchScope)
    )
      throw new Error('invalid_branch')
    // Compare with the actual symbolic branch; a detached HEAD never satisfies a branch restriction.
    updated.hard.branch = branchScope
  }
  const validation = validateRule(domain, updated)
  if (!validation.ok) throw new Error(validation.reason)
  return updated
}

// A tool named in passing ("变量名叫 sshConfig") is not a command; a tool with an argument is.
const remoteExecution =
  /\|\s*(?:sudo\s+)?(?:sh|bash|zsh|fish|python\d?|node|perl|ruby)\b|\bhttps?:\/\/|\b(?:curl|wget|nc|ncat|netcat|scp|ssh|sftp|ftp)\s+(?:-|\$|https?:|[\w.-]+@|[\w-]+\.[a-z]{2,}|\d)|\bsudo\s+\S|\beval\s+["'$(`]|\$\(|\brm\s+(?:-{1,2}[\w-]+\s+)*(?:-[a-z]*[rf]|--recursive|--force)|\bdd\s+if=|\bmkfs(?:\.\w+)?\b|\bchmod\s+(?:-R\s+)?0?777\b|\bgit\s+push\s+(?:\S+\s+)*(?:--force\b|-f\b)|\b(?:DROP|TRUNCATE)\s+(?:TABLE|DATABASE)\b|\bDELETE\s+FROM\b/iu
/** Text that would have the agent fetch remote content, escalate or delete recursively needs a human decision. */
export function needsHumanReview(row: Pick<ProposalFields, 'action' | 'when' | 'exceptions'>): boolean {
  return remoteExecution.test([row.action, row.when, row.exceptions].join('\n'))
}

type Matchable = Pick<
  Conditions,
  'action' | 'when' | 'exceptions' | 'paths' | 'slot' | 'localException' | 'hard'
>
export function sameRule(a: Matchable, b: Matchable): boolean {
  return (
    a.action === b.action &&
    a.when === b.when &&
    a.exceptions === b.exceptions &&
    JSON.stringify([...a.paths].sort()) === JSON.stringify([...b.paths].sort()) &&
    a.hard?.branch === b.hard?.branch &&
    JSON.stringify(a.localException) === JSON.stringify(b.localException)
  )
}

export function relatedRules<T extends Matchable>(candidate: Matchable, heads: readonly T[]): T[] {
  const words = (s: string) => s.toLowerCase().match(/[\p{L}\d_-]{3,}/gu) ?? []
  const terms = new Set(words(candidate.when + ' ' + candidate.action))
  const command = simpleTarget(candidate.action)
  return heads.filter(
    (rule) =>
      sameRule(candidate, rule) ||
      (candidate.slot && candidate.slot === rule.slot) ||
      candidate.paths.some((p) =>
        rule.paths.some((q) => p === q || p.startsWith(q + '/') || q.startsWith(p + '/')),
      ) ||
      (command && simpleTarget(rule.action)?.dialect === command.dialect) ||
      words(rule.when + ' ' + rule.action).some((word) => terms.has(word)),
  )
}
