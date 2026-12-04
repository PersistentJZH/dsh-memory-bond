import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { digest } from './domain.ts'
import { StoreError } from './store.ts'

export const snapshotHash = (s: string | null) => digest(JSON.stringify(s))
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT'
function unlink(path: string) {
  try {
    unlinkSync(path)
  } catch (error) {
    if (!missing(error)) throw error
  }
}
function create(path: string, text: string, mode: number) {
  const fd = openSync(path, 'wx', mode)
  try {
    writeFileSync(fd, text)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}
function hashFile(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > 2_000_000) return undefined
    return snapshotHash(readFileSync(fd, 'utf8'))
  } finally {
    closeSync(fd)
  }
}
function identity(path: string) {
  try {
    const s = lstatSync(path, { bigint: true })
    return String(s.dev) + '/' + s.ino
  } catch (error) {
    if (!missing(error)) throw error
  }
}
interface Intent {
  nonce: string
  before: string
  after: string
}
function siblings(target: string, nonce: string) {
  const base = join(dirname(target), '.' + basename(target) + '.dsh-export-' + nonce)
  return { next: base + '.next', previous: base + '.previous' }
}
function recover(target: string, journal: string) {
  // Preparing the intent precedes all changes to the checkout. Only a complete atomic record counts.
  unlink(journal + '.prepare')
  if (!existsSync(journal)) return
  const record: Intent = JSON.parse(readFileSync(journal, 'utf8'))
  if (!/^[a-f0-9-]{36}$/u.test(record.nonce) || !/^[a-f0-9]{64}$/u.test(record.before))
    throw new StoreError('invalid_export_journal')
  const { next, previous } = siblings(target, record.nonce)
  let preserved = false
  if (identity(previous)) {
    if (!identity(target)) {
      try {
        linkSync(previous, target)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    }
    // Editors may replace a path, or keep writing the inode they had open. Preserve both versions on divergence.
    if (identity(previous) === identity(target) || hashFile(previous) === record.before) unlink(previous)
    else preserved = true
  }
  unlink(next)
  unlink(journal)
  if (preserved)
    throw new StoreError(
      'export_conflict',
      '并发修改已保留在 ' + basename(previous) + '，当前目标文件也已保留。',
    )
}

/** A SQLite writer lock is released by the kernel on process exit, without a racy PID/age-based unlock. */
export function withExportTarget<T>(path: string, work: (journal: string) => T, authorize?: () => void): T {
  // macOS and Linux can run separate DSH profiles with separate HOME and TMPDIR against the same checkout.
  const folder = process.getuid
    ? join('/tmp', 'dsh-export-' + process.getuid())
    : join(tmpdir(), 'dsh-project-memory-exports')
  try {
    mkdirSync(folder, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const owner = lstatSync(folder)
  if (!owner.isDirectory() || (process.getuid && (owner.uid !== process.getuid() || !!(owner.mode & 0o077))))
    throw new StoreError('invalid_export_lock')
  const key = join(folder, digest(path))
  const lock = new DatabaseSync(key + '.sqlite')
  try {
    lock.exec('PRAGMA busy_timeout=3000; BEGIN IMMEDIATE')
    authorize?.()
    recover(path, key + '.json')
    return work(key + '.json')
  } finally {
    lock.close()
  }
}

export function publishExport(
  path: string,
  before: string | null,
  after: string,
  journal: string,
  append: boolean,
) {
  if (before !== null && append && lstatSync(path).nlink === 1) {
    // An append never replaces the bytes of an uncoordinated editor, even if it races the final comparison.
    const fd = openSync(
      path,
      constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    )
    try {
      const stat = fstatSync(fd, { bigint: true })
      if (
        !stat.isFile() ||
        stat.nlink !== 1n ||
        stat.size > 2_000_000n ||
        readFileSync(fd, 'utf8') !== before
      )
        throw new StoreError('stale_preview')
      writeFileSync(fd, after.slice(before.length))
      fsyncSync(fd)
      if (identity(path) !== String(stat.dev) + '/' + stat.ino || hashFile(path) !== snapshotHash(after))
        throw new StoreError('stale_preview')
    } finally {
      closeSync(fd)
    }
    return
  }
  const record: Intent = { nonce: randomUUID(), before: snapshotHash(before), after: snapshotHash(after) }
  const { next, previous } = siblings(path, record.nonce)
  create(journal + '.prepare', JSON.stringify(record), 0o600)
  renameSync(journal + '.prepare', journal)
  try {
    const mode = before === null ? 0o644 : statSync(path).mode & 0o777
    create(next, after, mode)
    if (before !== null) {
      // Claim exactly the version being replaced. A normal rename onto the destination could silently
      // overwrite an editor's newer inode between checking its hash and publishing the replacement.
      renameSync(path, previous)
      if (hashFile(previous) !== record.before) throw new StoreError('stale_preview')
    }
    try {
      linkSync(next, path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new StoreError('stale_preview')
      throw error
    }
  } finally {
    recover(path, journal)
  }
}
