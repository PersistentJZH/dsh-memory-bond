import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { scopedPath, type AccessDomain } from './domain.ts'

const shellExecutable =
  '(?:make|just|npm|pnpm|yarn|bun|go|cargo|pytest|gradle|mvn|docker|podman|git|cd|pushd|popd|bash|sh|env|node|python3?|cat|cp|mv|ls|find|rg|sed|awk|tar|echo|printf)'
const commandStart = new RegExp('^(?:' + shellExecutable + '(?=\\s|$)|[./])', 'u')
// A literal "executable args..." run anchored at the END of the text, independent of
// shellExecutable's fixed names: recovers an unrecognized-but-real command (e.g.
// docker-compose, kubectl, terraform) for scope checking even behind a leading
// natural-language phrase that keeps literalActionCommand from stripping it.
const literalTail = /[A-Za-z][\w.+-]*(?:[ \t]+[A-Za-z0-9_./:+@=-]+)+$/u
/** One literal executable and literal arguments, with no interpolation, redirection or shell operators. */
export function literalBashCommand(input: string): string | undefined {
  if (typeof input !== 'string' || /[\n\r]/u.test(input)) return
  const trimmed = input.trim()
  if (!/^[A-Za-z0-9_./+-]+(?:[ \t]+[A-Za-z0-9_./:+@=-]+)*$/u.test(trimmed)) return
  return trimmed.split(/[ \t]+/u).join(' ')
}

export function literalActionCommand(action: string): string | undefined {
  // Match one affirmed command only. Alternatives, negations and examples are ambiguous for behavioral credit.
  if (
    /[\n\r?？;&|$<>]|不要|禁止|勿|别|避免|停用|不应|不能|不得|不用|不再|不运行|不执行|跳过|省略|替换掉|不使用|不采用|例子|例如|示例|改掉|废弃|拒绝|以免|引用|引文|转述|文档说|假设|\b(?:no|not|never|avoid|instead|unless|without|except|stop|skip|example|replace|disable|deprecated|from|or|don't|quoted?|says?|hypothetical)\b/iu.test(
      action,
    )
  )
    return
  // Text prefixes are bounded to an affirmative imperative, e.g. “运行 make test” or “Run `make test`”.
  const extract = (prefix: string, command: string, suffix: string): string | undefined => {
    if (
      prefix &&
      !/(?:运行|执行|使用|采用|改用|用|改为|先跑|运行命令|命令为|入口是|\b(?:run|use|execute|invoke|call))\s*[:：]?\s*$/iu.test(
        prefix,
      )
    )
      return
    if (!/^[\s.。！!]*$/u.test(suffix)) return
    return literalBashCommand(command)
  }
  const quoted = /^([^`]*?)`([^`]+)`([^`]*)$/u.exec(action.trim())
  if (quoted) return extract(quoted[1], quoted[2], quoted[3])
  const plain = new RegExp(
    '^(.*?)(' + shellExecutable + '(?:[ \\t]+[A-Za-z0-9_./:+@=-]+)+)([。！!]?)$',
    'u',
  ).exec(action.trim())
  if (plain) return extract(plain[1], plain[2], plain[3])
  // A raw literal command can contain another executable name, e.g. "npm run build".
  return literalBashCommand(action)
}

const directoryOption = /^(?:-C|--directory|--chdir|--cwd|--workdir)$/
const attachedDirectory = /^(?:-C(.+)|--(?:directory|chdir|cwd|workdir)=(.*))$/

/** Return the shell process cwd and the command's effective directory only for literal local operands. */
export function bashScope(domain: AccessDomain, input: string, workdir = domain.cwd) {
  const command = literalBashCommand(input)
  if (!command) return
  try {
    const cwd = scopedPath(domain, workdir)
    if (!statSync(cwd).isDirectory()) return
    const [program, ...args] = command.split(' ')
    if (program.includes('/')) scopedPath(domain, program, cwd)
    let directory = cwd
    const operands: string[] = []
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]
      const attached = attachedDirectory.exec(arg)
      if (directoryOption.test(arg) || attached) {
        const target = attached ? (attached[1] ?? attached[2]) : args[++i]
        if (!target || target.startsWith('-')) return
        directory = scopedPath(domain, target, directory)
        if (!statSync(directory).isDirectory()) return
      } else {
        operands.push(arg)
      }
    }
    for (const arg of operands) {
      // Handle --file=../src, name=/path and common short file options such as -I../include.
      const equal = arg.indexOf('=')
      const value = equal >= 0 ? arg.slice(equal + 1) : arg.replace(/^-[fFIoL](?=.+)/u, '')
      if (!value) continue
      if (value.includes(':') && value.includes('/')) return // host:path, URI, or a bind mount
      if (value.includes('/') || value === '..' || value === '.' || existsSync(join(directory, value))) {
        if (value.startsWith('-') || value.startsWith('@')) return
        scopedPath(domain, value, directory)
        if (directory !== cwd && !['make', 'git', 'just'].includes(program)) scopedPath(domain, value, cwd)
      }
    }
    return { command, cwd, directory, program, operands }
  } catch {
    return undefined
  }
}

/** Prose and negative preferences have no implicit operation. Ambiguous shell syntax gets no active rule. */
export function actionInDomain(domain: AccessDomain, action: string, check = bashScope): boolean {
  const command = literalActionCommand(action)
  const raw = action.trim()
  const invocation =
    commandStart.test(raw) || /^[a-zA-Z_][\w.-]*\s+(?:\.\.(?:\s|$)|[./~]|-[A-Za-z-])/u.test(raw)
  if (invocation) {
    // A tool name can be the subject of a preference ("git 提交说明使用中文").
    // An actual cwd option, path operand or shell operator still requires a known scope.
    const prose =
      !command &&
      /\p{Script=Han}/u.test(raw) &&
      !/(?:^|\s)(?:-+[A-Za-z]|[./~])|[;&|$<>]|^(?:cd|pushd|popd)\s/u.test(raw)
    return prose || !!check(domain, command ?? raw)
  }
  if (command && command !== raw) return !!check(domain, command)
  // Preserve natural-language exceptions and negations even if they cite shell commands.
  if (/(?:不|别|勿|禁止|避免|停用|\b(?:not|never|avoid|without|unless|except|don't)\b)/iu.test(action))
    return true
  // An unrecognized leading token (docker-compose, kubectl, terraform, ...) is not by
  // itself evidence of harmless prose: a literal, checkable invocation can still be
  // sitting behind it, so a trailing run that is itself a clean command still gets
  // the real scope check instead of being waved through on name recognition alone.
  const tail = literalTail.exec(raw)?.[0]
  if (tail) return !!check(domain, tail)
  const affirmative =
    /(?:运行|执行|采用|改用|使用|\b(?:run|execute|invoke))\s*[:：]?\s*`?\s*([^\s`]+)(?:\s|$)/iu
  const embedded = affirmative.exec(action)?.[1]
  return !embedded || !commandStart.test(embedded)
}
