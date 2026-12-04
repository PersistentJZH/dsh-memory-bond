import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

test('both UI languages cover the same messages and interpolation fields', () => {
  const read = language => JSON.parse(readFileSync(new URL(`../locale/${language}.json`, import.meta.url), 'utf8')).ui
  const en = read('en'), zh = read('zh')
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort())
  const fields = text => [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort()
  for (const key of Object.keys(en)) {
    assert.ok(en[key].trim() && zh[key].trim(), key)
    assert.deepEqual(fields(en[key]), fields(zh[key]), key)
  }
})
