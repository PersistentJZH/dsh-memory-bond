import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Exercises the shipped headless DSH event, JSONL handles, and actual trusted slash commands. */
export function verifyMaintenance({ run, sql, repoA, repoB, home }) {
  const budget = 1
  const ask = (repo, input, options = {}) => run(repo, input, { historyBudget: budget, ...options })
  const cmd = (repo, line, session) => {
    const event = ask(repo, '继续。', { session, commands: ['/project-memory ' + line] }).commands[0]
    assert.equal(event?.kind, 'success', event?.text)
    return JSON.parse(event.text)
  }
  const origin = ask(repoA, '本项目规范采用双人复核。')
  assert.deepEqual(sql("SELECT id FROM proposals"), [], 'prose without a model proposal creates no card')
  assert.equal(sql('SELECT used FROM history_budget')[0]?.used, 1)
  const quote = '本项目交付清单统一使用松鸦标记。'
  const model = {scope:'project', kind:'rule', topic:'交付清单标记', subject:'本项目',
    usage:'proactive', user_quote:quote, action:'交付清单统一使用松鸦标记'}
  const calls = [{name:'project_memory_propose', args:{items:[model]}}]
  const second = ask(repoA, quote, {calls, write:true})
  assert.equal(JSON.parse(second.results[0].text).status, 'saved')
  assert.equal(sql('SELECT used FROM history_budget')[0].used, 1, 'the budget survives cold starts')
  const wrong = ask(repoB, '继续。', { commands: ['/project-memory history ' + second.session] }).commands[0]
  assert.equal(wrong.kind, 'error')
  assert.equal(wrong.text, 'not_found')
  assert.deepEqual(cmd(repoA, 'history ' + second.session, origin.session).proposals, [])
  assert.deepEqual(cmd(repoA, 'inbox', origin.session), [])
  const [ref] = JSON.parse(second.results[0].text).entries
  const snapshot = cmd(repoA, 'backup', origin.session)
  assert.equal(snapshot.entries, 1)
  assert.equal(cmd(repoA, 'clear ' + ref.id + '@' + ref.rev, origin.session).state, 'cleared')
  assert.equal(cmd(repoA, 'restore ' + snapshot.id, origin.session).restored, 0)
  assert.deepEqual(cmd(repoA, 'history ' + second.session, origin.session).proposals, [])
  assert.equal(sql("SELECT id FROM revisions WHERE state='confirmed'").length, 0)
  const without = run(repoA, '本项目规范使用离线审阅。', {withoutPlugin:true})
  const unmarked = ask(repoA, '继续。', {commands:['/project-memory history ' + without.session]}).commands[0]
  assert.equal(unmarked.kind, 'error')
  assert.equal(unmarked.text, 'not_found')
  const otherImport = ask(repoB, '继续。', {commands:['/project-memory history import ' + without.session]}).commands[0]
  assert.equal(otherImport.kind, 'error')
  assert.equal(otherImport.text, 'not_found')
  assert.deepEqual(cmd(repoA, 'history import ' + without.session, origin.session).proposals, [])
  const greeting = '请一直用林雀称呼我。'
  const name = ask(repoA, greeting, {write:true, calls:[{name:'project_memory_propose', args:{items:[{
    scope:'global', kind:'preference', topic:'称呼', subject:'本人', usage:'proactive', user_quote:greeting, action:'称呼用户为林雀',
  }]}}]})
  assert.equal(JSON.parse(name.results[0].text).status, 'saved')
  const personal = cmd(repoB, 'backup personal')
  assert.equal(personal.entries, 1)
  assert.equal(cmd(dirname(repoA), 'backup').entries, 1)
  const wrongRestore = ask(repoA, '继续。', { commands: ['/project-memory restore ' + personal.id] })
    .commands[0]
  assert.equal(wrongRestore.kind, 'error')
  assert.equal(wrongRestore.text, 'not_found')
  assert.equal(cmd(repoA, 'restore personal ' + personal.id).skipped, 1)
  const autoDir = join(home,'.claude','projects',repoA.replace(/[^a-zA-Z0-9]/g,'-'),'memory')
  mkdirSync(autoDir,{recursive:true})
  writeFileSync(join(repoA,'AGENTS.md'), '# Repository instructions\n- Use quartz headings for release summaries.\n')
  writeFileSync(join(repoA,'CLAUDE.md'), '- Name snapshot bundles after trees.\n')
  writeFileSync(join(autoDir,'feedback.md'), '---\nname: feedback\n---\n- Add a finch to the handoff footer.\n')
  const batch = cmd(repoA,'import all',origin.session)
  assert.equal(batch.proposals.length,3)
  const inbox = cmd(repoA,'inbox',origin.session)
  const imported = inbox.find(p => p.source.fileImport?.path === 'AGENTS.md')
  assert.equal(imported.items[0].guidance.status,'review_required', 'other applicable directives require review')
  assert.equal(imported.source.fileImport.line,2)
  assert.match(imported.source.fileImport.sha256,/^[a-f0-9]{64}$/u)
  assert.equal(cmd(repoA,'search --keyword quartz',origin.session).length,0)
  assert.equal(cmd(repoA,'import all',origin.session).duplicates,3)
  const confirm = 'confirm '+imported.id+' '+imported.revision+' '+imported.digest+' '
  const unreviewed = ask(repoA, '继续。', {session:origin.session, commands:['/project-memory '+confirm+'all']}).commands[0]
  assert.equal(unreviewed.text,'repo_guidance_review_required')
  const accepted = cmd(repoA,confirm+JSON.stringify([{index:0,guidanceReviewed:true}]),origin.session)
  const saved = accepted.entries[0]
  const evidence = cmd(repoA,'source '+saved.id+'@'+saved.rev,origin.session)
  assert.equal(evidence.evidence,'confirmed_wording')
  assert.equal(evidence.quote,'Use quartz headings for release summaries.')
  assert.deepEqual(evidence.fileImport,imported.source.fileImport)
  const otherBatch = ask(repoB,'继续。',{commands:['/project-memory import undo '+batch.batchId]}).commands[0]
  assert.equal(otherBatch.text,'not_found')
  const undone = cmd(repoA,'import undo '+batch.batchId,origin.session)
  assert.equal(undone.cancelled,2)
  assert.equal(undone.revoked,1)
  assert.deepEqual(cmd(repoA,'import undo '+batch.batchId,origin.session),undone)
  assert.equal(cmd(repoA,'search --keyword quartz',origin.session).length,0)
  console.log('✓ 文件导入跨三类来源逐条进入待审，确认时保留文件哈希，重复导入去重，跨仓撤销拒绝，同批重复撤销幂等。')
  console.log('✓ 项目内可显式备份个人记忆，非仓库目录默认选择个人域，项目域不能恢复个人快照。')
  console.log('✓ 历史回查仅使用原会话里的模型提议，无提议的原文不会生成记忆；跨仓拒读，回查已保存提议不会生成重复卡片。')
  console.log('✓ 每日处理预算跨进程生效，清除后的记忆无法通过旧快照或回查恢复。')
}
