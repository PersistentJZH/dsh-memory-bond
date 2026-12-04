import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { writeFileSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

/** Exercises actual DSH command dispatch, project sources and model tools through cold processes. */
export function verifyFeatures({ run, sql, repoA, repoB }) {
  writeFileSync(join(repoA, 'router.ts'), 'export const dock = 1\n')
  writeFileSync(join(repoA, 'settings.ts'), 'export const port = 1\n')
  const intro = run(repoA, '登记两个文件的变更关系。', {
    commands: ['/project-memory fact ' + JSON.stringify({
      action: 'router.ts 的 dock 与 settings.ts 的 port 一起变更',
      anchors: [{ path: 'router.ts', symbol: 'dock' }, { path: 'settings.ts', symbol: 'port' }],
    })],
  })
  assert.equal(intro.commands[0].kind, 'success', intro.commands[0].text)
  const named = (repo, commands, session, task = '继续。') => {
    const response = run(repo, task, { session, commands: commands.map((s) => '/project-memory ' + s) })
    return response.commands.map((r) => {
      assert.equal(r.kind, 'success', r.text)
      return JSON.parse(r.text)
    })
  }
  const [status] = named(repoA, ['status'], intro.session)
  const fact = status.rules.find((r) => r.kind === 'fact')
  assert.ok(fact?.knowledge.anchors.length === 2)
  const ep = '以前部署失败，恢复上一版服务后流量正常'
  const fixture = named(
    repoA,
    [
      'episode ' + JSON.stringify({ action: ep }),
      'reference ' + JSON.stringify({ action: '值班联系方式', source: 'router.ts' }),
      'remember ' + JSON.stringify({ action: '发布前登记变更单', when: '发布候选版' }),
      'backup',
    ],
    intro.session,
  )
  const [episodeRef] = fixture[0].entries
  const [ruleRef] = fixture[2].entries
  assert.ok(fixture[3].entries >= 4)
  const prep = run(repoA, '查询已有经验。', {
    waitVectorIds: [episodeRef.id, fact.id, fixture[1].entries[0].id, ruleRef.id],
    calls: [
      { name: 'project_memory_read', args: { id: episodeRef.id } },
      { name: 'project_memory_search', args: { query: '我要回退到先前的版本', mode: 'semantic' } },
    ],
  })
  assert.ok(!prep.index.includes(episodeRef.id) && !prep.index.includes(fact.id))
  assert.equal(JSON.parse(prep.results[0].text).knowledge.verification, 'unverified')
  const semantic = JSON.parse(prep.results[1].text).rules
  assert.ok(
    semantic?.some((r) => r.id === episodeRef.id),
    'semantic retrieval missed: ' + JSON.stringify(semantic),
  )
  const timing = prep.records.find(r => r.type === 'search-timing')
  const searchCall = prep.records.find(r => r.type === 'call' && r.name === 'project_memory_search')
  assert.equal(timing?.callId, searchCall.callId)
  for (const key of ['hostToExecuteMs','returnToHostMs','executeMs','sqliteMs','queueMs','encoderMs'])
    assert.ok(Number.isFinite(timing[key]) && timing[key] >= 0, key)
  assert.equal(timing.coverage, 'complete')
  const rank = semantic.findIndex((r) => r.id === episodeRef.id) + 1
  console.log('中文语义改述命中第 ' + rank + ' 位，共 ' + semantic.length + ' 个结果。')
  const [literal] = named(repoA, ['search --keyword 我要回退到先前的版本'])
  assert.ok(!literal.some((r) => r.id === episodeRef.id), 'semantic control has a lexical match')
  assert.ok(
    sql('SELECT COUNT(*) n FROM memory_vectors WHERE dimensions>0 AND content_hash<>?', '').at(0).n > 0,
  )
  const foreign = named(repoB, ['search --semantic 我要回退到先前的版本', 'read ' + fact.id])
  assert.deepEqual(foreign, [[], { status: 'not_found' }])
  console.log(
    '✓ 手工登记的跨文件事实可核验；经历仅在显式查读时显示。关键词对照漏掉的改述由真实本机句向量召回，另一个仓库无结果。',
  )
  const warm = run(repoA, '查找已有经验。', {
    commands: Array(21).fill('/project-memory search --hybrid 我要回退到先前的版本'),
  })
  const timings = warm.records.filter((r) => r.type === 'command')
  assert.equal(timings.length, 21)
  assert.ok(
    timings.every(
      (r) => r.result.kind === 'success' && JSON.parse(r.result.text).some((hit) => hit.id === episodeRef.id),
    ),
  )
  const samples = timings
    .slice(1)
    .map((r) => r.elapsedMs)
    .sort((a, b) => a - b)
  console.log(
    JSON.stringify({
      benchmark: 'warm-local-hybrid-command',
      corpusSize: 4,
      samples: samples.length,
      excludedColdMs: Math.round(timings[0].elapsedMs),
      p50Ms: Math.round(samples[9]),
      p95Ms: Math.round(samples[18]),
    }),
  )
  const [english] = named(
    repoA,
    ['episode ' + JSON.stringify({ action: 'A restart of the payment gateway restored normal operations.' })],
    intro.session,
  )
  const englishId = english.entries[0].id
  run(repoA, '等待后台索引。', {waitVectorIds:[englishId]})
  const [wordSearch, vectorSearch] = named(repoA, [
    'search --keyword reboot billing server',
    'search --semantic reboot billing server',
  ])
  assert.ok(!wordSearch.some((r) => r.id === englishId))
  assert.equal(
    vectorSearch.at(0)?.id,
    englishId,
    'English local model did not rank the related episode first',
  )
  console.log('✓ 英文语义改述排名第一，关键词对照无命中。')
  const before = named(repoA, ['export agents ' + ruleRef.id + '@1'], intro.session)[0]
  assert.equal(before.status, 'preview')
  assert.equal(existsSync(join(repoA, 'AGENTS.md')), false)
  assert.ok(before.diff.includes('发布前登记变更单'))
  const [applied, repeat] = named(
    repoA,
    ['export apply ' + before.preview, 'export apply ' + before.preview],
    intro.session,
  )
  assert.equal(applied.status, 'written')
  assert.equal(repeat.status, 'unchanged')
  assert.ok(!readFileSync(join(repoA, 'AGENTS.md'), 'utf8').includes('mem-'))
  writeFileSync(join(repoA, 'settings.ts'), 'export const port = 2\n')
  const [stale, after] = named(repoA, ['read ' + fact.id, 'status'])
  assert.equal(stale.status, 'not_found')
  assert.ok(after.needs_review.some((r) => r.id === fact.id))
  console.log('✓ 团队规则经过预览后才写入 AGENTS.md；重复应用幂等，锚点编辑使旧事实失效。')
  const quote = '以后写复盘纪要时，最后都标记待跟进。'
  const mixed = run(repoA, '后台任务重新加载配置后恢复。' + quote, {
    write: true,
    calls: [{name:'project_memory_propose',args:{items:[
      {scope:'project',kind:'fact',usage:'on_demand',subject:'后台任务',topic:'恢复方式',
        action:'后台任务重新加载配置后恢复',user_quote:'后台任务重新加载配置后恢复。'},
      {scope:'global',kind:'preference',usage:'proactive',subject:'本人',topic:'复盘纪要',
        action:'最后都标记待跟进',when:'写复盘纪要时',user_quote:quote},
    ]}}],
  })
  const proposal = JSON.parse(mixed.results[0].text)
  assert.equal(proposal.status,'saved',JSON.stringify(proposal))
  const [local] = named(repoA,['status'],mixed.session)
  const projectFact = local.rules.find(r => r.action === '后台任务重新加载配置后恢复')
  const [detail, expanded] = named(repoA, ['read ' + projectFact.id, 'source ' + projectFact.id], mixed.session)
  assert.equal(detail.action, projectFact.action)
  assert.ok(!('quote' in detail) && !('evidence' in detail) && !('source' in detail))
  assert.equal(expanded.quote, '后台任务重新加载配置后恢复。')
  assert.equal(expanded.evidence, 'verified_user_quote')
  assert.ok(!('action' in expanded))
  const [otherStatus] = named(repoB, ['status'])
  assert.ok(otherStatus.rules.some(r => r.action === '最后都标记待跟进' && r.scope === 'profile'))
  assert.ok(!otherStatus.rules.some(r => r.id === projectFact.id))
  console.log('✓ 同一条发言中的项目事实和个人约定各自保留来源短引，在对应作用域内可见。')

  verifyIntegrationCommand(repoB, repoA, run, sql, named)
}

function verifyIntegrationCommand(repo, otherRepo, run, sql, named) {
  const git = (...args) => execFileSync('/usr/bin/git', ['-c', 'user.name=Fixture',
    '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=/dev/null', ...args],
    { cwd:repo, env:{GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:'/dev/null'}, stdio:'ignore' })
  writeFileSync(join(repo, 'Makefile'), 'integration:\n\t@true\n')
  git('add', 'Makefile')
  git('commit', '-qm', 'Add the Make integration target')
  git('branch', 'make-only')
  writeFileSync(join(repo, 'justfile'), 'integration:\n    @true\n')
  git('add', 'justfile')
  git('commit', '-qm', 'Add the just integration recipe')

  const first = {scope:'project', subject:'本仓库', kind:'rule', usage:'proactive', topic:'集成测试入口',
    keywords:['集成测试命令'], action:'make integration', user_quote:'以后这个仓库的集成测试用 make integration。'}
  function save(item) {
    const turn = run(repo, item.user_quote, {write:true, calls:[{name:'project_memory_propose', args:{items:[item]}}]})
    const receipt = JSON.parse(turn.results[0].text)
    assert.equal(receipt.status, 'saved', JSON.stringify(receipt))
    return receipt.entries[0]
  }
  const initial = save(first)
  const corrected = save({...first, topic:'集成测试命令', action:'just integration',
    user_quote:'更正一下，这个仓库的集成测试改用 just integration。'})
  assert.deepEqual(corrected, {id:initial.id, rev:initial.rev + 1})
  const verifyTask = '帮我验证这个改动。'
  const revisionsDelivered = turn => sql('SELECT rev FROM deliveries WHERE session=? AND id=?', turn.session, initial.id).map(r => r.rev)
  const fresh = run(repo, verifyTask)
  assert.match(fresh.index, /just integration/)
  assert.doesNotMatch(fresh.index, /make integration/)
  assert.deepEqual(revisionsDelivered(fresh), [corrected.rev])
  git('switch', '-q', 'make-only')
  const unsupported = run(repo, verifyTask)
  assert.doesNotMatch(unsupported.index, /(?:make|just) integration/)
  assert.deepEqual(revisionsDelivered(unsupported), [])
  git('switch', '-q', 'main')
  const foreign = run(otherRepo, verifyTask)
  assert.doesNotMatch(foreign.index, /(?:make|just) integration/)
  assert.deepEqual(revisionsDelivered(foreign), [])

  const [undo] = named(repo, ['undo ' + corrected.id + '@' + corrected.rev])
  assert.equal(undo.status, 'restored')
  assert.deepEqual(undo.entries, [{id:initial.id, rev:corrected.rev + 1}])
  const restored = run(repo, verifyTask)
  assert.match(restored.index, /make integration/)
  assert.doesNotMatch(restored.index, /just integration/)
  assert.deepEqual(revisionsDelivered(restored), [undo.entries[0].rev])
  console.log('✓ 更正集成测试入口后，新会话只收到 just integration；缺少 justfile 的分支和其他仓库均未投递；撤销后只收到 make integration。')
}
