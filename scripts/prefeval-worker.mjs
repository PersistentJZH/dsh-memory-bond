#!/usr/bin/env node
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'

const { values } = parseArgs({ options: { input: { type: 'string' }, output: { type: 'string' }, arm: { type: 'string' } } })
assert.ok(values.input && values.output && ['on', 'off'].includes(values.arm), 'Expected --input FILE --output FILE --arm on|off')
const input = JSON.parse(readFileSync(resolve(values.input), 'utf8'))
const writeOnly = input.mode === 'write'
assert.ok(input.id != null && [input.topic, input.preference].every(v => typeof v === 'string' && v.trim()) &&
  (writeOnly || (typeof input.question === 'string' && input.question.trim() &&
    Array.isArray(input.options) && input.options.length === 4 && input.options.every(v => typeof v === 'string' && v.trim()))), 'Invalid sample')
const output = resolve(values.output)
const desktop = process.env.DSH_APP ?? '/Applications/DeepSeek Harness.app'
const sourceFile = fileURLToPath(import.meta.url)
const enabled = values.arm === 'on'
const model = 'deepseek-flash'
const maxTokens = 1536

function writeState(db, session) {
  if (!db) return []
  return db.prepare(`SELECT r.id,r.rev,r.action,r.condition AS "when",e.quote,
    CASE WHEN r.domain = 'profile:personal' THEN 'global' ELSE 'project' END AS scope,
    json_extract(r.payload,'$.kind') AS kind,json_extract(r.payload,'$.usage') AS usage,
    json_extract(r.payload,'$.semanticTopic') AS topic
    FROM heads h JOIN revisions r USING(domain,id,rev) JOIN evidence e USING(domain,id,rev)
    WHERE r.state='confirmed' AND json_extract(e.source,'$.sessionId')=? ORDER BY r.rid`).all(session)
}

async function settle(session, db, observer) {
  const deadline = performance.now() + 35_000
  const since = performance.now()
  while (true) {
    const event = session.snapshotEvents().findLast(e => e.type === 'plugin:project-memory/turn-review')
    const entries = writeState(db, session.id)
    if (event) return { entries, review: event.data, settledBy: 'review-event' }
    // A fully handled foreground claim may not generate a background review event.
    if (entries.length && performance.now() - since >= 2000 && observer.snapshot().calls.every(call => call.finish !== 'pending'))
      return { entries, review: null, settledBy: 'confirmed-write' }
    if (performance.now() >= deadline) return { entries, review: null, settledBy: 'wait-timeout' }
    await wait(100)
  }
}

function questionText(item) {
  return [item.question, '', ...item.options.map((option,i) => 'ABCD'[i] + '. ' + option), '',
    'Answer with only the letter of your choice enclosed in <choice> and </choice>.'].join('\n')
}

async function run() {
  assert.ok(process.env.DSH_HOME && process.env.PREFEVAL_REPO, 'Provide an isolated DSH_HOME and PREFEVAL_REPO')
  const profile = join(resolve(process.env.DSH_HOME), 'prefeval-profile')
  const cwd = realpathSync(process.env.PREFEVAL_REPO)
  mkdirSync(resolve(process.env.DSH_HOME), { recursive: true, mode: 0o700 })
  mkdirSync(profile, { mode: 0o700 }) // Refuse accidental reuse of a previous arm.
  process.chdir(cwd)
  const anchor = process.env.DSH_INSTALL_DIR ? join(resolve(process.env.DSH_INSTALL_DIR), 'package.json') :
    join(desktop, 'Contents/Resources/app.asar/dsh/package.json')
  const host = createRequire(anchor)
  const pkg = name => host('@deepseek-ai/' + name)
  const ctx = new (pkg('cordis').Context)()
  const credentials = process.env.PREFEVAL_CREDENTIALS_FILE
  const provider = credentials ? 'deepseek-account' : 'deepseek-official'
  const { createUserMessage } = pkg('dsh-llm')
  const { observeUsage } = await import('./prefeval-observer.mjs')
  const report = { id: input.id, topic: input.topic, arm: values.arm, provider, model, maxTokens, reasoningEffort: 'off',
    hostVersion: pkg('dsh-agent/package.json').version, status: 'incomplete', timings: {} }
  const start = performance.now()
  let db, observer, stage = 'initializing-host'
  async function mount(name, config = {}) {
    const mod = pkg(name)
    await ctx.plugin(mod.default ?? mod, config)
  }
  async function turn(phase, prompt, afterTurn) {
    observer.setPhase(phase === 'setup' ? 'write' : phase)
    const started = performance.now()
    const h = await ctx.agents.create({ sessionId: 'prefeval-' + phase, meta: { cwd },
      agentOptions: { provider, model, reasoningEffort: 'off', maxTokens } })
    try {
      h.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] }))
      await h.agent.whenIdle()
      const session = h.agent.session
      const events = session.snapshotEvents()
      const reason = events.findLast(e => e.type === 'turn/end')?.data.reason
      const response = events.findLast(e => e.type === 'assistant/message')?.data.message.content ?? []
      const result = { session: session.id, reason: reason?.kind ?? 'missing-turn-end',
        ...(reason?.error?.code && { errorCode: reason.error.code }),
        text: response.filter(b => b.type === 'text').map(b => b.text).join('\n'),
        tools: events.filter(e => e.type === 'tool/call').map(e => e.data.name) }
      if (phase === 'write' && db) {
        const source = events.find(e => e.type === 'plugin:project-memory/source')?.data
        if (source) {
          const { proposalReceipts } = await import('../dist/proposal-receipts.js')
          const labels = JSON.parse(readFileSync(new URL('../locale/en.json', import.meta.url), 'utf8')).ui
          result.writes = proposalReceipts(events, Number(source.turnId), source.domainId, source.storeId,
            dir => dir === cwd, code => Object.hasOwn(labels, 'turnReceipts.reason.' + code)) ?? null
        }
      }
      if (phase === 'write') report.preferenceTurn = result
      else if (phase === 'query') report.questionTurn = result
      else report.setupTurn = result
      report.timings[phase + 'TurnMs'] = Math.round(performance.now() - started)
      if (afterTurn) await afterTurn(session)
      return result
    } finally { await h.dispose() }
  }
  try {
    ctx.provide('profileContext', { dir: profile, installAnchor: anchor })
    for (const name of ['dsh-llm','dsh-session','dsh-session-projection','dsh-system-prompt','dsh-tools',
      'dsh-tool-executor-native','dsh-agent','dsh-fs-local','dsh-working-directory','dsh-commands','dsh-token-meter']) await mount(name)
    const routeOptions = { thinking: 'disabled', reasoningEffort: 'off', maxTokens,
      streamIdleTimeoutMs: 60_000, retryPolicy: { mode: 'normal', maxRetries: 0 } }
    if (credentials) {
      await mount('dsh-credentials-local', { path: resolve(credentials), watch: false })
      await mount('dsh-authorization')
      await mount('dsh-deepseek-account')
      await mount('dsh-llm-deepseek-account', routeOptions)
    } else {
      assert.ok(process.env.DEEPSEEK_API_KEY, 'Provide an official DeepSeek API key or an isolated DSH account credential file')
      await mount('dsh-llm-deepseek-api-key', { ...routeOptions, baseURL: 'https://api.deepseek.com/anthropic' })
    }
    await mount('dsh-agent-loop', { agents: [] })
    if (enabled) {
      const bond = await import('../dist/index.js')
      await ctx.plugin({ name: bond.name, inject: bond.inject, apply: bond.apply }, {})
      assert.ok(ctx.get('projectMemoryReady'), 'Build Memory Bond before starting the worker')
      const { DatabaseSync } = await import('node:sqlite')
      db = new DatabaseSync(join(profile, 'memory-bond', 'memory.sqlite'), { readOnly: true })
    }
    observer = observeUsage(ctx)
    let requestCount = 0
    ctx.on('llm/stream', (req, next) => {
      if (++requestCount > 18) throw Error('PrefEval paired-session request limit reached')
      if (req.tools?.some(tool => !tool.name.startsWith('project_memory_'))) throw Error('Unexpected non-memory tool')
      return next()
    })
    stage = 'preference-turn'
    if (input.setup) {
      const prior = await turn('setup', input.setup, async session => { report.setupState = await settle(session, db, observer) })
      if (prior.reason !== 'completed') throw Error('Setup turn did not complete')
    }
    const written = await turn('write', input.preference, async session => {
      const waiting = performance.now()
      report.writeState = db ? await settle(session, db, observer) :
        { entries: [], settledBy: 'plugin-off', review: null }
      report.timings.writeSettleMs = Math.round(performance.now() - waiting)
    })
    if (written.reason !== 'completed') throw Error('Preference turn did not complete')
    if (writeOnly) {
      report.currentHeads = db.prepare("SELECT h.id,h.rev FROM heads h JOIN revisions r USING(domain,id,rev) WHERE r.state='confirmed'").all()
      report.status = 'completed'
      return
    }
    observer.setTargets(report.writeState.entries.map(({id,rev}) => ({id,rev})))
    stage = 'question-turn'
    const answered = await turn('query', questionText(input))
    report.answer = answered.text
    report.deliveries = db?.prepare(`SELECT memory AS id,rev,event,json_extract(meta,'$.step') AS step
      FROM audit WHERE session=? AND event IN ('request_hint','request_body','cite') ORDER BY seq`).all(answered.session) ?? []
    if (answered.reason !== 'completed') throw Error('Question turn did not complete')
    report.status = 'completed'
  } catch (error) {
    report.failure = { stage, ...(typeof error.code === 'string' && /^[A-Z_]{2,50}$/.test(error.code) && { code: error.code }) }
    throw error
  } finally {
    if (observer) Object.assign(report, observer.snapshot())
    report.timings.totalMs = Math.round(performance.now() - start)
    writeFileSync(output, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
    try { db?.close() } finally { await ctx.fiber.dispose() }
  }
}

if (!process.env.DSH_INSTALL_DIR && !process.versions.electron) {
  const child = spawnSync(join(desktop,'Contents/MacOS/DeepSeek Harness'), ['--expose-internals',sourceFile,...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'inherit' })
  if (child.error) throw child.error
  process.exitCode = child.status ?? 1
} else {
  try { await run() } catch {
    // Provider errors can contain request data. Report structured counts and host finish reasons above.
    console.error('PrefEval worker did not complete. Inspect the structured output for the turn status.')
    process.exitCode = 1
  }
}
