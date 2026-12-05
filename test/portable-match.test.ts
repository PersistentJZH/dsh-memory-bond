import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { gitRemoteKey, matchPortableProject, repoRemoteKey } from '../src/portable-match.ts'
import { tempDirectory } from './temp-directory.ts'

test('remote hints normalize common Git transports, keep forks separate, and omit credentials and local paths', () => {
  const url = 'https://github.com/Example/App.git'
  const common = gitRemoteKey(url)
  assert.match(common!, /^[a-f0-9]{64}$/u)
  for (const candidate of [
    'git@github.com:example/app.git', 'ssh://git@github.com:22/Example/App/',
    'git://github.com:9418/Example/App.git', 'https://user:secret@GITHUB.COM:443/Example/App.git?auth=private',
  ]) assert.equal(gitRemoteKey(candidate), common)
  for (const candidate of ['https://github.com/Other/App.git', 'ssh://git@github.com:2222/Example/App'])
    assert.notEqual(gitRemoteKey(candidate), common)
  for (const candidate of ['/Users/name/project', 'C:\\Users\\project', 'D:/work/project', 'file:///repo', '../repo', 'ext::helper'])
    assert.equal(gitRemoteKey(candidate), undefined)
  assert.notEqual(gitRemoteKey('https://host.invalid/Repo'), gitRemoteKey('https://host.invalid/repo'))
})

test('read only the local repository origin; an absent origin has no hint', () => {
  const cwd = tempDirectory('remote-')
  execFileSync('git', ['init', '-q', cwd])
  assert.equal(repoRemoteKey(cwd), undefined)
  execFileSync('git', ['-C', cwd, 'config', '--local', 'remote.origin.url', 'git@example.org:team/app.git'])
  assert.equal(repoRemoteKey(cwd), gitRemoteKey('https://example.org/team/app'))
})

test('stable bindings take priority and equal remote hints require selection across clones', () => {
  const source = { projectId: 'p', remote: 'hash' }
  const a = { domain: 'a', remote: 'hash' }, b = { domain: 'b', remote: 'hash' }
  const other = { domain: 'c', projectId: 'elsewhere', remote: 'hash' }
  assert.deepEqual(matchPortableProject(source, [other]), { kind: 'unmatched', candidates: [] })
  assert.deepEqual(matchPortableProject(source, [a, other]), { kind: 'suggested', candidates: ['a'] })
  assert.deepEqual(matchPortableProject(source, [a, b]), { kind: 'ambiguous', candidates: ['a', 'b'] })
  const linked = { domain: 'd', projectId: 'p' }
  assert.deepEqual(matchPortableProject(source, [a, b, linked, linked]), { kind: 'bound', candidates: ['d'] })
  assert.deepEqual(matchPortableProject({ projectId: 'p' }, [a, b]), { kind: 'unmatched', candidates: [] })
})
