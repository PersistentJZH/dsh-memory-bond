import assert from 'node:assert/strict'
import { test } from 'node:test'
import { decryptPortablePackage, encryptPortablePackage, MAX_PACKAGE_BYTES, validatePortablePackage } from '../src/portable-package.ts'

const pkg = {
  version: 1 as const, createdAt: 123456,
  projects: [
    { projectId: 'project-a', name: '项目甲', data: { entries: [{ action: 'private sample conclusion' }] } },
    { projectId: 'profile:personal', name: 'Personal', data: { entries: [] } },
  ],
}
const password = 'example passphrase'

test('portable package encrypts the manifest and conclusions, uses independent salts and decrypts with the exact passphrase', async () => {
  const first = await encryptPortablePackage(pkg, password)
  const second = await encryptPortablePackage(pkg, password)
  assert.notDeepEqual(first, second)
  for (const str of ['project-a', '项目甲', 'private sample conclusion']) assert.equal(first.includes(str), false)
  assert.deepEqual(await decryptPortablePackage(first, password), pkg)
  await assert.rejects(decryptPortablePackage(first, password + ' '), /backup_auth_failed/)
  for (const i of [10, first.length - 20, first.length - 1]) {
    const edited = Buffer.from(first)
    edited[i] ^= 1
    await assert.rejects(decryptPortablePackage(edited, password), /backup_auth_failed/)
  }
})

test('package reader bounds size and rejects unsupported formats before key derivation', async () => {
  await assert.rejects(decryptPortablePackage(Buffer.alloc(0), ''), /invalid_backup_file/)
  await assert.rejects(decryptPortablePackage(Buffer.alloc(MAX_PACKAGE_BYTES + 1), ''), /backup_too_large/)
  const otherVersion = Buffer.alloc(80)
  otherVersion.write('BONDPAK')
  otherVersion[7] = 9
  await assert.rejects(decryptPortablePackage(otherVersion, ''), /unsupported_backup_version/)
  await assert.rejects(encryptPortablePackage(pkg, '  short  '), /invalid_backup_password/)
  await assert.rejects(encryptPortablePackage(pkg, '口'.repeat(400)), /invalid_backup_password/)
})

test('package codec round-trips 256 scopes at 16 MiB and rejects one more scope or byte', async () => {
  const projects = Array.from({ length: 256 }, (_, index) => ({
    projectId: 'project-' + index, name: 'Project ' + index, data: { text: '' },
  }))
  const boundary = { version: 1 as const, createdAt: 123456, projects }
  const extra = { projectId: 'overflow', name: 'Overflow', data: {} }
  assert.throws(() => validatePortablePackage({ ...boundary, projects: [...projects, extra] }), /invalid_backup_file/)

  const limit = 16 * 1024 * 1024
  const empty = await encryptPortablePackage(boundary, password)
  projects[0].data.text = 'x'.repeat(limit - empty.length)
  const file = await encryptPortablePackage(boundary, password)
  assert.equal(file.length, limit)
  assert.deepEqual(await decryptPortablePackage(file, password), boundary)

  projects[0].data.text += 'x'
  await assert.rejects(encryptPortablePackage(boundary, password), /backup_too_large/)
})

test('manifest requires unique bounded project keys and opaque remote hints', () => {
  const project = pkg.projects[0]
  for (const obj of [
    { ...pkg, projects: [] }, { ...pkg, projects: [project, project] },
    { ...pkg, createdAt: -1 }, { ...pkg, createdAt: 9999999999999999 },
    ...[{ projectId: '../other' }, { name: 'x\u0000' }, { remote: 'https://user:password@example.invalid' }, { data: null }]
      .map(fields => ({ ...pkg, projects: [{ ...project, ...fields }] })),
  ]) assert.throws(() => validatePortablePackage(obj), /invalid_backup_file/)
  assert.throws(() => validatePortablePackage({ ...pkg, version: 2 }), /unsupported_backup_version/)
})
