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
