import assert from 'node:assert/strict'
import { MemoryStore } from '../../src/store.ts'

export async function verifySnapshotHistoryEdges(page, workspace, project, profile, t) {
  const history = workspace.getByRole('region', {name:t('backup.local.history'), exact:true})
  const rows = history.locator('.mb-history-item')
  const byId = id => rows.filter({has:page.locator('.mb-history-id', {hasText:id})})
  const refresh = history.getByRole('button', {name:t('backup.refresh'), exact:true})
  const global = 'profile:personal'
  const db = new MemoryStore(profile)
  const fixtures = []
  function seed(scope) {
    const {id} = db.maintenance.backup(scope)
    fixtures.push({scope, id})
    return id
  }
  const list = '**/api/project-memory-ui/backup-list'
  // Reproduce a project moving after discovery. The host rejects this scope and
  // still serves the authorized personal snapshots through the normal dispatcher.
  async function moveProject(route) {
    const envelope = route.request().postDataJSON()
    const {target} = envelope.payload
    if (target.projectKey !== project.id) return route.continue()
    await route.continue({postData:JSON.stringify({...envelope, payload:{target:{...target, root:target.root + '/moved'}}})})
  }
  try {
    const projectId = seed(project.id)
    const personalIds = Array.from({length:21}, () => seed(global))
    await page.route(list, moveProject)
    await refresh.click()
    await history.getByRole('alert').waitFor()
    assert.equal(await rows.count(), 20)
    assert.equal(await byId(projectId).count(), 0)
    await history.locator('.mb-history-pages button').click()
    const shown = await rows.locator('.mb-history-id').allTextContents()
    assert.ok(personalIds.every(id => shown.includes(id)), 'Older rows remain reachable when another project is unavailable')
    await page.unroute(list, moveProject)
    await refresh.click()
    await history.getByRole('alert').waitFor({state:'hidden'})
    await byId(projectId).waitFor()

    // Write through a separate authorized request while the panel stays open.
    // Its history must react to the host notification without losing focus or disclosure.
    const picker = history.getByRole('combobox', {name:t('backup.scope'), exact:true})
    await picker.selectOption(global)
    const capture = page.waitForResponse(response => response.url().endsWith('/api/project-memory-ui/backup-create'))
    await history.getByRole('button', {name:t('backup.create'), exact:true}).click()
    const original = await capture
    const created = (await original.json()).result
    assert.equal(created.ok, true)
    fixtures.push({scope:global, id:created.value.id})
    await byId(created.value.id).waitFor()
    await picker.selectOption('')
    const retained = byId(personalIds.at(-1))
    const summary = retained.locator('summary')
    await summary.click()
    await summary.focus()
    const added = await page.evaluate(async ({url, envelope}) => {
      const response = await fetch(url, {method:'POST',
        headers:{'content-type':'application/json'}, body:JSON.stringify({...envelope, rpcId:crypto.randomUUID()})})
      return (await response.json()).result
    }, {url:original.url(), envelope:original.request().postDataJSON()})
    assert.equal(added.ok, true)
    const id = added.value.id
    fixtures.push({scope:global, id})
    await byId(id).waitFor()
    assert.equal(await rows.first().locator('.mb-history-id').textContent(), id)
    assert.equal(await retained.locator('details').getAttribute('open'), '')
    assert.ok(await summary.evaluate(node => document.activeElement === node))

    await history.locator('.mb-history-pages button').click()
    const restore = byId(personalIds[0]).getByRole('button', {name:t('backup.restore'), exact:true})
    const modal = page.getByRole('dialog', {name:t('backup.restore'), exact:true})
    const confirm = modal.getByRole('button', {name:t('backup.restore'), exact:true})
    const notice = history.locator('.mb-history-notice[data-active]')
    await restore.click()
    await confirm.click()
    await modal.waitFor({state:'hidden'})
    await notice.waitFor()
    assert.ok(await notice.evaluate(node => {
      const {left, top, width, height} = node.getBoundingClientRect()
      return node.contains(document.elementFromPoint(left + width / 2, top + height / 2))
    }), 'Restore feedback stays visible from an older row in a long list')
    // Another writer removes the selected snapshot before confirmation.
    await restore.click()
    db.maintenance.deleteBackup(global, personalIds[0])
    await confirm.click()
    await modal.getByRole('alert').waitFor()
    assert.equal(await notice.count(), 0, 'A failed restore never shows a success message')
    await modal.getByRole('button', {name:t('backup.cancel'), exact:true}).click()
  } finally {
    await page.unroute(list, moveProject)
    try { for (const {scope,id} of fixtures) db.maintenance.deleteBackup(scope, id) }
    finally { db.close() }
    await refresh.click()
    await refresh.and(page.locator(':enabled')).waitFor()
    if (fixtures.length) await byId(fixtures.at(-1).id).waitFor({state:'hidden'})
  }
}
