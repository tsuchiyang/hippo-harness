/** Model dispatch and audit types shared by the controller and adapters. */
import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions, StreamChunk, ToolCallId, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'

/** A dispatch admitted by the local model gateway. */
export interface RequestRecord {
  index: number
  purpose: string
  afterFinish: boolean
  prompt?: number
  input?: number
  cached?: number
  output?: number
  outcome?: 'complete' | 'failed' | 'aborted'
  elapsedMs?: number
}

/** Evidence observed at the model adapter, excluding message text. */
export interface RequestAudit {
  requests: RequestRecord[]
  firstProvider: { purpose: string; capsule: boolean; priorTask: boolean; priorProviderReplayOrLog: boolean; messageRoles: string[] } | null
  first: { capsule: boolean; priorTask: boolean; priorToolOrAssistant: boolean; priorProviderReplayOrLog: boolean;
    baseSha256: string; messageRoles: string[] } | null
  occupied: number | null
  lateToolDenied: boolean
  backgroundScratchChanged: boolean
  duplicateDenied: number
  elapsedMs: number | null
}

/** Allowed test-only faults; production composition does not load the fixture. */
export type Scenario = 'normal' | 'rotate' | 'queued' | 'ordinary' | 'bad-finish' | 'bad-flush' | 'mismatch' | 'interrupt' | 'hard-cap' | 'finish-cap' | 'finish-equal' | 'compact'

/** The single task whose Session may request inference now. */
export interface ModelAttempt {
  attemptId: string
  taskId: string
  taskKey: string
  marker: string
  prompt: string
  baseSha256: string
  sessionId: SessionId
  cold: boolean
  allowedContext: number
  contextWindow: number
  maxRequests: number
  reserve: number
  phase: 'run' | 'resume'
  scenario: Scenario
  audit: RequestAudit
  sealed: boolean
  blocked?: string
}

/** Scope the adapter to the current task. */
export interface HarnessModel {
  readonly route: { provider: string; model: string }
  observe(attempt: ModelAttempt | undefined): void
  dispose?(): void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    hippocampusFixtureModel?: HarnessModel
  }
}

/** Generate text chunks for one native assistant response. */
export function textChunks(text: string): StreamChunk[] {
  return [{ type: 'block-start', index: 0, blockType: 'text' }, { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } }]
}

/** Preserve the wire call identity and exact JSON arguments. */
export function callChunks(index: number, id: string, name: string, args: string): StreamChunk[] {
  const callId = id as ToolCallId
  return [{ type: 'block-start', index, blockType: 'tool-call' },
    { type: 'tool-call-delta', index, id: callId, name, argumentsDelta: args },
    { type: 'block-end', index, block: { type: 'tool-call', id: callId, name, arguments: args } }]
}

/** Count disjoint DSH usage buckets in the active context, not cumulative billing. */
export function occupied(usage: TokenUsage): number {
  return usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) + usage.outputTokens
}

/** Read the pre-forward envelope without persisting model-visible text. */
export function observeEnvelope(attempt: ModelAttempt, options: GenerateOptions<string>) {
  if (options.sessionId !== attempt.sessionId) throw new Error('MODEL_SESSION_MISMATCH')
  const transcript = JSON.stringify(options.messages)
  const roles = options.messages.map(message => message.role)
  const purpose = options.purpose ?? 'conversation'
  const current = options.messages.some(message => message.role === 'user'
    && message.content.some(block => block.type === 'text' && block.text === attempt.prompt))
  const priorTask = options.messages.some(message => message.role === 'user'
    && message.content.some(block => block.type === 'text' && (block.text.startsWith('[HPC_CAPSULE:') || block.text.startsWith('[HPC_TASK:')) && block.text !== attempt.prompt))
  const priorToolOrAssistant = roles.some(role => role === 'assistant' || role === 'tool')
  const priorProviderReplayOrLog = /HPC_PROVIDER_REPLAY|HPC_SESSION_LOG|HPC_COMPACTION_SUMMARY/u.test(transcript)
  if (!attempt.audit.firstProvider) {
    attempt.audit.firstProvider = { purpose, capsule: current, priorTask, priorProviderReplayOrLog, messageRoles: roles }
    if (attempt.cold && (purpose !== 'conversation' || !current || priorTask || priorToolOrAssistant || priorProviderReplayOrLog)) {
      throw new Error('COLD_REQUEST_CONTAINS_HISTORY_OR_MISSING_CAPSULE')
    }
  }
  if (purpose === 'conversation' && !attempt.audit.first) {
    if (!current || options.tools?.map(tool => tool.name).sort().join(',') !== 'candidate_read,candidate_write,finish') {
      throw new Error('CAPSULE_OR_TOOL_SET_MISMATCH')
    }
    attempt.audit.first = { capsule: true, priorTask, priorToolOrAssistant, priorProviderReplayOrLog,
      baseSha256: attempt.baseSha256, messageRoles: roles }
  }
  return purpose
}

/** Register one controller-owned route and detach it when the run ends. */
export function bindModel(ctx: Context, route: HarnessModel['route'], adapter: Parameters<Context['llm']['registerAdapter']>[1],
                          observe: HarnessModel['observe']): HarnessModel {
  const dispose = ctx.llm.registerAdapter([route.provider], adapter)
  return { route, observe, dispose }
}
