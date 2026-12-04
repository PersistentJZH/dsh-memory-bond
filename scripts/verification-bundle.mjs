import { cpSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))

// Host checks exercise both optional models in an isolated plugin tree.
export function copyVerificationBundle(bundle) {
  mkdirSync(bundle, { recursive: true, mode: 0o700 })
  for (const file of ['dist', 'package.json', 'locale'])
    cpSync(join(root, file), join(bundle, file), { recursive: true })
  const modules = join(bundle, 'node_modules')
  mkdirSync(modules, { recursive: true })
  for (const dir of ['en', 'zh', 'runtime']) {
    const source = join(root, 'native/embeddings', dir)
    const { name } = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'))
    cpSync(source, join(modules, name), { recursive: true })
  }
}
