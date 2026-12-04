import { lstatSync } from 'node:fs'

/**
 * A cheap fingerprint of a fixed list of filesystem paths: changes whenever any of them is
 * created, removed, or has its identity, size or modification time change. Built from `lstat`
 * only, so it is far cheaper than whatever expensive work it guards (a git spawn, a parsed
 * Makefile), and it is never derived from a clock - a cache keyed on it is invalidated by real
 * filesystem events, never by elapsed time.
 */
export function pathSignature(paths: readonly string[]): string {
  return paths
    .map((path) => {
      try {
        const s = lstatSync(path)
        return `${s.dev}:${s.ino}:${Math.trunc(s.mtimeMs)}:${s.size}`
      } catch {
        return '-'
      }
    })
    .join('|')
}

/**
 * Memoizes one value per key, recomputing only when the caller-supplied set of watched paths'
 * signature differs from the signature recorded when that key was last computed.
 */
export class SignatureCache<T> {
  private readonly entries = new Map<string, { sig: string; value: T }>()
  get(key: string, watch: readonly string[], compute: () => T, cacheable?: (value: T) => boolean): T {
    const sig = pathSignature(watch)
    const cached = this.entries.get(key)
    if (cached && cached.sig === sig) return cached.value
    const value = compute()
    if (!cacheable || cacheable(value)) this.entries.set(key, { sig, value })
    else this.entries.delete(key)
    return value
  }
}
