import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { SignatureCache } from './cache.ts'

export interface AccessDomain {
  id: string
  profileDir: string
  root: string
  cwd: string
  machine: string
  git: boolean
}

export const digest = (value: string): string => createHash('sha256').update(value).digest('hex')

export function inside(root: string, child: string): boolean {
  const rel = relative(root, child)
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

function gitValue(cwd: string, ...args: string[]): string | undefined {
  // Ignore process-level repository overrides inherited from a parent Git command.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  try {
    return execFileSync('git', ['-C', cwd, ...args], {
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1500,
    }).replace(/\r?\n$/, '')
  } catch {
    return undefined
  }
}

export function resolveDomain(
  profileDir: string,
  cwd: string,
  nonGitRoots: readonly string[] = [],
): AccessDomain | undefined {
  try {
    if (!isAbsolute(cwd) || !isAbsolute(profileDir)) return
    cwd = realpathSync(cwd)
    profileDir = realpathSync(profileDir)
    if (!statSync(cwd).isDirectory() || !statSync(profileDir).isDirectory()) return
    const machine = digest(JSON.stringify([hostname(), process.getuid?.() ?? process.env.USERNAME]))
    const top = gitValue(cwd, 'rev-parse', '--show-toplevel')
    let root: string, identity: string
    if (top) {
      // Git for Windows expands 8.3 aliases such as RUNNER~1 when reporting its root.
      // Use the same physical spelling for the membership check and the checkout identity.
      cwd = realpathSync.native(cwd)
      root = realpathSync.native(top)
      // --git-common-dir predates --path-format. Some desktop PATHs select a Git
      // that prints the unrecognized switch literally with a successful exit status.
      const common = gitValue(cwd, 'rev-parse', '--git-common-dir')
      if (!common || !inside(root, cwd)) return
      identity = realpathSync.native(resolve(cwd, common))
    } else {
      // A broken/inaccessible Git checkout cannot be reinterpreted as a trusted non-Git root.
      for (let dir = cwd; ; dir = dirname(dir)) {
        if (existsSync(join(dir, '.git'))) return
        if (dir === dirname(dir)) break
      }
      const allowed: string[] = []
      for (const candidate of nonGitRoots) {
        if (!isAbsolute(candidate)) continue
        try {
          const real = realpathSync(candidate)
          if (inside(real, cwd)) allowed.push(real)
        } catch {
          /* unavailable configured root */
        }
      }
      if (!allowed.length) return
      root = allowed.sort((a, b) => b.length - a.length)[0]
      identity = root
    }
    const location = statSync(identity, { bigint: true })
    const id = digest(
      JSON.stringify([
        machine,
        profileDir,
        top ? 'git' : 'directory',
        identity,
        String(location.dev),
        String(location.ino),
      ]),
    )
    return { id, profileDir, root, cwd, machine, git: Boolean(top) }
  } catch {
    return undefined
  }
}

export function branchOf(domain: AccessDomain): string | undefined {
  return domain.git ? gitValue(domain.root, 'symbolic-ref', '--quiet', '--short', 'HEAD') : undefined
}

export function checkoutOf(domain: AccessDomain) {
  return { branch: branchOf(domain) ?? null,
    commit: domain.git ? gitValue(domain.root, 'rev-parse', '--verify', 'HEAD') ?? null : null }
}

// --- Cached variants ---------------------------------------------------------------------
// resolveDomain()/branchOf() above are kept exact and uncached: tests and maintenance-import.ts
// rely on calling them directly for a guaranteed-fresh answer. The cached wrappers below exist
// for the hot, repeated call sites (one resolution per model step, searched multiple times per
// query) and are safe to reuse there because their signature is re-derived, cheaply, on every
// call from exactly the filesystem facts that could change the answer - never a blind TTL.

const domainCache = new SignatureCache<AccessDomain | undefined>()

/** Every directory from cwd to the filesystem root, by its `.git` marker - a repo/worktree boundary. */
function gitBoundary(cwd: string): string[] {
  const watch = [cwd]
  let dir = cwd
  for (let depth = 0; depth < 256; depth++) {
    watch.push(join(dir, '.git'))
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return watch
}

/**
 * Cached resolveDomain(): re-validated on every call via a stat-only walk of exactly the
 * boundary a new/removed repository or worktree would touch (no process spawn), so a real cd,
 * `git init`, worktree add/remove, or clone is always seen on the next call.
 */
export function resolveDomainCached(
  profileDir: string,
  cwd: string,
  nonGitRoots: readonly string[] = [],
): AccessDomain | undefined {
  if (!isAbsolute(cwd) || !isAbsolute(profileDir)) return resolveDomain(profileDir, cwd, nonGitRoots)
  let real: string
  try {
    real = realpathSync(cwd)
  } catch {
    return resolveDomain(profileDir, cwd, nonGitRoots)
  }
  const key = [profileDir, real, ...nonGitRoots].join('\u0000')
  const watch = gitBoundary(real)
  // A launch-time Git timeout in an existing checkout says nothing about its identity.
  // Its .git marker will not change when the executable recovers. Retry on the next lookup.
  return domainCache.get(key, watch, () => resolveDomain(profileDir, cwd, nonGitRoots),
    domain => domain !== undefined || !watch.slice(1).some(marker => existsSync(marker)))
}

/** The exact HEAD file this checkout's symbolic ref lives in, resolving a worktree's private gitdir. */
function headFile(root: string): string | undefined {
  try {
    const marker = join(root, '.git')
    const info = lstatSync(marker)
    if (info.isDirectory()) return join(marker, 'HEAD')
    if (!info.isFile()) return undefined
    const pointer = readFileSync(marker, 'utf8').match(/^gitdir:\s*(.+?)\s*$/mu)?.[1]
    return pointer ? join(isAbsolute(pointer) ? pointer : resolve(root, pointer), 'HEAD') : undefined
  } catch {
    return undefined
  }
}

const branchCache = new SignatureCache<string | undefined>()

/** Cached branchOf(): invalidated by this exact checkout's own HEAD file, never a blind TTL. */
export function branchOfCached(domain: AccessDomain): string | undefined {
  if (!domain.git) return undefined
  const head = headFile(domain.root)
  if (!head) return branchOf(domain)
  return branchCache.get(domain.root, [head], () => branchOf(domain))
}

// Stored project paths and tool schemas use slash-separated paths on every platform.
export function projectRelative(root: string, path: string): string {
  return relative(root, path).split(sep).join('/')
}

export function cleanRelative(value: string): string {
  const p = value.trim()
  if (
    !p ||
    isAbsolute(p) ||
    p.includes('\\') ||
    /[\x00-\x1f\x7f]/u.test(p) ||
    /^[A-Za-z]:/.test(p) ||
    p.split('/').some((part) => part === '..' || part.toLowerCase() === '.git')
  )
    throw new Error('invalid_path')
  return (
    p
      .split('/')
      .filter((part) => part && part !== '.')
      .join('/') || '.'
  )
}

/** Resolve inside the active checkout. A same-tree symlink is allowed, a foreign checkout is not. */
export function projectPath(domain: AccessDomain, rel: string): string {
  const clean = cleanRelative(rel)
  let path = domain.root
  for (const part of clean === '.' ? [] : clean.split('/')) {
    path = join(path, part)
    // Checking every existing ancestor also catches dangling symlinks on optional paths.
    let symbolic = false
    try {
      symbolic = lstatSync(path).isSymbolicLink()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (symbolic) {
      try {
        path = realpathSync(path)
      } catch {
        throw new Error('invalid_path')
      }
      if (!inside(domain.root, path)) throw new Error('invalid_path')
      const target = cleanRelative(projectRelative(domain.root, path) || '.')
      // A link directly to a file in a nested checkout skips that checkout's root lexically.
      for (let dir = resolve(domain.root, target); dir !== domain.root; dir = dirname(dir)) {
        if (existsSync(join(dir, '.git'))) throw new Error('invalid_path')
      }
    }
    if (path !== domain.root && existsSync(join(path, '.git'))) throw new Error('invalid_path')
  }
  return path
}

/** Walk components in filesystem order so a symlink followed by ".." cannot hide an escape. */
export function scopedPath(domain: AccessDomain, target: string, base = domain.cwd): string {
  if (!target || typeof target !== 'string') throw new Error('invalid_path')
  let current = base
  if (isAbsolute(target)) {
    const prefix = domain.root.endsWith(sep) ? domain.root : domain.root + sep
    if (target === domain.root) return domain.root
    if (!target.startsWith(prefix)) throw new Error('invalid_path')
    target = target.slice(prefix.length)
    current = domain.root
  }
  for (const part of target.replaceAll(sep, '/').split('/')) {
    if (!part || part === '.') continue
    current = part === '..' ? dirname(current) : join(current, part)
    if (!inside(domain.root, current)) throw new Error('invalid_path')
    current = projectPath(domain, projectRelative(domain.root, current) || '.')
  }
  return current
}

/** Resolve the effective target of a file tool (or a reported Bash cwd) in this worktree. */
export function toolPathInDomain(domain: AccessDomain, target: string, workdir = domain.cwd): boolean {
  try {
    scopedPath(domain, target, scopedPath(domain, workdir))
    return true
  } catch {
    return false
  }
}
