import test from 'node:test'
import assert from 'node:assert/strict'
import { registerAnswerCitations } from '../client/answer-citations.js'

const prefix = 'about:blank#dsh-memory-source-'
const refs = [prefix + '0123456789', prefix + '123456789a', prefix + 'aaaaaaaaaa']
const row = (citationTarget, seq) => ({citationTarget, id:'same-rule', rev:1, scope:'profile',
  evidence:'verified_user_quote', quote:'source ' + seq, source:{session_id:'origin', seq, turn:3, start:0, end:8}})
const flush = () => new Promise(resolve => setImmediate(resolve))

// Simulate the host projections and its native Markdown anchors. The listener
// and observer under test are the same ones included in the single client bundle.
function fixture(t) {
  const elements = []
  const listeners = new Map()
  const subscriptions = new Set()
  const chat = {getAttribute:() => 'current'}
  const calls = [], opened = []
  const f = {sources:[row(refs[0], 12), row(refs[1], 45)], availability:'available',
    view:{context:{projectKey:'p'}, ready:true, memoryEnabled:true, version:1}, calls, opened}
  const seat = {kind:'assistant-step', key:'answer', closest:() => chat,
    getAttribute(name) { return name === 'data-chat-node-key' ? this.key : this.kind },
    contains:anchor => anchor.isConnected}
  const selectorMatch = anchor => anchor.getAttribute('href')?.startsWith(prefix) ||
    anchor.hasAttribute('data-memory-citation-inactive') || anchor.hasAttribute('data-memory-answer-citation')
  function anchor(href, pending = false) {
    const attrs = new Map([['href', href]])
    const element = {nodeType:1, isConnected:true, pending, seat,
      querySelectorAll:() => [], matches:() => !!selectorMatch(element),
      getAttribute:key => attrs.get(key) ?? null, hasAttribute:key => attrs.has(key),
      setAttribute:(key, value) => attrs.set(key, value), removeAttribute:key => attrs.delete(key),
      closest(selector) {
        if (selector === '[data-chat-node-key]') return this.seat
        if (selector === '[data-text-interaction-source]') return this.pending ? null : this
        if (selector.startsWith('[data-streaming]')) return this.excluded ? this : null
        if (selector.startsWith('a[') && selectorMatch(this)) return this
        return null
      }}
    elements.push(element)
    return element
  }
  const body = {nodeType:1, matches:() => false, querySelectorAll:() => elements.filter(selectorMatch), append() {}}
  const doc = {body, head:{append() {}}, createElement:() => ({setAttribute() {}, remove() {}}),
    addEventListener:(key, handler) => listeners.set(key, handler), removeEventListener:key => listeners.delete(key)}
  let observe
  class Observer {
    constructor(callback) { observe = callback }
    observe() {}
    disconnect() {}
  }
  const originals = {document:globalThis.document, MutationObserver:globalThis.MutationObserver}
  Object.assign(globalThis, {document:doc, MutationObserver:Observer})
  const node = {kind:'assistant-step', anchorSeq:2, data:{status:'settled', finalNode:{messageId:'m', seq:28}}}
  const target = {subscribe:() => () => {}, getSnapshot:() => ({nodes:new Map([['answer', node]])})}
  let cleanup, availabilityChanged
  const ctx = {effect:run => { cleanup = run() }, sessions:{using:(id, options, cb) => cb({binding:{sessionId:id}})},
    uiConversation:{binding:() => ({target:() => target})}}
  const ctl = {getSnapshot:() => f.view, subscribe:fn => { subscriptions.add(fn); return () => subscriptions.delete(fn) },
    async call(method, args) { calls.push([method,args]); return {sources:f.defer ? await f.defer.promise : f.sources} }}
  registerAnswerCitations(ctx, key => key, () => ctl, (...args) => opened.push(args),
    () => f.availability, changed => { availabilityChanged = changed; return () => {} })
  t.after(() => {
    cleanup()
    for (const [key, value] of Object.entries(originals)) {
      if (value === undefined) delete globalThis[key]
      else globalThis[key] = value
    }
  })
  return Object.assign(f, {anchor, scan:() => observe([{type:'attributes', target:body}]),
    changed:() => { for (const fn of subscriptions) fn() }, availabilityChanged,
    click(element, type = 'click', button = 0) {
      const event = {type, button, target:element, preventDefault() { this.prevented = true }, stopImmediatePropagation() {}}
      listeners.get(type)(event)
      return !!event.prevented
    }})
}

test('native answer links bind once per final message, dispatch their own source and leave other URLs alone', async t => {
  const f = fixture(t)
  const [a,b,unknown] = refs.map(target => f.anchor(target))
  const ordinary = f.anchor('https://example.org/')
  assert.equal(f.click(a), true) // Newly rendered, before the observer authenticated it.
  f.scan()
  assert.equal(a.hasAttribute('href'), false)
  await flush()
  assert.equal(f.calls.length, 1)
  assert.deepEqual(f.calls[0], ['answer-sources',{answerSeq:28, expectedContext:f.view.context}])
  assert.ok(a.hasAttribute('data-memory-answer-citation') && b.hasAttribute('data-memory-answer-citation'))
  assert.equal(unknown.hasAttribute('href'), false)
  for (const type of ['contextmenu','dragstart','auxclick']) assert.equal(f.click(b, type, 1), true)
  assert.equal(f.click(ordinary), false)
  assert.equal(f.click(b), true)
  await flush()
  assert.deepEqual(f.opened, [[f.sources[1].source,'source 45']])
  assert.equal(f.calls.length, 2)
})

test('streaming, non-assistant and reasoning content stays text, then a finalized prose link reauthorizes', async t => {
  const f = fixture(t)
  const anchor = f.anchor(refs[0], true)
  f.scan()
  await flush()
  assert.equal(anchor.hasAttribute('href'), false)
  anchor.pending = false
  anchor.seat.kind = 'user'
  f.scan()
  anchor.seat.kind = 'assistant-step'
  anchor.excluded = true
  f.scan()
  assert.equal(f.calls.length, 0)
  anchor.excluded = false
  f.scan()
  await flush()
  assert.equal(anchor.getAttribute('href'), refs[0])
  f.availability = 'archived'
  f.availabilityChanged()
  assert.equal(anchor.hasAttribute('href'), false)
  f.availability = 'available'
  f.availabilityChanged()
  f.sources = [{...f.sources[0], evidence:'retained_quote'}]
  f.click(anchor)
  await flush()
  assert.deepEqual(f.opened, [])
  assert.equal(anchor.hasAttribute('href'), false)
})

test('an in-flight click cannot navigate after a view is disabled, and duplicate targets fail closed', async t => {
  const f = fixture(t)
  const anchor = f.anchor(refs[0])
  f.scan()
  await flush()
  const deferred = Promise.withResolvers()
  f.defer = deferred
  f.click(anchor)
  f.view = {...f.view, memoryEnabled:false}
  f.changed()
  deferred.resolve(f.sources)
  await flush()
  assert.equal(anchor.hasAttribute('href'), false)
  assert.deepEqual(f.opened, [])
  f.defer = undefined
  f.sources.push({...f.sources[0], id:'conflicting'})
  f.view = {...f.view, memoryEnabled:true, version:2}
  f.changed()
  await flush()
  assert.equal(anchor.hasAttribute('href'), false)
})
