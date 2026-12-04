import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'

export const modelLanguages = ['en', 'zh'] as const
export type ModelLanguage = (typeof modelLanguages)[number]
export const language = (text: string): ModelLanguage => /\p{Script=Han}/u.test(text) ? 'zh' : 'en'
// Mixed queries can search both installed monolingual indexes. Each query vector
// is compared only to passages encoded by that same model.
export function queryLanguages(text: string): ModelLanguage[] {
  return modelLanguages.filter(lang => lang === 'zh' ? /\p{Script=Han}/u.test(text) : /\p{Script=Latin}/u.test(text))
}
export const encoderId = (language: 'en' | 'zh') =>
  language === 'zh' ? 'bge-small-zh-v1.5/int8/75c43b06/cls-v1' : 'bge-small-en-v1.5/int8/ea104dac/cls-v1'

export interface Encoder {
  readonly languages?: readonly ModelLanguage[]
  encode(lang: 'en' | 'zh', texts: string[]): Promise<Float32Array[]>
  close(): void
}

function installedModels() {
  const require = createRequire(import.meta.url)
  const models: Partial<Record<ModelLanguage, string>> = {}
  let worker: URL | undefined
  for (const lang of modelLanguages) {
    try {
      const manifest = require.resolve(`dsh-memory-bond-model-${lang}/package.json`)
      const fromModel = createRequire(manifest)
      fromModel.resolve('./model.onnx')
      fromModel.resolve('./vocab.txt')
      const entry = fromModel.resolve('dsh-memory-bond-onnx/worker.mjs')
      models[lang] = pathToFileURL(manifest).href
      worker ??= pathToFileURL(entry)
    } catch {
      // An absent model or its runtime leaves this language on the FTS path.
    }
  }
  return { models, worker }
}
// A stalled WASM call (not a crash) would otherwise wait forever: nothing but this deadline
// settles the pending request, and the worker's queue is strictly sequential,
// so every later call on the same worker would starve behind it too.
const encodeDeadlineMs = 10_000
// Frees the ONNX runtime and loaded model (hundreds of MB) once nothing has asked for an
// embedding in a while; the next encode() call pays the cold-start cost again on demand.
const idleUnloadMs = 5 * 60_000

/** Lazily own one inference worker. No installation, network or external executable on the search path. */
export class SentenceEncoder implements Encoder {
  private worker?: Worker
  private serial = 0
  private pending = new Map<
    number,
    { resolve: (vectors: Float32Array[]) => void; reject: (error: Error) => void }
  >()
  private idleTimer?: ReturnType<typeof setTimeout>
  readonly languages: readonly ModelLanguage[]
  private readonly models?: Partial<Record<ModelLanguage, string>>
  private readonly workerUrl?: URL
  private readonly deadlineMs: number
  private readonly idleMs: number

  constructor(workerUrl?: URL, deadlineMs = encodeDeadlineMs, idleMs = idleUnloadMs) {
    if (workerUrl) {
      this.workerUrl = workerUrl
      this.languages = modelLanguages
    } else {
      const { models, worker } = installedModels()
      this.models = models
      this.workerUrl = worker
      this.languages = modelLanguages.filter(lang => models[lang])
    }
    this.deadlineMs = deadlineMs
    this.idleMs = idleMs
  }
  private start() {
    const worker = new Worker(this.workerUrl!, { execArgv: [], workerData: this.models })
    this.worker = worker
    worker.on('message', (m: { id: number; vectors?: Float32Array[]; error?: string }) => {
      const pending = this.pending.get(m.id)
      if (!pending) return
      this.pending.delete(m.id)
      if (m.vectors) pending.resolve(m.vectors)
      else pending.reject(new Error('embedding_unavailable'))
      if (!this.pending.size) {
        worker.unref()
        this.scheduleIdleUnload(worker)
      }
    })
    const stopped = () => {
      if (this.worker !== worker) return
      this.worker = undefined
      clearTimeout(this.idleTimer)
      for (const request of this.pending.values()) request.reject(new Error('embedding_unavailable'))
      this.pending.clear()
    }
    worker.once('error', stopped)
    worker.once('exit', stopped)
    return worker
  }
  private scheduleIdleUnload(worker: Worker) {
    clearTimeout(this.idleTimer)
    if (!(this.idleMs > 0) || !Number.isFinite(this.idleMs)) return
    this.idleTimer = setTimeout(() => {
      // Only this exact worker, and only if nothing started using it again meanwhile.
      if (this.worker === worker && !this.pending.size) void worker.terminate()
    }, this.idleMs)
    this.idleTimer.unref?.()
  }
  encode(lang: 'en' | 'zh', texts: string[]) {
    if (!this.languages.includes(lang)) return Promise.reject(new Error('embedding_unavailable'))
    clearTimeout(this.idleTimer)
    const worker = this.worker ?? this.start(),
      id = ++this.serial
    worker.ref()
    return new Promise<Float32Array[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        // The worker received this request but never answered it: replace the worker so a
        // stalled inference call doesn't starve every request queued behind it forever, not
        // just this one. The 'exit' handler above settles this and every other pending request.
        if (this.worker === worker) void worker.terminate()
      }, this.deadlineMs)
      timer.unref?.()
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer)
          resolve(v)
        },
        reject: (e) => {
          clearTimeout(timer)
          reject(e)
        },
      })
      worker.postMessage({ id, lang, texts })
    })
  }
  close() {
    clearTimeout(this.idleTimer)
    if (this.worker) void this.worker.terminate()
  }
}
