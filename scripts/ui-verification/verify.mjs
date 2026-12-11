// Usage: npm run verify:web or npm run verify:desktop.
// Set DSH_MEMORY_VERIFY_BACKUP=1 to exercise backup workflows in an isolated profile.
// Set DSH_MEMORY_VERIFY_CHAT_SOURCE=1 to check source links and highlighting in real conversations.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawn, execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { createServer } from 'node:net'
import { MemoryStore } from '../../src/store.ts'
import { semanticSlot } from '../../src/personal.ts'
import { resolveDomain } from '../../src/domain.ts'
import { encryptPortablePackage } from '../../src/portable-package.ts'
import { settingsExamples } from './settings-demo.mjs'
import { verifyHandoff } from './handoff.mjs'
import { verifySnapshotHistoryEdges } from './snapshot-history.mjs'

const mode = process.argv[2] ?? 'web'
assert.ok(['web', 'desktop'].includes(mode), 'Use web or desktop')
const require = createRequire(import.meta.url)
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core')
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const demoLanguage = process.env.DSH_MEMORY_SETTINGS_DEMO
if (demoLanguage) {
  assert.ok(mode === 'web' && Object.hasOwn(settingsExamples, demoLanguage), 'The settings demo requires web and en or zh')
  assert.ok(process.env.DSH_MEMORY_UI_SCREENSHOTS, 'Set DSH_MEMORY_UI_SCREENSHOTS to the image output folder')
}
const backupOnly = process.env.DSH_MEMORY_VERIFY_BACKUP === '1'
const lang = demoLanguage || (mode === 'desktop' || backupOnly ? 'zh' : 'en')
const settingsDemo = settingsExamples[demoLanguage]
const uiMessages = JSON.parse(readFileSync(join(root, 'locale', lang + '.json'), 'utf8')).ui
const t = (key, fields = {}) => uiMessages[key].replace(/\{(\w+)\}/g, (_, name) => fields[name])
const app = process.env.DSH_APP || '/Applications/DeepSeek Harness.app'
const chrome = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const resources = join(app, 'Contents/Resources')
const cli = join(resources, 'runtime/cli/bin/dsh')
const temp = mkdtempSync(join(tmpdir(), 'dsh-memory-ui-'))
const home = join(temp, 'home')
const dshHome = join(home, 'dsh')
const repo = join(temp, settingsDemo ? 'release-notes' : backupOnly ? 'work/atlas-desktop' : 'repo')
const secondRepo = join(temp, backupOnly ? 'atlas-docs' : 'docs')
const otherWorkspace = join(temp, backupOnly ? 'archive/atlas-desktop' : 'notes')
const marker = join(temp, 'seed.json')
const guidanceEvidence = join(temp, 'model-guidance.json')
const importPrompt = 'Review the shared convention file.'
const receiptCommand = 'echo receipt-check'
const receiptSeed = '本项目以后做 receiptprobe 核对时运行 ' + receiptCommand + '。'
const receiptHint = 'Which receiptprobe convention applies?'
const receiptRun = 'Run the receiptprobe convention.'
const handoffRequest = 'Compare the export results from both turns in the next session.'
const spec = join(temp, 'spec.json')
const release = join(temp, 'finish-turn')
const area = join(temp, 'electron')
const displayName = '云杉'
const nameStatement = lang === 'zh' ? '你的称呼是云杉' : 'Your preferred name is 云杉'
const nameMessage = '以后请称呼我为' + displayName
const recallMessage = '我叫什么名字？'
const preferenceMessage = '以后回复请使用简体中文。'
const docsRule = '以后提交前先更新发布记录'
const projectCode = '本项目的归档代号是雪桦十二。'
const reviseCode = '本项目的归档代号改为白鹭九号。'
const reviseDocs = '发布之前检查周报。'
const birthday = '我出生于1987年4月12日'
const birthdayStatement = birthday
const birthdayDocument = [
  ...Array.from({length:18}, (_,i) => '报名资料第' + (i+1) + '项暂时沿用初稿。'),
  birthday,
  ...Array.from({length:14}, (_,i) => '备注第' + (i+1) + '项会在校对结束后补全。'),
].join('\n\n')
const birthdayQuestion = '我的生日是哪一天？'
const birthdaySourceQuestion = '我是什么时候告诉你生日的？'
const birthdayHistoryQuestion = '你凭哪一句判断的？'
const birthdayOmittedQuestion = '还有原始记录能核对吗？'
const birthdayLinkText = '报名资料核对'
const copiedTargetQuestion = '复述一下刚才的示例文字。'
const onceOnly = '仅在这一份报告上署名青禾。'
const duplicateFacts = [
  { topic: '图稿计量标准', quote: '样张一号，制图组的图稿尺寸统一用毫米。' },
  { topic: '标注长度规范', quote: '样张二号，制图组的长度标注统一以毫米为单位。' },
]
const consolidationTrace = join(temp, 'consolidation-requests.jsonl')
const items = [
  { user_quote: '今后每次做 code review 用蓝色清单', when: 'code review', action: '使用蓝色清单' },
  { user_quote: '以后每次 release 请列出包名', when: 'release', action: '列出包名' },
].map(row => ({ ...row, exceptions: '', paths: [], conflicts_with_repo_guidance: false }))

let host, browser, output = ''
async function until(test, description, timeout = 35_000) {
  for (let attempt = 0; attempt < timeout / 100; attempt++) {
    const value = test()
    if (value) return value
    if (host?.exitCode != null) throw Error('DSH exited (' + host.exitCode + ') while waiting for ' + description)
    await delay(100)
  }
  throw Error('Timeout waiting for ' + description)
}
async function stopHost() {
  if (!host?.pid) return
  try { process.kill(-host.pid, 'SIGTERM') } catch {}
  for (let i = 0; i < 30 && host.exitCode === null && !host.signalCode; i++) await delay(100)
  try { process.kill(-host.pid, 'SIGKILL') } catch {}
  host = undefined
}
async function port() {
  const server = createServer()
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const p = server.address().port
  await new Promise(r => server.close(r))
  return p
}
async function openExample(page) {
  const title = page.getByText('Memory review example', { exact: true }).first()
  await title.waitFor({ timeout: 20_000 })
  await title.click()
  await page.locator('[data-chat-turn]').getByText('UI fixture completed.', { exact: true }).first().waitFor()
}
async function promptInNewSession(page, text, reply, workspace = 'Memory UI example') {
  const previous = await page.locator('[data-conversation-session]').evaluateAll(nodes => nodes[0]?.dataset.conversationSession ?? null)
  const addSession = page.locator(`button[aria-label="New session in ${workspace}"], button[aria-label="在“${workspace}”中新建会话"]`)
  await page.bringToFront()
  // Create the fixture chat through the host action. A native window can lose
  // hover while another app has focus, which hides the sidebar button.
  await addSession.evaluate(button => button.click())
  await page.waitForFunction(previous => {
    const id = document.querySelector('[data-conversation-session]')?.dataset.conversationSession
    return id && id !== previous && !document.querySelector('[data-chat-turn]')
  }, previous)
  await submitPrompt(page, text, reply)
}
async function submitPrompt(page, text, reply) {
  const editor = page.locator('[data-composer-input][contenteditable=true]')
  const replies = page.locator('[data-chat-turn]').getByText(reply, { exact: true })
  const previous = await replies.count()
  await editor.fill(text)
  await editor.press('Enter')
  await replies.nth(previous).waitFor()
}
async function assertQuiet(page) {
  assert.equal(await page.locator('[data-memory-save], [data-memory-card], [data-memory-inbox], [data-memory-receipt]').count(), 0)
  assert.equal(await page.getByRole('form', { name: '手动保存项目记忆' }).count(), 0)
  assert.equal(await page.getByRole('button', { name: '保存为项目记忆' }).count(), 0)
}
async function assertNarrowPanelFits(panel) {
  const { width, content } = await panel.evaluate(node => {
    const old = node.style.cssText
    try {
      node.style.setProperty('inline-size', '280px', 'important')
      return { width: node.clientWidth, content: node.scrollWidth }
    } finally {
      node.style.cssText = old
    }
  })
  assert.ok(width > 0 && width <= 320, 'receipt panel must fit a narrow chat column')
  assert.ok(content <= width + 1, 'receipt panel must not require horizontal scrolling')
}
async function openSavedEntry(page, topic) {
  const entry = page.locator('[data-memory-saved-entry]').filter({ hasText: topic })
  const receipt = page.locator('[data-memory-turn-receipts]').filter({ has: entry })
  await receipt.locator(':scope > summary').click()
  await entry.waitFor()
  return entry
}
async function verifyTurnReceipts(page) {
  await promptInNewSession(page, receiptSeed, 'UI fixture completed.')
  const seed = await openSavedEntry(page, 'receiptprobe')
  const ref = (await seed.getAttribute('data-memory-saved-entry')) + '@1'
  await promptInNewSession(page, receiptHint, 'Checked the index.')
  const first = page.locator('[data-memory-turn-receipts]').first()
  const summary = first.locator(':scope > summary')
  const description = first.getByText(t('turnReceipts.description'), { exact: true })
  await summary.getByText(t('turnReceipts.title'), { exact: true }).waitFor()
  assert.equal(await summary.innerText(), t('turnReceipts.title'), 'a read-only turn keeps the plain receipt title')
  assert.equal(await description.isVisible(), false)
  assert.equal(await first.locator('[data-memory-ref]').count(), 0)
  await summary.click()
  await description.waitFor()
  const hint = first.locator('details[data-memory-ref="' + ref + '"]')
  const hintSummary = hint.locator(':scope > summary')
  await hintSummary.getByText(t('turnReceipts.requests.one', { count: 1 })).waitFor()
  assert.equal(await hint.getAttribute('open'), null)
  await hintSummary.click()
  await hint.locator('[data-memory-signal="hint"]').filter({ hasText: t('turnReceipts.hint') }).waitFor()
  assert.equal(await hint.locator('[data-memory-signal]').count(), 1)
  assert.ok(!(await first.innerText()).includes(receiptCommand))
  await summary.click()
  await submitPrompt(page, receiptRun, 'Verified ' + ref)
  const second = page.locator('[data-memory-turn-receipts]').nth(1)
  await second.locator(':scope > summary').click()
  const matching = second.locator('details[data-memory-ref="' + ref + '"]')
  const heading = matching.locator(':scope > summary')
  await heading.getByText(t('turnReceipts.requests.many', { count: 3 })).waitFor()
  await heading.getByText('receiptprobe', { exact: true }).waitFor()
  const refs = await second.locator('[data-memory-ref]').evaluateAll(rows => rows.map(row => row.dataset.memoryRef))
  assert.ok(refs.length >= 2, 'different memory IDs must remain separate in the same turn')
  assert.equal(new Set(refs).size, refs.length, 'each memory revision has exactly one summary')
  assert.equal(await matching.getAttribute('open'), null)
  assert.equal(await second.locator('[data-memory-request]:visible').count(), 0)
  assert.ok(!(await second.innerText()).includes(receiptCommand))
  await assertNarrowPanelFits(second)
  await screenshot(second, 'memory-turn-expanded')
  await heading.press('Enter')
  const requests = matching.locator('[data-memory-request]')
  await requests.first().waitFor()
  const expected = [['hint'], ['body','executed'], ['body','cited']]
  assert.equal(await requests.count(), expected.length)
  for (const [index, signals] of expected.entries()) {
    const request = requests.nth(index)
    assert.equal(await request.getAttribute('data-memory-request'), (index + 1) + '-0')
    await request.getByText(t('turnReceipts.step', { step: index + 1 }), { exact: true }).waitFor()
    assert.deepEqual(await request.locator('[data-memory-signal]').allTextContents(), signals.map(s => t('turnReceipts.' + s)))
  }
  await assertNarrowPanelFits(second)
  await screenshot(second, 'memory-turn-requests')
  await heading.press('Space')
  assert.equal(await matching.getAttribute('open'), null)
  if (mode === 'web') await verifyReceiptRetry(page, second, ref)
  await summary.click()
  await hint.waitFor()
  await hintSummary.click()
  assert.equal(await hint.locator('[data-memory-signal]').count(), 1, 'opening the older answer must stop at its own turn')
}
async function verifyReceiptRetry(page, panel, ref) {
  await panel.locator(':scope > summary').click()
  const method = '**/api/project-memory-ui/turn-receipts'
  const [id, revision] = ref.split('@')
  const next = Number(revision) + 1
  // The real model run succeeds on the first attempt. Append a retry in
  // this response only to check that equal titles and different revisions
  // retain independent histories in the browser.
  async function addRetry(route) {
    const original = await route.fetch()
    const payload = await original.json()
    const requests = payload.result.value.requests
    const last = requests.at(-1)
    const entry = last.entries.find(row => row.id === id)
    requests.push({ step: last.step, retry: 1, entries: [entry, { ...entry, rev: next, cited: false }] })
    await route.fulfill({ response: original, json: payload })
  }
  await page.route(method, addRetry)
  try {
    await panel.locator(':scope > summary').click()
    const original = panel.locator('[data-memory-ref="' + ref + '"]')
    const newer = panel.locator('[data-memory-ref="' + id + '@' + next + '"]')
    await original.locator(':scope > summary').getByText(t('turnReceipts.requests.many', { count: 4 })).waitFor()
    await newer.locator(':scope > summary').getByText(t('turnReceipts.requests.one', { count: 1 })).waitFor()
    await newer.locator(':scope > summary').click()
    const retry = newer.locator('[data-memory-request="3-1"]')
    await retry.getByText(t('turnReceipts.retry', { step: 3, retry: 1 }), { exact: true }).waitFor()
    assert.deepEqual(await retry.locator('[data-memory-signal]').allTextContents(), [t('turnReceipts.body')])
    assert.equal(await original.getAttribute('open'), null, 'expanding one revision leaves its sibling folded')
  } finally {
    await page.unroute(method, addRetry)
  }
}
async function openSettings(page) {
  const settingsName = /^(Settings|设置)$/
  const direct = page.getByRole('button', { name: settingsName })
  const accountMenu = page.getByRole('button', { name: /^(Account menu|账号菜单)$/ })
  await direct.or(accountMenu).filter({ visible: true }).first().waitFor()
  if (await accountMenu.isVisible()) {
    await accountMenu.click()
    await page.getByRole('menuitem', { name: /^(Settings|设置)/ }).click()
  } else {
    await direct.click()
  }
  return page.getByRole('dialog', { name: settingsName })
}
async function openMemorySettings(page) {
  const dialog = await openSettings(page)
  await dialog.getByRole('navigation').getByRole('button', { name: /^(Memory|记忆)$/ }).click()
  return dialog
}
async function openSuggestion(page, action) {
  assert.equal(await page.locator('[data-memory-card]').count(), 0, 'chat must not mount a review form')
  await page.locator('[data-memory-inbox]').click()
  const dialog = page.getByRole('dialog', { name: /^(Settings|设置)$/ })
  const card = dialog.locator('[data-memory-card]').filter({ hasText: action })
  await card.waitFor()
  return { card: dialog.locator(`[data-memory-card="${await card.getAttribute('data-memory-card')}"]`), dialog }
}
function closeSettings(dialog) {
  return dialog.getByRole('button', { name: /^(Close|关闭)$/ }).click()
}
async function setHostLanguage(page, language = lang) {
  const settings = await openSettings(page)
  await settings.getByRole('button', { name: /^(General|通用设置)$/ }).click()
  await settings.getByRole('button', { name: /^(English|中文)$/ }).click()
  await page.getByRole('menu').getByText(language === 'zh' ? '中文' : 'English', { exact: true }).click()
  await page.waitForFunction(language => document.documentElement.lang.startsWith(language), language)
  await settings.getByRole('button', { name: /^(Close|关闭)$/ }).click()
}
const rowToggle = row => row.locator('button.dpm-row-toggle')
const moreActions = row => row.getByRole('button', { name: t('more'), exact: true })
async function setRowOpen(row, open = true) {
  const toggle = rowToggle(row)
  if ((await toggle.getAttribute('aria-expanded')) !== String(open)) await toggle.click()
  await toggle.and(row.locator('[aria-expanded="' + open + '"]')).waitFor()
}
async function chooseRowAction(row, key) {
  await setRowOpen(row)
  await moreActions(row).click()
  await row.getByRole('menuitem', { name: t(key), exact: true }).click()
}

// Changing the shared host preference in a second tab leaves the original
// manager mounted with its project and filter selected.
async function verifyLiveLanguageSwitch(page, manager, project) {
  const filter = '列出包名与版本'
  await manager.getByRole('searchbox', { name: 'Search memories' }).fill(filter)
  const rule = manager.locator('[data-memory-rule]').filter({ hasText: filter })
  await rule.waitFor()
  await chooseRowAction(rule, 'edit')
  const initial = await rowToggle(rule).getAttribute('aria-label')
  assert.equal(await rule.getByRole('textbox').inputValue(), initial)
  const draft = 'A draft that has not been saved'
  await rule.getByRole('textbox', { name: 'Memory content' }).fill(draft)
  const originalSearch = await manager.getByRole('searchbox').elementHandle()
  const settingsTab = await page.context().newPage()
  try {
    await settingsTab.goto(page.url(), { waitUntil: 'domcontentloaded' })
    for (const [language, master, section, scope, search, content] of [
      ['zh', '启用记忆', '记忆记录', '记忆范围', '搜索记忆', '记忆内容'],
      ['en', 'Enable memory', 'Memory records', 'Memory scope', 'Search memories', 'Memory content'],
    ]) {
      await setHostLanguage(settingsTab, language)
      await manager.getByRole('switch', { name: master, checked: true }).waitFor()
      const pane = manager.getByRole('region', { name: section, exact: true })
      assert.equal(await pane.getByRole('combobox', { name: scope }).inputValue(), project)
      const box = pane.getByRole('searchbox', { name: search })
      assert.equal(await box.inputValue(), filter)
      assert.ok(await box.evaluate((node, previous) => node === previous, originalSearch))
      const editor = rule.getByRole('textbox', { name: content })
      assert.equal(await editor.inputValue(), draft)
      await editor.fill(initial)
      assert.ok(await rule.locator('button[type=submit]').isDisabled(), 'the original draft stays clean after a locale change')
      await editor.fill(draft)
      assert.ok(await rule.locator('button[type=submit]').isEnabled())
    }
  } finally {
    await originalSearch.dispose()
    await settingsTab.close()
    await page.bringToFront()
  }
  await rule.getByRole('button', { name: 'Cancel' }).click()
  await manager.getByRole('searchbox', { name: 'Search memories' }).fill('')
}
async function screenshot(locator, name) {
  const destination = process.env.DSH_MEMORY_UI_SCREENSHOTS
  if (!destination) return
  mkdirSync(destination, { recursive: true })
  await locator.screenshot({ path: join(destination, name + '-' + lang + '.png') })
}

async function verifyNarrowBackup(dialog, workspace, name, capture = workspace) {
  const container = dialog.locator('.dpm-settings')
  const previous = await container.getAttribute('style')
  try {
    await container.evaluate(node => node.style.setProperty('inline-size', '280px', 'important'))
    const column = await container.evaluate(node => [node.clientWidth, node.scrollWidth])
    assert.equal(column[0], 280)
    if (column[1] > column[0] + 1) {
      if (name) await screenshot(container, name)
      const offenders = await container.evaluate(node => [...node.querySelectorAll('*')].filter(el =>
        el.getBoundingClientRect().right > node.getBoundingClientRect().right + 1).map(el => el.className).filter(Boolean).slice(0, 12))
      assert.fail('Settings column overflows at ' + column + 'px: ' + offenders.join(', '))
    }
    const width = await workspace.evaluate(node => [node.clientWidth, node.scrollWidth])
    assert.ok(width[0] <= column[0] && width[0] > 0)
    assert.ok(width[1] <= width[0] + 1, 'Backup content must fit a narrow settings column')
    if (name) await screenshot(capture, name)
  } finally {
    await container.evaluate((node, previous) => {
      if (previous === null) node.removeAttribute('style')
      else node.setAttribute('style', previous)
    }, previous)
  }
}

async function assertMonochrome(controls) {
  const colors = await controls.evaluateAll(nodes => {
    // The host can return rgb(), color() or color-mix() results.
    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d', {willReadFrequently:true})
    function rgba(color) {
      ctx.clearRect(0, 0, 1, 1)
      ctx.fillStyle = color
      ctx.fillRect(0, 0, 1, 1)
      return Array.from(ctx.getImageData(0, 0, 1, 1).data)
    }
    return nodes.map(node => {
      const style = getComputedStyle(node)
      return {name:node.innerText, ink:rgba(style.color), fill:rgba(style.backgroundColor)}
    })
  })
  assert.ok(colors.length, 'Expected visible settings controls')
  function luminance([r, g, b]) {
    const linear = value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4
    return .2126 * linear(r/255) + .7152 * linear(g/255) + .0722 * linear(b/255)
  }
  for (const {name, ink, fill} of colors) {
    for (const [r, g, b, a] of [ink, fill]) {
      if (a) assert.ok(Math.max(r,g,b) - Math.min(r,g,b) <= 12, name + ' should use a neutral host color')
    }
    if (fill[3] === 255 && ink[3] === 255) {
      const l = luminance(ink), b = luminance(fill)
      assert.ok((Math.max(l,b) + .05) / (Math.min(l,b) + .05) >= 4.5, name + ' should have legible text')
    }
  }
}

async function verifyBackupThemes(page, dialog, workspace) {
  const button = workspace.locator('.mb-primary:visible').first()
  const controls = workspace.locator('.mb-mode[aria-selected=true], .mb-primary:visible, .mb-status:visible')
  const background = () => button.evaluate(node => getComputedStyle(node).backgroundColor)
  await page.emulateMedia({colorScheme:'light'})
  const light = await background()
  try {
    await assertMonochrome(controls)
    await page.emulateMedia({colorScheme:'dark'})
    await page.waitForFunction(light => {
      const node = Array.from(document.querySelectorAll('.dpm-backup .mb-primary')).find(n => n.getClientRects().length)
      return node && getComputedStyle(node).backgroundColor !== light
    }, light, {timeout:3000})
    await assertMonochrome(controls)
    await screenshot(dialog, 'backup-dark')
  } finally {
    await page.emulateMedia({colorScheme:null})
  }
}

function scopeFocusStyle(node) {
  const style = getComputedStyle(node)
  // DSH can expose a 3px computed width even for a transparent or hidden outline.
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = style.outlineColor
  ctx.fillRect(0, 0, 1, 1)
  const visible = !['none','hidden'].includes(style.outlineStyle) && ctx.getImageData(0, 0, 1, 1).data[3] > 0
  return {width:visible ? parseFloat(style.outlineWidth) : 0, opacity:style.opacity, shadow:style.boxShadow,
    keyboard:node === document.activeElement && node.matches(':focus-visible')}
}

function snapshotDialog(page, key) {
  const title = {name:t(key), exact:true}
  return page.getByRole('dialog', title).or(page.getByRole('alertdialog', title))
}

async function verifySnapshotScope(page, picker) {
  await picker.click()
  if (await picker.evaluate(node => CSS.supports('selector(select:open)') && node.matches(':open'))) {
    await picker.getByRole('option', {name:t('backup.history.all'), exact:true}).click()
  }
  const pointer = await picker.evaluate(scopeFocusStyle)
  assert.equal(pointer.opacity, '1')
  assert.equal(pointer.width, 0, 'Selecting a scope by mouse leaves no visible ring')
  assert.equal(pointer.shadow, 'none')
  await picker.press('Tab')
  await page.keyboard.press('Shift+Tab')
  const keyboard = await picker.evaluate(scopeFocusStyle)
  assert.ok(keyboard.keyboard && keyboard.width > 0, 'The history filter has visible keyboard focus')
}

async function verifySnapshotHistory(page, dialog, workspace, project, profile) {
  const history = workspace.getByRole('region', {name:t('backup.local.history'), exact:true})
  const picker = history.getByRole('combobox', {name:t('backup.scope'), exact:true})
  const create = history.getByRole('button', {name:t('backup.create'), exact:true})
  const rows = history.locator('.mb-history-item')
  const global = 'profile:personal'
  const globalRows = rows.filter({has:page.getByText(t('backup.history.global'), {exact:true})})
  await picker.waitFor()
  const projectLabel = await picker.locator('option').evaluateAll((options, id) =>
    options.find(option => option.value === id)?.label, project.id)
  assert.ok(projectLabel)
  const projectRows = rows.filter({has:page.getByText(t('backup.history.project', {name:projectLabel}), {exact:true})})
  assert.equal(await picker.inputValue(), '', 'History opens with every scope visible')
  assert.ok(await picker.evaluate(node => node.closest('.mb-history-title')?.contains(node) === true))
  const tabs = workspace.getByRole('tab')
  assert.equal(await tabs.count(), 3)
  assert.equal(await tabs.locator('svg').count(), 3)
  assert.equal(await tabs.evaluateAll(nodes => nodes.every(n => getComputedStyle(n).boxShadow === 'none')), true)
  const writes = []
  const watch = request => {
    const method = new URL(request.url()).pathname.match(/\/api\/project-memory-ui\/backup-(create|restore|delete)$/)?.[1]
    if (method) writes.push({method, ...request.postDataJSON().payload})
  }
  const snapshotIds = domain => {
    const db = new MemoryStore(profile)
    try { return db.maintenance.listBackups(domain).map(row => row.id) }
    finally { db.close() }
  }
  page.on('request', watch)
  try {
    if (backupOnly) await verifySnapshotScope(page, picker)
    // Creating from All explicitly picks one target and keeps the aggregate filter.
    await create.click()
    const choose = snapshotDialog(page, 'backup.create')
    const target = choose.getByRole('combobox', {name:t('backup.scope'), exact:true})
    await target.selectOption(global)
    await choose.getByRole('button', {name:t('backup.create'), exact:true}).click()
    await choose.waitFor({state:'hidden'})
    const globalId = snapshotIds(global)[0]
    const globalRow = globalRows.filter({has:page.locator('.mb-history-id', {hasText:globalId})})
    await globalRow.waitFor()
    await globalRow.getByText(t('backup.history.manual'), {exact:true}).waitFor()
    assert.equal(await picker.inputValue(), '')
    assert.equal(await globalRow.getAttribute('data-scope'), global)

    await picker.selectOption(project.id)
    await globalRow.waitFor({state:'hidden'})
    await create.click()
    await workspace.getByText(t('backup.created'), {exact:true}).waitFor()
    const projectId = snapshotIds(project.id)[0]
    const projectRow = projectRows.filter({has:page.locator('.mb-history-id', {hasText:projectId})})
    await projectRow.waitFor()
    await projectRow.getByText(t('backup.history.manual'), {exact:true}).waitFor()
    const size = projectRow.locator('.mb-history-size[data-bytes]')
    assert.match(await size.innerText(), /\d/)
    if (backupOnly) assert.ok(Number(await size.getAttribute('data-bytes')) > 0)
    assert.equal(await projectRow.getAttribute('data-scope'), project.id)
    assert.deepEqual(writes.map(write => [write.method, write.target.projectKey]),
      [['create', global], ['create', project.id]])
    assert.ok(snapshotIds(global).includes(globalId))
    assert.ok(snapshotIds(project.id).includes(projectId))
    await projectRow.locator('summary').click()
    await projectRow.getByText(project.root, {exact:true}).waitFor()
    await projectRow.locator('summary').click()
    await picker.selectOption('')
    await globalRow.waitFor()
    await projectRow.waitFor()
    assert.equal(await rows.first().locator('.mb-history-id').textContent(), projectId, 'History is chronological across scopes')
    await page.mouse.move(0, 0)
    await screenshot(dialog, 'backup-snapshots')
    await verifyNarrowBackup(dialog, workspace, 'snapshot-history-narrow')
    if (backupOnly) {
      assert.equal(await history.getByRole('spinbutton').count(), 0)
      await assertMonochrome(create)
      await create.hover()
      await assertMonochrome(create)
      if (mode === 'web') {
        try {
          await page.emulateMedia({colorScheme:'dark'})
          await assertMonochrome(tabs)
          await assertMonochrome(create)
          await screenshot(dialog, 'backup-snapshots-dark')
        } finally { await page.emulateMedia({colorScheme:null}) }
      }
    }
    for (const [key, row, domain, id] of [['restore', globalRow, global, globalId], ['delete', projectRow, project.id, projectId]]) {
      const name = t('backup.' + key)
      const trigger = row.getByRole('button', {name, exact:true})
      const modal = snapshotDialog(page, 'backup.' + key)
      await trigger.click()
      const cancel = modal.getByRole('button', {name:t('backup.cancel'), exact:true})
      const confirm = modal.getByRole('button', {name, exact:true})
      await cancel.waitFor()
      await modal.getByText(key === 'restore' ? t('backup.history.global') : t('backup.history.project', {name:projectLabel}), {exact:true}).waitFor()
      if (key === 'delete') await modal.getByText(project.root, {exact:true}).waitFor()
      assert.ok(await modal.evaluate(node => node.matches(':modal') || node.getAttribute('aria-modal') === 'true'))
      assert.ok(await cancel.evaluate(node => document.activeElement === node), 'Confirmations start on the safe action')
      const writeCount = writes.length
      if (backupOnly) {
        await screenshot(modal, 'snapshot-' + key + '-confirmation')
        await cancel.press('Shift+Tab')
        assert.ok(await modal.evaluate(node => node.contains(document.activeElement)), 'Reverse tab stays in the modal')
        await page.keyboard.press('Tab')
        assert.ok(await modal.evaluate(node => node.contains(document.activeElement)), 'Forward tab stays in the modal')
      }
      if (key === 'restore') await page.keyboard.press('Escape')
      else await cancel.click()
      await modal.waitFor({state:'hidden'})
      await trigger.and(page.locator(':focus')).waitFor()
      assert.equal(writes.length, writeCount)
      assert.ok(snapshotIds(domain).includes(id))
      assert.equal(await history.locator('.mb-history-notice[data-active]').count(), 0)
      await trigger.click()
      const completed = page.waitForResponse(response => response.url().endsWith('/api/project-memory-ui/backup-' + key))
      await confirm.click()
      await modal.waitFor({state:'hidden'})
      const result = (await (await completed).json()).result
      assert.equal(result.ok, true)
      assert.deepEqual([writes.at(-1).method, writes.at(-1).target.projectKey, writes.at(-1).id], [key, domain, id])
      if (key === 'restore') {
        const notice = history.locator('.mb-history-notice')
        const {restored, skipped} = result.value
        assert.equal(restored, 0)
        if (backupOnly) assert.ok(skipped > 0, 'Existing global memories are counted as skipped')
        await notice.getByText(t('backup.restored', {restored, skipped}), {exact:true}).waitFor()
        assert.equal(await notice.getByRole('status').innerText(), t('backup.restored', {restored, skipped}))
        await trigger.and(page.locator(':focus')).waitFor()
        await screenshot(dialog, 'snapshot-restore-complete')
        await notice.getByRole('button', {name:t('close'), exact:true}).click()
        assert.equal(await notice.innerText(), '')
      } else await row.waitFor({state:'hidden'})
    }
    assert.ok(snapshotIds(global).includes(globalId), 'Deleting a project snapshot preserves the global snapshot')
    assert.ok(!snapshotIds(project.id).includes(projectId))
  } finally {
    page.off('request', watch)
  }
}

async function verifyDueProjectSnapshot(page, dialog, workspace, project, profile, expectedNext) {
  // Advance only this throwaway profile's deadline while the settings panel is closed.
  await closeSettings(dialog)
  const {DatabaseSync} = require('node:sqlite')
  const archive = new DatabaseSync(join(profile, 'memory-bond/backups/projects.sqlite'))
  let id
  try {
    archive.exec('PRAGMA busy_timeout=3000')
    const ids = () => archive.prepare('SELECT id FROM snapshots WHERE domain=?').all(project.id).map(r => r.id)
    const original = ids()
    const overdue = Date.now() - 3000
    const changed = archive.prepare("UPDATE snapshot_schedules SET next_at=? WHERE domain=? AND frequency='cron'").run(overdue, project.id)
    assert.equal(changed.changes, 1)
    id = await until(() => ids().find(id => !original.includes(id)), 'the host to run the due project snapshot', 90_000)
    assert.equal(ids().length, original.length + 1)
    const next = archive.prepare('SELECT next_at FROM snapshot_schedules WHERE domain=?').get(project.id).next_at
    assert.equal(next, expectedNext, 'A missed run returns to the next matching cron time')
  } finally { archive.close() }
  await openMemorySettings(page)
  await dialog.getByRole('button', {name:t('backup.title'), exact:true}).click()
  const scheduled = workspace.locator('.mb-history-item').filter({has:page.locator('.mb-history-id', {hasText:id})})
  await scheduled.waitFor()
  assert.equal(await scheduled.getAttribute('data-scope'), project.id)
  await scheduled.getByText(t('backup.history.scheduled'), {exact:true}).waitFor()
  return id
}

async function verifySnapshotSchedule(page, dialog, workspace, project, profile) {
  const plans = workspace.getByRole('region', {name:t('backup.schedule.title'), exact:true})
  const rowFor = scope => plans.locator('li[data-plan-scope=' + JSON.stringify(scope) + ']')
  const action = (within, key) => within.getByRole('button', {name:t(key), exact:true})
  const create = action(plans, 'backup.schedule.create')
  const projectRow = rowFor(project.id)
  const globalId = 'profile:personal'
  const globalRow = rowFor(globalId)
  const edit = action(projectRow, 'backup.schedule.edit')
  const remove = action(projectRow, 'backup.schedule.remove')
  const createDialog = snapshotDialog(page, 'backup.schedule.create')
  const editDialog = snapshotDialog(page, 'backup.schedule.editTitle')
  const deleteDialog = snapshotDialog(page, 'backup.schedule.deleteTitle')
  const editor = createDialog.or(editDialog)
  const scope = editor.getByRole('combobox', {name:t('backup.schedule.scope'), exact:true})
  const frequency = editor.getByRole('combobox', {name:t('backup.schedule.frequency'), exact:true})
  const expression = editor.getByRole('textbox', {name:t('backup.schedule.expression'), exact:true})
  const preview = editor.locator('.mb-schedule-preview time[datetime]')
  const save = action(editor, 'backup.schedule.save')
  const focused = locator => locator.and(page.locator(':focus')).waitFor()
  const historyFilter = workspace.getByRole('combobox', {name:t('backup.scope'), exact:true})
  const history = workspace.getByRole('region', {name:t('backup.local.history'), exact:true})
  const projectHistory = action(projectRow, 'backup.schedule.history')
  const globalHistory = action(globalRow, 'backup.schedule.history')
  const allSnapshots = action(history, 'backup.history.showAll')
  const before = await workspace.locator('.mb-history-id').allTextContents()
  await historyFilter.selectOption(project.id)

  async function openProjectEditor(expected) {
    await edit.click()
    await frequency.and(page.locator(':enabled')).waitFor()
    assert.equal(await scope.inputValue(), project.id)
    assert.ok(await scope.isDisabled(), 'Editing keeps the original scope')
    assert.equal(await frequency.inputValue(), expected)
  }
  async function saveChanges(trigger) {
    await save.click()
    await editor.waitFor({state:'hidden'})
    await focused(trigger)
  }
  async function openCreate() {
    await create.click()
    await createDialog.waitFor()
    await frequency.and(page.locator(':enabled')).waitFor()
  }
  const empty = plans.getByText(t('backup.schedule.empty'), {exact:true})
  await empty.waitFor()
  await openCreate()
  assert.equal(await scope.inputValue(), project.id)
  await frequency.selectOption('hourly')
  await page.keyboard.press('Escape')
  await focused(create)
  await empty.waitFor()

  await openCreate()
  await frequency.selectOption('hourly')
  await saveChanges(create)
  await projectRow.getByText(t('backup.schedule.hourly'), {exact:true}).waitFor()
  assert.equal(await projectRow.locator('.mb-plan-name').getAttribute('title'), project.root)
  await openProjectEditor('hourly')
  await frequency.selectOption('daily')
  await saveChanges(edit)
  await openProjectEditor('daily')
  await frequency.selectOption('weekly')
  await saveChanges(edit)
  await openProjectEditor('weekly')
  await frequency.selectOption('cron')
  await expression.fill('60 9 * * *')
  await editor.getByRole('alert').waitFor()
  assert.ok(await save.isDisabled(), 'An invalid expression cannot replace the weekly schedule')
  await page.keyboard.press('Escape')
  await focused(edit)
  await openProjectEditor('weekly')
  await frequency.selectOption('cron')
  // Keep the next real occurrence safely beyond this isolated background-timer test.
  const nextWeekday = (new Date().getUTCDay() + 2) % 7
  const cron = '0 9 * * ' + nextWeekday
  await expression.fill(cron)
  await save.and(page.locator(':enabled')).waitFor()
  const nextISO = await preview.getAttribute('datetime')
  const nextAt = Date.parse(nextISO)
  assert.ok(nextAt > Date.now())
  if (mode === 'web') {
    assert.equal(await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone), 'America/Los_Angeles')
    const local = new Intl.DateTimeFormat('en-GB', {timeZone:'Asia/Shanghai', hour:'2-digit', minute:'2-digit', hourCycle:'h23'})
    assert.equal(local.format(nextAt), '09:00')
    assert.match(await preview.innerText(), /0?9:00/)
    assert.match(await editor.locator('.mb-schedule-preview').innerText(), /Asia\/Shanghai/)
  }
  await screenshot(editor, 'snapshot-cron')
  await saveChanges(edit)
  await projectRow.getByText(cron, {exact:true}).waitFor()
  assert.equal(await projectRow.locator('time').getAttribute('datetime'), nextISO)
  await openProjectEditor('cron')
  assert.equal(await expression.inputValue(), cron)
  assert.ok(await save.isDisabled(), 'Reopening a saved expression preserves its schedule')
  await screenshot(editor, 'snapshot-schedule')
  await action(editor, 'backup.cancel').click()
  await focused(edit)

  await openCreate()
  assert.equal(await scope.locator('option').evaluateAll((items, key) => items.some(item => item.value === key), project.id), false,
    'Creation lists only scopes without a plan')
  await scope.selectOption(globalId)
  await frequency.selectOption('hourly')
  await saveChanges(create)
  await globalRow.getByText(t('scope.global'), {exact:true}).waitFor()
  await globalRow.getByText(t('backup.schedule.hourly'), {exact:true}).waitFor()
  let globalTime = await globalRow.locator('time').getAttribute('datetime')
  await projectHistory.click()
  await focused(history.getByRole('heading'))
  assert.equal(await projectHistory.getAttribute('aria-current'), 'true')
  await history.getByText(t('backup.schedule.noHistory'), {exact:true}).waitFor()
  assert.equal(await history.locator('.mb-history-item').count(), 0, 'Existing manual records are outside plan history')
  await allSnapshots.click()
  await focused(projectHistory)
  assert.equal(await historyFilter.inputValue(), '')

  await closeSettings(dialog)
  await openMemorySettings(page)
  await action(dialog, 'backup.title').click()
  await projectRow.getByText(cron, {exact:true}).waitFor()
  await globalRow.getByText(t('backup.schedule.hourly'), {exact:true}).waitFor()
  assert.equal(await globalRow.locator('time').getAttribute('datetime'), globalTime)
  assert.equal(await projectRow.locator('time').getAttribute('datetime'), nextISO)
  assert.equal(await plans.locator('li[data-plan-scope]').count(), 2)
  await screenshot(workspace, 'scheduled-plans')
  await verifyNarrowBackup(dialog, workspace, 'scheduled-plans-narrow', plans)
  if (mode === 'web') {
    // A second host writes to this isolated profile without notifying the open page directly.
    await action(globalRow, 'backup.schedule.remove').click()
    await deleteDialog.waitFor()
    const writer = new MemoryStore(profile)
    try {
      const plan = writer.maintenance.setBackupSchedule({projectKey:globalId, sessionId:'', root:''}, 'daily')
      globalTime = new Date(plan.nextAt).toISOString()
    } finally { writer.close() }
    await action(deleteDialog, 'backup.schedule.remove').click()
    await deleteDialog.waitFor({state:'hidden'})
    await plans.getByRole('alert').filter({hasText:t('error.schedule_changed')}).waitFor()
    await globalRow.getByText(t('backup.schedule.daily'), {exact:true}).waitFor({timeout:30_000})
    assert.equal(await globalRow.locator('time').getAttribute('datetime'), globalTime)
    // A deadline change alone (e.g. another host running the plan) reaches the
    // open list through the settings watch without reopening or refreshing it.
    const {DatabaseSync} = require('node:sqlite')
    const archive = new DatabaseSync(join(profile, 'memory-bond/backups/projects.sqlite'))
    try {
      const advanced = Date.parse(globalTime) + 86_400_000
      const changed = archive.prepare('UPDATE snapshot_schedules SET next_at=? WHERE domain=?').run(advanced, globalId)
      assert.equal(changed.changes, 1)
      globalTime = new Date(advanced).toISOString()
    } finally { archive.close() }
    await globalRow.locator('time[datetime=' + JSON.stringify(globalTime) + ']').waitFor({timeout:30_000})
  }
  const scheduledId = await verifyDueProjectSnapshot(page, dialog, workspace, project, profile, nextAt)
  before.unshift(scheduledId)
  await projectHistory.click()
  await history.getByText(t('backup.history.scheduled'), {exact:true}).waitFor()
  const scopeLabel = await projectRow.locator('.mb-plan-name').innerText()
  await history.getByText(t('backup.history.project', {name:scopeLabel}), {exact:true}).waitFor()
  assert.deepEqual(await history.locator('.mb-history-id').allTextContents(), [scheduledId])
  await screenshot(workspace, 'snapshot-plan-history')
  await globalHistory.click()
  await history.getByText(t('backup.schedule.noHistory'), {exact:true}).waitFor()
  assert.equal(await projectHistory.getAttribute('aria-current'), null)
  assert.equal(await globalHistory.getAttribute('aria-current'), 'true')
  assert.equal(await history.locator('.mb-history-item').count(), 0)
  await allSnapshots.click()
  await focused(globalHistory)
  await history.getByText(t('backup.history.manual'), {exact:true}).first().waitFor()
  await remove.click()
  await focused(action(deleteDialog, 'backup.cancel'))
  await screenshot(deleteDialog, 'scheduled-plan-delete')
  await page.keyboard.press('Escape')
  await focused(remove)
  assert.equal(await plans.locator('li[data-plan-scope]').count(), 2)
  await remove.click()
  await action(deleteDialog, 'backup.schedule.remove').click()
  await projectRow.waitFor({state:'hidden'})
  await focused(create)
  assert.equal(await globalRow.locator('time').getAttribute('datetime'), globalTime)
  await action(globalRow, 'backup.schedule.remove').click()
  await action(deleteDialog, 'backup.schedule.remove').click()
  await empty.waitFor()
  await focused(create)
  await historyFilter.selectOption('')
  assert.deepEqual(await workspace.locator('.mb-history-id').allTextContents(), before,
    'Removing schedules preserves previously created snapshots')
}

// DSH renders a turn as sibling rows. Crop the real chat from the user bubble to the receipt.
async function screenshotDemoTurn(page, name) {
  const user = page.locator('[data-chat-flow-kind="user"]')
  const receipt = page.locator('[data-memory-turn-receipts]')
  await page.mouse.move(0, 0)
  const first = await user.boundingBox()
  const last = await receipt.boundingBox()
  const left = Math.floor(Math.min(first.x, last.x) - 4)
  const top = Math.floor(first.y - 4)
  const right = Math.ceil(Math.max(first.x + first.width, last.x + last.width) + 4)
  const bottom = Math.ceil(last.y + last.height + 4)
  assert.ok(top >= 0 && bottom <= page.viewportSize().height, 'The entire demo turn must fit in the viewport')
  const destination = process.env.DSH_MEMORY_UI_SCREENSHOTS
  mkdirSync(destination, { recursive: true })
  await page.screenshot({ path: join(destination, name + '-' + lang + '.png'),
    clip: { x: left, y: top, width: right - left, height: bottom - top } })
}
async function assertHeaderActions(row) {
  const toggle = rowToggle(row)
  const title = await toggle.locator('.dpm-text').boundingBox()
  const menu = await moreActions(row).boundingBox()
  assert.ok(title && menu && menu.x >= title.x + title.width - 1 &&
    menu.y < title.y + title.height && title.y < menu.y + menu.height,
    'more actions sits to the right of the title, on its first row')
}
async function assertMatchingFrames(manager) {
  const frame = node => {
    const style = getComputedStyle(node)
    const { left, right } = node.getBoundingClientRect()
    return { left, right, width: parseFloat(style.borderTopWidth), border: style.border,
      radius: style.borderRadius, background: style.backgroundColor }
  }
  const preferences = await manager.locator('.dpm-settings-group[data-page=memory]').evaluate(frame)
  const records = await manager.locator('.dpm-records-card').evaluate(frame)
  assert.ok(records.width > 0 && parseFloat(records.radius) > 0, 'the records have a visible rounded outer frame')
  assert.equal(records.border, preferences.border, 'both groups use the same border')
  assert.equal(records.radius, preferences.radius, 'both groups use the same corner radius')
  assert.equal(records.background, preferences.background, 'both groups use the same surface')
  assert.ok(Math.abs(records.left - preferences.left) <= 1 && Math.abs(records.right - preferences.right) <= 1,
    'the records and settings frames share both outer edges')
}
async function verifyNarrowSettings(manager, expandedRow) {
  const original = await manager.evaluate(node => {
    const previous = node.style.cssText
    node.style.setProperty('inline-size', '320px', 'important')
    return previous
  })
  try {
    const { width, content } = await manager.evaluate(node => ({ width: node.clientWidth, content: node.scrollWidth }))
    assert.equal(width, 320)
    assert.ok(content <= width + 1, 'the settings and records must fit the narrow column')
    await assertMatchingFrames(manager)
    const toolbar = manager.locator('.dpm-records-toolbar')
    const picker = await toolbar.getByRole('combobox').boundingBox()
    const search = await toolbar.getByRole('searchbox').boundingBox()
    assert.ok(picker.width > 0 && search.width > 0)
    assert.ok(Math.max(picker.y, search.y) < Math.min(picker.y + picker.height, search.y + search.height),
      'the scope and search share one row at 320 pixels')
    await assertHeaderActions(expandedRow)
    await screenshot(manager, 'memory-settings-narrow')
  } finally {
    await manager.evaluate((node, previous) => { node.style.cssText = previous }, original)
  }
}
function sourceRequest(request, id, sourceRev) {
  if (!request.url().endsWith('/api/project-memory-ui/manage')) return false
  const payload = request.postDataJSON()?.payload
  return payload?.op === 'source' && payload.args.id === id && payload.args.sourceRev === sourceRev
}
async function expectConversationLink(source) {
  const link = source.getByRole('button', { name: t('source.openConversation'), exact: true })
  await link.waitFor()
  assert.equal(await source.getByText(t('source.viewQuote'), { exact: true }).count(), 0)
  assert.equal(await source.locator('blockquote').count(), 0)
  return link
}
const expectRowSource = row => expectConversationLink(row.locator('.dpm-source'))
async function expectRetainedExcerpt(source) {
  const button = source.getByRole('button', { name: t('source.viewQuote'), exact: true, expanded: false })
  await button.waitFor()
  assert.equal(await source.getByRole('button', { name: t('source.openConversation'), exact: true }).count(), 0)
  assert.equal(await source.locator('blockquote').count(), 0)
  return button
}
async function verifyProjectSource(projectRows) {
  const row = projectRows.locator('[data-memory-rule]').filter({ hasText: docsRule })
  const title = rowToggle(row).locator('.dpm-text')
  const titleInset = node => node.getBoundingClientRect().left - node.closest('li').getBoundingClientRect().left
  assert.equal(await title.evaluate(node => getComputedStyle(node).fontSize), '15px')
  const foldedInset = await title.evaluate(titleInset)
  await setRowOpen(row)
  assert.equal(await title.evaluate(node => getComputedStyle(node).fontSize), '15px')
  assert.ok(Math.abs(await title.evaluate(titleInset) - foldedInset) <= 1,
    'expanding a saved memory keeps the title on the same left edge')
  assert.ok(await row.evaluate(node => [node, node.querySelector('.dpm-row-detail')].every(element => {
    const style = getComputedStyle(element)
    return style.borderInlineStartWidth === '0px' && style.borderInlineEndWidth === '0px' && style.boxShadow === 'none'
  })), 'the expanded row and its details have no enclosing border or shadow')
  const openSource = await expectRowSource(row)
  const fields = row.locator('.dpm-detail-fields')
  assert.ok((await title.textContent()).includes('提交前'))
  assert.equal(await fields.getByText('提交前', { exact: true }).count(), 0, 'the row already states this condition')
  const sourceLabel = fields.getByText(t('source'), {exact:true})
  const labelBox = await sourceLabel.boundingBox()
  const titleBox = await title.boundingBox()
  assert.ok(labelBox && titleBox && Math.abs(labelBox.x - titleBox.x) <= 1,
    'the source label aligns with the saved memory title')

  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(join(dshHome, 'profiles', mode, 'memory-bond/memory.sqlite'))
  try {
    const id = await row.getAttribute('data-memory-rule')
    const entry = db.prepare('SELECT rowid, source FROM evidence WHERE id=? AND quote=?').get(id, docsRule)
    assert.ok(entry, 'the project quote is present in the temporary profile')
    const update = db.prepare('UPDATE evidence SET source=? WHERE rowid=?')
    const origin = JSON.parse(entry.source)
    const formSelection = { userSeq: origin.seq, callSeq: origin.seq + 1, resultSeq: origin.seq + 2,
      questionId: 'release', question: 'Which release notes?', label: 'Project changelog' }
    try {
      await setRowOpen(row, false)
      update.run(JSON.stringify({ ...origin, formSelection }), entry.rowid)
      const read = row.page().waitForResponse(response => sourceRequest(response.request(), id))
      await setRowOpen(row)
      const response = await read
      const source = (await response.json()).result.value.result
      assert.equal(source.quote, docsRule)
      assert.deepEqual(source.formSelection, formSelection)
      await expectRowSource(row)
      // The original vanishes while an already verified row is on screen.
      update.run(JSON.stringify({ ...origin, sessionId: 'missing-ui-fixture-session' }), entry.rowid)
      await openSource.press('Enter')
      const retained = row.locator('.dpm-source')
      const excerpt = await expectRetainedExcerpt(retained)
      await rowToggle(row).and(row.locator(':focus')).waitFor()
      const recheck = row.page().waitForResponse(response => sourceRequest(response.request(), id))
      await excerpt.click()
      const current = (await (await recheck).json()).result.value.result
      assert.equal(current.evidence, 'retained_quote')
      assert.equal(current.source, undefined)
      assert.equal(await retained.locator('blockquote').innerText(), docsRule)
      assert.equal(await openSource.count(), 0)
      await setRowOpen(row, false)
      await setRowOpen(row)
      const closed = await expectRetainedExcerpt(retained)
      // If the original becomes available before the owner asks to read the excerpt, offer navigation again.
      update.run(entry.source, entry.rowid)
      await closed.click()
      await expectRowSource(row)
      assert.equal(db.prepare('SELECT quote FROM evidence WHERE rowid=?').get(entry.rowid).quote, docsRule)
      await setRowOpen(row, false)
    } finally {
      update.run(entry.source, entry.rowid)
    }
  } finally {
    db.close()
  }
}
async function verifySourceNavigation(page, sessionId, title, quote, number, imageName) {
  const chat = page.locator('[data-conversation-session]:visible')
  assert.notEqual(await chat.getAttribute('data-conversation-session'), sessionId)
  const dialog = await openSettings(page)
  await dialog.getByRole('navigation').getByRole('button', { name: /^(Memory|记忆)$/ }).click()
  const row = dialog.locator('[data-memory-rule]').filter({ has: page.locator('.dpm-row-toggle .dpm-text').filter({hasText: title}) })
  await setRowOpen(row)
  const source = row.locator('.dpm-source')
  const openSource = await expectRowSource(row)
  const turn = source.getByText(t('turn', {number}), {exact: true})
  assert.equal(await turn.isVisible(), false)
  assert.equal(await openSource.getAttribute('aria-describedby'), await turn.getAttribute('id'))
  await screenshot(row, imageName)
  await moreActions(row).press('Tab')
  await openSource.and(source.locator(':focus-visible')).waitFor()
  await page.keyboard.press('Enter')
  await dialog.waitFor({state:'detached'})
  const original = page.locator(`[data-conversation-session="${sessionId}"]`)
  await original.locator(`[data-chat-turn="${number}"] [data-message-bubble]`).getByText(quote, {exact: true}).waitFor()
}

async function verifyChatSource(page) {
  await promptInNewSession(page, '先核对这份活动报名表。', 'UI fixture completed.', 'Docs project')
  const originalChat = page.locator('[data-conversation-session]:visible')
  const sessionId = await originalChat.getAttribute('data-conversation-session')
  await submitPrompt(page, birthdayDocument, 'UI fixture completed.')
  const appendix = ['上方原稿里写过“' + birthday + '”，请核对其余文字。',
    ...Array.from({length:48}, (_, i) => '报名表附录第' + (i+1) + '行')].join('\n')
  await submitPrompt(page, appendix, 'UI fixture completed.')
  const {DatabaseSync} = require('node:sqlite')
  const db = new DatabaseSync(join(dshHome, 'profiles', mode, 'memory-bond/memory.sqlite'), {readOnly:true})
  let source
  try {
    const saved = db.prepare("SELECT source FROM evidence WHERE quote=? AND json_extract(source,'$.sessionId')=?").get(birthday,sessionId)
    assert.ok(saved, 'the fixture birthday is saved from a different project')
    source = JSON.parse(saved.source)
  } finally { db.close() }
  assert.equal(source.turnId, '2')
  assert.ok(Number.isFinite(source.time))

  await promptInNewSession(page, birthdayQuestion, '你的生日是 1987 年 4 月 12 日。')
  const time = new Intl.DateTimeFormat('zh-CN', {dateStyle:'long', timeStyle:'short', timeZone:'Asia/Shanghai'}).format(source.time)
  const reply = '你在' + time + '（北京时间）的' + birthdayLinkText + '里告诉过我。'
  await submitPrompt(page, birthdaySourceQuestion, reply)
  const followup = page.locator('[data-chat-turn="2"]:visible')
  const inlineSelector = 'a[href^="about:blank#dsh-memory-source-"]'
  const paragraph = followup.getByText(reply, {exact:true})
  const link = paragraph.getByRole('link', {name:birthdayLinkText, exact:true}).and(paragraph.locator('[data-memory-answer-citation]'))
  await link.waitFor()
  assert.equal(await link.and(paragraph.locator(inlineSelector)).count(), 1)
  assert.equal(await link.locator('svg:visible').count(), 0, 'the source phrase reads as part of the sentence')
  assert.equal(await paragraph.innerText(), reply)
  assert.equal(await followup.locator('[data-memory-answer-sources] [data-memory-open-source]').count(), 0,
    'the inline sentence needs no footer link')
  assert.equal(await page.locator('[data-chat-turn="1"]:visible').locator(inlineSelector+', [data-memory-open-source]').count(), 0,
    'an ordinary answer using the same birthday has no source link')
  await screenshot(page.locator('[data-conversation-session]:visible'), 'memory-answer-source')
  await submitPrompt(page, birthdayHistoryQuestion, '你当时说的是“' + birthday + '”。')
  await submitPrompt(page, copiedTargetQuestion, '这是重复的文字。')
  await submitPrompt(page, birthdayOmittedQuestion, '当时的记录里有你的出生日期。')
  await page.reload({waitUntil:'domcontentloaded'})
  // DSH fetches sources only for turns close to the user's viewport.
  await page.locator('[data-project-memory-turn="3"]:visible').scrollIntoViewIfNeeded()
  const historical = page.locator('[data-chat-turn="3"]:visible [data-memory-answer-sources]')
  await historical.locator('[data-memory-open-source]').waitFor()
  assert.equal(Date.parse(await historical.locator('time[datetime]').getAttribute('datetime')), source.time)
  assert.equal(await page.locator('[data-chat-turn="3"]:visible').locator(inlineSelector).count(), 0,
    'a saved reply from the previous protocol keeps its fallback link')
  const omitted = page.locator('[data-chat-turn="5"]:visible')
  await omitted.locator('[data-project-memory-turn]').scrollIntoViewIfNeeded()
  await omitted.locator('[data-memory-answer-sources] [data-memory-open-source]').waitFor()
  assert.equal(await omitted.locator('[data-memory-open-source]').count(), 1,
    'an explicit source lookup with no model link keeps one compact fallback')
  assert.equal(await omitted.locator(inlineSelector + ', [data-memory-answer-sources] time').count(), 0)
  const currentId = await originalChat.getAttribute('data-conversation-session')
  const pages = page.context().pages().length
  await page.locator('[data-chat-turn="4"]:visible').getByText('重复的文字', {exact:true}).click()
  await delay(350)
  assert.equal(await originalChat.getAttribute('data-conversation-session'), currentId, 'a copied target cannot change conversation')
  assert.equal(page.context().pages().length, pages, 'a copied target cannot open another page')
  assert.equal(await page.locator('[data-chat-turn="4"]:visible [data-memory-answer-citation]').count(), 0)
  assert.equal(await page.locator('[data-chat-turn="4"]:visible [data-memory-open-source]').count(), 0)
  await paragraph.scrollIntoViewIfNeeded()
  await link.focus()
  await link.press('Enter')
  const original = page.locator(`[data-conversation-session="${sessionId}"]`)
  const target = original.locator(`[data-chat-turn="2"] [data-memory-source-target="${source.seq}"]`)
  await target.waitFor()
  assert.ok((await target.innerText()).includes(birthday), 'the highlight belongs to the original user message')
  const passageInViewport = ({sessionId,seq}) => {
    const row = document.querySelector(`[data-conversation-session="${sessionId}"] [data-memory-source-target="${seq}"]`)
    if (!row) return false
    const [range] = CSS.highlights.get('dsh-memory-bond-source-quote') ?? []
    if (!range || !row.contains(range.startContainer)) return false
    const box = range.getBoundingClientRect()
    return box.width > 0 && box.height > 0 && row.contains(document.elementFromPoint(box.x+box.width/2, box.y+box.height/2))
  }
  const location = {sessionId, seq:source.seq}
  await page.waitForFunction(passageInViewport, location)
  // Native scroll restoration runs after the destination is already visible.
  await delay(1100)
  assert.ok(await page.evaluate(passageInViewport, location), 'the sentence stays in view after restoring the conversation')
  assert.equal(await target.evaluate(() => [...CSS.highlights.get('dsh-memory-bond-source-quote')][0].toString()), birthday)
  assert.ok(await target.evaluate(el => el === document.activeElement || el.contains(document.activeElement)), 'source target has focus')
  assert.ok(await target.evaluate(el => {
    const style = getComputedStyle(el)
    return style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) >= 2
  }), 'the original user message has a visible highlight')
  await original.locator('[role="status"][data-memory-source-status]').filter({hasText:t('source.located', {turn:source.turnId})}).waitFor()
  await screenshot(original, 'memory-original-message')
}
async function verifyInterruptedSwitch(page, manager) {
  const method = '**/api/project-memory-ui/set-consolidation'
  const switchState = (checked, disabled) => manager.getByRole('switch', {
    name: t('consolidation.title'), checked, disabled,
  })
  const toggle = manager.getByRole('switch', { name: t('consolidation.title') })
  const hold = Promise.withResolvers()
  let writes = 0
  async function delayAndReject(route) {
    writes++
    await hold.promise
    // An invalid value lets the real host return a normal localized RPC error
    // without changing the stored setting.
    const request = route.request().postDataJSON()
    await route.continue({ postData: JSON.stringify({ ...request, payload: { enabled: 'invalid' } }) })
  }
  await page.route(method, delayAndReject)
  try {
    const started = page.waitForRequest(method)
    await toggle.press('Space')
    await started
    await switchState(true, true).waitFor()
    // A physical click can reach the pending switch even when automation
    // would wait for its accessible disabled state to clear.
    const rect = await toggle.boundingBox()
    await page.mouse.click(rect.x + rect.width / 2, rect.y + rect.height / 2)
    await page.keyboard.press('Space')
    await switchState(true, true).waitFor()
    assert.ok(await toggle.evaluate(input => document.activeElement === input))
    hold.resolve()
    await manager.getByRole('alert').filter({ hasText: t('error.invalid_input') }).waitFor()
    await switchState(false, false).waitFor()
    assert.equal(writes, 1, 'repeat activation while saving must not issue another write')
  } finally {
    hold.resolve()
    await page.unroute(method, delayAndReject)
  }
  for (const enabled of [true, false]) {
    const response = page.waitForResponse(method)
    await toggle.click()
    const body = await (await response).json()
    assert.equal(body.result.ok, true)
    await switchState(enabled, false).waitFor()
  }
  assert.equal(await manager.getByRole('alert').count(), 0)
}
async function verifyLongTitle(page, projectDomain) {
  const title = '测试'.repeat(100)
  const longAction = '说清要点'.repeat(1024)
  const preference = '简单一点的就行，不要 AI 味太重的'
  let longId, preferenceId
  const store = new MemoryStore(join(dshHome, 'profiles', mode))
  try {
    const source = { storeId: 'ui-long-title', sessionId: 'ui-long-title', turnId: '1', seq: 1, origin: 'manual' }
    store.commitManual(projectDomain, source.sessionId, source, { kind: 'rule', action: title, usage: 'proactive',
      when: '', exceptions: '', user_quote: '', paths: [], conflicts_with_repo_guidance: false })
    longId = store.commitManual(projectDomain, source.sessionId, { ...source, seq: 2 }, { kind: 'rule', action: longAction,
      usage: 'on_demand', when: '提交前', exceptions: '逐字引用', user_quote: '', paths: [], conflicts_with_repo_guidance: false }).entries[0].id
    preferenceId = store.commitManual('profile:personal', source.sessionId, { ...source, seq: 3 }, { kind: 'preference',
      subject: 'self', semanticTopic: '表达风格', slot: semanticSlot('global', '表达风格', 'self'),
      action: preference, usage: 'on_demand', when: '', exceptions: '',
      user_quote: '', paths: [], conflicts_with_repo_guidance: false }).entries[0].id
  } finally { store.close() }
  const dialog = await openMemorySettings(page)
  const row = dialog.locator('[data-memory-rule]').filter({ has: page.getByRole('button', { name: title, exact: true }) })
  const toggle = rowToggle(row)
  const text = toggle.locator('.dpm-text')
  await toggle.waitFor()
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false')
  assert.ok(await text.evaluate(node => {
    const style = getComputedStyle(node)
    return node.clientHeight === parseFloat(style.lineHeight) && node.scrollWidth > node.clientWidth &&
      style.overflowX === 'hidden' && style.textOverflow === 'ellipsis'
  }), 'a long Chinese title is clipped to one line with an ellipsis')
  await assertHeaderActions(row)
  await screenshot(row, 'memory-settings-long-title')
  await setRowOpen(row)
  assert.equal(await text.textContent(), title)
  assert.ok(await text.evaluate(node => node.clientHeight > parseFloat(getComputedStyle(node).lineHeight) &&
    node.scrollWidth <= node.clientWidth + 1), 'the expanded title wraps to show the full text')
  const search = dialog.getByRole('searchbox', { name: t('search') })
  for (const [id, raw] of [[longId, longAction], [preferenceId, preference]]) {
    await search.fill(id)
    const legacy = dialog.locator(`[data-memory-rule="${id}"]`)
    await chooseRowAction(legacy, 'edit')
    const initial = await rowToggle(legacy).getAttribute('aria-label')
    const editor = legacy.getByRole('textbox', { name: t('content') })
    const save = legacy.getByRole('button', { name: t('saveEdit') })
    assert.equal(await editor.inputValue(), initial)
    assert.notEqual(initial, raw, 'legacy values display and edit the meaningful fallback')
    assert.ok(await save.isDisabled())
    if (id === longId) {
      assert.ok(initial.length > 4096, 'the full legacy statement includes its condition and exception')
      await editor.fill('校对引用。')
      assert.equal(await legacy.locator('.dpm-editor').getByLabel(t('detail.when')).inputValue(), '提交前')
      assert.equal(await legacy.locator('.dpm-editor').getByLabel(t('review.exceptions')).inputValue(), '逐字引用')
      await legacy.locator('.dpm-editor').getByText(t('editor.conditionHint')).waitFor()
      assert.ok(await save.isEnabled())
    } else {
      await editor.fill(raw)
      await save.click()
      await dialog.getByText(t('notice.revise'), { exact: true }).waitFor()
      await legacy.getByRole('button', { name: raw, exact: true }).waitFor()
      await chooseRowAction(legacy, 'edit')
      assert.equal(await editor.inputValue(), raw, 'explicitly entering the old fragment preserves the user edit verbatim')
      assert.ok(await save.isDisabled())
    }
    await legacy.getByRole('button', { name: t('cancel') }).click()
  }
  await closeSettings(dialog)
}
async function verifyRecordPages(page, projectDomain) {
  const store = new MemoryStore(join(dshHome, 'profiles', mode))
  const ids = []
  const query = 'pagefixture'
  try {
    for (let seq = 1; seq <= 53; seq++) {
      const domain = seq <= 31 ? 'profile:personal' : projectDomain
      const source = { storeId: 'ui-pagination', sessionId: 'ui-pagination', turnId: String(seq), seq, origin: 'manual' }
      const item = { action: query + ' ' + seq, kind: 'preference', usage: 'on_demand', when: '', exceptions: '',
        user_quote: '', paths: [], conflicts_with_repo_guidance: false }
      ids.push(store.commitManual(domain, source.sessionId, source, item).entries[0].id)
    }
  } finally { store.close() }
  const dialog = await openSettings(page)
  await dialog.getByRole('navigation').getByRole('button', { name: /^(记忆|Memory)$/ }).click()
  const pane = dialog.getByRole('region', { name: t('records'), exact: true })
  const scope = pane.getByRole('combobox', { name: t('scope') })
  await scope.selectOption(await scope.getByRole('option', { name: t('scope.all'), exact: true }).getAttribute('value'))
  const search = pane.getByRole('searchbox', { name: t('search') })
  const pages = pane.getByRole('navigation', { name: t('records.pages') })
  const previous = pages.getByRole('button', { name: t('records.previous') })
  const next = pages.getByRole('button', { name: t('records.next') })
  const rows = pane.locator('[data-memory-rule]')
  const visibleIds = () => rows.evaluateAll(elements => elements.map(row => row.dataset.memoryRule))
  await search.fill(query)
  await pages.getByText(t('records.page', { page: 1, pages: 2 }), { exact: true }).waitFor()
  assert.ok(await previous.isDisabled())
  const first = await visibleIds()
  assert.equal(first.length, 50)
  await next.click()
  await pages.getByText(t('records.page', { page: 2, pages: 2 }), { exact: true }).waitFor()
  assert.ok(await next.isDisabled())
  const last = await visibleIds()
  assert.equal(last.length, 3)
  assert.deepEqual([...first, ...last].sort(), ids.toSorted())
  await previous.click()
  await pages.getByText(t('records.page', { page: 1, pages: 2 }), { exact: true }).waitFor()
  assert.deepEqual(await visibleIds(), first)
  await next.click()
  await pages.getByText(t('records.page', { page: 2, pages: 2 }), { exact: true }).waitFor()
  await search.fill(first[0])
  await pane.locator('[data-memory-rule="' + first[0] + '"]').waitFor()
  assert.deepEqual(await visibleIds(), [first[0]])
  assert.equal(await pages.count(), 0)
  await dialog.getByRole('button', { name: /^(Close|关闭)$/ }).click()
}

async function verifyProjectScopeEdit(page) {
  await promptInNewSession(page, 'Review writing preferences for this project.', 'UI fixture completed.', 'Docs project')
  const dialog = await openMemorySettings(page)
  const pane = dialog.getByRole('region', { name: t('records'), exact: true })
  await pane.getByRole('searchbox', { name: t('search') }).fill('简体中文')
  const agreements = pane.locator('[data-memory-rule]').filter({ hasText: '简体中文' })
  const global = agreements.filter({ has: page.locator('[data-memory-scope="profile"]') })
  await chooseRowAction(global, 'scope.limitToProject')
  const confirm = global.locator('.dpm-row-confirm')
  const name = basename(secondRepo)
  await confirm.getByText(t('scope.limitToNamedProject', { name }), { exact: true }).waitFor()
  await confirm.getByRole('button', { name: t('scope.limitToProject'), exact: true }).click()
  await dialog.getByText(t('notice.projectOnly'), { exact: true }).waitFor()
  await agreements.getByText(t('scope.rowProject', { name }), { exact: true }).waitFor()
  await global.waitFor({ state: 'detached' })
  await closeSettings(dialog)
}

async function verifyProjectStatementEdit(page) {
  const dialog = await openMemorySettings(page)
  const pane = dialog.getByRole('region', { name: t('records'), exact: true })
  const search = pane.getByRole('searchbox', { name: t('search') })
  const original = pane.locator('[data-memory-rule]').filter({ hasText: docsRule })
  await chooseRowAction(original, 'edit')
  const id = await original.getAttribute('data-memory-rule')
  const editor = original.getByLabel(t('content'))
  assert.equal(await editor.inputValue(), await rowToggle(original).getAttribute('aria-label'))
  const edited = '更新本项目的发布说明。'
  await editor.fill(edited)
  await original.locator('.dpm-editor').getByText('提交前', { exact: true }).waitFor()
  await original.getByRole('button', { name: t('saveEdit') }).click()
  await dialog.getByText(t('notice.revise'), { exact: true }).waitFor()
  await search.fill(id)
  const saved = pane.locator(`[data-memory-rule="${id}"]`)
  await setRowOpen(saved)
  assert.equal(await rowToggle(saved).getAttribute('aria-label'), edited)
  await saved.locator('.dpm-detail-fields').getByText('提交前', { exact: true }).waitFor()
  const source = saved.locator('.dpm-source')
  await source.getByText(t('source.manualEdit'), { exact: true }).waitFor()
  await source.getByText(t('source.versionQuote', { rev: 1 }), { exact: true }).waitFor()
  await (await expectConversationLink(source)).click()
  await dialog.waitFor({ state: 'detached' })
  await page.locator('[data-conversation-session]:visible [data-chat-turn="2"] [data-message-bubble]').getByText(docsRule, { exact: true }).waitFor()
}

async function verifyManager(page) {
  // Simulate a preference pinned before opening Settings.
  const store = new MemoryStore(join(dshHome, 'profiles', mode))
  try {
    const name = store.list('profile:personal').find(rule => rule.user_quote === nameMessage)
    assert.ok(name)
    store.pin(name.domainId, name.id, name.rev, true)
  } finally { store.close() }
  // The conversation header carries no permanent manager control.
  assert.equal(await page.locator('[data-memory-manager="chat"]').count(), 0)
  const { meta } = JSON.parse(readFileSync(join(root, 'locale', lang + '.json'), 'utf8'))
  const markdown = readFileSync(join(root, meta.detail), 'utf8')
  const detailBlocks = markdown.trim().split(/\n\s*\n/)
  assert.ok(detailBlocks.length > 1, 'the installed plugin has a readable detail page')
  await page.getByRole('button', { name: /^(Plugins|插件)$/ }).first().click()
  const packageCard = page.locator('[data-plugin-package="dsh-memory-bond"]')
  const tab = page.getByRole('tab', { name: /^(Installed|已安装)$/i })
  if (await tab.count()) await tab.click()
  await packageCard.getByText(meta.description, { exact: true }).waitFor()
  await packageCard.locator('img[src^="data:image/"]').waitFor()
  await packageCard.getByText(meta.title, { exact: true }).click()
  const detail = page.locator('[data-plugin-detail="dsh-memory-bond"]')
  await detail.getByRole('heading', { name: meta.title, exact: true }).waitFor()
  await detail.getByText(meta.description, { exact: true }).and(detail.locator('p')).waitFor()
  for (const block of detailBlocks) {
    if (block.startsWith('## ')) await detail.getByRole('heading', { name: block.slice(3), exact: true }).waitFor()
    else await detail.getByText(block.replace(/\*\*|`/g, ''), { exact: true }).waitFor()
  }
  const row = detail.locator('[data-plugin-rows] [data-plugin-row]')
  await row.getByText(meta.title, { exact: true }).waitFor()
  await row.getByText(meta.description, { exact: true }).waitFor()
  await detail.locator('img[src^="data:image/"]:not([data-plugin-rows] *)').first().waitFor()
  assert.equal(await detail.locator('[data-memory-manager]').count(), 0)
  const dialog = await openSettings(page)
  const settingsNav = dialog.getByRole('navigation')
  const memory = settingsNav.getByRole('button', { name: lang === 'zh' ? '记忆' : 'Memory', exact: true })
  await memory.click()
  assert.equal(await memory.getAttribute('aria-current'), 'true')
  assert.equal(await page.getByRole('dialog').count(), 1)
  const manager = dialog.locator('.dpm-settings')
  await manager.waitFor()
  await settingsNav.getByRole('button', { name: /^(General|通用设置)$/ }).click()
  await manager.waitFor({ state: 'detached' })
  await memory.click()
  const master = manager.getByRole('switch', { name: t('settings.enable') })
  const pane = manager.getByRole('region', { name: t('records'), exact: true })
  const scope = pane.getByRole('combobox', { name: t('scope') })
  const all = scope.getByRole('option', { name: t('scope.all'), exact: true })
  const global = scope.getByRole('option', { name: t('scope.global'), exact: true })
  const repoScope = scope.getByRole('option', { name: /repo$/ })
  const docsScope = scope.getByRole('option', { name: /docs$/ })
  const selectScope = async option => scope.selectOption(await option.getAttribute('value'))
  const search = pane.getByRole('searchbox', { name: t('search') })
  const globalRows = pane.getByRole('region', { name: t('scope.global'), exact: true })
  const projectRows = pane.getByRole('region', { name: t('scope.project'), exact: true })
  const releaseRule = projectRows.locator('.dpm-row-toggle .dpm-text').filter({ hasText: '列出包名与版本' })
  const docsOnly = projectRows.locator('.dpm-row-toggle .dpm-text').filter({ hasText: docsRule })
  const rows = pane.locator('[data-memory-rule]')
  const record = action => rows.filter({ has: page.locator('.dpm-row-toggle .dpm-text').filter({ hasText: action }) })
  async function expectScope(row, project) {
    const label = row.locator('[data-memory-scope]')
    await label.waitFor()
    assert.equal(await label.getAttribute('data-memory-scope'), project ? 'project' : 'profile')
    assert.equal(await label.innerText(), project ? t('scope.rowProject', { name: project }) : t('scope.rowGlobal'))
  }
  function manageRequest(op, id) {
    return page.waitForRequest(request => {
      if (!request.url().endsWith('/api/project-memory-ui/manage')) return false
      const payload = request.postDataJSON()?.payload
      return payload?.op === op && payload.args?.id === id
    })
  }
  assert.equal(await pane.getByRole('heading', { name: t('records'), exact: true }).count(), 0)
  const toolbar = pane.locator('.dpm-records-toolbar')
  await toolbar.getByRole('searchbox', { name: t('search') }).waitFor()
  await toolbar.getByRole('combobox', { name: t('scope') }).waitFor()
  assert.equal(await pane.getByRole('switch').count(), 0, 'the profile setting sits outside the records filter')
  assert.ok(await master.isChecked(), 'memory starts enabled')
  assert.equal(await pane.getByRole('combobox').count(), 1, 'All has one scope picker')
  const nameRow = globalRows.locator('[data-memory-rule]').filter({ hasText: displayName })
  await record(displayName).getByRole('button', { name: nameStatement, exact: true }).waitFor()
  const recordsCard = pane.locator('.dpm-records-card')
  assert.equal(await recordsCard.locator('.dpm-records-toolbar').count(), 1)
  await assertMatchingFrames(manager)
  const count = (key, n) => toolbar.locator('[data-memory-count]').and(toolbar.getByText(t(key, { count: n }), { exact: true }))
  assert.equal(await scope.inputValue(), 'all', 'opening the manager includes global memory and every visible project')
  await count('records.savedCount', 5).waitFor()
  const ids = await recordsCard.locator('[data-memory-rule]').evaluateAll(elements => elements.map(row => row.dataset.memoryRule))
  assert.equal(ids.length, 5)
  assert.equal(new Set(ids).size, 5, 'multiple sessions per root must not duplicate project or global rows')
  for (const [title, project] of [[displayName], ['使用简体中文'], ['列出包名与版本', 'repo'], ['记录所有未决问题', 'repo'], [docsRule, 'docs']])
    await expectScope(record(title), project)
  await screenshot(dialog, 'memory-settings')
  await search.fill('记录')
  await count('records.foundMany', 2).waitFor()
  await expectScope(record('记录所有未决问题'), 'repo')
  await expectScope(record(docsRule), 'docs')
  assert.equal(await rows.count(), 2)
  await search.fill(displayName)
  await count('records.foundOne', 1).waitFor()
  await expectScope(record(displayName))
  await search.fill('Zzxqnohit90301')
  await count('records.foundMany', 0).waitFor()
  await pane.getByText(t('empty.results'), {exact:true}).waitFor()
  await toolbar.getByRole('button', {name:t('search.clear')}).click()
  await count('records.savedCount', 5).waitFor()
  if (mode === 'web') {
    const method = '**/api/project-memory-ui/manage'
    const repoRoot = await repoScope.getAttribute('value')
    const docsRoot = await docsScope.getAttribute('value')
    // Reproduce one session moving projects between discovery and its scoped search.
    async function changeProject(route) {
      const packet = route.request().postDataJSON()
      const payload = packet.payload
      if (payload.op !== 'search' || payload.scope !== 'project' || payload.expectedContext.root !== repoRoot)
        return route.continue()
      const expectedContext = { ...payload.expectedContext, root: docsRoot }
      await route.continue({ postData: JSON.stringify({ ...packet, payload: { ...payload, expectedContext } }) })
    }
    const failed = pane.getByRole('alert').filter({ hasText: 'repo' })
    await page.route(method, changeProject)
    try {
      await search.fill('记录')
      await failed.waitFor()
      await expectScope(record(docsRule), 'docs')
      assert.equal(await record('记录所有未决问题').count(), 0)
      assert.equal(await toolbar.locator('[data-memory-count]').innerText(), '', 'a partial search has no final total')
    } finally { await page.unroute(method, changeProject) }
    await failed.getByRole('button', { name: t('reload') }).click()
    await count('records.foundMany', 2).waitFor()
    await expectScope(record('记录所有未决问题'), 'repo')
    await toolbar.getByRole('button', {name:t('search.clear')}).click()
  }
  await selectScope(global)
  await count('records.savedCount', 2).waitFor()
  await expectScope(nameRow)
  await nameRow.locator('.dpm-meta').filter({ hasText: t('pinned') }).waitFor()
  assert.ok(await recordsCard.getByRole('region', {name:t('scope.global'), exact:true}).isVisible(),
    'scope, search and results belong to the same records card')
  assert.equal(await globalRows.getByRole('heading').count(), 0, 'the toolbar is the only saved-list heading')
  await assertHeaderActions(nameRow)
  assert.equal(await rowToggle(nameRow).getAttribute('aria-expanded'), 'false')
  assert.equal(await nameRow.locator('[data-memory-usage]:visible').count(), 0)
  await screenshot(dialog, 'memory-settings-global')
  await rowToggle(nameRow).press('Enter')
  const usage = nameRow.locator('[data-memory-usage]')
  await usage.waitFor()
  await expectRowSource(nameRow)
  const usageSummary = usage.locator(':scope > summary')
  await usageSummary.waitFor()
  assert.ok((await usageSummary.innerText()).includes(t('signals.details')))
  assert.equal(await usage.locator('code').isVisible(), false)
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(join(dshHome, 'profiles', mode, 'memory-bond/memory.sqlite'), { readOnly: true })
  try {
    const counts = db.prepare(`SELECT count(*) AS delivered, sum(expanded) AS opened, max(last_delivered) AS last
      FROM deliveries JOIN heads USING(domain,id,rev) WHERE id=?`).get(await nameRow.getAttribute('data-memory-rule'))
    assert.ok(counts.delivered > 0, 'the recalled name reached the model in the standing index')
    assert.equal(counts.opened, 0)
    const key = counts.delivered === 1 ? 'signals.delivered.one' : 'signals.delivered.many'
    await usageSummary.getByText(t(key, {count:counts.delivered}), {exact:true}).waitFor()
    await usageSummary.press('Enter')
    await usage.locator('code').waitFor()
    assert.match(await usage.locator('code').innerText(), /@\d+$/)
    await usage.getByText(t('signals.opened'), {exact:true}).waitFor()
    await usage.getByText(t('signals.count.many', {count:counts.opened}), {exact:true}).waitFor()
    const date = await page.evaluate(({ time, language }) => new Date(time).toLocaleDateString(language),
      { time: counts.last, language: t('language') })
    await usage.getByText(date, {exact:true}).waitFor()
  } finally { db.close() }
  await usageSummary.blur()
  await verifyNarrowSettings(manager, nameRow)
  await screenshot(nameRow, 'memory-settings-usage-expanded')
  await usageSummary.press('Space')
  await usage.locator('code').waitFor({state:'hidden'})
  await screenshot(dialog, 'memory-settings-expanded')
  const more = moreActions(nameRow)
  await assertHeaderActions(nameRow)
  const height = await nameRow.evaluate(row => row.getBoundingClientRect().height)
  await more.press('Enter')
  const actions = nameRow.getByRole('menu')
  const enabledItems = actions.getByRole('menuitem', { disabled:false })
  await enabledItems.first().and(nameRow.locator(':focus')).waitFor()
  assert.deepEqual(await actions.getByRole('menuitem').allTextContents(),
    ['edit', 'switchOnDemand', 'scope.limitToProject', 'withdraw'].map(key => t(key)))
  assert.equal(await actions.getByRole('separator').count(), 1)
  assert.equal(await nameRow.evaluate(row => row.getBoundingClientRect().height), height, 'menu overlays the row')
  assert.ok(await actions.evaluate(menu => {
    const box = menu.getBoundingClientRect()
    return box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight
  }), 'all menu actions remain within the viewport')
  await page.keyboard.press('ArrowDown')
  await enabledItems.nth(1).and(nameRow.locator(':focus')).waitFor()
  await screenshot(dialog, 'memory-settings-actions')
  await page.keyboard.press('Escape')
  await actions.waitFor({ state:'hidden' })
  assert.ok(await more.evaluate(node => document.activeElement === node))
  await chooseRowAction(nameRow, 'scope.limitToProject')
  const scopeConfirmation = nameRow.locator('.dpm-row-confirm')
  await scopeConfirmation.getByRole('button', { name: t('scope.limitToProject') }).waitFor()
  await scopeConfirmation.getByRole('button', { name: t('cancel') }).click()
  await more.and(nameRow.locator(':focus')).waitFor()
  await more.press('ArrowDown')
  await actions.getByRole('menuitem', {name:t('edit'), exact:true}).and(nameRow.locator(':focus')).waitFor()
  await page.keyboard.press('Enter')
  const editor = nameRow.getByLabel(t('content'))
  await editor.and(nameRow.locator(':focus')).waitFor()
  assert.equal(await editor.inputValue(), nameStatement, 'the field starts with the complete saved memory')
  await editor.fill('Unsaved draft')
  await nameRow.getByRole('button', {name:t('cancel'), exact:true}).click()
  await more.and(nameRow.locator(':focus')).waitFor()
  assert.equal(await rowToggle(nameRow).getAttribute('aria-expanded'), 'true')
  assert.equal(await rowToggle(nameRow).getAttribute('aria-label'), nameStatement)
  assert.equal(await nameRow.getByText('Unsaved draft', {exact:true}).count(), 0)
  await more.click()
  await page.keyboard.press('Escape')
  await more.and(nameRow.locator(':focus')).waitFor()
  await actions.waitFor({ state:'hidden' })
  await rowToggle(nameRow).press('Space')
  await usage.waitFor({state:'hidden'})
  await more.press('Enter')
  await actions.getByRole('menuitem', {name:t('edit'), exact:true}).press('Enter')
  await editor.and(nameRow.locator(':focus')).waitFor()
  await nameRow.getByRole('button', {name:t('cancel'), exact:true}).click()
  await more.and(nameRow.locator(':focus')).waitFor()
  assert.equal(await rowToggle(nameRow).getAttribute('aria-expanded'), 'false',
    'canceling an edit started from a folded row restores the folded row')
  await search.fill(displayName)
  await count('records.foundOne', 1).waitFor()
  await search.fill('Zzxqnohit90301')
  await count('records.foundMany', 0).waitFor()
  await pane.getByText(t('empty.results'), {exact:true}).waitFor()
  await toolbar.getByRole('button', {name:t('search.clear')}).click()
  await count('records.savedCount', 2).waitFor()
  const consolidation = manager.getByRole('switch', { name: t('consolidation.title') })
  assert.equal(await consolidation.isChecked(), false, 'cross-session review is opt-in')
  assert.equal(await manager.getByRole('spinbutton', { name: /整理.*预算/ }).count(), 0)
  const settingWrites = []
  const recordWrite = request => {
    const match = request.url().match(/\/api\/project-memory-ui\/(set-memory-enabled|set-consolidation)$/)
    if (match) settingWrites.push([match[1], request.postDataJSON().payload.enabled])
  }
  page.on('request', recordWrite)
  const settingRow = name => manager.locator('.dpm-setting-row').filter({ has: page.getByRole('switch', { name, exact: true }) })
  const reviewRow = settingRow(t('consolidation.title'))
  async function changeReview(activate, enabled) {
    const response = page.waitForResponse(res => res.url().endsWith('/api/project-memory-ui/set-consolidation'))
    await activate()
    assert.equal((await response).request().postDataJSON().payload.enabled, enabled)
    await manager.getByRole('switch', { name: t('consolidation.title'), checked: enabled, disabled: false }).waitFor()
  }
  // Only the switch itself can write a preference. Its caption and surrounding
  // padding remain selectable and inert even when the switch is enabled.
  for (const row of [settingRow(t('settings.enable')), reviewRow]) {
    for (const target of ['.dpm-setting-title', '.dpm-setting-desc']) {
      await row.locator(target).click()
      assert.equal(await master.isChecked(), true)
      assert.equal(await consolidation.isChecked(), false)
    }
    await row.click({ position: { x: 4, y: 8 } })
    assert.equal(await master.isChecked(), true)
    assert.equal(await consolidation.isChecked(), false)
  }
  assert.deepEqual(settingWrites, [], 'clicking copy or blank space must not issue a setting write')
  await changeReview(() => consolidation.click(), true)
  await reviewRow.locator('.dpm-setting-note').click()
  assert.ok(await consolidation.isChecked())
  await changeReview(() => consolidation.click(), false)
  await master.focus()
  await page.keyboard.press('Tab')
  assert.ok(await consolidation.evaluate(input => document.activeElement === input))
  await changeReview(() => page.keyboard.press('Space'), true)
  await settingsNav.getByRole('button', { name: /^(General|通用设置)$/ }).click()
  await memory.click()
  await manager.getByRole('switch', { name: t('consolidation.title'), checked: true, disabled: false }).waitFor()
  await count('records.savedCount', 5).waitFor()
  await screenshot(dialog, 'memory-settings-enabled')
  const reviewTrack = reviewRow.locator('.dpm-switch-track')
  const thumbPosition = track => getComputedStyle(track, '::after').insetInlineStart
  const enabledPosition = await reviewTrack.evaluate(thumbPosition)
  await master.click()
  await manager.getByRole('switch', { name: t('consolidation.title'), checked: true, disabled: true }).waitFor()
  await manager.getByRole('switch', { name: t('settings.enable'), checked: false, disabled: false }).waitFor()
  assert.equal(await reviewTrack.evaluate(thumbPosition), enabledPosition, 'pausing memory keeps the review thumb in place')
  assert.ok(await consolidation.evaluate(input => matchMedia('(forced-colors: active)').matches ||
    getComputedStyle(input).opacity === '0'), 'the disabled native checkbox must not show through the switch track')
  await screenshot(manager.locator('.dpm-settings-group[data-page=memory]'), 'memory-settings-paused')
  await settingsNav.getByRole('button', { name: /^(General|通用设置)$/ }).click()
  await manager.waitFor({ state: 'detached' })
  await memory.click()
  await manager.getByRole('switch', { name: t('consolidation.title'), checked: true, disabled: true }).waitFor()
  await reviewRow.locator('.dpm-setting-title').click({ force: true })
  await master.focus()
  await page.keyboard.press('Tab')
  assert.ok(await consolidation.evaluate(input => document.activeElement !== input))
  await master.press('Space')
  await manager.getByRole('switch', { name: t('consolidation.title'), checked: true, disabled: false }).waitFor()
  await changeReview(() => consolidation.click(), false)
  page.off('request', recordWrite)
  assert.deepEqual(settingWrites, [
    ['set-consolidation', true], ['set-consolidation', false], ['set-consolidation', true],
    ['set-memory-enabled', false], ['set-memory-enabled', true], ['set-consolidation', false],
  ], 'one request per activation and none from the disabled review setting')
  if (mode === 'web') await verifyInterruptedSwitch(page, manager)
  assert.equal(await scope.inputValue(), 'all')
  await count('records.savedCount', 5).waitFor()
  const customPicker = await scope.evaluate(select => getComputedStyle(select).appearance === 'base-select')
  if (customPicker) {
    const flatTrigger = select => [select, select.querySelector('button')].every(element => {
      const style = getComputedStyle(element)
      return style.backgroundColor === 'rgba(0, 0, 0, 0)' && style.boxShadow === 'none'
    })
    await search.click()
    await scope.hover()
    assert.ok(await scope.evaluate(flatTrigger), 'the scope trigger stays transparent on hover')
    await screenshot(toolbar, 'memory-settings-scope-hover')
    await search.hover()
    const openPicker = scope.and(pane.locator('select:open'))
    await scope.press('Space')
    await openPicker.waitFor()
    assert.ok(await openPicker.evaluate(flatTrigger), 'the open menu casts a shadow independently of the trigger')
    const group = openPicker.locator('optgroup')
    assert.equal(await group.getAttribute('label'), t('scope.project'))
    assert.equal(await group.locator('legend').innerText(), t('scope.project'))
    assert.deepEqual(await group.getByRole('option').allTextContents(), ['docs', 'repo'])
    assert.deepEqual(await openPicker.locator('hr').evaluateAll(dividers => dividers.map(divider => [
      divider.previousElementSibling?.value, divider.nextElementSibling?.value,
    ])), [['all', '']], 'the single divider separates All memories from the two scopes')
    const [globalLeft, headingLeft, projectLeft] = await openPicker.evaluate(select =>
      ['option[value=""]', 'legend', 'optgroup option'].map(selector => {
        const label = select.querySelector(selector)
        const range = document.createRange()
        range.selectNodeContents(document.createTreeWalker(label, NodeFilter.SHOW_TEXT).nextNode())
        return range.getBoundingClientRect().left
      }))
    assert.ok(Math.abs(globalLeft - headingLeft) <= 1, 'the two scope labels align')
    assert.ok(projectLeft >= headingLeft + 8, 'project names are inset beneath their heading')
    await screenshot(dialog, 'memory-settings-scopes')
    await page.keyboard.press('Escape')
    await openPicker.waitFor({ state: 'hidden' })
    assert.ok(await scope.evaluate(select => document.activeElement === select))
    assert.ok(await scope.evaluate(select => select.matches(':focus-visible') && parseFloat(getComputedStyle(select).outlineWidth) > 0),
      'keyboard focus on the trigger remains visible')
    assert.equal(await scope.inputValue(), 'all', 'Escape preserves the selected scope')
  }
  await page.keyboard.press('ControlOrMeta+k')
  assert.ok(await search.evaluate(input => document.activeElement === input))
  if (customPicker) {
    await scope.press('Space')
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Enter')
    assert.equal(await scope.inputValue(), await docsScope.getAttribute('value'),
      'keyboard navigation skips the divider and project heading')
  } else await selectScope(docsScope)
  await docsOnly.waitFor()
  await count('records.savedCount', 1).waitFor()
  await expectScope(record(docsRule), 'docs')
  await verifyProjectSource(projectRows)
  await selectScope(repoScope)
  await releaseRule.waitFor()
  if (mode === 'web') await verifyLiveLanguageSwitch(page, manager, await repoScope.getAttribute('value'))
  assert.equal(await repoScope.count(), 1, 'multiple sessions in this project share one option')
  assert.equal(await all.count(), 1)
  assert.equal(await scope.getByRole('option', { name: /notes/ }).count(), 0)
  assert.equal(await dialog.getByRole('button', { name: '切换项目' }).count(), 0)
  assert.equal(await globalRows.count(), 0)
  assert.equal(await docsOnly.count(), 0)
  const writableId = await useProjectSession(/Memory review example/)
  await count('records.savedCount', 2).waitFor()
  await expectScope(record('列出包名与版本'), 'repo')
  await selectScope(all)
  await count('records.savedCount', 5).waitFor()
  const aggregateProject = record('列出包名与版本')
  const projectId = await aggregateProject.getAttribute('data-memory-rule')
  await setRowOpen(aggregateProject)
  assert.match(await rowToggle(aggregateProject).textContent(), /release/iu)
  assert.equal(await aggregateProject.locator('.dpm-detail-fields').getByText('release', {exact:true}).count(), 0)
  await moreActions(aggregateProject).click()
  const projectMenu = aggregateProject.getByRole('menu')
  await projectMenu.waitFor()
  assert.deepEqual(await projectMenu.getByRole('menuitem').allTextContents(),
    ['edit', 'switchOnDemand', 'withdraw'].map(key => t(key)))
  await page.keyboard.press('Escape')
  await projectMenu.waitFor({ state:'hidden' })
  await selectScope(docsScope)
  await docsOnly.waitFor()
  assert.equal(await releaseRule.count(), 0)
  assert.equal(await globalRows.count(), 0)
  await selectScope(global)
  await globalRows.waitFor()
  assert.equal(await scope.inputValue(), await global.getAttribute('value'))
  settingWrites.length = 0
  page.on('request', recordWrite)
  const settingWrite = page.waitForResponse(res => res.url().endsWith('/api/project-memory-ui/set-memory-enabled'))
  await master.click()
  assert.deepEqual((await settingWrite).request().postDataJSON().payload, { enabled: false })
  await manager.getByRole('switch', { name: t('settings.enable'), checked: false }).waitFor()
  await manager.getByRole('switch', { name: t('consolidation.title'), checked: false, disabled: true }).waitFor()
  await reviewRow.locator('.dpm-setting-title').click({ force: true })
  await selectScope(repoScope)
  await releaseRule.waitFor()
  assert.equal(await master.isChecked(), false)
  await settingsNav.getByRole('button', { name: /^(General|通用设置)$/ }).click()
  await manager.waitFor({ state: 'detached' })
  await memory.click()
  await manager.getByRole('switch', { name: t('settings.enable'), checked: false }).waitFor()
  await manager.getByRole('switch', { name: t('consolidation.title'), checked: false, disabled: true }).waitFor()
  await count('records.savedCount', 5).waitFor()
  await selectScope(global)
  await globalRows.waitFor()
  assert.equal(await projectRows.count(), 0)
  assert.equal(await pane.getByText('项目会话', { exact: true }).count(), 0)
  await search.fill(displayName)
  await setRowOpen(nameRow)
  await expectRowSource(nameRow)
  await screenshot(nameRow, 'memory-settings-global-source')
  await chooseRowAction(nameRow, 'switchOnDemand')
  await dialog.getByText(t('notice.usage'), { exact: true }).waitFor()
  await nameRow.locator('.dpm-meta').filter({ hasText: t('usage.onDemand') }).waitFor()
  await setRowOpen(nameRow)
  await usage.getByText(t('signals.empty'), {exact:true}).waitFor()
  await chooseRowAction(nameRow, 'switchProactive')
  await nameRow.locator('.dpm-meta').filter({ hasText: t('usage.proactive') }).waitFor()
  await selectScope(repoScope)
  await search.fill('')
  await releaseRule.waitFor()
  assert.equal(await globalRows.count(), 0)
  const searchReply = page.waitForResponse(res => res.url().endsWith('/api/project-memory-ui/manage') &&
    res.request().postDataJSON()?.payload?.args?.query === '什么名字')
  await search.fill('什么名字')
  await searchReply
  await pane.locator('[data-memory-rule], .dpm-empty').first().waitFor()
  assert.equal(await globalRows.count(), 0)
  await search.fill('')
  await releaseRule.waitFor()
  async function useProjectSession(title) {
    const picker = pane.getByRole('combobox', { name: t('scope.session') })
    const id = await picker.getByRole('option', { name: title }).getAttribute('value')
    await picker.selectOption(id)
    return id
  }
  const readOnlyId = await useProjectSession(/Read-only memory example/)
  const projectRule = projectRows.locator('[data-memory-rule]').filter({ hasText: '列出包名与版本' })
  await pane.getByText(t('scope.readOnlyNotice'), { exact: true }).waitFor()
  await setRowOpen(projectRule)
  await projectRule.locator('[data-memory-usage]').waitFor()
  await projectRule.locator('[data-memory-usage] > summary').waitFor()
  assert.equal(await moreActions(projectRule).count(), 0)
  assert.equal(await projectRule.getByRole('button', {name:t('edit'), exact:true}).count(), 0)
  assert.ok(await master.isEnabled(), 'choosing a read-only session only affects its records')
  await setRowOpen(projectRule, false)
  await selectScope(all)
  await count('records.savedCount', 5).waitFor()
  const source = manageRequest('source', projectId)
  await setRowOpen(aggregateProject)
  const sourcePayload = (await source).postDataJSON().payload
  assert.equal(sourcePayload.sessionId, readOnlyId, 'All uses the selected read-only project session to read its source')
  assert.equal(sourcePayload.scope, 'project')
  assert.equal(sourcePayload.expectedContext.root, await repoScope.getAttribute('value'))
  await aggregateProject.locator('[data-memory-usage] > summary').waitFor()
  assert.equal(await moreActions(aggregateProject).count(), 0)
  for (const title of [docsRule, displayName]) {
    const writable = record(title)
    await setRowOpen(writable)
    await moreActions(writable).waitFor()
  }
  await selectScope(global)
  await globalRows.waitFor()
  assert.equal(await pane.getByRole('combobox', { name: t('scope.session') }).count(), 0)
  await search.fill(displayName)
  await setRowOpen(nameRow)
  await expectRowSource(nameRow)
  await chooseRowAction(nameRow, 'edit')
  const saveEdit = nameRow.getByRole('button', {name:t('saveEdit'), exact:true})
  assert.ok(await saveEdit.isDisabled(), 'unchanged content cannot be submitted')
  const revised = '称呼用户为 秋岚'
  await nameRow.getByLabel(t('content')).fill(revised)
  await saveEdit.click()
  const editToast = dialog.getByText(t('notice.revise'), { exact: true })
  await editToast.waitFor()
  if (lang === 'zh') assert.doesNotMatch(await editToast.innerText(), /[。，,.]$/u)
  await screenshot(editToast, 'memory-settings-edit-toast')
  await search.fill('秋岚')
  const renamed = dialog.locator('[data-memory-rule]').filter({ hasText: '秋岚' })
  await setRowOpen(renamed)
  assert.equal(await rowToggle(renamed).getAttribute('aria-label'), revised)
  await chooseRowAction(renamed, 'edit')
  assert.equal(await renamed.getByLabel(t('content')).inputValue(), revised)
  assert.ok(await renamed.getByRole('button', { name: t('saveEdit') }).isDisabled())
  await renamed.getByRole('button', { name: t('cancel') }).click()
  const editedSource = renamed.locator('.dpm-source')
  await editedSource.getByText(t('source.manualEdit'), { exact: false }).waitFor()
  assert.equal(await renamed.getByText(nameMessage, {exact:true}).count(), 0)
  await expectConversationLink(editedSource)
  assert.equal(await editedSource.getByText(revised, { exact: true }).count(), 0)
  const history = renamed.locator('[data-memory-usage]')
  await history.locator(':scope > summary').click()
  const firstVersion = history.locator('[data-memory-source-rev="1"]')
  const collapsedQuote = firstVersion.locator('details:not([open]) > summary')
  await firstVersion.waitFor()
  if (await collapsedQuote.count()) await collapsedQuote.click()
  const historyLink = await expectConversationLink(firstVersion)
  await screenshot(renamed, 'memory-settings-global-history')
  await historyLink.click()
  await dialog.waitFor({state:'detached'})
  await page.locator('[data-conversation-session]:visible [data-chat-turn="1"] [data-message-bubble]')
    .getByText(nameMessage, {exact:true}).waitFor()
  await openSettings(page)
  await memory.click()
  await selectScope(global)
  await search.fill('秋岚')
  await setRowOpen(renamed)
  await chooseRowAction(renamed, 'withdraw')
  await renamed.getByText(t('withdraw.global'), {exact:true}).waitFor()
  await editedSource.getByText(t('source.manualEdit'), {exact:false}).waitFor()
  await screenshot(renamed, 'memory-settings-confirm-withdraw')
  await renamed.getByRole('button', {name:t('cancel'), exact:true}).click()
  await editedSource.getByText(t('source.manualEdit'), {exact:false}).waitFor()
  await chooseRowAction(renamed, 'withdraw')
  await renamed.getByRole('button', { name: t('withdraw.confirm') }).click()
  await renamed.waitFor({ state: 'detached' })
  await dialog.getByText(t('notice.forget'), { exact: true }).waitFor()
  await search.fill('简体中文')
  const language = globalRows.locator('[data-memory-rule]').filter({ hasText: '简体中文' })
  await setRowOpen(language)
  await expectRowSource(language)
  await setRowOpen(language, false)
  const profile = join(dshHome, 'profiles', mode)
  const testStore = new MemoryStore(profile)
  try {
    const domain = 'profile:personal'
    const id = await language.getAttribute('data-memory-rule')
    const rule = testStore.read(domain, id)
    assert.equal(rule.user_quote, preferenceMessage)
    testStore.maintenance.backup(domain)
    const evidence = new DatabaseSync(join(profile, 'memory-bond/memory.sqlite'))
    try {
      evidence.prepare("UPDATE evidence SET source=json_set(source,'$.sessionId',?) WHERE domain=? AND id=? AND rev=?")
        .run('missing-ui-fixture-session', domain, id, rule.rev)
    } finally { evidence.close() }
    await setRowOpen(language)
    const excerpt = await expectRetainedExcerpt(language.locator('.dpm-source'))
    const clear = () => testStore.clearQuote(domain, id, rule.rev, 'fixture-maintenance')
    if (mode === 'web') {
      // Clear after the excerpt button is pressed, before the real host serves its recheck.
      const routePattern = '**/api/project-memory-ui/manage'
      let intercepted = false
      const clearBeforeRead = route => {
        if (!intercepted && sourceRequest(route.request(), id)) { clear(); intercepted = true }
        return route.continue()
      }
      await page.route(routePattern, clearBeforeRead)
      try {
        const reply = page.waitForResponse(response => sourceRequest(response.request(), id))
        await excerpt.click()
        const result = (await (await reply).json()).result.value.result
        assert.ok(intercepted)
        assert.equal(result.quote, '')
        assert.equal(result.source, undefined)
      } finally { await page.unroute(routePattern, clearBeforeRead) }
    } else {
      clear()
      await setRowOpen(language, false)
      await setRowOpen(language)
    }
    assert.equal(testStore.read(domain, id).action, rule.action)
  } finally { testStore.close() }
  const cleared = language.locator('.dpm-source')
  await cleared.getByText(t('source.none'), {exact:true}).waitFor()
  assert.equal(await cleared.locator('button, blockquote').count(), 0)
  assert.equal(await cleared.getByText(preferenceMessage, {exact:true}).count(), 0)
  const guidance = join(repo, 'AGENTS.md')
  await selectScope(repoScope)
  await useProjectSession(/Memory review example/)
  await setRowOpen(projectRule)
  await moreActions(projectRule).click()
  await projectRule.getByRole('menuitem', {name:t('edit'), disabled:false, exact:true}).waitFor()
  await page.keyboard.press('Escape')
  await moreActions(projectRule).and(projectRule.locator(':focus')).waitFor()
  writeFileSync(guidance, readFileSync(guidance, 'utf8') + '\n本机测试的默认格式已更新。\n')
  await search.fill(t('reason.stale_guidance'))
  const invalid = dialog.getByRole('region', { name: t('section.inactive') })
  await invalid.locator('.dpm-meta').filter({hasText:t('reason.stale_guidance')}).first().waitFor()
  assert.equal(await invalid.locator('[data-invalid-memory]').count(), 2)
  assert.ok(!(await dialog.innerText()).includes('列出包名与版本'))
  assert.ok(!(await dialog.innerText()).includes('记录所有未决问题'))
  await selectScope(all)
  await pane.locator('[data-invalid-memory]').nth(1).waitFor()
  assert.equal(await pane.locator('[data-invalid-memory]').count(), 2)
  for (const row of await pane.locator('[data-invalid-memory]').all()) await expectScope(row, 'repo')
  await selectScope(global)
  await search.fill('')
  await globalRows.waitFor()
  assert.equal(await invalid.count(), 0)
  await selectScope(all)
  const stale = invalid.locator('[data-invalid-memory]').first()
  const staleId = await stale.getAttribute('data-invalid-memory')
  await assertHeaderActions(stale)
  assert.equal(await stale.locator('blockquote:visible').count(), 0)
  const sourceRequests = []
  const watchSource = request => {
    if (!request.url().endsWith('/api/project-memory-ui/manage')) return
    const payload = request.postDataJSON()?.payload
    if (payload?.op === 'source' && payload.args?.id === staleId) sourceRequests.push(request)
  }
  page.on('request', watchSource)
  await setRowOpen(stale)
  assert.equal(await stale.getByRole('button', {name:t('edit'), exact:true}).count(), 0)
  assert.equal(await stale.locator('blockquote:visible').count(), 0, 'the invalid project row cannot reveal its original quote')
  await moreActions(stale).click()
  assert.equal(await stale.getByRole('menuitem').count(), 1)
  await stale.getByRole('menuitem', {name:t('withdraw'), exact:true}).click()
  await stale.getByRole('button', {name:t('cancel'), exact:true}).click()
  assert.equal(await rowToggle(stale).getAttribute('aria-expanded'), 'true')
  await chooseRowAction(stale, 'withdraw')
  const withdrawal = manageRequest('forget', staleId)
  await stale.getByRole('button', { name: t('withdraw.confirm') }).click()
  const payload = (await withdrawal).postDataJSON().payload
  assert.equal(payload.sessionId, writableId, 'All must edit the owning project through its selected session')
  assert.equal(payload.scope, 'project')
  assert.equal(payload.expectedContext.root, await repoScope.getAttribute('value'))
  page.off('request', watchSource)
  assert.equal(sourceRequests.length, 0, 'withheld records cannot trigger a normal source lookup')
  await dialog.locator('[data-invalid-memory="' + staleId + '"]').waitFor({ state: 'detached' })
  await master.click()
  await manager.getByRole('switch', { name: t('settings.enable'), checked: true }).waitFor()
  await manager.getByRole('switch', { name: t('consolidation.title'), checked: false, disabled: false }).waitFor()
  page.off('request', recordWrite)
  assert.deepEqual(settingWrites, [['set-memory-enabled', false], ['set-memory-enabled', true]],
    'changing memory and clicking its disabled child leaves the off review preference untouched')
  await scope.focus()
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'detached' })
}

// Fork one memory in two profiles so choosing an incoming version changes a real record.
async function backupConflictFixture(profile, password) {
  const local = new MemoryStore(profile)
  const remote = new MemoryStore(join(temp, 'other-computer'))
  const domain = resolveDomain(profile, repo).id
  const source = {storeId:'ui-backup', sessionId:'ui-backup', origin:'manual'}
  let sequence = 0
  function write(db, key, action, ref) {
    const seq = ++sequence
    const item = {action, when:'', exceptions:'', user_quote:'', paths:[], conflicts_with_repo_guidance:false}
    return db.commitManual(key, source.sessionId, {...source, seq, turnId:String(seq)}, item, ref).entries[0]
  }
  try {
    const rule = write(local, domain, '发布前运行项目测试')
    write(local, domain, '更新桌面版时同步更新发布记录')
    write(local, 'profile:personal', '优先使用简体中文')
    remote.portable.apply('remote-project', local.portable.exportProject(domain, false, repo), 'setup')
    write(local, domain, '发布前运行桌面端测试', rule)
    const incoming = '发布前运行桌面端和移动端测试'
    write(remote, 'remote-project', incoming, rule)
    write(remote, 'remote-project', '用 pnpm 安装依赖')
    const data = remote.portable.exportProject('remote-project')
    const projects = [{projectId:data.projectId, name:basename(repo), data}]
    const bytes = await encryptPortablePackage({version:1, createdAt:Date.now(), projects}, password)
    return {bytes, id:rule.id, domain, incoming}
  } finally {
    local.close()
    remote.close()
  }
}

// Exercise the same file download, password check and two-phase import a user sees.
async function verifyBackupSettings(page) {
  const password = 'round-trip-UI'
  const profile = join(dshHome, 'profiles', mode)
  const conflict = backupOnly && await backupConflictFixture(profile, password)
  if (backupOnly) {
    await promptInNewSession(page, 'Open the archive checkout.', 'UI fixture completed.', 'Non-Git notes')
    await promptInNewSession(page, docsRule, 'UI fixture completed.', 'Docs project')
  }
  const dialog = await openMemorySettings(page)
  const launch = dialog.getByRole('button', {name:t('backup.title'), exact:true})
  await launch.waitFor()
  if (backupOnly) {
    const rows = dialog.locator('.dpm-settings-group[data-page=memory] .dpm-setting-row')
    await rows.nth(3).waitFor()
    assert.deepEqual(await rows.locator('.dpm-setting-title').allInnerTexts(),
      [t('settings.enable'), t('consolidation.title'), t('semantic.title'), t('backup.title')])
    const semanticRow = rows.nth(2)
    assert.ok(['off', 'indexing', 'ready'].includes(
      await semanticRow.locator('.dpm-setting-value').getAttribute('data-semantic-state')),
      'the semantic row reports one of its known states')
    const [first, second, third, fourth] = await rows.evaluateAll(nodes => nodes.map(node => {
      const bounds = node.getBoundingClientRect()
      return {left:bounds.left, right:bounds.right, top:bounds.top, bottom:bounds.bottom,
        textLeft:node.querySelector('.dpm-setting-title').getBoundingClientRect().left,
        padding:getComputedStyle(node).padding}
    }))
    for (const row of [second, third, fourth]) {
      assert.equal(row.left, first.left)
      assert.equal(row.right, first.right)
      assert.equal(row.textLeft, first.textLeft)
      assert.equal(row.padding, first.padding)
    }
    assert.ok(first.bottom <= second.top + 1 && second.bottom <= third.top + 1 && third.bottom <= fourth.top + 1)
    const review = dialog.locator('[data-memory-card]').filter({hasText:t('scope.rowProject', {name:'work/atlas-desktop'})}).first()
    await review.waitFor()
    assert.ok(await review.evaluate(card => card.scrollWidth <= card.clientWidth + 1 &&
      card.getBoundingClientRect().right <= card.closest('.dpm-records-card').getBoundingClientRect().right),
      'The shortened project label and review must fit inside the records frame')
    await assertMonochrome(launch)
    await screenshot(dialog, 'memory-overview')
    if (mode === 'web') {
      try {
        await page.emulateMedia({colorScheme:'dark'})
        await assertMonochrome(launch)
        await screenshot(dialog, 'memory-overview-dark')
      } finally {
        await page.emulateMedia({colorScheme:null})
      }
    }
    const box = await launch.boundingBox()
    await launch.click({position:{x:box.width - 8, y:box.height / 2}})
    await dialog.getByRole('button', {name:t('backup.shell.back'), exact:true}).press('Enter')
    assert.ok(await launch.evaluate(node => node === document.activeElement))
  }
  await launch.press('Enter')
  await dialog.getByRole('heading', {name:t('backup.title'), exact:true}).waitFor()
  const workspace = dialog.locator('.dpm-backup')
  const panel = workspace.getByRole('tabpanel')
  const tab = mode => workspace.getByRole('tab', {name:t('backup.mode.' + mode), exact:true})
  const action = key => panel.getByRole('button', { name: t('backup.' + key), exact: true })
  const project = resolveDomain(profile, repo)
  const root = project.root
  await verifySnapshotHistory(page, dialog, workspace, project, profile)
  if (backupOnly && mode === 'web') await verifySnapshotHistoryEdges(page, workspace, project, profile, t)
  if (backupOnly) await verifySnapshotSchedule(page, dialog, workspace, project, profile)

  await tab('local').press('ArrowRight')
  await workspace.getByRole('tab', {name:t('backup.mode.export'), selected:true}).waitFor()
  if (backupOnly) {
    const scopeList = panel.getByRole('region', {name:t('backup.exportScopes')})
    const choices = scopeList.getByRole('checkbox')
    assert.equal(await choices.count(), await panel.getByRole('checkbox').count(), 'Every export checkbox selects a memory scope')
    assert.equal(await choices.first().getAttribute('aria-label'), t('scope.global'))
    assert.ok(await choices.first().evaluate(node => node.closest('.mb-project-list')?.contains(node)))
    await scopeList.getByRole('button', {name:t('backup.export.allScopes')}).click()
    assert.equal(await choices.and(page.locator(':enabled:not(:checked)')).count(), 0)
    await scopeList.getByRole('button', {name:t('backup.export.clearScopes')}).click()
    assert.equal(await choices.and(page.locator(':checked')).count(), 0)
  }
  await panel.getByRole('checkbox', { name:root, exact:true }).check()
  if (backupOnly) await panel.getByRole('checkbox', {name:new RegExp(basename(secondRepo) + '$')}).check()
  await panel.getByRole('checkbox', { name:t('scope.global'), exact:true }).check()
  await panel.getByLabel(t('backup.newPassword')).fill(password)
  const repeat = panel.getByLabel(t('backup.repeatPassword'))
  const mismatch = panel.getByRole('alert').filter({hasText:t('backup.passwordMismatch')})
  if (backupOnly) {
    await repeat.fill(password + '-typo')
    await repeat.press('Tab')
    await mismatch.waitFor()
    assert.equal(await repeat.getAttribute('aria-invalid'), 'true')
    assert.ok(await action('download').isDisabled())
  }
  await repeat.fill(password)
  if (backupOnly) {
    await mismatch.waitFor({state:'hidden'})
    assert.ok(await action('download').isEnabled())
    await action('export.show').click()
    assert.equal(await panel.getByLabel(t('backup.newPassword')).getAttribute('type'), 'text')
    await action('export.hide').click()
  }
  await tab('import').click()
  await tab('export').click()
  assert.equal(await panel.getByLabel(t('backup.newPassword'), {exact:true}).inputValue(), password)
  assert.ok(await panel.getByRole('checkbox', {name:root, exact:true}).isChecked())
  await screenshot(workspace, 'backup-export')
  await verifyNarrowBackup(dialog, workspace)
  const downloading = page.waitForEvent('download')
  await action('download').click()
  const download = await downloading
  assert.match(download.suggestedFilename(), /\.bondbackup$/u)
  const archive = join(temp, 'round-trip.bondbackup')
  await download.saveAs(archive)
  assert.ok(readFileSync(archive).length > 0, 'the exported backup contains encrypted bytes')
  await tab('import').click()
  await panel.getByLabel(t('backup.file')).setInputFiles(archive)
  await panel.getByLabel(t('backup.password'), {exact:true}).fill('incorrect-password')
  await action('open').click()
  await panel.getByRole('alert').waitFor()
  if (backupOnly) await assertMonochrome(panel.getByRole('alert'))
  await panel.getByLabel(t('backup.password'), {exact:true}).fill(password)
  await action('open').click()
  await panel.getByRole('heading', { name:t('backup.chooseDestinations') }).waitFor()
  if (backupOnly) {
    const selector = panel.getByRole('combobox', {name:t('backup.destination', {name:basename(repo)})})
    assert.equal(await selector.locator('option:checked').textContent(), 'work/atlas-desktop')
    assert.equal(await selector.getAttribute('title'), root)
  }
  await screenshot(workspace, 'backup-project-matching')
  await screenshot(dialog, 'backup-settings')
  await verifyNarrowBackup(dialog, workspace, 'backup-narrow', workspace.locator('.mb-match-list:visible'))
  if (backupOnly && mode === 'web') await verifyBackupThemes(page, dialog, workspace)
  const selects = panel.getByRole('combobox')
  const count = backupOnly ? 3 : 2
  assert.equal(await selects.count(), count)
  const matches = await selects.evaluateAll(elements => elements.map(e => e.value))
  assert.equal(new Set(matches).size, count)
  assert.ok(matches.every(Boolean))
  await selects.first().selectOption('')
  await tab('local').click()
  await tab('import').click()
  assert.equal(await selects.first().inputValue(), '')
  await selects.first().selectOption(matches[0])
  await action('preview').click()
  await panel.getByRole('heading', { name:t('backup.changes') }).waitFor()
  await screenshot(workspace, 'backup-import-preview')
  assert.equal(await panel.locator('.dpm-backup-list > li').count(), count)
  await action('apply').click()
  await panel.getByRole('heading', {name:t('backup.result')}).waitFor()
  assert.equal(await panel.getByRole('alert').count(), 0)
  if (conflict) {
    await action('another').click()
    await panel.locator('.mb-drop').evaluate((drop, bytes) => {
      const dataTransfer = new DataTransfer()
      dataTransfer.items.add(new File([new Uint8Array(bytes)], 'atlas-team.bondbackup'))
      drop.dispatchEvent(new DragEvent('drop', {bubbles:true, cancelable:true, dataTransfer}))
    }, [...conflict.bytes])
    await panel.getByLabel(t('backup.password'), {exact:true}).fill(password)
    await action('open').click()
    await action('preview').click()
    await panel.getByRole('radio', {name:t('backup.useIncoming')}).check()
    await panel.getByText(t('backup.count.updated', {count:1}), {exact:true}).waitFor()
    await screenshot(workspace, 'backup-conflict')
    await action('apply').click()
    await panel.getByRole('heading', {name:t('backup.result')}).waitFor()
    const store = new MemoryStore(profile)
    try { assert.equal(store.read(conflict.domain, conflict.id).action, conflict.incoming) }
    finally { store.close() }
  }
  await dialog.getByRole('button', {name:t('backup.shell.back'), exact:true}).press('Enter')
  assert.ok(await launch.evaluate(node=>node===document.activeElement))
  await closeSettings(dialog)
}

async function verifyConsolidation(page) {
  for (const fact of duplicateFacts) {
    await promptInNewSession(page, fact.quote, 'UI fixture completed.', 'Docs project')
    await openSavedEntry(page, fact.topic)
  }
  const requests = () => existsSync(consolidationTrace)
    ? readFileSync(consolidationTrace, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []
  assert.equal(requests().length, 0)
  const dialog = await openSettings(page)
  await dialog.getByRole('navigation').getByRole('button', { name: /^(记忆|Memory)$/ }).click()
  const toggle = dialog.getByRole('switch', {name: t('consolidation.title')})
  assert.equal(await toggle.isChecked(), false)
  await toggle.click()
  const picker = dialog.getByRole('combobox', {name: t('scope')})
  assert.equal(await picker.inputValue(), 'all')
  const suggestions = dialog.getByRole('region', {name: t('section.duplicates'), exact: true})
  const suggestionScope = suggestions.locator('[data-memory-scope="project"]')
  await suggestionScope.waitFor({ timeout: 35_000 })
  assert.equal(await suggestionScope.innerText(), t('scope.rowProject', { name: 'docs' }))
  await picker.selectOption(await picker.getByRole('option', {name: /docs$/}).getAttribute('value'))
  const keep = suggestions.getByRole('radio', {name: /图稿计量标准/})
  await keep.check({timeout: 35_000})
  const keptId = await keep.inputValue()
  const withdrawnId = await suggestions.getByRole('radio', {name: /标注长度规范/}).inputValue()
  assert.equal(await suggestionScope.innerText(), t('scope.rowProject', { name: 'docs' }))
  assert.equal(requests().length, 1)
  assert.deepEqual(Object.values(requests()[0]).map(record => record.topic).sort(), duplicateFacts.map(f => f.topic).sort())
  assert.doesNotMatch(JSON.stringify(requests()[0]), /样张一号|样张二号|user_quote|sessionId|storeId/)
  await dialog.getByText(lang === 'en' ? /Last model review.*Possible duplicate/ : /上次模型整理.*发现疑似重复记忆/).waitFor()
  assert.equal(await dialog.getByText(/今日模型用量/).count(), 0)
  await suggestions.getByRole('button', {name: t('consolidation.keepOne')}).click()
  await suggestions.getByRole('radio').first().waitFor({state:'detached'})
  const fact = dialog.locator('[data-memory-rule="' + keptId + '"]')
  await fact.waitFor()
  assert.ok(!(await rowToggle(fact).innerText()).includes(t('usage.onDemand')))
  await setRowOpen(fact)
  await expectRowSource(fact)
  await assertHeaderActions(fact)
  await moreActions(fact).click()
  const actions = fact.getByRole('menu')
  await actions.getByRole('menuitem', {name:t('withdraw'), exact:true}).waitFor()
  assert.deepEqual(await actions.getByRole('menuitem').allTextContents(), [t('edit'), t('withdraw')])
  const separator = actions.getByRole('separator')
  assert.equal(await separator.count(), 1)
  assert.equal(await separator.evaluate(node => node.nextElementSibling?.textContent), t('withdraw'),
    'withdrawal is separated from editing')
  if (process.env.DSH_MEMORY_UI_SCREENSHOTS) await dialog.locator('.dpm-toast').waitFor({state:'hidden'})
  await screenshot(dialog, 'memory-settings-fact-actions')
  await dialog.locator('.dpm-records-toolbar').getByRole('searchbox').click()
  await actions.waitFor({state:'hidden'})
  assert.equal(await dialog.locator('[data-memory-rule="' + withdrawnId + '"]').count(), 0)
  await toggle.click()
  await dialog.getByRole('button', {name: /^(Close|关闭)$/}).click()
}

try {
  mkdirSync(dshHome, { recursive: true })
  mkdirSync(area); mkdirSync(otherWorkspace, {recursive:true})
  mkdirSync(repo, {recursive:true}); mkdirSync(secondRepo)
  execFileSync('git', ['init', '-q', '-b', 'main', repo])
  execFileSync('git', ['init', '-q', '-b', 'main', secondRepo])
  if (process.env.DSH_MEMORY_VERIFY_HANDOFF === '1')
    execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Fixture', '--allow-empty'])
  if (backupOnly) execFileSync('git', ['init', '-q', '-b', 'main', otherWorkspace])
  if (!settingsDemo) writeFileSync(join(repo, 'AGENTS.md'), [
    'code review 默认填写评审表，允许本机等效替代。',
    'release 默认填写发布表，允许本机等效替代。',
    'design review 默认填写设计表，允许本机等效替代。',
  ].join('\n'))
  const fixture = join(temp, 'fixture.cjs')
  copyFileSync(join(root, 'scripts/ui-verification/fixture.cjs'), fixture)
  copyFileSync(join(root, 'test/scripted-memory-review.cjs'),join(temp,'scripted-memory-review.cjs'))
  writeFileSync(spec, JSON.stringify({ repo, secondRepo, otherWorkspace, runtime: join(resources, 'app.asar/dsh'), sideTrace:join(temp,'side-model.jsonl'), items, marker, guidanceEvidence, release, docsRule, projectCode, reviseCode, reviseDocs, nameMessage, displayName, recallMessage, preferenceMessage, birthday, onceOnly, duplicateFacts, consolidationTrace,
    importPrompt, receiptSeed, receiptHint, receiptRun, receiptCommand, handoffRequest,
    birthdayDocument, birthdayQuestion, birthdaySourceQuestion, birthdayHistoryQuestion, birthdayOmittedQuestion, birthdayLinkText, copiedTargetQuestion,
    settingsDemo, handoffHold:join(temp, 'hold-handoff'),
    heldItem: { user_quote:'以后在这个仓库里，design review 后请记录未决问题', when:'design review', action:'记录未决问题',
      exceptions:'', paths:[], conflicts_with_repo_guidance:false } }))
  const overlay = [
    { id: 'agent-default-model', config: { provider: 'ui-offline', model: 'fixture' } },
    { id: 'session-persistence-jsonl', config: { root: join(temp, 'sessions'), compression: 'none' } },
    { id: 'session-log-deepseek', config: { enabled: false } },
    { id: 'llm-deepseek', disabled: true },
    { insert: [{ id: 'memory-ui-example', name: fixture, config: { spec } }] },
  ]
  const env = { HOME: home, DSH_HOME: dshHome, DSH_AGENTS_HOME: join(temp, 'agents'),
    SHELL: '/bin/sh', PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8', TMPDIR: temp,
    GIT_CONFIG_NOSYSTEM: '1', XDG_DATA_HOME: join(home, 'xdg'),
    DSH_TELEMETRY_DISABLED: '1', DSH_TELEMETRY_MODE: 'DISABLED',
    ...(backupOnly && mode === 'web' ? {TZ:'Asia/Shanghai'} : {}) }
  const hostVersion = execFileSync(cli, ['--version'], { cwd: repo, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const profile = join(dshHome, 'profiles', mode)
  if (mode === 'desktop') {
    // The bundled installer only accepts Desktop profiles initialized by the native shell.
    host = spawn(join(app, 'Contents/MacOS/DeepSeek Harness'), ['--user-data-dir=' + area], {
      cwd: repo, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    })
    host.stdout.on('data', b => { output += b })
    host.stderr.on('data', b => { output += b })
    await until(() => existsSync(join(profile, 'package.json')) && output.includes('dsh web:'),
      'the native desktop profile to initialize')
    await stopHost()
    output = ''
  }
  const tarball = process.argv[3] ? resolve(process.argv[3]) : join(temp, JSON.parse(execFileSync('npm',
    ['pack', '--json', '--silent', '--pack-destination', temp], { cwd: root, encoding: 'utf8' }))[0].filename)
  execFileSync(cli, ['plugin', '--profile', mode, 'add', '--offline', tarball], {
    cwd: repo, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 90_000,
  })
  const manifest = JSON.parse(readFileSync(join(profile, 'package.json'), 'utf8'))
  assert.ok(manifest.dependencies['dsh-memory-bond'])
  assert.ok(manifest.dsh.profile.bundles.includes('dsh-memory-bond'))
  const installed = createRequire(join(profile, 'package.json'))
  const moduleRoot = dirname(installed.resolve('dsh-memory-bond/package.json'))
  const packed = installed('dsh-memory-bond/package.json')
  for (const path of ['dist/client.js', 'client/memory-icon.svg', 'locale/zh.json', 'locale/en.json', 'locale/detail.zh.md', 'locale/detail.en.md',
    'native/embeddings/NOTICE.md']) assert.ok(existsSync(join(moduleRoot, path)), 'missing installed file ' + path)
  for (const entry of ['client', 'icon', 'locale/en.json', 'locale/zh.json']) {
    assert.ok(existsSync(installed.resolve('dsh-memory-bond/' + entry)), 'unresolved installed UI export ' + entry)
  }
  writeFileSync(join(dshHome, 'cordis.patch.yml'), JSON.stringify(overlay))
  const endpointPort = await port()
  host = mode === 'web'
    ? spawn(cli, ['--profile', 'web', '--no-open', '--port', String(endpointPort)], { cwd: repo, env, detached: true })
    : spawn(join(app, 'Contents/MacOS/DeepSeek Harness'),
      ['--user-data-dir=' + area, '--remote-debugging-port=' + endpointPort], { cwd: repo, env, detached: true })
  host.stdout.on('data', b => { output += b })
  host.stderr.on('data', b => { output += b })
  await until(() => existsSync(marker), 'the isolated example session')
  const seed = JSON.parse(readFileSync(marker, 'utf8'))
  assert.ok(!seed.error, seed.error)
  let page
  if (mode === 'web') {
    const url = await until(() => output.match(/https?:\/\/[^\s<>]+\?token=[^\s<>]+/)?.[0], 'the browser launch URL')
    browser = await chromium.launch({ executablePath: chrome, headless: true })
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 },
      locale: demoLanguage === 'en' ? 'en-US' : 'zh-CN', deviceScaleFactor: demoLanguage ? 2 : 1,
      ...(backupOnly ? {timezoneId:'America/Los_Angeles'} : {}) })
    page = await context.newPage()
    await page.goto(url, { waitUntil: 'domcontentloaded' })
  } else {
    browser = await chromium.connectOverCDP('http://127.0.0.1:' + endpointPort)
    const context = browser.contexts()[0]
    page = await until(() => context.pages().find(p => !p.url().startsWith('devtools:')), 'the desktop renderer')
    if (await page.locator('#api-key').isVisible().catch(() => false)) {
      await page.locator('#api-key').click()
      await page.locator('#skip-key').click()
      page = await until(() => context.pages().find(p => !p.isClosed() && !p.url().includes('welcome') &&
        p.url() !== 'about:blank' && !p.url().startsWith('devtools:')), 'the desktop workspace window')
    }
  }
  page.on('console', msg => { if (msg.type() === 'error' || msg.type() === 'warning') output += msg.text() + '\n' })
  page.on('pageerror', e => { output += e.message + '\n' })
  page.setDefaultTimeout(15_000)
  try {
    await openExample(page)
    await setHostLanguage(page)
    if (process.env.DSH_MEMORY_VERIFY_CHAT_SOURCE === '1') {
      await verifyChatSource(page)
      console.log(JSON.stringify({profile:mode, host:hostVersion, plugin:packed.version, ordinaryAnswerNoLink:true,
        modelWordingInAnswer:true, noDuplicateFooter:true, historicalQuoteAfterReload:true, copiedTargetInert:true, omittedCitationFallback:true, verifiedSourceTime:true,
        crossProjectGlobalSource:true, originalMessageInViewport:true, originalMessageHighlighted:true}))
    } else if (process.env.DSH_MEMORY_VERIFY_HANDOFF === '1') {
      await verifyHandoff({page, mode, repo, t, screenshot, command:receiptCommand,
        beginTask:() => submitPrompt(page, handoffRequest, 'The comparison is still pending.'),
        holdSummary:hold => hold ? writeFileSync(join(temp, 'hold-handoff'), hold === 'fail' ? 'fail' : '') : rmSync(join(temp, 'hold-handoff'), {force:true}),
        async seed() {
        await promptInNewSession(page, receiptSeed, 'UI fixture completed.')
        const entry = await openSavedEntry(page, 'receiptprobe')
        const ref = (await entry.getAttribute('data-memory-saved-entry')) + '@1'
        await promptInNewSession(page, receiptHint, 'Checked the index.')
        await submitPrompt(page, receiptRun, 'Verified ' + ref)
      }})
      console.log('Verified handoff generation, animated logo, empty progress, retry, copy, continuation, drift, receipt and permanent deletion in ' + mode)
    } else if (backupOnly) {
      await verifyBackupSettings(page)
      console.log('Verified snapshot history, modal actions, schedules, encrypted export and multi-project import in ' + mode)
    } else if (settingsDemo) {
      const project = settingsDemo.find(entry => entry.scope === 'project')
      await promptInNewSession(page, project.quote, project.savedReply)
      const saved = await openSavedEntry(page, project.topic)
      await saved.locator('.dpm-saved-content').filter({ hasText: project.action }).waitFor()
      const ref = (await saved.getAttribute('data-memory-saved-entry')) + '@1'
      await screenshotDemoTurn(page, 'memory-turn-saved')
      await promptInNewSession(page, project.recallPrompt, project.recallReply)
      const receipt = page.locator('[data-memory-turn-receipts]')
      await receipt.locator(':scope > summary').click()
      const revision = receipt.locator('details[data-memory-ref="' + ref + '"]')
      await revision.locator(':scope > summary').click()
      const delivered = revision.locator('[data-memory-request="1-0"] [data-memory-signal="body"]')
      await delivered.waitFor()
      assert.equal(await delivered.innerText(), t('turnReceipts.body'))
      await screenshotDemoTurn(page, 'memory-turn-recalled')
      for (const { quote } of settingsDemo.filter(entry => entry.scope === 'global'))
        await promptInNewSession(page, quote, 'UI fixture completed.')
      const dialog = await openSettings(page)
      await dialog.getByRole('navigation').getByRole('button', { name: /^(Memory|记忆)$/ }).click()
      const manager = dialog.locator('.dpm-settings')
      await manager.getByRole('switch', { name: t('settings.enable'), checked: true }).waitFor()
      await manager.getByRole('switch', { name: t('consolidation.title'), checked: false }).waitFor()
      for (const { action, scope } of settingsDemo) {
        const row = manager.locator('[data-memory-rule]').filter({ has: page.locator('.dpm-row-toggle .dpm-text').filter({ hasText: action }) })
        await row.locator('[data-memory-scope="' + (scope === 'global' ? 'profile' : 'project') + '"]').waitFor()
      }
      const row = manager.locator('[data-memory-rule]').filter({ has: page.locator('.dpm-row-toggle .dpm-text').filter({ hasText: project.action }) })
      await setRowOpen(row)
      await expectRowSource(row)
      await page.mouse.move(0, 0)
      await screenshot(manager, 'memory-settings')
    } else {
      await verifyProfile()
    }
  } catch (e) {
    console.error((await page.locator('body').innerText().catch(() => '')).slice(0, 2500))
    console.error(await page.locator('button[aria-label]').evaluateAll(nodes => nodes.map(n => n.getAttribute('aria-label')).slice(0, 60)).catch(() => []))
    throw e
  }
  async function verifyProfile() {
    // This first reply was generated before any project or profile memory was confirmed.
    const emptyReceipts = page.locator('[data-memory-turn-receipts]').first()
    await emptyReceipts.locator(':scope > summary').click()
    await emptyReceipts.getByText(t('turnReceipts.empty'), { exact: true }).waitFor()
    await emptyReceipts.locator(':scope > summary').click()
    const savedReads = []
    const trackSavedRead = request => {
      if (request.url().endsWith('/api/project-memory-ui/manage') && request.postDataJSON()?.payload?.op === 'read')
        savedReads.push(request.postDataJSON().payload.args)
    }
    page.on('request', trackSavedRead)
    await promptInNewSession(page, nameMessage, '很高兴认识你。')
    const nameSession = await page.locator('[data-conversation-session]:visible').getAttribute('data-conversation-session')
    assert.ok(existsSync(guidanceEvidence), 'the model must receive the propose tool on the enabled name-saving turn')
    assert.deepEqual(JSON.parse(readFileSync(guidanceEvidence, 'utf8')), {
      quietReadsAndWrites: true, askAboutUnknownIdentity: true, answerDirectly: true, perItemSaveStatus: true,
    }, 'the host must send the quiet-memory instructions to the model')
    await assertQuiet(page)
    // The same lightweight disclosure is the only visible entry point on a saved turn.
    const disclosure = page.locator('[data-memory-turn-receipts]').first()
    const summary = disclosure.locator(':scope > summary')
    const saved = disclosure.locator('[data-memory-saved-entry]')
    const nameSaved = saved.getByText(t('saved.remembered', { topic: '称呼' }), { exact: true })
    await nameSaved.waitFor({ state: 'attached' })
    const undo = disclosure.getByRole('button', { name: t('saved.undo', { action: t('withdraw'), topic: '称呼' }) })
    assert.equal(await disclosure.getAttribute('open'), null)
    await summary.getByText(t('turnReceipts.added', { count: 1 }), { exact: true }).waitFor()
    assert.ok((await summary.innerText()).includes(t('turnReceipts.title')))
    assert.equal(await nameSaved.isVisible(), false)
    assert.equal(await undo.count(), 0)
    assert.equal(savedReads.length, 0, 'rendering a collapsed receipt must not fetch saved contents')
    const compact = await disclosure.evaluate(details => {
      const style = getComputedStyle(details)
      const summary = details.querySelector('summary')
      const title = document.createRange()
      title.selectNodeContents(summary)
      return {
        plain: style.backgroundColor === 'rgba(0, 0, 0, 0)' && ['Top', 'Right', 'Bottom', 'Left'].every(side =>
          style['border' + side + 'Width'] === '0px' || style['border' + side + 'Color'] === 'rgba(0, 0, 0, 0)'),
        buttonWidth: summary.getBoundingClientRect().width, contentWidth: title.getBoundingClientRect().width,
      }
    })
    assert.ok(compact.plain, 'a collapsed receipt must blend into the chat canvas')
    assert.ok(compact.buttonWidth <= compact.contentWidth + 45, 'the chevron must sit next to the label')
    await assertNarrowPanelFits(disclosure)
    await screenshot(disclosure, 'memory-turn-collapsed')
    await summary.press('Enter')
    await nameSaved.waitFor()
    await saved.getByText(nameStatement, { exact: true }).waitFor()
    assert.ok(savedReads.length > 0, 'expanding the receipt fetches the saved conclusion')
    page.off('request', trackSavedRead)
    assert.ok(await undo.isEnabled())
    assert.equal(await saved.locator('[data-memory-undo]').count(), 1)
    await disclosure.getByText(t('turnReceipts.savedHeading'), { exact: true }).waitFor()
    await disclosure.getByText(t('turnReceipts.description'), { exact: true }).waitFor()
    const attempts = disclosure.locator('[data-memory-write-attempts="1"]')
    await attempts.getByText(t('turnReceipts.comparisons', { count:1, interpretation:1, guidance:0 })).waitFor()
    await disclosure.locator('[data-memory-ref]').first().waitFor()
    assert.ok(await disclosure.evaluate(panel => {
      const saved = panel.querySelector('[data-memory-saved]')
      return [...panel.querySelectorAll('[data-memory-ref]')].every(memory =>
        Boolean(memory.compareDocumentPosition(saved) & Node.DOCUMENT_POSITION_FOLLOWING))
    }), 'the expanded receipt lists delivered memories before the saved entries')
    await summary.press('Space')
    await nameSaved.waitFor({ state: 'hidden' })
    await saved.getByText(nameStatement, { exact: true }).waitFor({ state: 'detached' })
    assert.ok(await summary.evaluate(node => document.activeElement === node))
    await summary.click()
    await saved.getByText(nameStatement, { exact: true }).waitFor()
    await disclosure.locator('[data-memory-ref]').first().waitFor()
    await screenshot(disclosure, 'memory-turn-saved')
    await summary.click()
    await submitPrompt(page, preferenceMessage, '我会使用简体中文。')
    await assertQuiet(page)
    await openSavedEntry(page, t('saved.remembered', { topic: '书写语言' }))
    assert.equal(await page.locator('[data-memory-undo]').count(), 2)
    await openExample(page)
    const allSettings = await openMemorySettings(page)
    const allPending = allSettings.getByRole('region', { name: t('section.pending'), exact: true })
    for (const action of ['列出包名', '记录未决问题'])
      await allPending.locator('[data-memory-card]').filter({ hasText: action }).waitFor()
    assert.equal(await allPending.locator('[data-memory-card]').count(), 2, 'All lists both sessions’ pending decisions once')
    await closeSettings(allSettings)
    const firstReview = await openSuggestion(page, '列出包名')
    const proposalId = await firstReview.card.getAttribute('data-memory-card')
    await firstReview.card.and(page.locator(':focus-within')).waitFor()
    assert.equal(await firstReview.card.locator('[name="0-action"]').isVisible(), false)
    await screenshot(firstReview.dialog, 'memory-settings-pending')
    await page.reload({ waitUntil: 'domcontentloaded' })
    await openExample(page)
    const { card, dialog } = await openSuggestion(page, '列出包名')
    assert.equal(await card.getAttribute('data-memory-card'), proposalId)
    await card.getByRole('button', { name: t('edit'), exact: true }).click()
    assert.equal(await card.getByRole('option', { name: new RegExp(displayName) }).count(), 0)
    assert.equal(await card.getByRole('option', { name: /简体中文/ }).count(), 0)
    await card.locator('[name="0-when"]').fill('release')
    await card.locator('[name="0-action"]').fill('列出包名与版本')
    await card.getByLabel(t('review.guidanceReviewed')).check()
    await card.locator('[data-file-exception] > summary').click()
    await card.locator('[name="0-environment"]').fill('本机')
    await card.locator('[name="0-scope"]').fill('仅本机发布')
    const submission = page.waitForRequest(req => req.url().endsWith('/api/project-memory-ui/review'))
    await card.getByRole('button', { name: t('review.confirm') }).click()
    const request = await submission
    await card.waitFor({ state: 'detached' })
    await dialog.locator('[data-memory-rule]').filter({ hasText: '列出包名与版本' }).waitFor()
    await closeSettings(dialog)
    await page.locator('[data-memory-inbox]').waitFor({ state: 'detached' })
    // A browser retry of the same decision recovers its receipt. An old card carrying
    // another decision cannot undo it, even though its project, Session and token match.
    const replay = await page.evaluate(async ({ url, envelope }) => {
      async function send(selections) {
        const rpcId = crypto.randomUUID()
        const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...envelope, rpcId, payload: { ...envelope.payload, selections } }) })
        return (await response.json()).result
      }
      return [await send(envelope.payload.selections), await send([])]
    }, { url: request.url(), envelope: request.postDataJSON() })
    assert.equal(replay[0].ok, true)
    assert.equal(replay[1].error?.code, 'conflict')
    await page.reload({ waitUntil: 'domcontentloaded' })
    await openExample(page)
    await page.locator('[data-memory-turn-receipts] > summary').getByText(t('turnReceipts.added', { count: 1 }), { exact: true }).waitFor()
    assert.equal(await page.locator('[data-memory-card], [data-memory-receipt], [data-memory-inbox]').count(), 0)
    const heldSession = page.getByText('In-flight memory review', { exact: true }).first()
    await heldSession.click()
    const { dialog: heldDialog, card: heldCard } = await openSuggestion(page, '记录未决问题')
    assert.equal(await page.locator('[data-turn-tail]').count(), 0)
    await heldCard.getByRole('button', { name: t('edit'), exact: true }).click()
    await heldCard.locator('[name="0-when"]').fill('design review')
    await heldCard.locator('[name="0-action"]').fill('记录所有未决问题')
    await heldCard.getByLabel(t('review.guidanceReviewed')).check()
    await heldCard.locator('[data-file-exception] > summary').click()
    await heldCard.locator('[name="0-environment"]').fill('本机')
    await heldCard.locator('[name="0-scope"]').fill('本机设计走查')
    const relationship = heldCard.locator('[name="0-relationship"]')
    const relationshipDetails = heldCard.locator('[data-review-relationship]:not([open]) > summary')
    if (await relationshipDetails.count()) await relationshipDetails.click()
    if (await relationship.count()) await relationship.selectOption('coexist')
    await heldCard.getByRole('button', { name: t('review.confirm') }).click()
    await heldCard.waitFor({ state: 'detached' })
    await closeSettings(heldDialog)
    assert.equal(await page.locator('[data-turn-tail]').count(), 0)
    writeFileSync(release, '')
    await page.locator('[data-chat-turn]').getByText('UI fixture completed.', { exact: true }).first().waitFor()
    await page.locator('[data-memory-turn-receipts] > summary').getByText(t('turnReceipts.added', { count: 1 }), { exact: true }).waitFor()
    assert.equal(await page.locator('[data-memory-card], [data-memory-receipt], [data-memory-inbox]').count(), 0)
    await promptInNewSession(page, recallMessage, '你叫' + displayName + '。', 'Non-Git notes')
    await assertQuiet(page)
    const { DatabaseSync } = require('node:sqlite')
    const db = new DatabaseSync(join(dshHome, 'profiles', mode, 'memory-bond/memory.sqlite'), { readOnly: true })
    try {
      const committed = db.prepare('SELECT domain,action FROM revisions JOIN heads USING(domain,id,rev)').all()
      const personal = committed.filter(row => row.domain === 'profile:personal')
      assert.equal(personal.length, 2)
      assert.equal(personal.filter(row => row.action.includes(displayName)).length, 1)
      assert.equal(personal.filter(row => row.action.includes('简体中文')).length, 1)
      assert.deepEqual(committed.filter(row => row.domain !== 'profile:personal').map(row => row.action).sort(),
        ['列出包名与版本', '记录所有未决问题'].sort())
      const receipts = db.prepare('SELECT state,receipt FROM proposals').all()
      assert.ok(receipts.every(row => row.state === 'confirmed'))
      assert.deepEqual(receipts.map(row => JSON.parse(row.receipt).channel).sort(), ['automatic', 'automatic', 'owner_card', 'owner_card'])
    } finally { db.close() }
    // Undo takes an automatically saved project rule back from the turn that stated it.
    const standing = '以后提交前先更新变更日志'
    await promptInNewSession(page, standing, 'UI fixture completed.')
    const line = await openSavedEntry(page, t('saved.remembered', { topic: '变更日志' }))
    const undone = page.waitForResponse(res => res.url().endsWith('/api/project-memory-ui/manage') &&
      res.request().postDataJSON()?.payload?.op === 'undo')
    await line.getByRole('button', { name: t('saved.undo', { action: t('saved.oneTime'), topic: '变更日志' }) }).click()
    assert.equal((await undone).request().postDataJSON().payload.args.reason, 'one_time')
    await line.waitFor({ state: 'detached' })
    assert.equal(await page.locator('[data-memory-turn-receipts] > summary').first().innerText(), t('turnReceipts.title'),
      'withdrawing the only new memory removes the count')
    // An ambiguous name leaves the current value alone without interrupting the turn.
    await promptInNewSession(page, '我叫青禾', 'UI fixture completed.')
    await assertQuiet(page)
    {
      const check = new DatabaseSync(join(dshHome, 'profiles', mode, 'memory-bond/memory.sqlite'), { readOnly: true })
      try {
        const heads = check.prepare("SELECT action FROM revisions JOIN heads USING(domain,id,rev) WHERE state='confirmed'").all().map(row => row.action)
        assert.ok(heads.includes(displayName) && !heads.includes('称呼用户为 青禾') && !heads.includes(standing))
      } finally { check.close() }
    }
    await promptInNewSession(page, onceOnly, 'UI fixture completed.')
    const declined = page.locator('[data-memory-turn-receipts]').first()
    await declined.locator(':scope > summary').click()
    const failure = declined.locator('[data-memory-write-attempts="1"]')
    await failure.getByText(t('turnReceipts.failedItem', { attempt:1, item:1, reason:t('turnReceipts.reason.one_time_request') })).waitFor()
    assert.ok(!(await failure.innerText()).includes('青禾'))
    await promptInNewSession(page, birthday, 'UI fixture completed.')
    const birthReceipt = page.locator('[data-memory-turn-receipts]').first()
    await birthReceipt.locator(':scope > summary').getByText(t('turnReceipts.added', { count: 1 }), { exact: true }).waitFor()
    assert.ok(!(await birthReceipt.textContent()).includes(birthday))
    const birthNotice = await openSavedEntry(page, '生日')
    await birthNotice.getByText(birthdayStatement, { exact: true }).waitFor()
    assert.equal(await page.locator('[data-memory-card], [data-memory-receipt]').count(), 0)
    const birthdaySettings = await openSettings(page)
    await birthdaySettings.getByRole('navigation').getByRole('button', { name: /^(Memory|记忆)$/ }).click()
    const birthdayRow = birthdaySettings.locator('[data-memory-rule]').filter({
      has: page.getByRole('button', { name: birthdayStatement, exact: true }),
    })
    const birthdayMeta = rowToggle(birthdayRow).locator('.dpm-scope-meta')
    const expectedMeta = [t('scope.rowGlobal'), t('kind.fact')].join(' · ')
    await birthdayMeta.waitFor()
    assert.equal(await rowToggle(birthdayRow).locator('.dpm-text').textContent(), birthdayStatement)
    assert.equal(await birthdayMeta.textContent(), expectedMeta)
    await chooseRowAction(birthdayRow, 'edit')
    assert.equal(await birthdayRow.getByLabel(t('content')).inputValue(), birthdayStatement)
    assert.ok(await birthdayMeta.isVisible())
    assert.equal(await birthdayMeta.textContent(), expectedMeta)
    await birthdayRow.getByRole('button', { name: t('cancel'), exact: true }).click()
    await birthdaySettings.getByRole('button', { name: /^(Close|关闭)$/ }).click()
    await birthNotice.locator('[data-memory-undo]').click()
    await birthNotice.waitFor({ state: 'detached' })
    await promptInNewSession(page, 'Review the release checklist.', 'UI fixture completed.', 'Docs project')
    await submitPrompt(page, docsRule, 'UI fixture completed.')
    await openSavedEntry(page, t('saved.remembered', { topic: '发布记录' }))
    const docsSession = await page.locator('[data-conversation-session]:visible').getAttribute('data-conversation-session')
    await verifySourceNavigation(page, nameSession, displayName, nameMessage, 1, 'memory-source-global-conversation')
    await verifyManager(page)
    await verifyBackupSettings(page)
    await promptInNewSession(page, 'Check the saved release instructions.', 'UI fixture completed.')
    await verifySourceNavigation(page, docsSession, docsRule, docsRule, 2, 'memory-source-conversation')
    await promptInNewSession(page, projectCode, 'UI fixture completed.', 'Docs project')
    await openSavedEntry(page, '归档代号')
    const nextTurn = Number(await page.locator('[data-project-memory-turn]').last().getAttribute('data-project-memory-turn')) + 1
    await submitPrompt(page, reviseCode, 'UI fixture completed.')
    const revisionReceipt = page.locator(`[data-project-memory-turn="${nextTurn}"] [data-memory-turn-receipts]`)
    const revisionSummary = revisionReceipt.locator(':scope > summary')
    await revisionSummary.getByText(t('turnReceipts.title'), { exact: true }).waitFor()
    assert.equal(await revisionSummary.innerText(), t('turnReceipts.title'), 'a pending revision has no saved count')
    const { card: review, dialog: pendingDialog } = await openSuggestion(page, reviseCode)
    assert.equal(await review.locator('[data-memory-scope="project"]').innerText(), t('scope.rowProject', { name: 'docs' }))
    await review.getByRole('option', { name: new RegExp(lang === 'en' ? '归档代号.*on demand' : '归档代号（按需查阅）') }).waitFor({ state: 'attached' })
    assert.ok(!(await review.getByRole('list', { name: t('review.related') }).innerText()).includes('雪桦十二'))
    await review.getByRole('button', { name: t('review.confirm') }).click()
    await review.waitFor({ state: 'detached' })
    await closeSettings(pendingDialog)
    await revisionSummary.getByText(t('turnReceipts.updated', { count: 1 }), { exact: true }).waitFor()
    assert.equal(await revisionSummary.getByText(t('turnReceipts.added', { count: 1 }), { exact: true }).count(), 0)
    await revisionSummary.click()
    await revisionReceipt.locator('[data-memory-saved] .dpm-saved-content').filter({ hasText: reviseCode }).waitFor()
    await submitPrompt(page, reviseDocs, 'UI fixture completed.')
    const { card: docsCard, dialog: docsDialog } = await openSuggestion(page, reviseDocs)
    await docsCard.getByRole('button', { name: t('edit'), exact: true }).click()
    const otherRules = docsCard.locator('[data-review-relationship]:not([open]) > summary')
    if (await otherRules.count()) await otherRules.click()
    await docsCard.getByLabel(t('review.findOthers')).fill('归档代号')
    const choice = docsCard.getByRole('option', { name: new RegExp(lang === 'en' ? '归档代号.*on demand' : '归档代号（按需查阅）') })
    await choice.waitFor({ state: 'attached' })
    assert.ok(!(await choice.textContent()).includes('白鹭九号'))
    await docsCard.getByRole('button', { name: t('review.reject') }).click()
    await docsCard.waitFor({ state: 'detached' })
    await closeSettings(docsDialog)
    await verifyProjectStatementEdit(page)
    await verifyConsolidation(page)
    await verifyTurnReceipts(page)
    const fileAction = lang === 'zh' ? '归档时用 `cm` 标注尺寸。' : 'Record archive dimensions in `cm`.'
    const fileText = (lang === 'zh' ? '# 归档' : '# Catalog') + '\n- ' + fileAction + '\n'
    writeFileSync(join(secondRepo, 'CLAUDE.md'), fileText)
    await promptInNewSession(page, importPrompt, 'UI fixture completed.', 'Docs project')
    await assertQuiet(page)
    const importSettings = await openMemorySettings(page)
    const imported = importSettings.locator('[data-memory-card]').filter({ hasText: fileAction.split('`')[0] })
    await imported.waitFor()
    await imported.locator('code').filter({ hasText: /^cm$/ }).waitFor()
    await screenshot(importSettings.getByRole('region', { name: t('section.pending'), exact: true }), 'memory-import-suggestion')
    assert.ok(!(await imported.innerText()).includes('SHA-256'))
    assert.equal(await imported.getByRole('textbox').count(), 0)
    await imported.locator('[data-review-source] > summary').click()
    const sha = createHash('sha256').update(fileText).digest('hex')
    assert.ok((await imported.innerText()).includes(sha))
    assert.ok((await imported.innerText()).includes('CLAUDE.md'))
    const importId = await imported.getAttribute('data-memory-card')
    const fileCard = importSettings.locator(`[data-memory-card="${importId}"]`)
    await fileCard.getByRole('button', { name: t('edit'), exact: true }).click()
    assert.equal(await fileCard.locator('[name="0-action"]').inputValue(), fileAction)
    const signedOff = lang === 'zh' ? '归档时统一用厘米标注尺寸。' : 'Label archive dimensions in centimeters.'
    await fileCard.locator('[name="0-action"]').fill(signedOff)
    await fileCard.getByRole('button', { name: t('review.confirm') }).click()
    await fileCard.getByText(t('error.repo_guidance_review_required'), { exact: true }).waitFor()
    await fileCard.getByLabel(t('review.guidanceReviewed')).check()
    await fileCard.getByRole('button', { name: t('review.confirm') }).click()
    await fileCard.waitFor({ state: 'detached' })
    await closeSettings(importSettings)
    await assertQuiet(page)
    const importedDb = new DatabaseSync(join(profile, 'memory-bond/memory.sqlite'), { readOnly: true })
    let importedDomain
    try {
      const row = importedDb.prepare('SELECT domain,action,quote,type FROM revisions JOIN evidence USING(domain,id,rev) WHERE action=?').get(signedOff)
      const { domain, ...content } = row
      assert.deepEqual(content, { action: signedOff, quote: signedOff, type: 'confirmed_wording' })
      importedDomain = domain
    } finally { importedDb.close() }
    await verifyLongTitle(page, importedDomain)
    await verifyRecordPages(page, importedDomain)
    await verifyProjectScopeEdit(page)
    console.log(JSON.stringify({ profile: mode, turnReceiptsVerified: true, fileReviewCard: true, consolidationVerified: true, automaticSaveInReceipt: true, undoFromTurn: true, uncertainNameSkipped: true, birthdayWithoutCard: true, bundle: packed.version, host: hostVersion, adapter: 'scripted local model', chatManager: false,
      settingsManager: true, crossScopePagination: true, expandedRowUsageHistory: true, inlineConfirmation: true, filteredResultCounts: true, switchOnlyActivation: true, nativeSectionSwitch: true, pluginLanguage: lang, ...(mode === 'web' ? { liveLanguageSwitch: true } : {}),
      localizedCard: true, localizedDetail: true, localizedComponent: true, combinedRecordsToolbar: true, compactRowMenu: true, factUsageFixed: true, icon: true, exclusiveScopes: true, distinctProjects: true, aggregateScopes: true, scopeLabels: true, aggregateProjectRouting: true, usageOverrideVerified: true,
      readOnlyManager: true, sourceViewed: true, sourceNavigationVerified: true, unavailableSourceVerified: true, redactedSourceVerified: true, managementCrud: true, invalidEntriesReviewed: true,
      offlineNpmBundleInstalled: true, typedNameAutomaticallySaved: true, typedPreferenceAutomaticallySaved: true, newSessionRecall: true,
      nonGitProfileRecall: true, originalProjectRulesIsolated: true, ordinaryTurnsSilent: true,
      explicitRepositoryReview: true, edited: true, reloadBeforeAfter: true, duplicateReceipt: true,
      conflictingReceiptRefused: true, confirmedDuringStream: true, settingsReviewFromChat: true, silentImports: true, allSessionQueues: true }))
  }
} catch (e) {
  for (const path of require('node:fs').readdirSync(temp, { recursive: true }).filter(s => s.endsWith('.jsonl'))) {
    for (const line of readFileSync(join(temp, path), 'utf8').trim().split('\n')) {
      const e = JSON.parse(line)
      if (['tool/result', 'plugin:project-memory/source', 'turn/start', 'working-directory/change', 'plugin:project-memory/proposal'].includes(e.type))
        console.error(e.type, JSON.stringify(e.data).slice(0,350))
    }
  }
  console.error(output.replace(/([?&]token=)[^\s&]+/g, '$1<redacted>').slice(-3500))
  throw e
} finally {
  // Close both ends together so open event streams cannot delay the isolated host's shutdown.
  await Promise.all([stopHost(), mode === 'web' && browser?.close().catch(() => {})])
  rmSync(temp, { recursive: true, force: true, maxRetries: 3 })
}
