import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { resolveDomain, type AccessDomain } from './domain.ts'
import type { HostEvent } from './host.ts'
import type { Source } from './store.ts'
import type { StoredHandle } from './maintenance.ts'
import type { HistoryInput } from './maintenance-store.ts'

interface Identity {
  id: string
  born: number
}
function identity(domain: AccessDomain, cwd: string, roots: readonly string[]): Identity | undefined {
  try {
    if (!isAbsolute(cwd) || realpathSync(cwd) !== resolve(cwd)) return
    const actual = resolveDomain(domain.profileDir, cwd, roots)
    if (actual?.id !== domain.id) return
    const paths = [cwd, actual.root]
    if (actual.git) {
      const value = execFileSync('git', ['-C', cwd, 'rev-parse', '--git-common-dir'], {
        env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
        encoding: 'utf8',
        timeout: 1500,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim()
      if (!value) return
      paths.push(realpathSync(resolve(cwd, value)))
    }
    const dates = paths.map((p) => statSync(p).birthtimeMs)
    if (!dates.every((t) => Number.isFinite(t) && t > 0)) return
    return { id: actual.id, born: Math.max(...dates) }
  } catch {
    return
  }
}
function importProof(source: Source, e: HostEvent, auth: Identity, cwd: string) {
  return (
    'import:' +
    createHash('sha256')
      .update(JSON.stringify([source, e, auth, cwd]))
      .digest('hex')
  )
}
export function verifyImported(
  entry: HistoryInput & { cwd: string },
  event: HostEvent,
  d: AccessDomain,
  roots: readonly string[],
) {
  const auth = identity(d, entry.cwd, roots)
  return auth && importProof(entry.source, event, auth, entry.cwd) === entry.proof
}
/** Fixed event-local coordinates from trusted host records. No model/command text can change cwd. */
export async function importable(
  h: StoredHandle,
  domain: AccessDomain,
  stream: string,
  roots: readonly string[],
  memoryEnabledAt: (time: number) => boolean,
) {
  const found = new Map<number, HistoryInput & { cwd: string }>()
  const marked = new Set<number>(),
    identities = new Map<string, Identity | undefined>()
  const cut = h.inheritedEventCount
  let cwd = cut === 0 ? h.header.cwd : undefined,
    turn: string | undefined,
    offset = cut
  while (true) {
    const { events } = await h.read(offset, 256)
    for (const e of events) {
      if (e.type === 'plugin:project-memory/source' && typeof e.data.sourceSeq === 'number')
        marked.add(e.data.sourceSeq)
      if (e.type === 'working-directory/change') cwd = e.data.cwd
      if (e.type === 'turn/start') turn = Number.isSafeInteger(e.data.turn) ? String(e.data.turn) : undefined
      if (e.type === 'turn/end') turn = undefined
      if (
        !turn ||
        !cwd ||
        e.type !== 'user/message' ||
        e.data.source?.kind !== 'user' ||
        !Number.isSafeInteger(e.time) ||
        !memoryEnabledAt(e.time!)
      )
        continue
      if (!identities.has(cwd)) identities.set(cwd, identity(domain, cwd, roots))
      const auth = identities.get(cwd)
      if (!auth || Math.floor(auth.born) > e.time! || h.header.createdAt > e.time!) continue
      const source = {
        storeId: stream,
        sessionId: h.id,
        turnId: turn,
        seq: e.seq,
        time: e.time,
        origin: 'user' as const,
      }
      const proof = importProof(source, e, auth, cwd)
      found.set(e.seq, { source, proof, cwd })
    }
    offset += events.length
    if (events.length < 256) break
  }
  // A recorded binding, even a foreign or malformed binding, always overrides any path reconstruction.
  for (const seq of marked) found.delete(seq)
  return { found, last: offset - 1 }
}
