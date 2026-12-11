// Release gate: every optional dependency in the packed core manifest must already exist
// on npm. Without this check a core release could ship while the model packages are still
// unpublished, and every install would silently fall back to keyword-only search.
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

const missing = []
for (const [name, version] of optional) {
  try {
    const observed = execFileSync('npm', ['view', `${name}@${version}`, 'version', '--registry', registry], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
    if (observed !== version) missing.push(`${name}@${version} (registry returned ${observed})`)
  } catch {
    missing.push(`${name}@${version}`)
  }
}

if (missing.length) {
  console.error('Optional packages are not available on npm:')
  for (const entry of missing) console.error('  ' + entry)
  console.error('Publish them first with the "Publish Memory Bond models" workflow, then retry the core release.')
  process.exit(1)
}
console.log('Optional packages are available on npm: ' + optional.map(([name, version]) => `${name}@${version}`).join(', '))
