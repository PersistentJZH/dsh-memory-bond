import test from 'node:test'
import assert from 'node:assert/strict'
import { sourceQuoteRange } from '../client/source-navigation.js'

// A minimal text-only DOM for verifying the range endpoints independently of layout.
function bubble(parts) {
  const nodes = parts.map(data => ({ data }))
  return { ownerDocument: {
    defaultView: { NodeFilter: { SHOW_TEXT: 4 } },
    createTreeWalker() {
      const iterator = nodes.values()
      return { nextNode: () => iterator.next().value }
    },
    createRange() {
      let first, last
      return {
        setStart(node, offset) { this.startContainer = node; this.startOffset = offset; first = nodes.indexOf(node) },
        setEnd(node, offset) { this.endContainer = node; this.endOffset = offset; last = nodes.indexOf(node) },
        toString() {
          return nodes.slice(first, last + 1).map((node, i) => node.data.slice(
            i === 0 ? this.startOffset : 0, first + i === last ? this.endOffset : undefined,
          )).join('')
        },
      }
    },
  } }
}

test('a repeated quote highlights its verified occurrence across the rendered text nodes', () => {
  const original = '📌 Keep the name. Appendix: Keep the name.'
  const quote = 'Keep the name'
  const start = original.lastIndexOf(quote)
  const element = bubble(['📌 Keep the name. Appendix: K', 'eep the ', 'name.'])
  const range = sourceQuoteRange(element, original, { start, end: start + quote.length }, quote)
  assert.equal(range.toString(), quote)
  assert.equal(range.startOffset, start)
  assert.equal(range.endContainer.data, 'name.')
  assert.equal(range.endOffset, 4)
})

test('a transformed bubble supports a unique excerpt and declines an ambiguous or invalid offset', () => {
  const quote = 'keep this'
  const original = 'Reference [doc]. Please keep this.'
  const start = original.indexOf(quote)
  const pos = { start, end: start + quote.length }
  assert.equal(sourceQuoteRange(bubble(['Reference document. Please keep this.']), original, pos, quote).toString(), quote)
  assert.equal(sourceQuoteRange(bubble(['keep this. keep this.']), original, pos, quote), undefined)
  assert.equal(sourceQuoteRange(bubble(['Only one visible: keep this.']), original + ' keep this.', pos, quote), undefined)
  assert.equal(sourceQuoteRange(bubble([original]), original, { ...pos, start: start - 1 }, quote), undefined)
})
