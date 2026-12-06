// DSH serves one script per browser plugin. Inline the dictionaries at build time
// so language switches and offline profiles never need a second request.
import { readFileSync, writeFileSync } from 'node:fs'
import { loadMemoryClient } from '../client/index.js'
import { registerHandoffs } from '../client/handoff.js'

const dictionaries = Object.fromEntries(['en', 'zh'].map(language => [
  language, JSON.parse(readFileSync(new URL(`../locale/${language}.json`, import.meta.url), 'utf8')).ui,
]))
const handoffStyles = readFileSync(new URL('../client/handoff.css', import.meta.url), 'utf8')
writeFileSync(new URL('../dist/client.js', import.meta.url),
  `(${loadMemoryClient.toString()})(${JSON.stringify(dictionaries)}, ${registerHandoffs.toString()}, ${JSON.stringify(handoffStyles)})\n`)
