import type { Host } from './host.ts'
import { StoreError } from './store.ts'

interface TextBlock { type: string; text?: string }
interface Chunk { type: string; reason?: { kind: string } }
export interface ReviewSdk {
  createUserMessage(value: object): unknown
  BlockAssembler: new () => { push(chunk: Chunk): void; blocks(): TextBlock[] }
}

interface ReviewRequest {
  provider: string; model: string; system: string; messages: unknown[]; maxTokens: number
  signal: AbortSignal; reasoningEffort?: string
}
/** A side request through the active DSH route. It has no tools and creates no session turn. */
export async function reviewText(llm: {stream(request: ReviewRequest): AsyncIterable<Chunk>},
  sdk: ReviewSdk, request: ReviewRequest) {
  request.signal.throwIfAborted()
  const assembler = new sdk.BlockAssembler()
  let stopped = false
  for await (const chunk of llm.stream(request)) {
    request.signal.throwIfAborted()
    assembler.push(chunk)
    if (chunk.type === 'finish') stopped = chunk.reason?.kind === 'stop'
  }
  const blocks = assembler.blocks()
  if (!stopped || blocks.some(block => block.type !== 'text' && block.type !== 'reasoning'))
    throw new Error('incomplete_model_result')
  return blocks.filter(block => block.type === 'text').map(block => block.text ?? '').join('')
}

// Keep an adapter that ignores abort from holding a foreground tool or committing a late reply.
export async function compareWithModel(memory: {ctx: Host}, sdk: ReviewSdk | undefined, route: {provider: string; model: string} | undefined,
  kind: string, system: string, input: unknown, caller: AbortSignal, maxTokens: number, authorized: () => void,
  onRequest?: () => void) {
  const signal = AbortSignal.any([caller, AbortSignal.timeout(30_000)])
  const llm = memory.ctx.get('llm')
  if (!sdk || !route || !llm?.stream) throw new StoreError('model_review_unavailable')
  signal.throwIfAborted()
  let stop!: () => void
  const cancelled = new Promise<never>((_, reject) => {
    stop = () => reject(new StoreError('model_review_unavailable'))
    signal.addEventListener('abort', stop, { once: true })
  })
  const run = async () => {
    const prepared = await llm.prepareCall?.({ ...route, maxTokens }, signal,
      (controls: object, info: { reasoning?: { efforts: { id: string }[] } }) =>
        info.reasoning?.efforts.some(e => e.id === 'off') ? { ...controls, reasoningEffort: 'off' } : controls)
    signal.throwIfAborted()
    authorized()
    onRequest?.()
    return reviewText(prepared ?? llm, sdk, { ...route, maxTokens, ...prepared?.config, system, signal,
      messages: [sdk.createUserMessage({ source: { kind }, content: [{ type: 'text', text: JSON.stringify(input) }] })] })
  }
  try { return await Promise.race([run(), cancelled]) }
  finally { signal.removeEventListener('abort', stop) }
}
