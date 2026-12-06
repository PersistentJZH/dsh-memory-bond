// The small public DSH surface used by this plugin. Session payloads are a
// merge-extensible union owned by the individual DSH event providers.
export interface Message {
  id?: string
  role?: string
  source?: { kind?: string; callId?: string; outcome?: string; sections?: { name: string; text: string }[]; changes?: InstructionChange[] }
  content?: { type: string; text?: string }[]
}
interface InstructionChange {
  scope: string
  action: string
  path: string
  digest?: string
}
export interface HostEvent {
  type: string
  seq: number
  time?: number
  surfaceOp?: 'append' | { op: 'replace'; startSeq: number; endSeq: number }
  sourceEventSeqs?: number[]
  data: Message & {
    turn?: number
    step?: number
    refs?: { id: string; rev: number; bodyDigest: string }[]
    callId?: string
    message?: Message & { isError?: boolean; toolCallId?: string }
    name?: string
    arguments?: string
    error?: unknown
    cwd?: string
    sourceSeq?: number
    memoryGeneration?: number | null
    domainId?: string
    root?: string
    turnId?: string
    storeId?: string
    reason?: { kind: string }
  }
}
export interface Session {
  currentBatchPublication?: HostEvent
  id: string
  header: { cwd?: string; createdAt: number; origin?: string; parentSession?: string }
  inheritedEventCount: number
  snapshotEvents(): HostEvent[]
}
export type RecordEvent = (session: Session, type: string, data: object) => number
export interface Agent {
  id: string
  session: Session
  model?: { current(): { provider: string; model: string } | undefined }
}
export interface Execution {
  name: string
  agent?: Agent
  signal?: AbortSignal
  callId: string
  arguments: unknown
}
interface Command {
  name: string
  description: string
  recordInput: boolean
  input: { hint: string }
  handler(args: {
    agent: Agent
    rawInput: string
    commandId: string
  }): Promise<{ kind: 'success' | 'error'; text: string }>
}
export interface Host {
  agents: { get(id: string): Agent | undefined; list?(): Agent[] }
  workingDirectory: { get(session: Session): string; defaultDirectory?: string }
  systemPrompt: { section(value: object): void; context(value: object): void }
  tools: {
    register(value: object, options?: { when: (step?: { agent: Agent }) => boolean }): void
    include?(registry: { get(name: string, scope?: object): object | undefined; getAll(scope?: object): object[] }): void
    guard(fn: (exec: Execution) => string | undefined): unknown
  }
  // Cordis hook and optional service signatures vary by installed composition.
  emit(name: string, ...args: unknown[]): void
  on(name: string, listener: (...args: any[]) => any, options?: object): void
  get(name: string): any
  inject(services: string[], callback: (ctx: any) => any): unknown
  commands?: { register(command: Command): void }
  provide(name: string, value: unknown): void
  effect(dispose: () => () => void): void
  logger: { warn(message: string): void }
}

// 0.2.2 freezes registrations using a per-step predicate. 0.2.3 asks a
// registry for the definitions visible in an Agent (or preset) scope.
export function registerConditionalTool<T extends { name: string }>(ctx: Host, tool: T, visible: (agent?: Agent) => boolean) {
  if (typeof ctx.tools.include !== 'function') {
    ctx.tools.register(tool, { when: step => visible(step?.agent) })
    return
  }
  const available = (scope?: object) => visible(scope && 'session' in scope && 'id' in scope ? scope as Agent : undefined)
  ctx.tools.include({
    get: (name, scope) => name === tool.name && available(scope) ? tool : undefined,
    getAll: scope => available(scope) ? [tool] : [],
  })
}
export interface PluginConfig {
  promptLanguage?: 'en' | 'zh'
  nonGitRoots?: string[]
  maxRows?: number
  overflowHints?: boolean
  historyBudget?: number
  turnReviewBudget?: number
  historyDays?: number
  maxTokens?: number
}
export function messageText(message: Message | undefined) {
  return (message?.content ?? [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('\n')
}
