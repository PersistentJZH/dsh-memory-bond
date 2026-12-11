import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { encoderId } from '../src/encoder.ts'
import { MemoryStore, type DraftItem, type Source } from '../src/store.ts'

const domain = 'project:progress'
const source: Source = { storeId: 'store', sessionId: 'session', turnId: 'turn', seq: 1, origin: 'manual' }

function item(action: string): DraftItem {
  return { action, when: '', exceptions: '', paths: [], user_quote: '', conflicts_with_repo_guidance: false }
}

test('vector progress follows installed languages and drains when a head is fully encoded', t => {
  const root = mkdtempSync(join(tmpdir(), 'semantic-progress-'))
  const store = new MemoryStore(root)
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }) })

  const zh = store.commitManual(domain, 'session', source, item('网关故障后重启支付服务')).entries[0]
  const en = store.commitManual(domain, 'session', source, item('Restart the payment gateway after an outage')).entries[0]
  assert.deepEqual(store.vectorProgress([]), { pending: 0, total: 0 })
  assert.deepEqual(store.vectorProgress(['zh']), { pending: 1, total: 1 })
  assert.deepEqual(store.vectorProgress(['en']), { pending: 1, total: 1 })
  assert.deepEqual(store.vectorProgress(['zh', 'en']), { pending: 2, total: 2 })

  store.cacheVector(domain, zh.id, zh.rev, encoderId('zh') + '/passage-0', 'hash-zh', new Float32Array([1, 0]))
  store.finishVectorJob(domain, zh.id, zh.rev)
  assert.deepEqual(store.vectorProgress(['zh']), { pending: 0, total: 1 })
  assert.deepEqual(store.vectorProgress(['zh', 'en']), { pending: 1, total: 2 })

  store.cacheVector(domain, en.id, en.rev, encoderId('en') + '/passage-0', 'hash-en', new Float32Array([0, 1]))
  store.finishVectorJob(domain, en.id, en.rev)
  assert.deepEqual(store.vectorProgress(['en']), { pending: 0, total: 1 })
  assert.deepEqual(store.vectorProgress(['zh', 'en']), { pending: 0, total: 2 })
})

test('a revised head re-enters the queue and its old vectors stop counting', t => {
  const root = mkdtempSync(join(tmpdir(), 'semantic-progress-revise-'))
  const store = new MemoryStore(root)
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }) })

  const first = store.commitManual(domain, 'session', source, item('网关故障后重启支付服务')).entries[0]
  store.cacheVector(domain, first.id, first.rev, encoderId('zh') + '/passage-0', 'hash-one', new Float32Array([1]))
  store.finishVectorJob(domain, first.id, first.rev)
  assert.deepEqual(store.vectorProgress(['zh']), { pending: 0, total: 1 })

  const next = store.commitManual(domain, 'session', { ...source, seq: 2 }, item('网关故障后重启支付服务并检查日志'), first).entries[0]
  assert.equal(next.rev, first.rev + 1)
  assert.deepEqual(store.vectorProgress(['zh']), { pending: 1, total: 1 })
})
