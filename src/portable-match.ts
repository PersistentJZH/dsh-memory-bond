import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'

// This value is only a candidate hint. No repository URL or embedded credentials enter the package.
export function gitRemoteKey(raw: string): string | undefined {
  const input = raw.trim()
  if (!input || input.length > 4096 || /[\s\\\u0000-\u001f]/u.test(input) || /^[a-z]:/iu.test(input)) return
  let remote: URL
  try {
    if (input.includes('://')) remote = new URL(input)
    else {
      const scp = /^(?:[^@/:]+@)?([a-z\d.-]+):([^:][^?#]*)$/iu.exec(input)
      if (!scp) return
      remote = new URL('ssh://' + scp[1] + '/' + scp[2].replace(/^\/+/u, ''))
    }
  } catch { return }
  if (!['http:', 'https:', 'ssh:', 'git:'].includes(remote.protocol) || !remote.hostname) return
  let path = remote.pathname.replace(/^\/+|\/+$/gu, '').replace(/\.git$/iu, '')
  if (!path) return
  const host = remote.hostname.toLowerCase()
  if (host === 'github.com') path = path.toLowerCase()
  const defaultPort = (remote.protocol === 'ssh:' && remote.port === '22') || (remote.protocol === 'git:' && remote.port === '9418')
  const port = remote.port && !defaultPort ? ':' + remote.port : ''
  return createHash('sha256').update(host + port + '/' + path).digest('hex')
}

export function repoRemoteKey(root: string): string | undefined {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  try {
    const url = execFileSync('git', ['-C', root, 'config', '--local', '--get', 'remote.origin.url'],
      { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1500, maxBuffer: 8192 })
    return gitRemoteKey(url)
  } catch { return }
}

export interface LocalPortableProject { domain: string; projectId?: string; remote?: string }
export interface PortableMatch {
  kind: 'bound' | 'suggested' | 'ambiguous' | 'unmatched'
  candidates: string[]
}

/** Supply only local domains the current session can access, with freshly resolved identities. */
export function matchPortableProject(source: { projectId: string; remote?: string }, locals: readonly LocalPortableProject[]): PortableMatch {
  const bound = new Set<string>()
  const suggested = new Set<string>()
  for (const local of locals) {
    if (local.projectId === source.projectId) bound.add(local.domain)
    else if (!local.projectId && source.remote && local.remote === source.remote) suggested.add(local.domain)
  }
  const candidates = [...(bound.size ? bound : suggested)]
  if (!candidates.length) return { kind: 'unmatched', candidates }
  if (candidates.length > 1) return { kind: 'ambiguous', candidates }
  return { kind: bound.size ? 'bound' : 'suggested', candidates }
}
