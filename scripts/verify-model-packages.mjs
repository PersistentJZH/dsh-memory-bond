import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const trial = mkdtempSync(join(tmpdir(), 'bond-model-packs-'))
const npm = (cwd, args) => execFileSync(process.execPath, [process.env.npm_execpath, ...args], {
  cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
})

async function verify(client, profile, expected) {
  const dist = join(client, 'node_modules', 'dsh-memory-bond', 'dist')
  const { MemoryStore } = await import(pathToFileURL(join(dist, 'store.js')))
  const { Retrieval, newSearchTrace } = await import(pathToFileURL(join(dist, 'retrieval.js')))
  const store = new MemoryStore(profile)
  const retrieval = new Retrieval(store)
  try {
    assert.deepEqual(retrieval.vectors.languages, expected)
    const domain = 'fixture'
    const actions = { en: 'Restart the payment gateway after a billing outage', zh: '网关故障后重启支付服务' }
    if (!store.list(domain).length) {
      for (const [i, action] of Object.values(actions).entries()) {
        store.commitManual(domain, 's', { storeId: 's', sessionId: 's', turnId: String(i), seq: i + 1, origin: 'manual' },
          { action, user_quote: '', when: '', exceptions: '', paths: [], conflicts_with_repo_guidance: false })
      }
    }
    const rows = store.list(domain).map(rule => ({ domain, rule }))
    retrieval.vectors.start()
    if (!expected.length) assert.equal(store.onHeadsChanged, undefined, 'keyword-only writes must not start vector work')
    for (const [lang, action] of Object.entries(actions)) {
      const { rule } = rows.find(row => row.rule.action === action)
      if (expected.includes(lang)) {
        const until = Date.now() + 20_000
        while (!store.headVectors(domain, rule.id, rule.rev).size && Date.now() < until) await delay(25)
        assert.ok(store.headVectors(domain, rule.id, rule.rev).size, lang + ' backlog did not drain')
        const trace = newSearchTrace()
        const hits = await retrieval.search(rows, action, 'semantic', {}, trace)
        assert.equal(hits[0]?.id, rule.id)
        assert.equal(trace.coverage, 'complete')
      } else {
        const trace = newSearchTrace()
        const hits = await retrieval.search(rows, action, undefined, {}, trace)
        assert.equal(hits[0]?.id, rule.id)
        assert.equal(trace.coverage, 'unavailable')
        await assert.rejects(retrieval.search(rows, action, 'semantic'), /embedding_unavailable/)
      }
    }
  } finally {
    retrieval.close()
    store.close()
  }
}

try {
  const packs = {}
  for (const dir of ['.', 'runtime', 'en', 'zh']) {
    const options = dir === '.' ? [] : ['--workspace', './native/embeddings/' + dir]
    const [pack] = JSON.parse(npm(root, ['pack', '--json', '--ignore-scripts', '--pack-destination', trial, ...options]))
    const paths = pack.files.map(f => f.path)
    assert.ok(paths.includes('LICENSE'))
    if (dir === '.') assert.ok(paths.every(p => !/\.(onnx|wasm)$|\/ort\.|\/vocab\.txt$/u.test(p)))
    else if (dir === 'runtime') assert.ok(paths.includes('ThirdPartyNotices.txt') && paths.includes('LICENSE.worker'))
    else assert.ok(paths.includes('NOTICE.md') && paths.includes('model.onnx') && paths.includes('vocab.txt'))
    packs[dir] = join(trial, pack.filename)
    console.log(pack.name + ' ' + pack.size + ' bytes packed, ' + pack.unpackedSize + ' bytes unpacked')
  }
  // Reuse SQLite across installs to check that adding a model indexes writes made without it.
  const profile = join(trial, 'profile')
  for (const languages of [[], ['en'], ['zh'], ['en', 'zh'], []]) {
    const client = mkdtempSync(join(trial, 'client-'))
    writeFileSync(join(client, 'package.json'), JSON.stringify({ name: 'model-verification', private: true }))
    const selected = ['.', ...(languages.length ? ['runtime'] : []), ...languages]
    npm(client, ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', ...selected.map(k => packs[k])])
    assert.equal(existsSync(join(client, 'node_modules/dsh-memory-bond-onnx')), Boolean(languages.length))
    await verify(client, profile, languages)
    console.log('Verified ' + (languages.join(' + ') || 'keyword only'))
  }
} finally {
  rmSync(trial, { recursive: true, force: true })
}
