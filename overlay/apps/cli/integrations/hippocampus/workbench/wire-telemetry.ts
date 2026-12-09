/** In-memory final request sections and the numeric measurements allowed in a Hippo attempt. */
import type {GenerateOptions} from '@deepseek-ai/dsh-llm'
import type {Charge} from './continuity.ts'
import {desktopRequestBytes,object,type ChatRequest} from './model-route.ts'
import {wireHash,type UsageBucketProvenance,type WireRequest} from './request-contract.ts'
import type {ProviderProtocol} from './provider-wire.ts'

export type WireProtocol=ProviderProtocol|'local-chat'|'unknown'
export interface FinalWireBody {
  protocol:Exclude<WireProtocol,'unknown'>
  /** Read the body passed to the HTTP transport. Digest-only bridges omit this capability. */
  read():unknown
  beta?:true
}
interface LogicalMeasurements {
  instructionsBytes:number
  staticHeaderBytes:number
  historyPrefixBytes:number
  dynamicTailBytes:number
  projectedClosedReads:number
}
export interface LogicalPrefixSample extends LogicalMeasurements {
  instructionsDigest:string
  staticHeaderDigest:string
  historyPrefixDigest:string
}
export interface WirePrefixTelemetry {
  schemaVersion:1
  protocol:WireProtocol
  wireMessagesBytes?:number
  wireToolsBytes?:number
  prevAttemptId?:string
  idleGapMs?:number
  sameToolsOrder?:boolean
  wireMessagesLcpBytes?:number
  wireLcpRatio?:number
  logical?:Partial<LogicalMeasurements>&{
    replayedReasoningBytes?:number
    sameInstructions?:boolean
    sameStaticHeader?:boolean
    sameHistoryPrefix?:boolean
  }
}

// Identity-based transfer survives prepared-call option spreads without adding provider or session fields.
const assembled=new WeakMap<GenerateOptions['messages'],LogicalPrefixSample>()
const chats=new WeakMap<ChatRequest,{auxiliary:boolean;logical?:LogicalPrefixSample}>()
export function rememberLogical(messages:GenerateOptions['messages'],sample:LogicalPrefixSample) {
  assembled.set(messages,sample)
}
export function bindChatAssembly(chat:ChatRequest,options:Pick<GenerateOptions<string>,'messages'|'purpose'>) {
  const logical=assembled.get(options.messages)
  chats.set(chat,{auxiliary:Boolean(options.purpose),...(logical?{logical}:{})})
  return chat
}
/** A legacy compacted chat has a different history; retain only its purpose. */
export function inheritChatPurpose(chat:ChatRequest,original:ChatRequest) {
  const assembly=chats.get(original)
  if(assembly)chats.set(chat,{auxiliary:assembly.auxiliary})
}
export function chatAssembly(chat:ChatRequest) {return chats.get(chat)}

const validCount=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0
const sdkReports=new WeakMap<object,UsageBucketProvenance>()
export function usageCounters(raw:unknown) {
  const u=object(raw),ins=object(u?.prompt_tokens_details),outs=object(u?.completion_tokens_details),ttl=object(ins?.cache_write_tokens_details)
  return {cached:ins?.cached_tokens,cacheWriteTokens:ins?.cache_write_tokens,cacheWrite30m:ttl?.ttl_30m_tokens,
    cacheWrite12h:ttl?.ttl_12h_tokens,reasoningTokens:outs?.reasoning_tokens}
}
export function usageBucketProvenance(raw:unknown):UsageBucketProvenance {
  const usage=object(raw),sdk=usage&&sdkReports.get(usage)
  if(sdk)return sdk
  const c=usageCounters(raw),source=(value:unknown)=>validCount(value)?'explicit':'missing'
  return {cached:source(c.cached),cacheWrite:source(c.cacheWriteTokens),cacheWrite30m:source(c.cacheWrite30m),
    cacheWrite12h:source(c.cacheWrite12h),reasoning:source(c.reasoningTokens)}
}
/** Legacy SDK aggregation lacks the original fields. The marker is never accepted from provider JSON. */
export function markSdkUsage<T extends object>(usage:T,cached:unknown,writes:unknown):T {
  sdkReports.set(usage,{cached:validCount(cached)?'sdk-default':'missing',cacheWrite:validCount(writes)?'sdk-default':'missing',
    cacheWrite30m:'missing',cacheWrite12h:'missing',reasoning:'missing'})
  return usage
}

function jsonBytes(value:unknown) {return Buffer.byteLength(JSON.stringify(value),'utf8')}
/** Sum UTF-8 compact JSON bytes of actual assistant reasoning values/blocks, including native signatures. */
function replayedReasoning(protocol:WireProtocol,messages:unknown[]) {
  let bytes=0
  for(const item of messages) {
    const m=object(item)
    if(!m)continue
    if(protocol==='openai-responses') {
      if(m.type==='reasoning')bytes+=jsonBytes(m)
    }else if(protocol==='google-generative-ai') {
      if(m.role==='model'&&Array.isArray(m.parts))for(const part of m.parts) {
        const b=object(part)
        if(b?.thought===true)bytes+=jsonBytes(b)
        else if(typeof b?.thoughtSignature==='string')bytes+=jsonBytes(b.thoughtSignature)
      }
    }else if(m.role==='assistant') {
      for(const key of ['reasoning_content','reasoning','reasoning_text','reasoning_details'])if(m[key]!=null)bytes+=jsonBytes(m[key])
      if(Array.isArray(m.content))for(const block of m.content) {
        const b=object(block)
        if(['thinking','redacted_thinking','reasoning'].includes(String(b?.type)))bytes+=jsonBytes(b)
      }
    }
  }
  return bytes
}

interface WireAnchor {
  id:string
  at:number
  route:string
  messages:Buffer
  toolsDigest:string
  logical?:LogicalPrefixSample
}
/** Main ordinals cover one window across resumes. A pre-telemetry main charge makes its exact ordinal unknown. */
function nextSequence(charges:readonly Charge[],window:string,id:string,last:number) {
  let latest=last
  for(const c of charges) {
    if(c.id===id||c.window!==window||c.actor!=='main'||c.attempt?.auxiliary||c.attempt?.stage==='admitted')continue
    if(!validCount(c.windowSeq)||c.windowSeq<1)return
    latest=Math.max(latest,c.windowSeq)
  }
  return latest<Number.MAX_SAFE_INTEGER?latest+1:undefined
}
function lcp(a:Buffer,b:Buffer) {
  const limit=Math.min(a.length,b.length)
  let i=0
  while(i<limit&&a[i]===b[i])i++
  return i
}
/** A scope owns at most one previous normalized message section. Commit only after the dispatch transaction succeeds. */
export class WindowWireHistory {
  private previous:WireAnchor|undefined
  private activated:number|undefined
  private sequence=0
  private retired=false
  private revokeSignal:AbortSignal|undefined
  private readonly retire=()=>this.close()
  constructor(private readonly clock:()=>number=()=>performance.now()) {}
  markActivated() {if(!this.retired)this.activated??=this.clock()}
  bindRevocation(signal:AbortSignal) {
    if(this.retired||signal===this.revokeSignal)return
    if(signal.aborted){this.close();return}
    this.revokeSignal?.removeEventListener('abort',this.retire)
    this.revokeSignal=signal;signal.addEventListener('abort',this.retire,{once:true})
  }
  close(){
    this.retired=true;this.previous=undefined;this.activated=undefined
    this.revokeSignal?.removeEventListener('abort',this.retire);this.revokeSignal=undefined
  }
  get retainedMessageBytes(){return this.previous?.messages.length??0}
  invalidate(){this.previous=undefined}
  discard(id:string){if(this.previous?.id===id)this.previous=undefined}
  /** The selected protocol remains visible when the final body or logical assembly is unavailable. */
  stage(charges:readonly Charge[],window:string,id:string,wire:WireRequest,protocol:WireProtocol,body:unknown,
    logical:LogicalPrefixSample|undefined,beta=false) {
    const at=this.clock(),windowSeq=nextSequence(charges,window,id,this.sequence)
    const first=windowSeq===1&&this.activated!==undefined?Math.max(0,Math.round(at-this.activated)):undefined
    let telemetry:WirePrefixTelemetry={schemaVersion:1,protocol},next:WireAnchor|undefined
    try {
      if(logical) {
        const {instructionsBytes,staticHeaderBytes,historyPrefixBytes,dynamicTailBytes,projectedClosedReads}=logical
        telemetry.logical={instructionsBytes,staticHeaderBytes,historyPrefixBytes,dynamicTailBytes,projectedClosedReads}
      }
      const b=object(body),gemini=protocol==='google-generative-ai',responses=protocol==='openai-responses'
      const messages=gemini?b?.contents:responses?b?.input:b?.messages
      if(!this.retired&&b&&protocol!=='unknown'&&wire.bytes<=desktopRequestBytes&&Array.isArray(messages)) {
        // Compact UTF-8 JSON of [system-or-null, protocol messages/input/contents]; tools are a separate ordered JSON array.
        const system=(gemini?b.systemInstruction:responses?b.instructions:b.system)??null
        const section=JSON.stringify([system,messages]),tools=JSON.stringify(b.tools??[])
        const bytes=Buffer.byteLength(section),toolBytes=Buffer.byteLength(tools)
        if(bytes<=desktopRequestBytes&&toolBytes<=desktopRequestBytes) {
          const buffer=Buffer.from(section,'utf8'),toolsDigest=wireHash(tools)
          const route=wireHash(JSON.stringify([protocol,wire.provider,beta,wire.model,wire.headerSha256??null]))
          const messagesDigest=protocol==='local-chat'?wireHash(JSON.stringify(messages)):wireHash(buffer)
          if(wire.messagesSha256!==messagesDigest||wire.toolsSha256!==toolsDigest)throw Error('WIRE_SECTION_MISMATCH')
          const prev=this.previous
          telemetry.wireMessagesBytes=bytes;telemetry.wireToolsBytes=toolBytes
          telemetry.logical??={}
          telemetry.logical.replayedReasoningBytes=replayedReasoning(protocol,messages)
          if(prev?.route===route&&(windowSeq===undefined||windowSeq===this.sequence+1)) {
            const common=lcp(prev.messages,buffer)
            Object.assign(telemetry,{prevAttemptId:prev.id,idleGapMs:Math.max(0,Math.round(at-prev.at)),sameToolsOrder:toolsDigest===prev.toolsDigest,
              wireMessagesLcpBytes:common,wireLcpRatio:common/bytes})
            if(logical&&prev.logical)Object.assign(telemetry.logical,{sameInstructions:logical.instructionsDigest===prev.logical.instructionsDigest,
              sameStaticHeader:logical.staticHeaderDigest===prev.logical.staticHeaderDigest,sameHistoryPrefix:logical.historyPrefixDigest===prev.logical.historyPrefixDigest})
          }
          next={id,at,route,messages:buffer,toolsDigest,...(logical?{logical}:{})}
        }
      }
      if(jsonBytes(telemetry)>1024)delete telemetry.logical
      if(jsonBytes(telemetry)>1024)telemetry={schemaVersion:1,protocol}
    }catch{telemetry={schemaVersion:1,protocol};next=undefined}
    return {telemetry,windowSeq,first,observable:next!==undefined,commit:()=>{
      if(this.retired)return
      this.previous=next
      if(windowSeq!==undefined)this.sequence=windowSeq
    }}
  }
}
