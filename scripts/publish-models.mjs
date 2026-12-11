// Publish the static embedding packages in dependency order. This is deliberately manual:
// the packages change only when the pinned upstream model or the ONNX runtime changes.
//
// Usage:
//   node scripts/publish-models.mjs --dry-run
//   node scripts/publish-models.mjs --target en
//   node scripts/publish-models.mjs --target all
//
// The CI workflow passes --target and --dry-run from its inputs. Versions already on npm
// are skipped, so re-running a partially completed publish is safe.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const registry = 'https://registry.npmjs.org'
const packages = {
  runtime: { directory: 'native/embeddings/runtime', files: ['worker.mjs', 'ort.wasm.min.mjs', 'ort-wasm-simd-threaded.wasm', 'ThirdPartyNotices.txt', 'LICENSE.worker'] },
  en: { directory: 'native/embeddings/en', files: ['model.onnx', 'vocab.txt', 'NOTICE.md', 'LICENSE'] },
  zh: { directory: 'native/embeddings/zh', files: ['model.onnx', 'vocab.txt', 'NOTICE.md', 'LICENSE'] },
}
const order = ['runtime', 'en', 'zh']

function option(name) {
  const index = process.argv.indexOf('--' + name)
  if (index === -1) return undefined
  const value = process.argv[index + 1]
  if (!value || value.startsWith('--')) throw Error('Missing value for --' + name)
  return value
}
const dryRun = process.argv.includes('--dry-run')
const target = option('target') ?? 'all'
if (target !== 'all' && !(target in packages)) throw Error('Unknown target: ' + target)
// Real uploads belong to the reviewed workflow. A local publish would use a personal token
// and skip the repository/ref restrictions, so only the dry run is allowed here.
if (!dryRun && process.env.GITHUB_ACTIONS !== 'true')
  throw Error('Refusing to publish outside GitHub Actions. Use --dry-run for a local rehearsal.')
const selected = target === 'all' ? order : [target]

function npm(args, options = {}) {
  return execFileSync('npm', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options })
}

const publishedCache = new Map()
function published(name, version) {
  const key = `${name}@${version}`
  if (publishedCache.has(key)) return publishedCache.get(key)
  let value
  try {
    value = npm(['view', key, 'version', '--registry', registry]).trim()
  } catch (error) {
    const output = String(error.stderr) + String(error.stdout)
    if (!/E404|404 Not Found|is not in this registry/u.test(output)) throw error
  }
  publishedCache.set(key, value)
  return value
}

function manifestOf(directory) {
  return JSON.parse(readFileSync(join(root, directory, 'package.json'), 'utf8'))
}

function assertPackedFiles(directory, expected) {
  const [pack] = JSON.parse(npm(['pack', directory, '--dry-run', '--json', '--ignore-scripts', '--registry', registry]))
  const paths = new Set(pack.files.map(file => file.path))
  for (const file of expected) {
    if (!paths.has(file)) throw Error(`${pack.name} is missing ${file} in its tarball`)
  }
  if (pack.files.some(file => /\.onnx$/u.test(file.path)) && directory.endsWith('/runtime'))
    throw Error('The runtime package must not contain model weights')
  return pack
}

const plan = selected.map(key => {
  const { directory, files } = packages[key]
  const manifest = manifestOf(directory)
  if (!/^[a-z][a-z0-9-]*$/u.test(manifest.name) || !manifest.name.startsWith('dsh-memory-bond-'))
    throw Error(`Unexpected package name in ${directory}: ${manifest.name}`)
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(manifest.version))
    throw Error(`Invalid version in ${directory}: ${manifest.version}`)
  const pack = assertPackedFiles(directory, ['package.json', ...files])
  const existing = published(manifest.name, manifest.version)
  return { key, ...manifest, directory, pack, existing }
})

// A language package is useless without its shared runtime. Target `all` publishes the
// runtime first; a language-only target must point at an already published runtime.
const runtime = manifestOf(packages.runtime.directory)
for (const entry of plan) {
  if (entry.key === 'runtime') continue
  const required = entry.dependencies?.[runtime.name]
  if (required !== runtime.version)
    throw Error(`${entry.name} must depend on ${runtime.name}@${runtime.version}, found ${required ?? 'nothing'}`)
  if (!selected.includes('runtime') && !published(runtime.name, runtime.version))
    throw Error(`${runtime.name}@${runtime.version} must be published before ${entry.name}; use --target all or publish runtime first`)
}

console.log(`Registry: ${registry}`)
for (const entry of plan) {
  const action = entry.existing ? `already published as ${entry.existing}, skip`
    : dryRun ? 'would publish' : 'publish'
  console.log(`  ${entry.key.padEnd(7)} ${entry.name}@${entry.version} (${entry.pack.size} bytes) -> ${action}`)
}
const pending = plan.filter(entry => !entry.existing)
if (!pending.length) {
  console.log('Nothing to publish.')
  process.exit(0)
}

for (const entry of pending) {
  const args = ['publish', entry.directory, '--access', 'public', '--ignore-scripts', '--registry', registry]
  if (dryRun) args.push('--dry-run')
  npm(args, { stdio: 'inherit' })
  if (!dryRun) {
    // Preflight cached this version as absent. Clear that entry before every post-publish
    // lookup, and allow for registry propagation before treating the upload as failed.
    const key = `${entry.name}@${entry.version}`
    let observed
    for (let attempt = 0; attempt < 6; attempt++) {
      publishedCache.delete(key)
      observed = published(entry.name, entry.version)
      if (observed === entry.version) break
      await delay(5000)
    }
    if (observed !== entry.version) throw Error(`${entry.name}@${entry.version} was not visible on npm after publishing`)
  }
}
console.log(dryRun ? 'Dry run complete; nothing was uploaded.' : 'Published: ' + pending.map(entry => `${entry.name}@${entry.version}`).join(', '))
