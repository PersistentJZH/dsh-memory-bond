import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after } from 'node:test'

// Windows keeps open SQLite files locked. Remove this file's fixtures after
// all per-test database and host disposal hooks have finished.
const root = mkdtempSync(join(tmpdir(), 'dsh-memory-tests-'))
after(() => rmSync(root, { recursive: true, force: true }))

export const tempDirectory = (prefix: string) => realpathSync(mkdtempSync(join(root, prefix)))
