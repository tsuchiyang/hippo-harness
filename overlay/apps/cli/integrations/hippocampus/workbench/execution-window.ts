/** Hippo's task-facing execution boundary. The executor owns native resources until close resolves. */
import type { Message } from './state.ts'
import type { CapabilityContext } from './experience-state.ts'
import type { WindowDecision } from './window-policy.ts'
import type { WindowRuntimeContext } from './observation-controller.ts'
import type { RecoverabilityFingerprint, WindowSnapshot } from './window-snapshot.ts'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import {createHash} from 'node:crypto'
import {canonical} from './window-snapshot.ts'

/** The native input identity covers the Host request, destination and complete rendered content. */
export function ownerWindowMessageId(taskId:string,windowId:string,requestId:string,content:unknown){
  return 'hippo-owner-'+createHash('sha256').update(canonical([taskId,windowId,requestId,content])).digest('hex')
}

export interface CandidateCapabilities {
  fingerprint: RecoverabilityFingerprint
  capacity: number | null
}

export type WindowBinding = 'legacy' | 'h1'
export type WindowRollout = WindowBinding | 'rollback'

export interface WindowIdentity {
  taskId: string
  agentId: string
  windowId: string
  actor: string
  generation: number
}
export interface WindowMessage {
  from: 'assistant' | 'tool'
  sessionSeq?: number
  streamId?: string
  streaming?: boolean
  text: string
  toolCallId?: string
  output?: string
  failed?: boolean
}
export interface WindowMail {
  handoff?:import('./handoff.ts').Handoff
  id: string
  sender: string
  senderWindow: string
  type: string
  correlation: string
  replyTo?: string
  text: string
  artifact?: {path: string; sha256: string; bytes: number}
}
export interface WindowRequest {
  identity: WindowIdentity
  context?: WindowRuntimeContext
  selectedPermission?(preset:string):void
  projectMail?(mail: WindowMail): unknown
  resume: boolean
  contextGeneration: number
  handoff?: Readonly<Record<string, unknown>>
  cwd: string
  model?: string | undefined
  /** Task cancellation reaches native execution. Revocation fences new effects while admitted work drains. */
  signal: AbortSignal
  revoked: AbortSignal
  current(): boolean
  delegate(role: string, goal: string, signal: AbortSignal, files?: string[], delivery?:'receipt'): Promise<string>
  integrate(worker: string): Promise<string>
  inference(active: boolean): void
  rotate(decision: WindowDecision): void
  mode(active: boolean): void
  received?: ((id: string) => void) | undefined
}
export interface WindowEnd {
  kind: string
  error?: {message: string; code: string; status?: number; providerRetryAfterMs?: number; requestId?: string; offloadImages?: number}
  cancellation?: string
  cancellationDetail?: string
}
export interface WindowResult {
  identity: Readonly<WindowIdentity>
  sessionRef: string
  candidate: string
  end: WindowEnd
  cancelled: boolean
  toolJobRefs: string[]
  consumedMessageIds: string[]
}
export interface ExecutionWindow {
  rotationSnapshot?(): WindowSnapshot
  /** Re-read the authorized native tool set and route without submitting a model request. */
  candidateCapabilities?(): Promise<CandidateCapabilities>
  /** Native setup's first observation of this candidate, before it accepts input. */
  openingCapabilities?: CandidateCapabilities
  saveTranscript?(): void
  send(input: Pick<Message, 'text' | 'attachments' | 'attachmentText' | 'objective' | 'requestId' | 'chatOperation'> & {workingContext?: true}): void
  context(text: string): void
  command(line: string): Promise<string | undefined>
  setPlan(enabled: boolean): void
  learningCapabilities(): Promise<CapabilityContext>
  hasPeer(id: string): boolean
  sendPeer(mail: WindowMail): void
  whenIdle(): Promise<void>
  whenSettled?(): Promise<void>
  flush(): Promise<void>
  close(): Promise<void>
  result(): WindowResult
}
export interface ExecutionWindows {
  /** Only a real candidate-scoped authorization source may authorize a capacity upgrade before native creation. */
  prepareCandidate?(request:WindowRequest):Promise<CandidateCapabilities>
  /** Read the attachment store used by the native session under the current task's live permissions. */
  verifyCandidateAttachments?(signal:AbortSignal):Promise<Pick<RecoverabilityFingerprint,'verifiedAttachments'|'missingAttachments'>>
  inspectSession?(id: string): Promise<readonly SessionEvent[]>
  open(request: WindowRequest, publish: (message: WindowMessage) => void): Promise<ExecutionWindow>
  peerConsumed(window: string, id: string): Promise<boolean>
  defaultPreset(): string
  answerInteraction(id: string, body: Record<string, unknown>): void
}
