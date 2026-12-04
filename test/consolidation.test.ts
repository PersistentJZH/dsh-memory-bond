import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { registerConsolidation } from '../src/consolidation.ts'
import type { HostEvent, Session } from '../src/host.ts'
import type { ProjectMemory } from '../src/service.ts'

const sdk = {
  createUserMessage: (message: object) => message,
  BlockAssembler: class {
    seen: {type: string; text?: string}[] = []
    push(chunk: {block?: {type: string; text?: string}}) { if (chunk.block) this.seen.push(chunk.block) }
    blocks() { return this.seen }
  },
}
type Request = { system: string; messages: { source: {kind: string}; content: {text: string}[] }[];
  provider: string; model: string; maxTokens: number; reasoningEffort?: string; signal: AbortSignal }

function fixture(t: TestContext, options: { reply?: string; gate?: Promise<void>; intervalMs?: number;
  timeoutMs?: number; supportsOff?: boolean; prepareError?: boolean } = {}) {
  const state = { enabled: false, master: true, found: true, alreadyClaimed: false, writable: true, current: true }
  const route = {provider: 'local', model: 'classifier'}
  const domain = {id:'project', cwd:'/project'}
  const session: Session = {id:'main', header:{createdAt:1}, inheritedEventCount:0,
    snapshotEvents() { throw new Error('background classification must not read a transcript') }}
  const agent = { id:'main', session, model:{current: () => route} }
  const requests: Request[] = []
  const finished: string[] = []
  let scans = 0, claimAttempts = 0
  const left = { id:'mem-A', rev:1, topic:'Merge checks', subject:'team', kind:'rule', action:'Check tests',
    when:'before a merge', exceptions:'', paths:[], usage:'proactive', user_quote:'PRIVATE SOURCE' }
  const pair = { left, right:{ ...left, id:'mem-B', topic:'Review testing' } }
  const hooks = new Map<string, (...args: any[]) => void>()
  const llm = {
    async prepareCall(config: object, _signal: AbortSignal, configure: (controls: object, model: object) => Request) {
      if (options.prepareError) throw new Error('model unavailable before dispatch')
      const controls = configure(config, options.supportsOff ? {reasoning:{efforts:[{id:'off'}]}} : {})
      if (!options.supportsOff && controls.reasoningEffort) throw new Error('UNSUPPORTED_REASONING_EFFORT')
      return {config:controls, stream:this.stream}
    },
    async *stream(request: Request) {
        requests.push(request)
        await options.gate
        yield {type:'block-end', block:{ type:'text', text: options.reply ?? '{"decision":"duplicate"}'}}
        yield {type:'finish', reason:{kind:'stop'}}
    },
  }
  const memory = {
    promptLanguage: () => 'en' as const,
    ctx: { agents:{ get:(id: string) => id === agent.id ? agent : undefined },
      emit(name: string) { hooks.get(name)?.() },
      on(name: string, fn: (...args: any[]) => void) { hooks.set(name, fn) }, logger:{warn(){}},
      get(name: string) { return name === 'llm' ? llm : undefined } },
    personal:{id:'personal'}, rootDomain() {
      if (!state.writable) throw new Error('read_only')
      return domain
    },
    current() { return state.current ? left : undefined },
    store:{ memoryEnabled:() => state.master, consolidation:{
      status:() => ({ enabled:state.enabled }),
      next(id: string, visible: (ref: typeof left) => boolean) {
        assert.equal(id, 'project')
        scans++
        if (!state.found || !visible(left)) return
        return pair
      },
      reserve(id: string, selected: typeof pair) {
        assert.equal(selected, pair)
        claimAttempts++
        if (!state.alreadyClaimed) return {token:'lease', domain:id}
      },
      current:() => state.master && state.enabled && state.current,
      finish(_lease: unknown, outcome: string) { finished.push(outcome); state.found = false },
    }},
  }
  const stop = registerConsolidation(memory as unknown as ProjectMemory, sdk, {
    idleMs:2, intervalMs:options.intervalMs ?? 60_000, timeoutMs:options.timeoutMs ?? 1000, checkMs:3,
  })
  t.after(stop)
  const event = (type = 'turn/end', kind = 'completed', seq = 1) => hooks.get('session/event')?.(session,
    { type, seq, data:{turn:1, reason:{kind}} } satisfies HostEvent)
  const settings = () => hooks.get('project-memory/consolidation-settings-changed')?.()
  return { state, route, domain, event, settings, requests, finished, session, stop, scans:() => scans, claimAttempts:() => claimAttempts }
}

async function until(check: () => boolean) {
  for (let i = 0; i < 150 && !check(); i++) await delay(5)
  assert.ok(check())
}

test('switching on an idle session compares only minimal same-project memory fields', async t => {
  const f = fixture(t)
  f.event()
  await delay(15)
  assert.equal(f.scans(), 0)
  assert.equal(f.requests.length, 0)
  f.state.enabled = true
  f.settings()
  await until(() => f.finished.length === 1)
  const [request] = f.requests
  assert.equal(request.provider, 'local')
  assert.equal(request.model, 'classifier')
  assert.equal(request.reasoningEffort, undefined)
  assert.ok(!('tools' in request))
  assert.equal(request.messages[0].source.kind, 'project-memory-consolidation')
  const payload = request.messages[0].content[0].text
  assert.doesNotMatch(payload, /mem-[AB]|user_quote|PRIVATE SOURCE|session|rev/)
  assert.deepEqual(Object.keys(JSON.parse(payload).left).sort(),
    ['action','exceptions','kind','paths','subject','topic','usage','when'])
  assert.deepEqual(f.finished, ['duplicate'])
})

test('an idle host waits for an available pair and skips work already claimed elsewhere', async t => {
  const f = fixture(t, {intervalMs:15})
  f.state.enabled = true
  f.state.master = false
  f.event()
  await delay(8)
  assert.equal(f.scans(), 0)
  f.state.master = true
  f.state.found = false
  await until(() => f.scans() > 0)
  f.state.found = true
  f.state.alreadyClaimed = true
  await until(() => f.claimAttempts() > 0)
  assert.equal(f.requests.length,0)
  f.state.alreadyClaimed = false
  await until(() => f.finished.length === 1)
  assert.equal(f.requests.length,1)
})

test('subagents, read-only or new turns and a changed route cannot dispatch through an old session', async t => {
  const f = fixture(t)
  f.state.enabled = true
  f.session.header.origin = 'subagent'; f.event()
  f.session.header.origin = undefined; f.state.writable = false; f.event()
  f.state.writable = true; f.event('turn/end', 'cancelled')
  f.event(); f.event('turn/start')
  await delay(12)
  assert.equal(f.requests.length,0)
  f.event(); f.route.provider = 'different-provider'
  await delay(12)
  assert.equal(f.requests.length,0)
  f.event(); f.domain.cwd = '/another-project'
  await delay(12)
  assert.equal(f.requests.length,0)
})

test('an external setting change cancels an uncooperative adapter and discards its late result', async t => {
  let release!: () => void
  const f = fixture(t, { gate:new Promise<void>(resolve => { release = resolve }) })
  f.state.enabled = true
  f.event()
  await until(() => f.requests.length === 1)
  f.state.enabled = false
  await until(() => f.finished.length === 1)
  assert.ok(f.requests[0].signal.aborted)
  assert.deepEqual(f.finished, ['stale'])
  release()
  await delay(10)
  assert.equal(f.finished.length,1)
})

test('malformed classifications fail without producing a suggestion', async t => {
  const f = fixture(t, {reply:'{"decision":"duplicate","merge":true}'})
  f.state.enabled = true; f.event()
  await until(() => f.finished.length === 1)
  assert.deepEqual(f.finished, ['failed'])
})

test('timeouts mark a run as failed even when the provider never resolves', async t => {
  const f = fixture(t, {gate:new Promise<void>(() => {}), timeoutMs:15})
  f.state.enabled = true; f.event()
  await until(() => f.finished.length === 1)
  assert.ok(f.requests[0].signal.aborted)
  assert.deepEqual(f.finished, ['failed'])
})

test('a preparation failure skips dispatch and supported off mode limits generation', async t => {
  const failed = fixture(t, {prepareError:true})
  failed.state.enabled = true; failed.event()
  await until(() => failed.finished.length === 1)
  assert.deepEqual(failed.finished, ['failed'])
  assert.equal(failed.requests.length,0)
  const supported = fixture(t, {supportsOff:true, reply:'{"decision":"distinct"}'})
  supported.state.enabled = true; supported.event()
  await until(() => supported.finished.length === 1)
  assert.equal(supported.requests[0].reasoningEffort, 'off')
  assert.deepEqual(supported.finished, ['distinct'])
})
