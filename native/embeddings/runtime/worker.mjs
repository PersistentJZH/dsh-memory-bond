// BGE WordPiece encoder. Model and vocabulary paths come from the locally installed language packs.
import { readFileSync } from 'node:fs'
import { parentPort, workerData } from 'node:worker_threads'
import * as ort from './ort.wasm.min.mjs'

ort.env.wasm.numThreads = 1
ort.env.wasm.proxy = false
ort.env.wasm.wasmPaths = { mjs: new URL('./ort-wasm-simd-threaded.mjs', import.meta.url).href }
ort.env.wasm.wasmBinary = readFileSync(new URL('./ort-wasm-simd-threaded.wasm', import.meta.url))
const models = new Map()
async function model(lang) {
  if (!['zh', 'en'].includes(lang)) throw Error('invalid_model')
  if (models.has(lang)) return models.get(lang)
  const base = new URL('./', workerData[lang])
  const words = readFileSync(new URL('vocab.txt', base), 'utf8').trimEnd().split(/\r?\n/u)
  const session = await ort.InferenceSession.create(readFileSync(new URL('model.onnx', base)), {
    executionProviders: ['wasm'],
  })
  const encoder = { session, vocab: new Map(words.map((word, id) => [word, id])) }
  models.set(lang, encoder)
  return encoder
}

function tokens(str, vocab) {
  const clean = str
    .replace(/\p{Script=Han}/gu, ' $& ')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
  const basic = clean.match(/[\p{L}\p{N}]+|[\p{P}\p{S}]/gu) ?? []
  const ids = [vocab.get('[CLS]')]
  for (const text of basic) {
    const chars = Array.from(text),
      parts = []
    let pos = 0
    while (pos < chars.length && chars.length <= 100) {
      let end = chars.length,
        id
      while (end > pos) {
        id = vocab.get((pos ? '##' : '') + chars.slice(pos, end).join(''))
        if (id !== undefined) break
        end--
      }
      if (id === undefined) break
      parts.push(id)
      pos = end
    }
    ids.push(...(pos === chars.length ? parts : [vocab.get('[UNK]')]))
    if (ids.length >= 255) break
  }
  ids.length = Math.min(ids.length, 255)
  ids.push(vocab.get('[SEP]'))
  return ids
}

async function encode({ lang, texts }) {
  const { session, vocab } = await model(lang)
  const rows = texts.map((text) => tokens(text, vocab))
  const width = Math.max(...rows.map((r) => r.length)),
    shape = [rows.length, width]
  const ids = new BigInt64Array(rows.length * width),
    mask = new BigInt64Array(ids.length)
  rows.forEach((r, i) =>
    r.forEach((n, j) => {
      ids[i * width + j] = BigInt(n)
      mask[i * width + j] = 1n
    }),
  )
  const result = await session.run({
    input_ids: new ort.Tensor('int64', ids, shape),
    attention_mask: new ort.Tensor('int64', mask, shape),
    token_type_ids: new ort.Tensor('int64', new BigInt64Array(ids.length), shape),
  })
  const tensor = result.last_hidden_state,
    dim = tensor.dims[2]
  const vectors = rows.map((_, i) => {
    const cls = tensor.data.slice(i * width * dim, i * width * dim + dim)
    const norm = Math.sqrt(cls.reduce((a, b) => a + b * b, 0))
    return cls.map((n) => n / (norm || 1))
  })
  tensor.dispose()
  return vectors
}
let queue = Promise.resolve()
parentPort.on('message', (message) => {
  queue = queue.then(async () => {
    try {
      const vectors = await encode(message)
      parentPort.postMessage(
        { id: message.id, vectors },
        vectors.map((v) => v.buffer),
      )
    } catch {
      parentPort.postMessage({ id: message.id, error: 'embedding_unavailable' })
    }
  })
})
