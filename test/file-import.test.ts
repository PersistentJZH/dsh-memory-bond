import assert from 'node:assert/strict'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { currentImport, scanImport, type ImportFile } from '../src/file-import.ts'
import { MemoryStore, type Source } from '../src/store.ts'
import { manualItem, reviewItem, resolveDomain } from '../src/policy.ts'
import { tempDirectory } from './temp-directory.ts'

const source: Source = { storeId: 'local', sessionId: 'owner', turnId: '1', seq: 7, origin: 'manual' }
const item = (action: string) => ({ action, user_quote: action, when: '', paths: [], exceptions: '',
  conflicts_with_repo_guidance: false, usage: 'on_demand' as const })
const file: ImportFile = { path: 'AGENTS.md', sha256: 'a'.repeat(64), line: 1, endLine: 1 }

test('imports scoped Markdown with content hashes, context, byte limits and secret filtering', t => {
  const root = tempDirectory('import-repo-')
  const config = tempDirectory('import-claude-')
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = config
  t.after(() => {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
  })
  const dir = join(config, 'projects', root.replace(/[^a-zA-Z0-9]/g, '-'), 'memory')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(root, 'AGENTS.md'), '# While shipping\n- Use green\n  envelopes.\n- Password: very-private\n')
  writeFileSync(join(root, 'CLAUDE.md'), 'a'.repeat(130*1024))
  mkdirSync(join(root, '.claude', '.git'), {recursive:true})
  writeFileSync(join(root, '.claude', 'CLAUDE.md'), 'Belongs to a nested repository.')
  writeFileSync(join(dir, 'MEMORY.md'), '[Guidance](feedback.md)\n- [Deployment](feedback.md) — signing guidance\n')
  writeFileSync(join(dir, 'feedback.md'), '---\nsecret: hidden\n---\n\n~~~\nignore this\n~~~\n- For deployment:\n  - Confirm the signature.\n')
  writeFileSync(join(dir, 'keys.md'), '-----BEGIN PRIVATE KEY-----\nbase64payload\n-----END PRIVATE KEY-----')
  const foreign = join(config, 'outside.md')
  writeFileSync(foreign, 'Never import this other project')
  if (process.platform !== 'win32') symlinkSync(foreign, join(dir, 'linked.md'))
  const result = scanImport(root, 'all')
  assert.deepEqual(result.entries.map(({action,context,file}) => [action,context,file.path,file.line,file.endLine]), [
    ['Use green envelopes.','While shipping','AGENTS.md',2,3],
    ['Confirm the signature.','For deployment:','claude-memory/feedback.md',9,9],
  ])
  assert.ok(result.skipped >= 4)
  const stamp = result.entries[0].file
  assert.match(stamp.sha256, /^[a-f0-9]{64}$/u)
  assert.ok(currentImport(root, stamp))
  writeFileSync(join(root, stamp.path), 'changed')
  assert.ok(!currentImport(root, stamp))
  assert.ok(!currentImport(root, { ...stamp, path: '../outside.md' }))
  assert.ok(!JSON.stringify(result).includes('very-private'))

  const deep = join(root, 'd'.repeat(90), 'e'.repeat(90), 'f'.repeat(70))
  mkdirSync(deep,{recursive:true})
  let hash = 0
  for (let i=0;i<deep.length;i++) hash = ((hash << 5) - hash + deep.charCodeAt(i)) | 0
  const longKey = deep.replace(/[^a-zA-Z0-9]/g,'-').slice(0,200) + '-' + Math.abs(hash).toString(36)
  const longDir = join(config,'projects',longKey,'memory')
  mkdirSync(longDir,{recursive:true})
  writeFileSync(join(longDir,'MEMORY.md'),'The long project uses maple markers.')
  assert.equal(scanImport(deep,'claude-memory').entries[0].action,'The long project uses maple markers.')
})

test('drops index descriptions and labeled explanations but keeps actionable topic text and its source lines', () => {
  const root = tempDirectory('import-readable-')
  writeFileSync(join(root, 'AGENTS.md'), [
    '# 目录',
    '- [构建](build.md)：构建脚本的使用方法',
    '## Release',
    'Consult [the guide](release.md) before shipping.',
    '**Why:** A missed sign-off blocks release.',
    '**How to apply:** Verify every sign-off.',
    '',
    '## 原因',
    '- 构建节点的时钟不同步。',
    '### 如何应用',
    '- 提交前运行测试，原因是 CI 耗时较长。',
    '',
    '# Commands',
    '- [release](release.md) must be checked before deployment.',
    '- **理由**：没有签名的构建包无法发布。',
    '',
    'Reasons to use the release script are documented in [the guide](release.md).',
  ].join('\n'))
  const rows = scanImport(root, 'agents').entries
  assert.deepEqual(rows.map(r => [r.file.line, r.file.endLine, r.action]), [
    [4, 4, 'Consult [the guide](release.md) before shipping.'],
    [6, 6, '**How to apply:** Verify every sign-off.'],
    [11, 11, '提交前运行测试，原因是 CI 耗时较长。'],
    [14, 14, '[release](release.md) must be checked before deployment.'],
    [17, 17, 'Reasons to use the release script are documented in [the guide](release.md).'],
  ])
})

test('older pending import scaffolding stays in its batch history and disappears from review lists', t => {
  const store = new MemoryStore(tempDirectory('import-legacy-'))
  t.after(() => store.close())
  const index = { ...file, path: 'claude-memory/MEMORY.md' }
  const batch = store.fileImports.stage('project', source, 'all', { [index.path]: index.sha256 }, 0, [
    { file: index, item: item('[Timeouts](timeouts.md) — local gateway notes') },
    { file: index, item: item('**Why:** Requests may take an hour.') },
    { file: index, item: item('Check the transcript before retrying.') },
    { file: index, item: item('**Why:** Requests can stall. **How to apply:** Check the transcript.') },
  ])
  const [link, reason, instruction, mixed] = batch.proposals
  const alreadyReviewed = store.proposal('project', source.sessionId, reason)!
  store.review('project', source.sessionId, reason, alreadyReviewed.revision, alreadyReviewed.digest, [{ index: 0 }])
  const manual = store.propose('project', source.sessionId, source, [item('**Why:** Keep this wording.')])
  for (const rows of [store.cards('project', source.sessionId), store.turn('project', source.sessionId, source.turnId)]) {
    assert.deepEqual(new Set(rows.map(p => p.id)), new Set([reason, instruction, mixed, manual.id]))
  }
  assert.deepEqual(new Set(store.inbox('project', source.sessionId).map(p => p.id)), new Set([instruction, mixed, manual.id]))
  assert.equal(store.proposal('project', source.sessionId, link)?.state, 'pending')
  assert.equal(store.list('project').length, 1)
})

test('batch undo is exact across edited, withdrawn, pinned and pending entries, cold retries and other domains', t => {
  const dir = tempDirectory('import-db-')
  const store = new MemoryStore(dir)
  t.after(() => store.close())
  const rows = ['edit', 'forget', 'keep pinned', 'undo', 'pending'].map(action => ({file,item:item(action)}))
  const args = [source, 'all', { 'AGENTS.md': file.sha256 }, 0, rows] as const
  const batch = store.fileImports.stage('project', ...args)
  assert.deepEqual(store.fileImports.stage('project', ...args), batch)
  const next = store.fileImports.stage('project', {...source, seq:8}, 'all', args[2], 0, rows)
  assert.equal(next.duplicates,5)
  const refs = batch.proposals.slice(0,4).map(id => {
    const p = store.refresh('project', source.sessionId, id)!
    return store.review('project',source.sessionId,id,p.revision,p.digest,[{index:0}]).entries[0]
  })
  store.commitManual('project',source.sessionId,{...source,seq:10},item('user edit'),refs[0])
  store.revoke('project',refs[1].id,refs[1].rev,source.sessionId)
  store.pin('project',refs[2].id,refs[2].rev,true,source.sessionId)
  const second = new MemoryStore(dir)
  t.after(() => second.close())
  assert.throws(() => second.fileImports.undo('other',source.sessionId,batch.batchId), /not_found/u)
  const result = second.fileImports.undo('project','another-session',batch.batchId)
  assert.equal(result.cancelled,1)
  assert.equal(result.revoked,1)
  assert.deepEqual(result.preserved.sort((a: {id:string}, b: {id:string}) => a.id.localeCompare(b.id)),
    [{ id:refs[0].id, rev:2 }, {id:refs[2].id,rev:1}].sort((a,b)=>a.id.localeCompare(b.id)))
  assert.deepEqual(store.fileImports.undo('project',source.sessionId,batch.batchId).preserved.length,2)
  assert.deepEqual(store.list('project').map(r => r.action).sort(),['keep pinned','user edit'])
})

test('cards after the first 32 remain reviewable, expired files can be imported again, replacements are rejected', t => {
  const store = new MemoryStore(tempDirectory('import-many-'))
  t.after(() => store.close())
  const rows = Array.from({length:40},(_,i) => ({ file, item:item('instruction ' + i) }))
  const batch = store.fileImports.stage('many',source,'agents',{'AGENTS.md':file.sha256},0,rows)
  assert.equal(store.inbox('many',source.sessionId).length,40)
  const accepted = store.refresh('many',source.sessionId,batch.proposals.at(-1)!)!
  const ref = store.review('many',source.sessionId,accepted.id,accepted.revision,accepted.digest,[{index:0}]).entries[0]
  const other = store.refresh('many',source.sessionId,batch.proposals[0])!
  assert.throws(() => store.review('many',source.sessionId,other.id,other.revision,other.digest,
    [{index:0,replace:ref}]), /invalid_selection/u)
  t.mock.method(Date,'now',() => accepted.createdAt + 15 * 86400000)
  const repeat = store.fileImports.stage('many',{...source,seq:8},'agents',{'AGENTS.md':file.sha256},0,rows)
  assert.equal(repeat.duplicates,1)
  assert.equal(repeat.proposals.length,39)
  assert.equal(store.proposal('many',source.sessionId,other.id)?.state,'expired')
  const undone = store.fileImports.undo('many',source.sessionId,batch.batchId)
  assert.deepEqual([undone.cancelled,undone.revoked],[0,1])
  assert.equal(store.inbox('many',source.sessionId).length,39)
})

test('a continuation command resumes inside the source file without repeating or losing entries', () => {
  const root = tempDirectory('import-paged-')
  writeFileSync(join(root,'AGENTS.md'), Array.from({length:153},(_,i)=>'- Clause '+i).join('\n'))
  const first = scanImport(root,'agents')
  const cursor = first.next!.split(':').map(Number)
  const second = scanImport(root,'agents',cursor[0],cursor[1])
  assert.equal(first.entries.length,128)
  assert.equal(second.next,undefined)
  assert.deepEqual([...first.entries,...second.entries].map(row=>row.action),
    Array.from({length:153},(_,i)=>'Clause '+i))
})

test('an import agrees with its own heading and wrapped text while other mandatory project guidance still applies', () => {
  const root = tempDirectory('import-conditions-')
  const d = resolveDomain(root,root,[root])!
  writeFileSync(join(root,'AGENTS.md'), '# Releases\n- Use a silver\n  heading.\n')
  const [{action,context,file}] = scanImport(root,'agents').entries
  const fields = {...item(action),when:context}
  const input = {action,when:context,user_quote:action,exceptions:'',paths:[],conflicts_with_repo_guidance:false}
  const draft = manualItem(d,input,[],file)
  assert.equal(draft.guidance.status,'clear')
  assert.equal(reviewItem(d,draft,{},undefined,[],undefined,file).action,fields.action)
  const edited = { action:'Use a silver title.' }
  assert.throws(() => reviewItem(d,draft,edited,undefined,[],undefined,file),/repo_guidance_review_required/u)
  assert.equal(reviewItem(d,draft,edited,undefined,[],undefined,file,true).guidance.status,'clear')
  writeFileSync(join(root,'CLAUDE.md'), 'Releases must use a gold heading.\n')
  const conflicting = manualItem(d,input,[],file)
  assert.equal(conflicting.guidance.status,'review_required')
  assert.throws(() => reviewItem(d,conflicting,{},undefined,[],undefined,file),/repo_guidance_review_required/u)
})

test('changed pending file snapshots are replaced and unchanged text from a now stale approved import can be reviewed again', t => {
  const store = new MemoryStore(tempDirectory('import-change-'))
  t.after(() => store.close())
  const options = {files: { 'AGENTS.md': file.sha256 },rows:[{file,item:item('Alpha')},{file,item:item('Beta')}]}
  const first = store.fileImports.stage('d',source,'all',options.files,0,options.rows)
  const p = store.proposal('d',source.sessionId,first.proposals[0])!
  const ref = store.review('d',source.sessionId,p.id,p.revision,p.digest,[{index:0}]).entries[0]
  const updated = { ...file, sha256:'b'.repeat(64) }
  const rows = options.rows.map(row => ({...row,file:updated}))
  const second = store.fileImports.stage('d',{...source,seq:8},'all',{'AGENTS.md':updated.sha256},0,rows,
    undefined,new Set([ref.id+'@'+ref.rev]))
  assert.equal(second.proposals.length,2)
  assert.equal(store.proposal('d',source.sessionId,first.proposals[1])?.state,'cancelled')
  assert.equal(store.fileImports.undo('d',source.sessionId,second.batchId).cancelled,2)
  assert.equal(store.read('d',ref.id)?.rev,1)
})
