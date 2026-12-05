// Verify the release tarball against memory and a snapshot written by the published plugin.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const candidate = resolve(process.argv[2])
const trial = mkdtempSync(join(tmpdir(), 'bond-release-upgrade-'))
const domain = 'release-upgrade-fixture'
const session = 'release-check'
const action = 'Run the release checks before tagging a version.'

async function unpackStore(archive, directory) {
  const root = join(trial, directory)
  mkdirSync(root)
  execFileSync('tar', ['-xzf', archive, '-C', root, 'package/dist'])
  return (await import(pathToFileURL(join(root, 'package/dist/store.js')))).MemoryStore
}

try {
  const packed = JSON.parse(execFileSync('npm', ['pack', 'dsh-memory-bond@latest', '--ignore-scripts', '--json',
    '--registry=https://registry.npmjs.org', '--pack-destination', trial], {encoding:'utf8'}))[0]
  const PreviousStore = await unpackStore(join(trial, packed.filename), 'previous')
  const CandidateStore = await unpackStore(candidate, 'candidate')
  const profile = join(trial, 'profile')
  const old = new PreviousStore(profile)
  let memory, snapshot
  try {
    const saved = old.commitManual(domain, session, {storeId:session, sessionId:session, turnId:'1', seq:1, origin:'manual'},
      {action, when:'', exceptions:'', paths:[], user_quote:'', conflicts_with_repo_guidance:false})
    memory = saved.entries[0].id
    snapshot = old.maintenance.backup(domain).id
  } finally { old.close() }

  const upgraded = new CandidateStore(profile)
  const recovery = join(trial, 'recovery')
  const backups = join(recovery, 'memory-bond', 'backups')
  try {
    assert.equal(upgraded.read(domain, memory)?.action, action)
    assert.ok(upgraded.maintenance.listBackups(domain).some(row => row.id === snapshot))
  } finally { upgraded.close() }
  mkdirSync(backups, {recursive:true})
  copyFileSync(join(profile, 'memory-bond/backups/projects.sqlite'), join(backups, 'projects.sqlite'))
  const restored = new CandidateStore(recovery)
  try {
    assert.equal(restored.maintenance.restore(domain, snapshot, session).restored, 1)
    assert.equal(restored.read(domain, memory)?.action, action)
  } finally { restored.close() }
  console.log('Verified memory upgrade and snapshot recovery from npm version ' + packed.version)
} finally {
  rmSync(trial, {recursive:true, force:true})
}
