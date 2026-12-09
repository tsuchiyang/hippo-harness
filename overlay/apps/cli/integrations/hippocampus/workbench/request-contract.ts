/** Hippo-owned description of one physical generation. No native session or provider SDK types cross this boundary. */
import {createHash} from 'node:crypto'
import type { ClientRequest } from 'node:http'
import type {Charge} from './continuity.ts'
import type {FinalWireBody,WirePrefixTelemetry} from './wire-telemetry.ts'
import type {RecoveryCallProof,RecoveryResultProof} from './recovery-attribution.ts'

export type AdmissionDecision = 'ALLOW' | 'DENY' | 'ROTATE_WINDOW' | 'WAIT_FOR_APPROVAL' | 'FAIL_CLOSED'
export type RequestBinding = 'legacy' | 'h2'
export type RequestStage = 'admitted' | 'dispatched' | 'settled' | 'unknown'
export interface RequestIdentity {
  taskId: string
  taskOwnerAgentId: string
  agentId: string
  windowId: string
  generation: number
  actor: string
  sessionId: string
  turn: number
  step: number
  iteration: number
}
export interface WireRequest {
  provider: string
  model: string
  effort: string | null
  thinkingBudget?: number
  mediaInput?: true
  bytes: number
  sha256: string
  toolsSha256: string
  messagesSha256: string
  output: number
  input: number
  headerSha256?: string
  sessionHeaderSha256?: string
  countSource: 'provider' | 'provider-upper' | 'utf8-bound'
}
export type UsageProvenance='explicit'|'missing'|'sdk-default'
export interface UsageBucketProvenance {
  cached:UsageProvenance
  cacheWrite:UsageProvenance
  cacheWrite30m:UsageProvenance
  cacheWrite12h:UsageProvenance
  reasoning:UsageProvenance
}
export interface UsageReceipt {
  responseId?: string
  responseModel?: string
  providerEffort?: string
  input: number
  output: number
  cached?: number
  reasoningTokens?: number
  cacheWriteTokens?: number
  cacheWrite30m?: number
  cacheWrite12h?: number
  usageProvenance?:UsageBucketProvenance
  wireIn?: number
  wireOut?: number
}
/** The certified deployment declares these ancillary endpoints unbilled. Retain their own wire and outcome. */
export interface ProviderAuxiliary {
  id:string
  attemptId:string
  requestId:string
  windowId:string
  actor:string
  kind:'count'|'files'
  method:string
  url:string
  bytes:number
  sha256:string
  stage:'dispatched'|'response'|'unknown'
  dispatchedAt:string
  status?:number
  responseSha256?:string
  providerRequestId?:string
}
export function pendingFileWrites(items:ProviderAuxiliary[]|undefined) {
  return (items??[]).filter(a=>a.kind==='files'&&a.method!=='GET'&&a.stage!=='response').map(a=>a.id)
}
/** Amount that a further paid send must leave covered, in the billing ledger's fixed-point units. */
export function liabilityNano(c:Charge) {
  if(c.state==='observed'&&c.attempt?.costStatus!=='unknown'&&c.attempt?.usageStatus!=='unknown'&&c.estimatedNano!==undefined)return c.estimatedNano
  return c.maximumNano??(c.local?0:undefined)
}

export interface RequestAttempt extends RequestIdentity {
  stage: RequestStage
  requestId: string
  wire: WireRequest
  auxiliary?:true
  prefixTelemetry?:WirePrefixTelemetry
  usageProvenance?:UsageBucketProvenance
  recoveryCalls?:RecoveryCallProof[]
  recoveryCallsComplete?:boolean
  recoveryResults?:RecoveryResultProof[]
  recoveryResultsComplete?:boolean
  capacity?: number
  dispatchedAt?: string
  responseStatus?: number
  providerRequestId?: string
  reason?: string
  retryAllowed?: boolean
  pricing?: import('./model-price.ts').ModelPrice
  partialUsage?: {id?:string;model?:string;regular?:number;output?:number;cached?:number;writes?:number}
  unsettledReceipt?: UsageReceipt
  usageStatus?: 'unknown'
  costStatus?: 'unknown'
  receipt?: UsageReceipt
  estimate?: number
}
export interface DispatchPermit {
  readonly id: string
  dispatch(final: WireRequest, observed?:FinalWireBody): TransportWrite | void
}
/** Holds peer inbox publication until the transport writes its body or terminates. */
export interface TransportWrite {
  sent(): void
  close(): void
}
/** The finish event means the complete HTTP body has been handed to the transport. */
export function openHttpWrite(start: () => ClientRequest, write: TransportWrite | void) {
  try {
    const req = start()
    if (write) {
      req.once('finish', () => {
        try { write.sent() } catch (error) { req.destroy(error as Error) }
      })
      req.once('close', write.close)
    }
    return req
  } catch (error) {
    write?.close()
    throw error
  }
}
export interface GenerationGate {
  readonly orderedPeerWrite?: boolean
  admit(wire: WireRequest): DispatchPermit
  fail(error: unknown, traffic?: {sent:number;received:number;measured:boolean}): void
  observe(response: unknown, bytes: {sent:number;received:number;measured:boolean}): void
}
export const wireHash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
export type GenerationHandoff = {window:string;generation:number} & (
  {kind:'overflow'} | {kind:'owner';goal:number;chargeId:string;logical:string;nextGoal:number;inputId:string})
export function pendingGeneration(charges: Charge[], rollback=false, nextUserInput?:string, logical?:string,
  handoff?:GenerationHandoff) {
  return charges.filter(c=>{
    const attempt=c.attempt
    if(!attempt)return false
    if(c.state==='reserved')return rollback
    if(attempt.stage!=='unknown')return false
    // A live handoff permits the new generation while preserving the dispatched request's liability.
    if(handoff && attempt.retryAllowed && attempt.dispatchedAt && !attempt.auxiliary && c.actor==='main' && attempt.actor==='main' &&
        c.window===handoff.window && attempt.windowId===handoff.window && attempt.generation===handoff.generation){
      if(handoff.kind==='overflow' && attempt.reason==='CONTEXT_WINDOW_EXCEEDED')return false
      if(handoff.kind==='owner' && attempt.reason==='WINDOW_RETIRED' && c.goal===handoff.goal &&
          c.id===handoff.chargeId && attempt.requestId===handoff.logical)return false
    }
    return rollback || !attempt.retryAllowed && (attempt.requestId===logical || !nextUserInput || !c.end || nextUserInput<=c.end)
  }).map(c=>c.id)
}
export function applyUsage(charge: Charge) {
  const a = charge.attempt!
  if (!a.receipt) return
  Object.assign(charge,a.receipt)
  if (a.estimate !== undefined) charge.estimatedNano = a.estimate
  charge.state = 'observed'
  a.stage = 'settled'
  charge.end ??= new Date().toISOString()
}
