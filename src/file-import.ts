import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { skipsAutomaticMemory } from './automatic.ts'

export interface ImportFile {
  path: string
  sha256: string
  line: number
  endLine: number
  contextLines?: [number, number][]
}
export type FileSelection = 'all' | 'agents' | 'claude' | 'claude-memory'
export interface FileEntry {
  context: string
  action: string
  file: ImportFile
}
const maxFileBytes = 128 * 1024
const maxFiles = 32
const maxEntries = 128
function validTopic(name: string) {
  return !name.startsWith('.') && !/[\\/\p{Cc}]/u.test(name) && name.endsWith('.md') && !skipsAutomaticMemory(name)
}

function memoryDirectory(root: string) {
  const config = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
  if (!isAbsolute(config)) throw new Error('unsafe_source')
  // Claude Code keys its default per-project directory by the sanitized checkout path.
  let project = root.replace(/[^a-zA-Z0-9]/g, '-')
  if (project.length > 200) {
    let hash = 0
    for (let i = 0; i < root.length; i++) hash = (Math.imul(hash, 31) + root.charCodeAt(i)) | 0
    project = project.slice(0, 200) + '-' + Math.abs(hash).toString(36)
  }
  return join(config, 'projects', project, 'memory')
}

function dirExists(dir: string) {
  try {
    return realpathSync(dir) === resolve(dir) && lstatSync(dir).isDirectory()
  } catch {
    return false
  }
}

function fileBytes(dir: string, name: string): Buffer {
  if (realpathSync(dir) !== dir) throw new Error('unsafe_source')
  const path = join(dir, name)
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > maxFileBytes || realpathSync(path) !== path)
      throw new Error('unsafe_source')
    const linked = lstatSync(path)
    if (stat.dev !== linked.dev || stat.ino !== linked.ino) throw new Error('unsafe_source')
    const buffer = Buffer.alloc(stat.size + 1)
    let length = 0
    while (length < buffer.length) {
      const n = readSync(fd, buffer, length, buffer.length - length, null)
      if (!n) break
      length += n
    }
    if (length !== stat.size) throw new Error('source_changed')
    return buffer.subarray(0, length)
  } finally {
    closeSync(fd)
  }
}

function location(root: string, label: string): [string, string] {
  if (label === 'AGENTS.md' || label === 'CLAUDE.md') return [root, label]
  if (label === '.claude/CLAUDE.md') {
    const dir = join(root, '.claude')
    if (dirExists(dir) && lstatSync(join(dir, '.git'), { throwIfNoEntry: false }))
      throw new Error('unsafe_source')
    return [dir, 'CLAUDE.md']
  }
  const prefix = 'claude-memory/'
  const name = label.slice(prefix.length)
  if (label.startsWith(prefix) && validTopic(name)) return [memoryDirectory(root), name]
  throw new Error('unsafe_source')
}
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

export function currentImport(root: string, file: ImportFile): boolean {
  try {
    return sha(fileBytes(...location(root, file.path))) === file.sha256
  } catch {
    return false
  }
}

// Claude topic files often label the reason separately from the instruction to apply.
// Match the label itself so a rule that gives a reason or uses an inline link is retained.
function sectionLabel(text: string) {
  return text.split(/[:：]/u, 1)[0].trim().replace(/^[*_]+|[*_]+$/gu, '').trim()
}
const rationaleLabel = /^(?:why|rationale|reasons?|为什么|原因|理由)$/iu
const actionLabels = ['how to apply', 'action', 'actions', '如何应用', '如何运用', '做法', '操作']
const actionField = new RegExp('(?:^|\\s)[*_]*(?:' + actionLabels.join('|') + ')[*_]*\\s*[:：]', 'iu')
const indexLabel = /^(?:index|contents|table of contents|目录|索引)$/iu

export function isImportScaffolding(action: string, context: string, path: string): boolean {
  if (/^(?:!?\[[^\]]*\]\([^)]*\)\s*)+$/u.test(action) || /^@\S+$/u.test(action)) return true
  const label = sectionLabel(action)
  // Previously imported paragraphs can contain both a reason and a "How to apply" field.
  if (rationaleLabel.test(label)) return !actionField.test(action)
  const sections = context.split(' / ').map(sectionLabel)
  const enclosing = sections.findLast(s => rationaleLabel.test(s) || actionLabels.includes(s.toLowerCase()))
  if (enclosing && rationaleLabel.test(enclosing) && !actionField.test(action)) return true
  const index = /(?:^|\/)(?:memory|index)\.md$/iu.test(path) || sections.some(s => indexLabel.test(s))
  return index && /^\[[^\]]+\]\([^)]*\)\s*(?:[—–:：]|-\s)/u.test(action)
}

// Markdown list items and paragraphs are the units a person approves. Keep wrapped lines together;
// fences, headings, frontmatter and link-only index entries are not standalone instructions.
function markdownEntries(body: string, path: string, sha256: string, add: (entry: FileEntry) => void) {
  const lines = body.split(/\r?\n/u)
  let parts: string[] = []
  let line = 0, endLine = 0, skipped = 0
  let fence = '', front = false, comment = false
  type Section = { text: string; span: [number, number] }
  const headings: Section[] = [], ancestors: (Section & { indent: number })[] = []
  let lead: Section | undefined
  let indent: number | undefined
  let context = '', contextLines: [number, number][] = []
  const flush = () => {
    if (!parts.length) return
    const action = parts.join(' ').trim()
    parts = []
    if (action.length > 480 || context.length > 480 || skipsAutomaticMemory(context + ' ' + action) || /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(action) ||
        isImportScaffolding(action, context, path)) {
      skipped++
      return
    }
    add({ action, context, file: { path, sha256, line, endLine, ...(contextLines.length ? { contextLines } : {}) } })
  }
  for (const [index, raw] of lines.entries()) {
    const text = raw.trim()
    if (index === 0 && text === '---') {
      front = true
      continue
    }
    if (front) {
      if (/^(?:---|\.\.\.)$/u.test(text)) front = false
      continue
    }
    if (fence) {
      if (text.startsWith(fence) && /^(`+|~+)\s*$/u.test(text)) fence = ''
      continue
    }
    const start = /^(`{3,}|~{3,})/u.exec(text)
    if (start) {
      flush()
      fence = start[1]
      continue
    }
    if (comment || text.includes('<!--')) {
      flush()
      comment = !text.includes('-->')
      continue
    }
    const heading = /^(#{1,6})\s+(.+)$/u.exec(text)
    if (heading) {
      flush()
      headings.length = heading[1].length - 1
      headings.push({ text: heading[2].replace(/\s+#+$/u, ''), span: [index + 1, index + 1] })
      ancestors.length = 0
      lead = undefined
      continue
    }
    if (!text || /^(?:>|---+$|\*\*\*+$)/u.test(text)) {
      flush()
      continue
    }
    const bullet = /^\s*(?:[-+*]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/u.exec(raw)
    if (!bullet && parts.length && /[:：]/u.test(text)) {
      const label = sectionLabel(text)
      if (rationaleLabel.test(label) || actionLabels.includes(label.toLowerCase())) flush()
    }
    if (bullet) {
      const depth = raw.length - raw.trimStart().length
      if (parts.length && indent === undefined && /[:：][*_]*$/u.test(parts.at(-1)!)) {
        lead = { text: parts.join(' '), span: [line, endLine] }
        parts = []
      } else if (parts.length && indent !== undefined && depth > indent) {
        ancestors.push({ indent, text: parts.join(' '), span: [line, endLine] })
        // The parent can be a qualifier that is incomplete on its own.
        parts = []
      } else flush()
      while (ancestors.length && ancestors.at(-1)!.indent >= depth) ancestors.pop()
      indent = depth
    } else if (!parts.length) {
      ancestors.length = 0
      indent = undefined
      lead = undefined
    }
    if (!parts.length) {
      line = index + 1
      const sections = [...headings, lead, ...ancestors].filter((section): section is Section => Boolean(section))
      context = sections.map(section => section.text).join(' / ')
      contextLines = sections.map(section => section.span)
    }
    endLine = index + 1
    parts.push(bullet ? bullet[1] : text)
  }
  flush()
  return skipped
}

export function scanImport(root: string, selection: FileSelection, fileIndex = 0, startLine = 1) {
  const labels: string[] = []
  let skipped = 0
  if (selection === 'all' || selection === 'agents') labels.push('AGENTS.md')
  if (selection === 'all' || selection === 'claude') labels.push('CLAUDE.md', '.claude/CLAUDE.md')
  if (selection === 'all' || selection === 'claude-memory') {
    const dir = memoryDirectory(root)
    if (dirExists(dir)) {
      try {
        for (const name of readdirSync(dir).filter(validTopic).sort()) labels.push('claude-memory/' + name)
      } catch {
        skipped++
      }
    }
  }
  const entries: FileEntry[] = [], files: Record<string, string> = {}
  let next: string | undefined
  for (let index = fileIndex; index < labels.length; index++) {
    if (index - fileIndex >= maxFiles) {
      next = index + ':1'
      break
    }
    const path = labels[index]
    try {
      const bytes = fileBytes(...location(root, path))
      const body = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      if (body.includes('\0') || /-----BEGIN [^\n]*PRIVATE KEY-----/iu.test(body)) {
        skipped++
        continue
      }
      const hash = sha(bytes)
      files[path] = hash
      skipped += markdownEntries(body, path, hash, entry => {
        if (index === fileIndex && entry.file.line < startLine) return
        if (entries.length < maxEntries) entries.push(entry)
        else next ??= index + ':' + entry.file.line
      })
      if (next) break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') skipped++
    }
  }
  return { entries, files, skipped, next }
}
