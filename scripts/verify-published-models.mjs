// Release gate: every optional dependency in the packed core manifest, and the shared
// dependencies it needs, must already exist on npm. Without this check a core release could
// ship while the model packages (or their ONNX runtime) are still unpublished, and every
// install would silently fall back to keyword-only search.
//
// Usage: node scripts/verify-published-models.mjs [package.json]
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const manifestPath = process.argv[2] ?? 'package.json'
const registry = 'https://registry.npmjs.org'
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
const optional = Object.entries(manifest.optionalDependencies ?? {})
if (!optional.length) {
  console.log('No optional dependencies to verify.')
  process.exit(0)
}

function npm(args) {
  return execFileSync('npm', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function available(name, version) {
  try {
    return npm(['view', `${name}@${version}`, 'version', '--registry', registry]) === version
  } catch {
    return false
  }
}

const missing = []
for (const [name, version] of optional) {
  if (!available(name, version)) {
    missing.push(`${name}@${version}`)
    continue
  }
  let dependencies
  try {
    const raw = npm(['view', `${name}@${version}`, 'dependencies', '--json', '--registry', registry])
    dependencies = raw ? JSON.parse(raw) : {}
  } catch {
    missing.push(`${name}@${version} (dependency metadata unavailable)`)
    continue
  }
  for (const [dependency, range] of Object.entries(dependencies)) {
    if (!available(dependency, range)) missing.push(`${name}@${version} requires ${dependency}@${range}, which is not published`)
  }
}

if (missing.length) {
  console.error('Optional packages or their dependencies are not available on npm:')
  for (const entry of missing) console.error('  ' + entry)
  console.error('Publish them first with the "Publish Memory Bond models" workflow, then retry the core release.')
  process.exit(1)
}
console.log('Optional packages are available on npm: ' + optional.map(([name, version]) => `${name}@${version}`).join(', '))
