#!/usr/bin/env node
// Real DSH pipeline, native Bash, and user command execution against a fresh, disposable Git project.
'use strict'
const assert = require('node:assert/strict')
const { execFileSync, spawnSync } = require('node:child_process')
const fs = require('node:fs')
const { createRequire } = require('node:module')
const { tmpdir } = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const app = process.env.DSH_APP || '/Applications/DeepSeek Harness.app'
const anchor = path.join(app, 'Contents/Resources/app.asar/dsh/package.json')

function parent() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'dsh-knowledge-')))
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    HOME: dir,
    DSH_HOME: path.join(dir, 'dsh'),
    DSH_AGENTS_HOME: path.join(dir, 'agents'),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  }
  try {
    const repo = path.join(dir, 'repo')
    for (const name of ['repo', 'profile']) fs.mkdirSync(path.join(dir, name))
    execFileSync('git', ['-C', repo, 'init', '-q'], { env })
    fs.writeFileSync(
      path.join(repo, 'Makefile'),
      'native-fail:\n\t@echo fixture-error\n\t@false\nverify:\n\t@echo yes > verified\nforbidden:\n\t@echo bad > forbidden\nexternal-deny:\n\t@echo bad > external\n',
    )
    const child = spawnSync(
      path.join(app, 'Contents/MacOS/DeepSeek Harness'),
      ['--expose-internals', __filename, 'worker', dir],
      { env, stdio: 'inherit', timeout: 55000 },
    )
    if (child.status !== 0)
      throw Error('本机 DSH 知识验证未通过（' + (child.error?.message ?? child.status) + '）')
  } finally {
    fs.rmSync(dir, { force: true, recursive: true })
  }
}

async function worker(dir) {
  const load = createRequire(anchor),
    pkg = (n) => load('@deepseek-ai/' + n)
  if (process.env.DSH_EXPECT_VERSION)
    assert.equal(pkg('dsh-agent/package.json').version, process.env.DSH_EXPECT_VERSION)
  const { Context } = pkg('cordis'),
    { LlmAdapter, createUserMessage } = pkg('dsh-llm')
  const ctx = new Context(),
    root = path.join(dir, 'repo'),
    controller = new AbortController()
  const sourceText = '排错条目私有标题'
  let requests = 0,
    reference,
    guard,
    run,
    lastError
  const results = new Map()
  class Fixture extends LlmAdapter {
    async resolveModel(provider, id) {
      return { provider, id, name: id, context: { contextWindow: 16384 } }
    }
    async *stream(req) {
      try {
        assert.equal(req.sessionId, 'knowledge')
        assert.equal(req.purpose, undefined)
        requests++
        assert.equal(req.tools.some(tool => tool.name === 'project_memory_experience'), requests >= 3)
        const ticket = req.messages.filter((m) => m.source?.kind === 'project-memory-ticket').at(-1)
        const text = ticket?.content[0]?.text
        const last = req.messages.filter((m) => m.role === 'tool').at(-1)
        const toolText = last?.content.map((b) => b.text ?? '').join('\n') ?? ''
        const stable = req.messages
          .filter((m) => m.source?.kind === 'runtime-context')
          .flatMap((m) => m.source.sections)
          .find((s) => s.name === 'project-memory:index')
        assert.ok(!stable?.text.includes(sourceText) && !stable?.text.includes(reference.id))
        let name = 'bash',
          args = {}
        switch (requests) {
          case 1:
          case 3:
            if (requests === 3) {
              assert.match(toolText, /fixture-error/)
              assert.match(toolText, /exit code: [1-9]/)
              assert.equal(req.messages.filter((m) => m.source?.kind === 'project-memory-ticket').length, 2)
            }
            assert.ok(text && !text.includes(sourceText) && !text.includes(reference.id))
            name = 'project_memory_ticket'
            args = { ticket: text.match(/k-[a-f0-9-]{36}/u)[0] }
            break
          case 2:
          case 4:
            assert.ok(
              JSON.parse(toolText).items.some((r) => r.id === reference.id && r.action === sourceText),
            )
            args = { command: requests === 2 ? 'make native-fail' : 'make forbidden' }
            break
          case 5:
            assert.ok(last.isError && toolText.includes(guard.id + '@1'))
            args = { command: 'make external-deny' }
            break
          case 6:
            assert.ok(last.isError && toolText.includes('external policy'))
            args = { command: 'make verify' }
            break
          case 7:
            assert.equal(results.get('knowledge-6')?.value?.exitCode, 0)
            name = 'project_memory_experience'
            args = { callId: 'knowledge-5', topic: 'Build diagnostics', action: 'A blocked call is not evidence.' }
            break
          case 8:
            assert.equal(JSON.parse(toolText).status, 'invalid_source')
            name = 'project_memory_experience'
            args = { callId: 'knowledge-2', topic: 'Build diagnostics', action: 'The native-fail target exercises the build failure path.' }
            break
          case 9:
            assert.equal(JSON.parse(toolText).status, 'pending')
            name = 'project_memory_experience'
            args = { callId: 'knowledge-2', topic: 'Another phrasing', action: 'A retry should show the original card.' }
            break
          case 10:
            assert.equal(JSON.parse(toolText).proposalId, JSON.parse(results.get('knowledge-8').value).proposalId)
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
            yield { type: 'finish', reason: { kind: 'stop' } }
            return
          default:
            throw Error('unexpected request ' + requests)
        }
        if (name === 'bash') args.description = 'Run a synthetic validation target'
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield {
          type: 'block-end',
          index: 0,
          block: { type: 'tool-call', name, id: 'knowledge-' + requests, arguments: JSON.stringify(args) },
        }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      } catch (e) {
        lastError = e
        throw e
      }
    }
  }
  let handle
  try {
    ctx.provide('profileContext', { dir: path.join(dir, 'profile'), installAnchor: anchor })
    for (const n of [
      'dsh-llm',
      'dsh-session',
      'dsh-session-projection',
      'dsh-system-prompt',
      'dsh-tools',
      'dsh-tool-executor-native',
      'dsh-agent',
      'dsh-fs-local',
      'dsh-working-directory',
      'dsh-commands',
      'dsh-subprocess-local',
      'dsh-shell-env',
      'dsh-bash-local',
      'dsh-tool-bash',
      'dsh-agent-loop',
    ]) {
      const p = pkg(n)
      await ctx.plugin(p.default ?? p, n === 'dsh-agent-loop' ? { agents: [] } : undefined)
    }
    const plugin = await import(pathToFileURL(path.resolve(__dirname, '../dist/index.js')).href)
    await ctx.plugin({ name: plugin.name, inject: plugin.inject, apply: plugin.apply })
    ctx.on('tools/pre-execute', async (exec, next) => {
      if (exec.name === 'bash' && exec.arguments.command === 'make external-deny')
        return { kind: 'deny', reason: 'external policy' }
      return next()
    })
    ctx.on('tools/result', (exec, result) => results.set(exec.callId, result))
    ctx.llm.registerAdapter(['knowledge-fixture'], new Fixture())
    handle = await ctx.agents.create({
      sessionId: 'knowledge',
      agentOptions: { provider: 'knowledge-fixture', model: 'synthetic' },
      meta: { cwd: root },
    })
    const agent = handle.agent
    async function command(verb, arg, ok = true) {
      const input = '/project-memory ' + verb + ' ' + (typeof arg === 'string' ? arg : JSON.stringify(arg))
      const { result } = await ctx.commands.execute(agent, input, [], controller.signal)
      assert.equal(result.kind, ok ? 'success' : 'error', result.text)
      return ok ? JSON.parse(result.text) : result.text
    }
    reference = (
      await command('reference', {
        action: sourceText,
        source: 'Makefile',
        trigger: { command: 'make native-fail', text: '触发定位' },
      })
    ).entries[0]
    guard = (
      await command('guard', { action: '禁用旧入口', match: { command: 'make forbidden' }, confirm: true })
    ).entries[0]
    const otherGuard = (
      await command('guard', {
        action: '另一个禁令',
        match: { command: 'make external-deny' },
        confirm: true,
      })
    ).entries[0]
    const episode = (
      await command('episode', { action: '曾遇到构建失败', failure: { command: 'make native-fail' } })
    ).entries[0]
    const recipe = {
      action: '缓存诊断',
      anchors: [{ path: 'Makefile' }],
      steps: {
        locate: '定位缓存文件',
        diagnose: '查看缓存状态',
        repair: '更新测试缓存',
        verify: 'make verify',
        basis: '合成项目内的缓存测试',
      },
    }
    run = (await command('runbook', recipe)).entries[0]
    assert.match(
      await command('export', 'skill ' + run.id + '@1 cache-check', false),
      /verified_runbook_required/,
    )
    agent.followup(
      createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: '触发定位并完成合成项目的检查。' }],
      }),
    )
    await agent.whenIdle()
    if (lastError) throw lastError
    assert.equal(
      requests,
      10,
      JSON.stringify(agent.session.snapshotEvents().findLast((e) => e.type === 'turn/end')?.data.reason),
    )
    assert.equal(fs.existsSync(path.join(root, 'forbidden')), false)
    assert.equal(fs.existsSync(path.join(root, 'external')), false)
    assert.equal(fs.readFileSync(path.join(root, 'verified'), 'utf8'), 'yes\n')
    const [pending] = await command('inbox', '')
    assert.equal(pending.source.origin, 'tool')
    assert.equal(pending.items[0].usage, 'on_demand')
    assert.equal(pending.items[0].user_quote, '')
    const log = agent.session.snapshotEvents()
    const { ProjectMemory } = await import(pathToFileURL(path.resolve(__dirname, '../dist/service.js')).href)
    const manager = new ProjectMemory(ctx, path.join(dir, 'profile'), {}, pkg('dsh-session').appendPluginRecord)
    try {
      const answer = log.findLast(e => e.type === 'assistant/message')
      const receipts = manager.turnReceipts(agent, answer.seq).requests.flatMap(r => r.entries)
      assert.ok(receipts.some(r => r.id === reference.id && r.body), 'opened knowledge ticket reached the model')
      assert.ok(receipts.some(r => r.id === guard.id && r.body), 'actual guard denial body reached the model')
      assert.ok(!receipts.some(r => r.id === guard.id && r.executed), 'blocked command was never executed')
      assert.ok(!receipts.some(r => r.id === otherGuard.id), 'unrelated external denial has no Bond receipt')
    } finally { manager.store.close() }
    const evidence = pending.source.toolResult
    assert.equal(log[evidence.callSeq].data.callId, 'knowledge-2')
    assert.deepEqual(log[evidence.resultSeq].sourceEventSeqs, [evidence.callSeq])
    assert.equal(evidence.command, 'make native-fail')
    assert.equal(evidence.exitCode, results.get('knowledge-2').value.exitCode)
    assert.equal(evidence.workdir, '.')
    assert.ok(!JSON.stringify(pending).includes('fixture-error'))
    assert.deepEqual(await command('search', '--keyword Another phrasing'), [])
    assert.ok(!(await command('search', '--keyword Build diagnostics')).some(r => r.action === pending.items[0].action))
    const confirmed = (await command('confirm', [pending.id, pending.revision, pending.digest, 'all'].join(' '))).entries[0]
    assert.equal((await command('read', confirmed.id)).usage, 'on_demand')
    assert.deepEqual((await command('source', confirmed.id)).toolResult, evidence)
    assert.ok((await command('search', '--keyword Build diagnostics')).some(r => r.id === confirmed.id))
    await command('clear-quote', confirmed.id + '@1')
    assert.equal((await command('source', confirmed.id)).toolResult, undefined)
    const otherHistory = (await command('why', otherGuard.id)).history
    assert.ok(
      otherHistory.some((r) => r.event === 'guard_attempt') &&
        !otherHistory.some((r) => r.event === 'guard_block'),
    )
    const ownHistory = (await command('why', guard.id)).history
    assert.ok(
      ownHistory.some((r) => r.event === 'guard_attempt') &&
        ownHistory.some((r) => r.event === 'guard_block'),
    )
    assert.equal((await command('episode-stats', episode.id)).count, 1)
    const verified = (
      await command('runbook', { ...recipe, replace: run.id + '@1', verificationCallId: 'knowledge-6' })
    ).entries[0]
    assert.equal(verified.rev, 2)
    const doc = await command('read', verified.id + '@2')
    assert.equal(doc.knowledge.proof.exitCode, 0)
    assert.equal(doc.knowledge.verification, 'observed_success')
    const preview = await command('export', 'skill ' + verified.id + '@2 cache-check')
    assert.match(preview.diff, /make verify/)
    assert.ok(!fs.existsSync(path.join(root, '.dsh/skills/cache-check/SKILL.md')))
    await command('export', 'apply ' + preview.preview)
    assert.equal((await command('export', 'apply ' + preview.preview)).status, 'unchanged')
    const exported = (await command('why', verified.id + '@2')).history.filter((r) => r.event === 'export')
    assert.equal(exported.length, 1)
    assert.equal(exported[0].outcome, 'skill/cache-check')
    const skill = fs.readFileSync(path.join(root, '.dsh/skills/cache-check/SKILL.md'), 'utf8')
    assert.match(skill, /name: cache-check/)
    assert.ok(
      skill.includes(recipe.steps.diagnose) &&
        skill.includes(recipe.steps.repair) &&
        skill.includes(recipe.steps.verify),
    )
    assert.ok(!skill.includes('knowledge-6') && !skill.includes(recipe.steps.basis))
    console.log('✓ 本机 DSH 同轮 pre/post 各投递一次按需票据，查读返回现行版本并保留原 Bash 错误')
    console.log('✓ 根端禁令阻止精确命令，其他插件拒绝继续有效，审计区分尝试与实际阻止')
    console.log('✓ 原生 Bash 非零结果为经用户指定的未验证经历计入一个独立根任务')
    console.log('✓ 经验工具拒绝被阻止的调用，非零 Bash 结果生成唯一待审卡，确认后可按需检索并清除命令证据')
    console.log('✓ runbook 的真实 Bash 回执绑定修订，经预览与确认生成仓库 SKILL.md')
  } finally {
    await handle?.dispose()
    await ctx.fiber.dispose()
  }
}

if (process.argv[2] === 'worker')
  worker(process.argv[3]).catch((e) => {
    console.error(e)
    process.exitCode = 1
  })
else parent()
