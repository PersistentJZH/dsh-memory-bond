import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'

export async function verifyHandoff({page, repo, t, seed, command, screenshot, holdSummary}) {
  await seed()
  const zh = t('language') === 'zh'
  const goal = zh ? '修复导出后残留临时目录的问题' : 'Repair temporary directory cleanup after export'
  const next = zh ? '核对临时目录的清理顺序，再运行导出用例，确认写入失败时也会回收临时文件。' : 'Compare temporary directory cleanup.'
  const attempts = zh ? '调整等待时间后仍能复现。已排除超时，接手时可以直接检查清理函数。' : 'Increasing the timeout did not help.'
  const blocker = zh ? '写入失败时偶尔会留下空目录，触发条件还需要确认。' : 'A failed write occasionally leaves an empty directory.'
  const secondGoal = zh ? '核对两轮会话中的导出检查' : 'Review the export checks across both turns'
  const chat = page.locator('[data-conversation-session]').first()
  const source = await chat.getAttribute('data-conversation-session')
  const dialog = page.getByRole('dialog', {name:t('handoff.menu')})
  const editor = page.locator('[data-composer-input][contenteditable=true]')
  const click = key => dialog.getByRole('button', {name:t('handoff.' + key), exact:true}).click()
  const field = key => dialog.getByRole('textbox', {name:t('handoff.' + key), exact:true})
  const entry = page.getByRole('menuitem', {name:t('handoff.menu')})
  const menu = () => page.getByRole('button', {name:/^(More actions|更多操作)$/}).first().click()
  async function openFromMenu() { await menu(); await entry.click() }
  async function expand(key) {
    const summary = dialog.locator('summary').filter({hasText:t('handoff.' + key)})
    if (!await summary.evaluate(el => el.parentElement.open)) await summary.click()
  }
  async function pick(title) { await dialog.getByRole('button', {name:title, exact:true}).click() }

  await menu()
  await entry.waitFor()
  await screenshot(page, 'handoff-menu')
  await entry.click()
  await dialog.getByRole('heading', {name:secondGoal}).waitFor()
  assert.ok(await dialog.evaluate(el => el.matches(':modal')))
  assert.equal(await dialog.getByRole('textbox').count(), 0, 'opens as a readable brief')
  await dialog.getByText(t('handoff.noNext'), {exact:true}).waitFor()
  assert.ok(await dialog.locator('.bh-next').evaluate(el => {
    const css = getComputedStyle(el)
    return css.borderLeftWidth === '0px' && css.backgroundColor === 'rgba(0, 0, 0, 0)' && !el.querySelector('svg')
  }), 'next step uses the host text layout')

  await click('edit')
  await field('goal').fill(goal)
  await field('next').fill(next)
  await click('addAttempts')
  await field('attempts').fill(attempts.repeat(5))
  await dialog.evaluate(el => el.style.setProperty('inline-size', '320px'))
  assert.ok(await field('attempts').evaluate(el => el.scrollHeight <= el.clientHeight + 2), 'wrapped draft has no inner scroll')
  assert.ok(await dialog.evaluate(el => {
    const b = el.querySelector('.bh-body'), f = el.querySelector('footer').getBoundingClientRect()
    b.scrollTop = b.scrollHeight
    return b.scrollWidth <= b.clientWidth + 1 && f.bottom <= el.getBoundingClientRect().bottom + 1
  }), 'narrow dialog keeps its actions visible')
  await dialog.evaluate(el => el.style.removeProperty('inline-size'))
  await field('attempts').fill(attempts)
  await click('addBlocker')
  await field('blocker').fill(blocker)
  await screenshot(dialog, 'handoff-edit')
  await expand('command')
  const select = dialog.getByLabel(t('handoff.selectCommand'), {exact:true})
  const observed = await select.inputValue()
  assert.equal(await dialog.locator('.bh-record pre').first().innerText(), command)
  await select.selectOption('')
  await expand('agreements')
  await dialog.getByRole('checkbox').first().check()

  // Draft text and evidence selections survive navigation. Copying does not create a card.
  await click('library')
  await dialog.getByText(t('handoff.empty'), {exact:true}).waitFor()
  await click('current')
  assert.equal(await field('attempts').inputValue(), attempts)
  await expand('agreements')
  assert.ok(await dialog.getByRole('checkbox').first().isChecked())
  await expand('command')
  assert.equal(await select.inputValue(), '')
  await select.selectOption(observed)
  await click('preview')
  await dialog.getByRole('heading', {name:goal}).waitFor()
  await click('close')
  await openFromMenu()
  await dialog.getByRole('heading', {name:goal}).waitFor()
  await expand('agreements')
  assert.ok(await dialog.getByRole('checkbox').first().isChecked(), 'returning from the chat restores reviewed selections')
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {configurable:true,
    value:{writeText:async text => {window.testHandoffClipboard = text}}}))
  await click('copy')
  await dialog.getByRole('button', {name:t('handoff.copied')}).waitFor()
  const exported = await page.evaluate(() => window.testHandoffClipboard)
  assert.match(exported, /^# (Task handoff|任务交接)/)
  for (const part of [goal, next, blocker, attempts, command]) assert.ok(exported.includes(part), part)
  assert.ok(!exported.includes(source))
  await click('library')
  await dialog.getByText(t('handoff.empty'), {exact:true}).waitFor()
  await click('current')
  await screenshot(dialog, 'handoff-preview')
  await expand('command')
  await screenshot(dialog, 'handoff-command')
  await click('save')
  await dialog.getByText(t('handoff.saved'), {exact:true}).waitFor()
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {configurable:true,
    value:{writeText:async () => {throw Error('clipboard unavailable')}}}))
  await click('copy')
  assert.equal(await dialog.getByLabel(t('handoff.copyManual')).inputValue(), exported)
  await click('close')

  // The user can retry and browse saved cards during generation, then continue without editing.
  holdSummary('fail')
  try {
    await openFromMenu()
    await dialog.getByText(t('error.handoff_generation_failed'), {exact:true}).waitFor()
    assert.equal(await dialog.getByRole('textbox').count(), 0)
    holdSummary(true)
    await click('retry')
    await dialog.getByText(t('handoff.suggesting'), {exact:true}).waitFor()
    assert.equal(await dialog.getByRole('button', {name:t('handoff.edit'), exact:true}).count(), 0)
    assert.equal(await dialog.locator('footer').count(), 0)
    await click('library')
    await dialog.getByRole('button', {name:goal, exact:true}).waitFor()
    await click('current')
    await dialog.getByText(t('handoff.suggesting'), {exact:true}).waitFor()
  } finally { holdSummary(false) }
  await dialog.getByRole('heading', {name:secondGoal}).waitFor()
  await dialog.getByText(t('handoff.noNext'), {exact:true}).waitFor()
  await click('continue')
  await page.waitForFunction(({source, secondGoal}) =>
    document.querySelector('[data-conversation-session]')?.dataset.conversationSession !== source &&
    !document.querySelector('.bond-handoff-dialog') &&
    document.querySelector('[data-composer-input][contenteditable=true]')?.innerText.includes(secondGoal),
    {source, secondGoal})
  assert.equal(await page.locator('[data-handoff-received]').count(), 0)

  // A different checkout requires explicit confirmation; loading cannot replace an existing draft.
  execFileSync('git', ['-C', repo, 'switch', '-qc', 'handoff-verification'])
  try {
    const saved = page.locator('[data-handoff-resume]')
    await saved.click()
    const search = dialog.getByRole('searchbox', {name:t('handoff.search')})
    await dialog.getByRole('button', {name:secondGoal, exact:true}).waitFor()
    await screenshot(dialog, 'handoff-library')
    await search.fill('unmatched-handoff-query')
    await dialog.getByText(t('handoff.noMatches'), {exact:true}).waitFor()
    await search.fill(goal)
    await pick(goal)
    assert.match(await dialog.locator('.bh-warning').innerText(), /main.*handoff-verification/)
    await screenshot(dialog, 'handoff-branch')
    await click('loadDiff')
    await dialog.getByText(t('error.handoff_draft_busy')).waitFor()
    await click('close')
    assert.ok((await editor.innerText()).includes(secondGoal))
    await editor.click()
    await editor.press('ControlOrMeta+a')
    await editor.press('Backspace')
    await page.waitForFunction(() => document.querySelector('[data-composer-input][contenteditable=true]')?.innerText.trim() === '')
    await saved.click()
    await pick(goal)
    await click('loadDiff')
    await dialog.waitFor({state:'detached'})
    const content = await editor.innerText()
    for (const part of [command, goal, next, attempts, 'handoff-verification']) assert.ok(content.includes(part), part)
    await editor.press('Enter')
    await page.getByText('Resumed from verified handoff.', {exact:true}).waitFor()
    const receipt = page.locator('[data-memory-turn-receipts]').first()
    await receipt.locator(':scope > summary').click()
    const received = receipt.locator('[data-handoff-received]')
    await received.getByText(goal).waitFor()
    await received.getByText(t('turnReceipts.version', {rev:1}), {exact:false}).waitFor()
    await openFromMenu()
    await click('library')
    await pick(goal)
    await expand('agreements')
    await dialog.getByRole('button', {name:t('handoff.receipt', {turn:2, rev:1})}).click()
    await chat.locator('[data-project-memory-turn="2"] details[open]').waitFor()
    assert.equal(await chat.getAttribute('data-conversation-session'), source)
    await openFromMenu()
    await click('library')
    await pick(goal)
    await click('archive')
    await pick(secondGoal)
    await click('archive')
    await dialog.getByText(t('handoff.empty'), {exact:true}).waitFor()
  } finally { execFileSync('git', ['-C', repo, 'switch', '-q', 'main']) }
}
