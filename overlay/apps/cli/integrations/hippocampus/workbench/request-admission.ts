import {randomUUID} from 'node:crypto'
import {now, type Charge, type Runtime} from './continuity.ts'
import {hasTokenRates,requestMaximum,requestEstimate,type ModelPrice} from './model-price.ts'
import {desktopRequestBytes,object,type ChatRequest} from './model-route.ts'
import {HippoError,type Store,type TaskId} from './state.ts'
import {applyUsage,liabilityNano,pendingGeneration,pendingFileWrites,wireHash,type ProviderAuxiliary,type AdmissionDecision,type GenerationGate,type RequestAttempt,type RequestIdentity,type UsageReceipt,type WireRequest} from './request-contract.ts'
import {chatAssembly,usageBucketProvenance,usageCounters,WindowWireHistory,type FinalWireBody,type WireProtocol} from './wire-telemetry.ts'
import {attributedWireResults,recoveryResponseCalls,type RecoveryCallProof} from './recovery-attribution.ts'
import type {WindowDecision} from './window-policy.ts'

export interface NativeRequestFacts {sessionId:string;turn:number;step:number;capacity?:number;child:boolean}
export type DescribeRequest = (sessionId?:string) => NativeRequestFacts
interface AdmissionOptions {
  store:Store
  taskId:TaskId
  identity:RequestIdentity
  current:()=>boolean
  signal:AbortSignal
  model:string
  price?:ModelPrice | undefined
  capacity:number | undefined
  decision?:WindowDecision | undefined
  effort:string | null
  messagesEndpoint?:string | undefined
  chatEndpoint?:string | undefined
  protocol?:import('./provider-wire.ts').ProviderProtocol | undefined
  peerWrite?: () => () => void
  markUnsent?: () => void
  wireHistory?:WindowWireHistory
}
const hashPattern=/^[a-f0-9]{64}$/u
function errorCode(error:unknown) {
  const e=error as {code?:unknown;message?:unknown;name?:string}
  if (e?.message==='任务运行时间已用完') return 'TIME_BUDGET'
  if (e?.name==='TimeoutError') return 'TIMEOUT'
  if (e?.name==='AbortError') return 'CANCELLED'
  for (const value of [e?.code,e?.message]) if(typeof value==='string'&&/^[A-Z][A-Z0-9_]{1,80}$/u.test(value))return value
  return 'TRANSPORT_ERROR'
}
function usageReceipt(raw:unknown, wire:WireRequest, capacity:number|undefined, bytes:{sent:number;received:number;measured:boolean}):UsageReceipt {
  const r=object(raw),u=object(r?.usage)
  const input=u?.prompt_tokens,output=u?.completion_tokens
  const valid=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0
  if(!valid(input)||!valid(output)||(capacity!==undefined&&input+output>capacity)||output>wire.output||
    (r?.model!==undefined&&r.model!==wire.model))throw new HippoError('USAGE_UNVERIFIED','模型用量或返回模型尚待核对')
  const receipt:UsageReceipt={input,output,usageProvenance:usageBucketProvenance(u)}
  const fields=usageCounters(u)
  for(const key of Object.keys(fields) as (keyof typeof fields)[]){
    const n=fields[key]
    if(n===undefined)continue
    if(!valid(n)||n>(key==='reasoningTokens'?output:input))throw new HippoError('USAGE_UNVERIFIED','提供方用量分项超出范围')
    receipt[key]=n
  }
  const splitWrites=(receipt.cacheWrite30m??0)+(receipt.cacheWrite12h??0),writes=receipt.cacheWriteTokens??splitWrites
  if((receipt.cached??0)+writes>input || splitWrites>writes || (splitWrites>0 && writes!==splitWrites))
    throw new HippoError('USAGE_UNVERIFIED','提供方缓存分项互相重叠或总量不一致')
  if(typeof r?.id==='string')receipt.responseId=r.id
  if(typeof r?.model==='string')receipt.responseModel=r.model
  const effort=object(r?.reasoning)?.effort
  if(typeof effort==='string')receipt.providerEffort=effort
  if(bytes.measured){receipt.wireOut=bytes.sent;receipt.wireIn=bytes.received}
  return receipt
}

// Transport totals can differ when the same provider receipt is looked up again.
function sameReceipt(a:UsageReceipt,b:UsageReceipt) {
  const {wireIn:_ai,wireOut:_ao,usageProvenance:ap,...left}=a,{wireIn:_bi,wireOut:_bo,usageProvenance:bp,...right}=b
  const keys=Object.keys({...left,...right}) as (keyof typeof left)[]
  return keys.every(k=>left[k]===right[k])&&(!ap||!bp||Object.keys(ap).every(k=>ap[k as keyof typeof ap]===bp[k as keyof typeof bp]))
}
export interface ResponseCallEvidence {calls:RecoveryCallProof[];complete:boolean}
function localCallEvidence(raw:unknown):ResponseCallEvidence|undefined {
  const choices=object(raw)?.choices
  if(!Array.isArray(choices)||choices.length!==1)return
  const choice=object(choices[0]),message=object(choice?.message),calls=message?.tool_calls??[]
  if(message?.role!=='assistant'||!['tool_calls','stop'].includes(String(choice?.finish_reason))||
    !Array.isArray(calls)||calls.length>128||!calls.every(c=>typeof c?.id==='string'&&c.id&&c.id.length<=2048&&typeof c.function?.name==='string'&&c.function.name)||
    new Set(calls.map(c=>c.id)).size!==calls.length)return
  return {calls:recoveryResponseCalls(raw),complete:true}
}
function saveCalls(a:RequestAttempt,proof:ResponseCallEvidence|undefined) {
  if(!proof||a.auxiliary||a.actor!=='main')return
  if(proof.calls.length)a.recoveryCalls=proof.calls
  a.recoveryCallsComplete=proof.complete
}

/** One DSH generation series. Each physical send gets its own ID, reservation and durable dispatch marker. */
export class RequestAdmission implements GenerationGate {
  private readonly sourceCostLimit:boolean
  private id = randomUUID() as string
  private stage:'prepared'|'admitted'|'dispatched'|'settled'|'rejected'|'unknown'='prepared'
  private readonly inFlightAuxiliary=new Set<string>()
  private readonly route:string
  private readonly wireModel:string
  private readonly logical:string
  private readonly local:boolean
  private readonly protocol:WireProtocol
  private readonly history:WindowWireHistory
  private readonly assembly:ReturnType<typeof chatAssembly>
  private reportedUsage=false
  get hasReportedUsage() { return this.reportedUsage }
  get orderedPeerWrite() { return this.o.peerWrite !== undefined }
  constructor(private readonly o:AdmissionOptions, private readonly chat:ChatRequest) {
    const payer=o.store.delegations?.source(o.store.task(o.taskId))
    this.sourceCostLimit=payer?.policy?.nano!=null||payer?.nano!=null
    this.local=o.model.startsWith('local:')
    this.protocol=o.protocol??(o.messagesEndpoint?'anthropic-messages':this.local?'local-chat':o.model.startsWith('gpt-')?'openai-responses':'unknown')
    this.history=o.wireHistory??new WindowWireHistory()
    this.assembly=chatAssembly(chat)
    const match=/^local:(\d+):(.+)$/u.exec(o.model)
    this.route=o.messagesEndpoint??o.chatEndpoint??(match?'http://127.0.0.1:'+match[1]+'/v1/chat/completions':o.model.startsWith('gpt-')?'https://api.openai.com/v1/responses':'')
    this.wireModel=o.messagesEndpoint||o.chatEndpoint?decodeURIComponent(o.model.split(':')[2]!):match?.[2]??o.model
    this.logical=[o.identity.taskId,o.identity.windowId,o.identity.generation,o.identity.sessionId,o.identity.turn,o.identity.step].join('/')
  }
  private log(stage:string,reason:string,change:(r:Runtime)=>void=()=>{},decision?:AdmissionDecision) {
    this.o.store.change(this.o.taskId,'model.'+stage,JSON.stringify({attemptId:this.id,requestId:this.logical,
      ...this.o.identity,model:this.o.model,stage,reason,...(decision?{decision}:{})}),change)
  }
  private priced() {
    return !this.local || hasTokenRates(this.o.price)
  }
  private capped(r:Runtime) {
    return this.priced() && (r.limits.usd!==undefined || this.o.store.workspacePolicy?.nano!=null || this.sourceCostLimit)
  }
  private maximum(input:number,output:number) {
    return this.o.price ? requestMaximum(this.o.price,input,output,!this.local && (!this.o.chatEndpoint || this.o.protocol==='anthropic-messages' || this.o.protocol==='openai-responses')) : undefined
  }
  private check(r:Runtime, existingPermit=false) {
    const o=this.o
    o.signal.throwIfAborted()
    if(!existingPermit&&(o.store.requestBinding==='rollback'||o.store.windowBinding==='rollback'))
      throw new HippoError('REQUEST_DRAINING','请求绑定正在排空，请在结算后继续当前任务')
    if(!o.current())throw new HippoError('WINDOW_RETIRED','当前执行窗口已撤权')
    if(r.loop&&Date.now()>=r.loop.deadline)throw new HippoError('TIME_BUDGET','任务运行时间已用完')
    if(!this.route)throw new HippoError('WIRE_UNOBSERVABLE','当前 DSH 供应商未提供可核对的逐次发送边界')
    if(o.capacity!==undefined&&(!Number.isSafeInteger(o.capacity)||o.capacity<=0))throw new HippoError('CAPACITY_INVALID','模型上下文容量无效')
    if(o.messagesEndpoint && (o.price?.messages && o.price.messages.endpoint!==o.messagesEndpoint || !o.model.startsWith('dsh:')))throw new HippoError('NATIVE_METER_UNVERIFIED','当前模型的计数配置属于另一个提供方地址，请更新计价设置')
    if(this.capped(r)&&this.maximum(1,1)===undefined)throw new HippoError('PRICE_UNKNOWN','已设美元限额，执行前需要完整计价依据')
    const nextInput=this.o.store.task(this.o.taskId).messages.findLast(m=>m.from==='user')?.time
    if(pendingGeneration(r.charges,false,nextInput,this.logical).length||pendingFileWrites(r.providerAuxiliary).some(id=>!this.inFlightAuxiliary.has(id)))throw new HippoError('REQUEST_UNRECONCILED','原请求已发送，尚未收到完整回执。已停止自动重发，可在核对后发送新指令')
  }
  private budget(r:Runtime, maximum:number|undefined, reservedId?:string) {
    const others=reservedId?r.charges.filter(c=>c.id!==reservedId):r.charges
    if(r.limits.requests!==undefined && others.length>=r.limits.requests)throw new HippoError('REQUEST_BUDGET','任务的共享请求额度已用完')
    if(r.limits.usd===undefined||!this.priced())return
    const amounts=others.filter(c=>!c.local||c.maximumNano!==undefined).map(liabilityNano)
    if(maximum===undefined || amounts.some(n=>n===undefined))throw new HippoError('PRICE_UNKNOWN','存在无法计价的预留')
    if(amounts.reduce<number>((s,n)=>s+n!,maximum)>Math.floor(r.limits.usd*1e9))throw new HippoError('COST_BUDGET','预留金额超过任务限额')
  }
  prepare(){
    this.log('prepared','DSH request assembled')
    try{
      const row=this.o.store.task(this.o.taskId)
      this.check(row.runtime!)
      this.budget(row.runtime!,0)
      if(row.agentId!==this.o.identity.taskOwnerAgentId||this.chat.model!==this.wireModel||
        (this.chat.reasoning_effort??null)!==this.o.effort)throw new HippoError('REQUEST_ROUTE_CHANGED','模型、任务所有人或推理等级不匹配')
    }catch(e){this.fail(e);throw e}
  }
  next() {
    if(this.stage==='unknown'||this.stage==='rejected'){
      this.id=randomUUID();this.stage='prepared';this.prepare()
    }else if(this.stage==='prepared'){
      this.check(this.o.store.task(this.o.taskId).runtime!)
    }else throw new HippoError('ATTEMPT_DUPLICATE','已有进行中的物理发送')
  }
  admit(wire:WireRequest) {
    if(this.stage==='unknown'||this.stage==='rejected')this.next()
    if(this.stage!=='prepared')throw new HippoError('ATTEMPT_DUPLICATE','该请求已有发送许可')
    const {o}=this, capacity=o.capacity
    try {
      const effort=o.effort??(o.model==='gpt-6-luna'?'medium':null)
      if(wire.provider!==this.route||wire.model!==this.wireModel||(!(o.chatEndpoint&&(effort===null || wire.effort===null && wire.thinkingBudget!==undefined))&&wire.effort!==effort)||
        ![wire.sha256,wire.messagesSha256,wire.toolsSha256].every(h=>hashPattern.test(h))||
        !Number.isSafeInteger(wire.bytes)||wire.bytes<1||!Number.isSafeInteger(wire.input)||wire.input<1||
        !Number.isSafeInteger(wire.output)||wire.output!==this.chat.max_tokens||wire.output<1||(o.price?.maxOutput!==undefined&&wire.output>o.price.maxOutput)||
        (o.messagesEndpoint&&(!hashPattern.test(wire.headerSha256??'')||wire.sessionHeaderSha256!==wireHash(o.identity.sessionId)))||
        !(this.local||o.chatEndpoint||o.messagesEndpoint&&!o.price?.messages ? wire.countSource==='utf8-bound'
          : o.messagesEndpoint ? wire.countSource===(o.price?.messages?.count==='upper-bound'?'provider-upper':'provider')
          : wire.countSource==='provider'||wire.countSource==='utf8-bound'))throw new HippoError('REQUEST_ROUTE_CHANGED','最终请求与所选路由或参数不一致')
      if(capacity!==undefined&&(wire.output>capacity||wire.countSource==='provider'&&wire.input+wire.output>capacity))throw new HippoError('CONTEXT_WINDOW_EXCEEDED','最终请求超过可用容量')
      if(wire.mediaInput)o.store.desktopResources?.confirmMediaCount(wire,o.store.task(o.taskId),o.store.workspacePolicy)
      if(wire.mediaInput&&wire.countSource==='utf8-bound'&&this.capped(o.store.task(o.taskId).runtime!))
        throw new HippoError('MEDIA_PRICE_UNKNOWN','已设美元限额，此提供方无法为多媒体输入提供可信的 token 上限')
      const maximum=this.maximum(wire.input,wire.output)
      this.log('admitted','ALLOW',r=>{
        this.check(r);this.budget(r,maximum)
        const first=!r.charges.some(c=>c.window===o.identity.windowId)
        const charge:Charge={id:this.id,window:o.identity.windowId,goal:r.goal,actor:o.identity.actor,model:o.model,local:this.local,
          start:now(),state:'reserved',contextBytes:Buffer.byteLength(JSON.stringify(this.chat.messages)),
          phase:first&&r.windows.at(-1)?.reason&&r.windows.at(-1)?.reason!=='首次会话'?'restore':'execution',
          ...(maximum===undefined?{}:{maximumNano:maximum}),...(o.effort?{requestedEffort:o.effort}:{}),
          ...(o.decision?{decision:o.decision}:{}),
          attempt:{...o.identity,stage:'admitted',requestId:this.logical,wire:{...wire},...(this.assembly?.auxiliary?{auxiliary:true as const}:{}),
            ...(capacity===undefined?{}:{capacity}),...(o.price?{pricing:{...o.price}}:{})}}
        r.charges.push(charge)
        if(o.decision)r.lastPolicy=o.decision.reason
      },'ALLOW')
      this.stage='admitted'
    }catch(e){this.fail(e);throw e}
    const id=this.id
    return {id,dispatch:(final:WireRequest,observed?:FinalWireBody)=>{
      if(this.id!==id||this.stage!=='admitted')throw new HippoError('ATTEMPT_DUPLICATE','逐次发送许可已使用或失效')
      let release: (()=>void) | undefined
      let commitHistory:(()=>void)|undefined
      try{
        release=o.peerWrite?.()
        this.log('dispatched','exact wire permit',r=>{
          this.check(r,true)
          const c=r.charges.find(x=>x.id===id),a=c?.attempt
          if(!c||c.state!=='reserved'||a?.stage!=='admitted'||Object.keys(a.wire).some(k=>a.wire[k as keyof WireRequest]!==final[k as keyof WireRequest]))
            throw new HippoError('WIRE_MISMATCH','最终正文或原预留不匹配')
          this.budget(r,c.maximumNano,id)
          a.stage='dispatched';a.dispatchedAt=now()
          c.goal=r.goal;c.usageProvenance=usageBucketProvenance(undefined)
          if(a.actor==='main'&&a.sessionId===a.windowId&&!a.auxiliary) {
            let body:unknown
            if(observed?.protocol===this.protocol&&final.bytes<=desktopRequestBytes)try{body=observed.read()}catch{/* Digest-only observations have no byte denominator. */}
            try{
              const staged=this.history.stage(r.charges,a.windowId,id,final,this.protocol,body,this.assembly?.logical,observed?.beta)
              a.prefixTelemetry=staged.telemetry
              if(staged.windowSeq!==undefined){
                c.windowSeq=staged.windowSeq
                const reason=r.windows.findLast(w=>w.id===a.windowId)?.reason
                c.phase=c.windowSeq===1&&reason&&reason!=='首次会话'?'restore':'execution'
              }
              if(staged.first!==undefined)c.firstRequestSinceOpenMs=staged.first
              commitHistory=staged.commit
              if(staged.observable)try {
                const result=attributedWireResults(r,a,this.protocol,body)
                if(result.results.length)a.recoveryResults=result.results
                a.recoveryResultsComplete=result.complete
              }catch{/* Tool-result evidence never controls a send. */}
            }catch{
              a.prefixTelemetry={schemaVersion:1,protocol:this.protocol}
              commitHistory=()=>this.history.invalidate()
            }
          }
        });this.stage='dispatched';commitHistory?.()
      }catch(e){
        release?.()
        this.fail(e)
        if (e instanceof HippoError && e.code==='PEER_MAIL_SUPERSEDED') o.markUnsent?.()
        throw e
      }
      if (!release) return
      const close=()=>{release?.();release=undefined}
      return {sent:()=>{
        if (!release) return
        try { this.log('wire-sent','transport wrote the generation body') } finally { close() }
      },close}
    }}
  }
  fail(e:unknown,traffic?:{sent:number;received:number;measured:boolean}) {
    if(['settled','unknown','rejected'].includes(this.stage))return
    const classified=errorCode(this.o.signal.aborted?this.o.signal.reason:e)
    const sent=this.stage==='dispatched'&&!['ECONNREFUSED','ENOTFOUND','EAI_AGAIN'].includes(classified)
    const code=this.o.signal.aborted&&classified==='TRANSPORT_ERROR'?'CANCELLED':classified
    const waiting=['PRICE_UNKNOWN','WORKSPACE_PRICE_UNKNOWN','REQUEST_UNRECONCILED','REQUEST_DRAINING','NATIVE_METER_UNVERIFIED'].includes(code)
    const denial:AdmissionDecision=waiting?'WAIT_FOR_APPROVAL':
      ['WINDOW_RETIRED','REQUEST_BUDGET','COST_BUDGET','TIME_BUDGET','CANCELLED'].includes(code)?'DENY':'FAIL_CLOSED'
    this.log(sent?'unknown':'rejected',code,r=>{
      const i=r.charges.findIndex(c=>c.id===this.id)
      if(i<0)return
      const c=r.charges[i]!,a=c.attempt!
      if(a.receipt){applyUsage(c);return}
      if(!sent){r.charges.splice(i,1);return}
      c.state='unknown';c.end=now();a.stage='unknown';a.reason=code
      if(traffic?.measured){c.wireOut=traffic.sent;c.wireIn=traffic.received}
      // A provider explicitly refused this generation. Keep its full reservation even when DSH may try again.
      if (a.actor==='main' && this.o.signal.aborted && (r.pendingWindow || r.loop?.window && r.loop.window!==a.windowId)) {
        a.reason='WINDOW_RETIRED';a.retryAllowed=true
      }
      if(this.o.messagesEndpoint && (code==='DEEPSEEK_FILE_REJECTED'||code==='RATE_LIMIT'&&(e as {failure?:{status?:number}})?.failure?.status===429))a.retryAllowed=true
      if(this.o.chatEndpoint&&[401,403,429].includes(a.responseStatus??0))a.retryAllowed=true
      if(['LOCAL_MODEL_HTTP_429','OPENAI_HTTP_429','CONTEXT_WINDOW_EXCEEDED'].includes(code)||
         (e as {unsupportedTools?:boolean})?.unsupportedTools===true)a.retryAllowed=true
    },sent?undefined:denial)
    if(!sent)this.history.discard(this.id)
    this.stage=sent?'unknown':'rejected'
  }
  dispatchAuxiliary(facts:Pick<ProviderAuxiliary,'kind'|'method'|'url'|'bytes'|'sha256'>) {
    const id=randomUUID(),o=this.o
    this.log('aux-dispatched',facts.kind,r=>{
      this.check(r)
      this.budget(r,0)
      if(this.stage!=='prepared'||!o.messagesEndpoint||o.price?.messages?.auxiliary!=='unbilled')
        throw new HippoError('NATIVE_METER_UNVERIFIED','辅助接口需有已核实的免费计量约定')
      const ledger=r.providerAuxiliary??=[]
      ledger.push({...facts,id,attemptId:this.id,requestId:this.logical,windowId:o.identity.windowId,
        actor:o.identity.actor,dispatchedAt:now(),stage:'dispatched'})
    })
    this.inFlightAuxiliary.add(id)
    return (stage:'response'|'unknown',response?:{status:number;responseSha256:string;providerRequestId?:string})=>{
      if(!this.inFlightAuxiliary.delete(id))return
      this.log('aux-'+stage,facts.kind,r=>{
        const entry=r.providerAuxiliary?.find(x=>x.id===id)
        if(entry&&entry.stage==='dispatched')Object.assign(entry,response,{stage})
      })
    }
  }
  requireDispatched(settled:boolean) {
    if(this.stage!=='settled'&&(settled||this.stage!=='dispatched'))
      throw new HippoError('WIRE_UNOBSERVABLE','这份原生输出缺少对应的物理发送或用量回执')
  }
  /** Record a completed protocol response even when a provider omits some counters. Keep the entire monetary reservation. */
  complete(raw:unknown,bytes:{sent:number;received:number;measured:boolean},calls?:ResponseCallEvidence) {
    const response=object(raw),u=object(response?.usage)
    const authority=this.o.store.task(this.o.taskId).runtime!.charges.find(c=>c.id===this.id)?.attempt
    const details=object(u?.prompt_tokens_details)
    const missingNativeCounters=authority?.pricing?.messages&&(details?.cached_tokens==null||details.cache_write_tokens==null)
    if(u?.prompt_tokens!=null && u?.completion_tokens!=null&&!missingNativeCounters){
      try{this.observe(raw,bytes,calls)}
      catch(error){
        if(!(error instanceof HippoError)||error.code!=='CACHE_WRITE_PRICE_UNKNOWN')throw error
        this.log('settled','已收到回复与 token 计数；缓存价格未知，保留金额预留',r=>{
          const c=r.charges.find(v=>v.id===this.id)!,a=c.attempt!
          Object.assign(c,a.unsettledReceipt);c.state='observed';c.end=now();a.stage='settled';a.costStatus='unknown'
        })
        this.stage='settled';this.reportedUsage=true
      }
      return
    }
    if(this.stage!=='dispatched')throw new HippoError('ATTEMPT_MISSING','回复缺少已发送的原始请求')
    this.log('settled','已收到回复，提供方未返回完整用量',r=>{
      const c=r.charges.find(v=>v.id===this.id)!,a=c.attempt!
      const valid=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0
      if(valid(u?.prompt_tokens))c.input=u.prompt_tokens
      if(valid(u?.completion_tokens))c.output=u.completion_tokens
      c.usageProvenance=a.usageProvenance=usageBucketProvenance(u)
      const buckets=usageCounters(u)
      for(const k of Object.keys(buckets) as (keyof typeof buckets)[]){
        const count=buckets[k],limit=k==='reasoningTokens'?c.output:c.input
        if(valid(count)&&(limit===undefined||count<=limit))c[k]=count
        else if(valid(count))c.usageProvenance[k==='reasoningTokens'?'reasoning':k==='cacheWriteTokens'?'cacheWrite':k]='missing'
      }
      saveCalls(a,calls??(this.local?localCallEvidence(raw):undefined))
      if(typeof response?.id==='string')c.responseId=response.id.slice(0,256)
      if(typeof response?.model==='string')c.responseModel=response.model.slice(0,256)
      if(bytes.measured){c.wireOut=bytes.sent;c.wireIn=bytes.received}
      c.state='observed';c.end=now();a.stage='settled';a.usageStatus='unknown';a.costStatus='unknown'
    })
    this.stage='settled'
  }
  providerResponse(status:number,requestId:string|null) {
    this.log('provider-response','HTTP '+status,r=>{
      const a=r.charges.find(c=>c.id===this.id)?.attempt
      if(a?.stage==='dispatched'){
        a.responseStatus=status
        if(requestId && /^[a-zA-Z0-9._:/-]{1,180}$/u.test(requestId))a.providerRequestId=requestId
      }
    })
  }
  partialUsage(facts:NonNullable<import('./request-contract.ts').RequestAttempt['partialUsage']>) {
    this.log('usage-incomplete','USAGE_UNVERIFIED',r=>{
      const charge=r.charges.find(c=>c.id===this.id),entry=charge?.attempt
      if(charge&&entry?.stage==='dispatched') {
        entry.partialUsage={...facts}
        charge.usageProvenance=entry.usageProvenance=usageBucketProvenance({prompt_tokens_details:{cached_tokens:facts.cached,cache_write_tokens:facts.writes}})
      }
    })
  }
  observe(raw:unknown,bytes:{sent:number;received:number;measured:boolean},calls?:ResponseCallEvidence) {
    const runtime=this.o.store.task(this.o.taskId).runtime!
    const charge=runtime.charges.find(c=>c.id===this.id),a=charge?.attempt
    if(!charge||!a||!['dispatched','unknown','settled'].includes(a.stage))throw new HippoError('ATTEMPT_MISSING','供应商回执缺少已发送的原请求')
    const receipt=usageReceipt(raw,a.wire,a.capacity,bytes)
    if(a.pricing?.messages&&(receipt.responseModel!==a.wire.model||receipt.cached===undefined||receipt.cacheWriteTokens===undefined))
      throw new HippoError('USAGE_UNVERIFIED','原生用量回执缺少返回模型或独立的缓存读写计数')
    if(a.receipt){
      if(!sameReceipt(a.receipt,receipt))throw new HippoError('USAGE_CONFLICT','原请求已有不同用量回执')
      if(a.stage==='settled')return
    }
    const p=a.pricing??this.o.price
    const estimate=p?requestEstimate(p,receipt):undefined
    const discrepancy=a.wire.countSource==='provider'&&receipt.input!==a.wire.input?'INPUT_COUNT_MISMATCH':
      a.wire.countSource==='provider-upper'&&receipt.input>a.wire.input?'INPUT_BOUND_EXCEEDED':
      this.capped(runtime)&&estimate===undefined?'CACHE_WRITE_PRICE_UNKNOWN':
      estimate!==undefined&&charge.maximumNano!==undefined&&estimate>charge.maximumNano?'USAGE_EXCEEDS_RESERVATION':undefined
    if(a.unsettledReceipt && !sameReceipt(a.unsettledReceipt,receipt))
      throw new HippoError('USAGE_CONFLICT','原请求已有不同用量回执')
    if(discrepancy){
      if(!a.unsettledReceipt)this.log('usage-held',discrepancy,r=>{
        const c=r.charges.find(c=>c.id===this.id)!
        c.attempt!.unsettledReceipt=receipt;c.usageProvenance=receipt.usageProvenance!
        saveCalls(c.attempt!,calls??(this.local?localCallEvidence(raw):undefined))
      })
      throw new HippoError(discrepancy,'原请求的用量与计数、预留或缓存计价规则不符，已保留回执待核对')
    }
    this.log('usage-received','provider usage',r=>{
      const entry=r.charges.find(c=>c.id===this.id)!.attempt!
      delete entry.usageStatus
      delete entry.costStatus
      entry.receipt=receipt
      saveCalls(entry,calls??(this.local?localCallEvidence(raw):undefined))
      if(estimate!==undefined)entry.estimate=estimate
    })
    this.log('settled','observed usage',r=>applyUsage(r.charges.find(c=>c.id===this.id)!))
    this.stage='settled'
    this.reportedUsage=true
  }
}

export function localWire(port:number,body:Buffer):WireRequest {
  const data=JSON.parse(body.toString('utf8'))
  return {provider:'http://127.0.0.1:'+port+'/v1/chat/completions',model:data.model,effort:data.reasoning_effort??null,
    bytes:body.length,sha256:wireHash(body),toolsSha256:wireHash(JSON.stringify(data.tools??[])),
    messagesSha256:wireHash(JSON.stringify(data.messages)),output:data.max_tokens,input:body.length,countSource:'utf8-bound'}
}
