import { containsCredential } from './automatic.ts'
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  rmSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { digest, projectPath, projectRelative, type AccessDomain } from './domain.ts'
import type { Agent } from './host.ts'
import type { ProjectMemory } from './service.ts'
import { StoreError, type Rule } from './store.ts'
import { isPersonalSlot } from './personal.ts'
import { snapshotHash, publishExport, withExportTarget } from './export-files.ts'

interface Offer {
  domain: string
  checkout: string
  session: string
  id: string
  rev: number
  format: 'agents' | 'skill'
  slug?: string
  target: string
  before: string
  after: string
  expires: number
}
const endLine = (s: string) => (s && !s.endsWith('\n') ? s + '\n' : s)
// A reviewed action/when/exceptions is approved as one clause. Embedded line breaks would let it
// render as independent bullets or `##` sections once pasted into AGENTS.md, so every such break
// collapses to a space. Breaking the "<!--"/"-->" token keeps it from acting as an HTML comment
// wherever the file is later rendered (the model itself always reads the raw bytes, comment or not).
// Built from String.fromCharCode rather than literal \u escapes for U+2028/U+2029, which some
// renderers also treat as line breaks (a regex literal cannot contain either character raw).
const structuralBreak = new RegExp(
  '[\\r\\n\\u0085' + String.fromCharCode(0x2028) + String.fromCharCode(0x2029) + ']+',
  'gu',
)
function flattenText(s: string): string {
  return s.replace(structuralBreak, ' ').replace(/<!--/gu, '< !--').replace(/-->/gu, '-- >').trim()
}
// A list item's own content is parsed for a fresh block start, so wording beginning with one of
// these would nest as its own bullet, heading or fenced block instead of staying this item's text.
// A zero-width space leaves the visible wording unchanged while defeating that recognition.
const leadingMarker = /^(?:[-*+>#]|\d+[.)]|`{3,}|~{3,})/u
function escapeLeadingMarker(s: string): string {
  return leadingMarker.test(s) ? String.fromCharCode(0x200b) + s : s
}
// The rule ID travels with the exported SKILL.md, so ownership can be checked in any checkout.
const ownerMarker = /(?:^|\n)dsh-memory-id:[ \t]*(\S+)/u
function skillOwner(text: string): string | undefined {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(text)
  return frontmatter ? ownerMarker.exec(frontmatter[1])?.[1] : undefined
}
function checkoutId(d: AccessDomain) {
  const location = statSync(d.root, { bigint: true })
  return digest(JSON.stringify([d.root, String(location.dev), String(location.ino)]))
}
function cleanPreviews(dir: string) {
  if (!existsSync(dir)) return
  for (const name of readdirSync(dir)) {
    if (/^[a-f0-9-]{36}\.started$/u.test(name)) {
      const marker = join(dir, name)
      if (!existsSync(marker.slice(0, -8) + '.json')) rmSync(marker, { force: true })
      continue
    }
    if (!/^[a-f0-9-]{36}\.json$/u.test(name)) continue
    const file = join(dir, name)
    try {
      const expiry: unknown = JSON.parse(readFileSync(file, 'utf8')).expires
      if (typeof expiry === 'number' && expiry <= Date.now()) {
        unlinkSync(file)
        rmSync(file.slice(0, -5) + '.started', { force: true })
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
    }
  }
}

function content(
  domain: AccessDomain,
  rule: Rule,
  format: Offer['format'],
  slug: string | undefined,
) {
  if (isPersonalSlot(rule.slot) || rule.localException) throw new StoreError('private_scope')
  let target: string, addition: string
  if (format === 'agents') {
    if (rule.kind && !['rule', 'preference'].includes(rule.kind))
      throw new StoreError('project_rule_required')
    const branch = (rule.hard as { branch?: string } | undefined)?.branch
    const condition = flattenText(
      [...rule.paths, ...(branch ? ['分支 ' + branch] : []), rule.when].filter(Boolean).join('、'),
    )
    const body = (condition ? condition + '：' : '') + flattenText(rule.action)
    addition =
      '- ' +
      escapeLeadingMarker(body) +
      (rule.exceptions ? '（例外：' + flattenText(rule.exceptions) + '）' : '')
    target = 'AGENTS.md'
  } else {
    if (rule.kind !== 'runbook' || !slug || !/^[a-z][a-z0-9-]{0,62}$/u.test(slug))
      throw new StoreError('verified_runbook_and_slug_required')
    const knowledge = rule.knowledge as {
      verification?: string
      steps?: { locate?: string; diagnose: string; repair: string; verify: string; workdir?: string }
    }
    const steps = knowledge?.steps
    if (knowledge?.verification !== 'observed_success' || !steps)
      throw new StoreError('verified_runbook_required')
    target = '.dsh/skills/' + slug + '/SKILL.md'
    addition = [
      '---',
      'name: ' + slug,
      'description: ' + JSON.stringify(rule.action),
      'dsh-memory-id: ' + rule.id,
      '---',
      '',
      '# ' + flattenText(rule.action),
      '',
      ...(steps.locate ? ['## 定位', '', steps.locate, ''] : []),
      '## 诊断',
      '',
      steps.diagnose,
      '',
      '## 修复',
      '',
      steps.repair,
      '',
      '## 验证',
      '',
      ...(steps.workdir && steps.workdir !== '.' ? ['工作目录：' + steps.workdir, ''] : []),
      steps.verify,
      '',
    ].join('\n')
  }
  // Only the public wording is exported. Neither receipts nor local evidence belong in team files.
  if (
    containsCredential(addition) ||
    /(?:\/Users\/|\/home\/[^/\s]+\/|[A-Z]:\\Users\\|file:\/\/|[\u0000-\u0008])/iu.test(addition)
  )
    throw new StoreError('private_content')
  const path = projectPath(domain, target)
  if (projectRelative(domain.root, path) !== target) throw new StoreError('invalid_path')
  let before: string | null = null
  if (existsSync(path)) {
    if (lstatSync(path).isSymbolicLink() || !statSync(path).isFile() || statSync(path).size > 2_000_000)
      throw new StoreError('invalid_target')
    before = readFileSync(path, 'utf8')
    if (before.includes('\0')) throw new StoreError('invalid_target')
  }
  if (format === 'skill' && before !== null && skillOwner(before) !== rule.id)
    throw new StoreError(
      'skill_target_in_use',
      '该 skill 名称已被其他规则导出占用，为避免覆盖已拒绝；请更换 skill 名称后重新导出。',
    )
  const after =
    format === 'skill'
      ? addition
      : before?.split(/\r?\n/u).includes(addition)
        ? before
        : endLine(before ?? '') + addition + '\n'
  return { target, path, before, after }
}

function diff(target: string, before: string | null, after: string) {
  const lines = (s: string) => s.match(/[^\n]*\n|[^\n]+$/gu) ?? []
  const a = lines(before ?? ''),
    b = lines(after)
  let left = 0,
    right = 0
  while (left < a.length && left < b.length && a[left] === b[left]) left++
  while (
    right < a.length - left &&
    right < b.length - left &&
    a[a.length - 1 - right] === b[b.length - 1 - right]
  )
    right++
  const start = Math.max(0, left - 3),
    endA = a.length - Math.max(0, right - 3),
    endB = b.length - Math.max(0, right - 3)
  const marked = (prefix: string, range: string[]) =>
    range
      .map((line) => prefix + endLine(line) + (line.endsWith('\n') ? '' : '\\ No newline at end of file\n'))
      .join('')
  return (
    '--- ' +
    (before === null ? '/dev/null' : 'a/' + target) +
    '\n+++ b/' +
    target +
    '\n@@ -' +
    (endA ? start + 1 : 0) +
    ',' +
    (endA - start) +
    ' +' +
    (start + 1) +
    ',' +
    (endB - start) +
    ' @@\n' +
    marked(' ', a.slice(start, left)) +
    marked('-', a.slice(left, a.length - right)) +
    marked('+', b.slice(left, b.length - right)) +
    marked(' ', b.slice(b.length - right, endB))
  )
}

// Previews persist no rule or repository body. The two hashes bind approval to the
// exact source revision, current target and rendered output, including after a restart.
export function exportCommand(memory: ProjectMemory, agent: Agent, input: string) {
  const d = memory.rootDomain(agent, true)
  if (d.id === memory.personal.id) throw new StoreError('project_required')
  const checkout = checkoutId(d)
  const directory = join(memory.store.directory, 'exports')
  cleanPreviews(directory)
  const args = input.trim().split(/\s+/u)
  if (args[0] === 'apply') {
    if (args.length !== 2 || !/^[0-9a-f-]{36}$/u.test(args[1])) throw new StoreError('invalid_preview')
    const record = join(directory, args[1] + '.json')
    let offer: Offer
    try {
      offer = JSON.parse(readFileSync(record, 'utf8'))
    } catch {
      throw new StoreError('invalid_preview')
    }
    if (
      offer.expires < Date.now() ||
      offer.domain !== d.id ||
      offer.checkout !== checkout ||
      offer.session !== agent.id
    )
      throw new StoreError('invalid_preview')
    const target =
      offer.format === 'agents'
        ? 'AGENTS.md'
        : offer.format === 'skill' && offer.slug && /^[a-z][a-z0-9-]{0,62}$/u.test(offer.slug)
          ? '.dsh/skills/' + offer.slug + '/SKILL.md'
          : undefined
    if (!target || target !== offer.target) throw new StoreError('invalid_preview')
    const path = projectPath(d, target)
    if (projectRelative(d.root, path) !== target) throw new StoreError('invalid_path')
    const check = () => {
      const actual = memory.rootDomain(agent, true)
      if (
        actual.id !== offer.domain ||
        checkoutId(actual) !== checkout ||
        offer.expires <= Date.now() ||
        agent.id !== offer.session ||
        projectPath(actual, target) !== path
      )
        throw new StoreError('invalid_preview')
    }
    return withExportTarget(
      path,
      (journal) => {
        const current = memory.rootDomain(agent, true)
        // An exact replay after creating AGENTS.md has no write effect even if it changed guidance.
        const rule = memory.store.read(current.id, offer.id, offer.rev)
        if (!rule) throw new StoreError('stale_preview')
        const plan = content(current, rule, offer.format, offer.slug)
        if (plan.path !== path || plan.target !== offer.target) throw new StoreError('stale_preview')
        const started = join(directory, args[1] + '.started')
        const recordExport = () =>
          memory.store.recordExport(
            current.id,
            agent.id,
            rule,
            args[1],
            offer.format === 'agents' ? 'AGENTS.md' : 'skill/' + offer.slug,
          )
        if (snapshotHash(plan.before) === offer.after) {
          // Recover a process exit after publication but before its SQLite receipt.
          if (existsSync(started)) recordExport()
          return { status: 'unchanged', path: target }
        }
        if (
          !memory.validity(current, rule).ok ||
          snapshotHash(plan.before) !== offer.before ||
          snapshotHash(plan.after) !== offer.after
        )
          throw new StoreError('stale_preview')
        mkdirSync(dirname(path), { recursive: true })
        if (projectPath(current, target) !== path) throw new StoreError('invalid_path')
        if (!existsSync(started)) writeFileSync(started, '', { flag: 'wx', mode: 0o600 })
        publishExport(path, plan.before, plan.after, journal, offer.format === 'agents')
        recordExport()
        return { status: 'written', path: target }
      },
      check,
    )
  }
  const [format, ref, slug] = args
  const hit = /^(mem-[\da-f-]+)@([1-9]\d*)$/iu.exec(ref ?? '')
  if (
    !hit ||
    !(
      (format === 'agents' && args.length === 2) ||
      (format === 'skill' && args.length === 3 && /^[a-z][a-z0-9-]{0,62}$/u.test(slug))
    )
  )
    throw new StoreError('invalid_export', '用法：export agents ID@版本 或 export skill ID@版本 skill-name')
  const target = format === 'agents' ? 'AGENTS.md' : '.dsh/skills/' + slug + '/SKILL.md'
  const path = projectPath(d, target)
  if (projectRelative(d.root, path) !== target) throw new StoreError('invalid_path')
  const plan = withExportTarget(
    path,
    () => {
      const rule = memory.current(d, hit[1], Number(hit[2]))
      if (!rule) throw new StoreError('not_found')
      return content(d, rule, format, slug)
    },
    () => {
      const current = memory.rootDomain(agent, true)
      if (current.id !== d.id || checkoutId(current) !== checkout || projectPath(current, target) !== path)
        throw new StoreError('invalid_path')
    },
  )
  if (plan.before === plan.after) return { status: 'unchanged', path: plan.target }
  const preview = randomUUID()
  const offer: Offer = {
    domain: d.id,
    checkout,
    session: agent.id,
    id: hit[1],
    rev: Number(hit[2]),
    format,
    slug,
    target: plan.target,
    before: snapshotHash(plan.before),
    after: snapshotHash(plan.after),
    expires: Date.now() + 30 * 60_000,
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  writeFileSync(join(directory, preview + '.json'), JSON.stringify(offer), { flag: 'wx', mode: 0o600 })
  return {
    status: 'preview',
    path: plan.target,
    diff: diff(plan.target, plan.before, plan.after),
    preview,
    apply: '/project-memory export apply ' + preview,
  }
}
