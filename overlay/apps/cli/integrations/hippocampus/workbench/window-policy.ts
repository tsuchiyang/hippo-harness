/** Re-evaluate safe handoff points before each inference. All costs are scenario estimates in nano-USD. */
import { baseTokenRates, estimateBucketedNano, type ModelPrice, type TokenRates } from './model-price.ts'
import type { Charge } from './continuity.ts'
import type {ProviderProtocol} from './provider-wire.ts'
import { evaluateHardOverflow,type HoldRecovery,type MutationItem,type RecoveryClass,type WindowSnapshot } from './window-snapshot.ts'
import type {MutationManifestRef} from './task-stage.ts'

export interface WindowFacts {
  capacity: number | null
  capacitySource: 'provider' | 'settings' | '1M-default' | 'unknown'
  /** Estimated assembled prompt, including schemas and runtime instructions, before provider calibration. */
  basis: number
  /** Instructions and tool declarations expected to be rebuilt for the new session. */
  fixed: number
  /** Tokens for the actual handoff envelope and its continuation prompt. */
  packet: number
  output: number
  samples: Charge[]
  windowId?:string
  route?:WindowPriceRoute
  /** Physical attempts from this task only, in dispatch order. */
  taskHistory?:readonly Charge[]
  recoveryChargeIds?:ReadonlySet<string>|(()=>ReadonlySet<string>)
  workingContextTailBytes?:number
  recoveryCalls: number
  rereadTokens: number
  horizon: number
  remainingRequests?: number
  price?: ModelPrice
  checkpoint: boolean
  recoverable: boolean
  busy: boolean
  fragile: boolean
  progress: boolean
  snapshot?:WindowSnapshot
  /** Estimated additional tokens from the asynchronous tail, observed as an approaching warning only. */
  estimatedAsyncTailAllowance?:number
}

/** A lifecycle failure has durable recovery evidence without an associated model-cost estimate. */
export interface WindowBlock {
  action:'hold';reason:string;reasonCode:string;recoveryClass:HoldRecovery;blockedWindowId:string;generation:number
  requiredUserAction:string;userAction?:string;blockedGeneration?:number;reconcileRef?:string;manifestRef?:MutationManifestRef|string
}

export interface WindowDecision {
  action: 'keep' | 'rotate' | 'hold'
  reason: string
  capacity: number | null
  capacitySource: WindowFacts['capacitySource']
  basis: number
  input: number
  fresh: number
  outputReserve: number
  growth: number
  uncertainty: number
  horizon: number
  cacheShare: number | null
  recoveryCalls: number
  rereadTokens: number
  providerOverhead: number
  rates?: TokenRates
  keepNano?: number
  rotateNano?: number
  bestDelay?: number
  uncertaintyMarginNano?:number
  cacheProxyBasis?:'explicit-cached/input'
  freshCacheShare?:number
  freshCacheSamples?:number
  recoveryOutput?:number
  recoveryOutputSource?:'attributed-tool-output'|'same-route-output'|'output-reserve'
  dynamicTailTokens?:number
  prefixEstimateSource?:'last-physical-utf8/4'|'working-context-utf8/4'|'unavailable'
  reasonCode?:string;recoveryClass?:RecoveryClass;userAction?:string;requiredUserAction?:string
  blockedWindowId?:string;generation?:number;blockedGeneration?:number;reconcileRef?:string;manifestRef?:MutationManifestRef|string
  inheritDriftItems?:readonly MutationItem[];readOnlyOnDriftPaths?:true;requireVerification?:true;acceptedJobRef?:string
  uncertaintyColdStart?:boolean;uncertaintySampleCount?:number;uncertainty_hist?:number;estimatedAsyncTailAllowance?:number;approaching?:boolean
}

export interface WindowPriceRoute {
  provider:string
  model:string
  protocol:ProviderProtocol|'local-chat'
}

/** Resolve routes whose dispatch endpoint is fixed by the selected model or certified tariff. */
export function fixedWindowRoute(model:string,price?:ModelPrice):WindowPriceRoute|undefined {
  const local=/^local:(\d+):(.+)$/u.exec(model)
  if(local)return {provider:'http://127.0.0.1:'+local[1]+'/v1/chat/completions',model:local[2]!,protocol:'local-chat'}
  if(model.startsWith('gpt-'))return {provider:'https://api.openai.com/v1/responses',model,protocol:'openai-responses'}
  const native=/^dsh:[^:]+:([^:]+)$/u.exec(model)
  if(native&&price?.messages){
    try{return {provider:price.messages.endpoint,model:decodeURIComponent(native[1]!),protocol:'anthropic-messages'}}
    catch{return undefined}
  }
}

const count=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0

function physicalMain(c:Charge){
  const a=c.attempt
  if(c.actor!=='main')return false
  if(!a)return count(c.windowSeq)&&c.windowSeq>0
  return !a.auxiliary&&a.actor==='main'&&a.sessionId===c.window&&a.windowId===c.window&&
    (a.stage==='settled'||a.stage==='dispatched'||!!a.dispatchedAt)
}

function onRoute(c:Charge,route:WindowPriceRoute|undefined) {
  if(!route||!physicalMain(c))return false
  const a=c.attempt,fixed=fixedWindowRoute(c.model,a?.pricing)
  const protocol=a?.prefixTelemetry?.protocol
  return (a?.wire.provider??fixed?.provider)===route.provider&&(a?.wire.model??fixed?.model)===route.model&&
    (protocol&&protocol!=='unknown'?protocol:fixed?.protocol)===route.protocol
}

/** Only sequence one on a physically identified restoration can calibrate its initial total input. */
export function observedRestoration(history:readonly Charge[],route:WindowPriceRoute|undefined) {
  return history.findLast(c=>c.phase==='restore'&&c.windowSeq===1&&c.state==='observed'&&count(c.input)&&onRoute(c,route))
}

const counters={cached:'cached',cacheWrite:'cacheWriteTokens',cacheWrite30m:'cacheWrite30m',cacheWrite12h:'cacheWrite12h',reasoning:'reasoningTokens'} as const
function provenanceOf(c:Charge){return c.usageProvenance??c.attempt?.usageProvenance??c.attempt?.receipt?.usageProvenance}
function explicit(c:Charge,key:keyof typeof counters) {
  const value=c[counters[key]]
  return provenanceOf(c)?.[key]==='explicit'&&count(value)?value:undefined
}

interface CacheRatio {hits:bigint;input:bigint}

function cacheRatios(samples:readonly Charge[]):CacheRatio[] {
  return samples.flatMap(c=>{
    const hit=explicit(c,'cached')
    return hit!==undefined&&count(c.input)&&c.input>0&&hit<=c.input?[{hits:BigInt(hit),input:BigInt(c.input)}]:[]
  })
}

function orderRatios(a:CacheRatio,b:CacheRatio){
  const delta=a.hits*b.input-b.hits*a.input
  return delta===0n?0:delta<0n?-1:1
}

function cacheProxy(r:CacheRatio){return Number(r.hits)/Number(r.input)}

function newWindowRatios(history:readonly Charge[],route:WindowPriceRoute) {
  const windows=new Map<string,number>(),warm:Charge[]=[]
  for(const c of history){
    if(!physicalMain(c))continue
    const seq=c.windowSeq
    if(onRoute(c,route)&&seq===1&&c.phase==='restore')windows.set(c.window,1)
    else if(count(seq)&&seq>1&&windows.get(c.window)===seq-1&&onRoute(c,route)){
      windows.set(c.window,seq)
      if(c.state==='observed')warm.push(c)
    }else windows.delete(c.window)
  }
  return cacheRatios(warm)
}

function quantile(values:readonly number[],q:number) {
  const sorted=[...values].sort((a,b)=>a-b)
  return sorted[Math.ceil(sorted.length*q)-1]
}

function median(values:CacheRatio[]):CacheRatio|null{
  if(!values.length)return null
  const sorted=values.sort(orderRatios),i=Math.floor(sorted.length/2),b=sorted[i]!
  if(values.length%2)return b
  const a=sorted[i-1]!
  return {hits:a.hits*b.input+b.hits*a.input,input:2n*a.input*b.input}
}

interface WriteForecast { misses:number; writes:number; short:number }

function proportion(tokens:number,numerator:number,denominator:number) {
  if(!denominator||!numerator)return 0
  const product=tokens*numerator
  return Number.isSafeInteger(product)?Math.floor(product/denominator):Number(BigInt(tokens)*BigInt(numerator)/BigInt(denominator))
}

function writeForecast(price:ModelPrice,route:WindowPriceRoute,samples:readonly Charge[]):WriteForecast|undefined {
  if(price.messages&&(price.messages.endpoint!==route.provider||route.protocol!=='anthropic-messages'))return
  let misses=0,writes=0,short=0
  // A loopback local model has no independent provider write charge unless a tariff or a receipt declares one.
  const canOmitWrites=route.protocol==='local-chat'&&samples.every(c=>c.local&&fixedWindowRoute(c.model)?.provider===route.provider)
  const noTariff=price.cacheWrite30m===undefined&&price.cacheWrite12h===undefined&&!price.messages
  const sameAsInput=price.input!==undefined&&(price.messages?price.messages.cacheWrite===price.input:
    price.cacheWrite30m===price.input&&price.cacheWrite12h===price.input)
  const observations: {misses:number;writes:number;short:number}[]=[]
  for(const c of samples){
    const provenance=provenanceOf(c)
    if((Object.keys(counters) as (keyof typeof counters)[]).some(k=>provenance?.[k]==='explicit'&&!count(c[counters[k]])))return
    const reasoning=explicit(c,'reasoning')
    if(reasoning!==undefined&&count(c.output)&&reasoning>c.output)return
    const hit=explicit(c,'cached'),total=explicit(c,'cacheWrite'),a=explicit(c,'cacheWrite30m'),b=explicit(c,'cacheWrite12h')
    const written=total??(a!==undefined&&b!==undefined?a+b:undefined)
    if(!count(c.input))continue
    if(hit!==undefined&&hit>c.input||
       written!==undefined&&((hit??0)+written>c.input||(a??0)+(b??0)>written||a!==undefined&&b!==undefined&&a+b!==written))return
    if(noTariff&&((written??0)>0||(a??0)>0||(b??0)>0))return
    if(!price.messages&&(a&&price.cacheWrite30m===undefined||b&&price.cacheWrite12h===undefined))return
    if(written===undefined||hit===undefined||c.input===hit)continue
    let shortWrites=0
    if(!price.messages&&written>0){
      if(a!==undefined||b!==undefined)shortWrites=a??(written-b!)
      else{
        if(price.cacheWrite30m===undefined||price.cacheWrite12h===undefined)return
        shortWrites=price.cacheWrite30m>=price.cacheWrite12h?written:0
      }
      if(shortWrites>0&&price.cacheWrite30m===undefined||written>shortWrites&&price.cacheWrite12h===undefined)return
    }
    observations.push({misses:c.input-hit,writes:written,short:shortWrites})
  }
  for(const row of observations.slice(-8)){misses+=row.misses;writes+=row.writes;short+=row.short}
  if(![misses,writes,short].every(count)||!misses&&!sameAsInput&&!(canOmitWrites&&noTariff))return
  return {misses,writes,short}
}

function visibleOutput(c:Charge) {
  const reasoning=explicit(c,'reasoning')
  return count(c.output)&&reasoning!==undefined&&reasoning<=c.output?c.output-reasoning:0
}

interface ForecastTimeline {
  horizon:number;input:number;fresh:number;growth:number;recoveryCalls:number;rereadTokens:number
  output:number;recoveryOutput:number;workVisible:number;recoveryVisible:number
  lastInput:number;lastVisible:number;lastRemoved:number;futureRemoved:number;futureStayRemoved?:number
  stayShare:number|CacheRatio;freshShare:number|CacheRatio
}

/** Each row is one physical call. Read evidence first appears after the call that obtains it.
 * @param f Quantities and cache proxies used by the forecast.
 * @param delay Number of work calls to retain before opening a new window. The full horizon never opens one.
 */
export function* forecastWindowRequests(f:ForecastTimeline,delay:number) {
  let previous=f.lastInput,visible=f.lastVisible,removed=f.lastRemoved
  function row(phase:'keep'|'restore'|'work',input:number,output:number,share:number|CacheRatio,newInput:number,nextVisible:number){
    // A changed send-only suffix terminates the reusable prefix before any following generated output.
    const reusable=Math.max(0,Math.min(input-newInput,previous-removed+(removed===0?visible:0)))
    previous=input;visible=nextVisible;removed=phase==='keep'?(f.futureStayRemoved??f.futureRemoved):f.futureRemoved
    const cached=typeof share==='number'?Math.floor(reusable*share):Number(BigInt(reusable)*share.hits/share.input)
    return {phase,input,output,cached}
  }
  for(let t=0;t<delay;t++)yield row('keep',f.input+t*f.growth,f.output,f.stayShare,0,f.workVisible)
  if(delay===f.horizon)return
  const total=f.recoveryCalls?f.rereadTokens:0
  const quotient=f.recoveryCalls?Math.floor(total/f.recoveryCalls):0,remainder=f.recoveryCalls?total%f.recoveryCalls:0
  let received=0,page=0,first=true
  previous=0;visible=0;removed=0
  for(let r=0;r<f.recoveryCalls;r++){
    yield row('restore',f.fresh+received,f.recoveryOutput,first?0:f.freshShare,page,f.recoveryVisible)
    first=false;page=quotient+(r<remainder?1:0);received+=page
  }
  for(let k=0;k<f.horizon-delay;k++){
    const newInput=k===0?page+delay*f.growth:0
    yield row('work',f.fresh+received+(delay+k)*f.growth,f.output,first?0:f.freshShare,newInput,f.workVisible)
    first=false
  }
}

/** Upper quartile of recent positive additions or errors, with no task-independent window percentage. */
function upper(values: number[]) {
  const sorted = values.filter(n => n > 0).sort((a,b) => a-b)
  return sorted[Math.ceil(sorted.length * 0.75)-1] ?? 0
}

function contextProjection(f:WindowFacts,observations:readonly Charge[],firstRestore:number){
  const sized=observations.filter(c=>c.state==='observed'&&count(c.input)&&c.decision)
  const samples=sized.slice(-8)
  const last = samples.at(-1)
  const deltas = samples.slice(1).map((c,i) => c.input! - samples[i]!.input!)
  const addition = last ? f.basis - last.decision!.basis : 0
  // Deltas re-use the provider's actual prompt size. A prior model or another window never anchors this one.
  const input = last ? Math.max(f.fixed, last.input! + addition) : f.basis
  const growth = upper([...deltas, addition])
  const measuredErrors=samples.map(c=>Math.abs(c.decision!.input-c.input!)).filter(Number.isFinite)
  const uncertaintyColdStart=measuredErrors.length<2
  const uncertainty=uncertaintyColdStart?0:[...measuredErrors].sort((a,b)=>a-b)[Math.ceil(measuredErrors.length*.75)-1]!
  // Provider-side scaffolding seen even on the original prompt is payable in the new window too.
  const initial=sized[0]
  const overhead=initial ? Math.max(0,initial.input!-initial.decision!.basis) : 0
  const fresh=Math.max(f.fixed+f.packet+overhead,firstRestore)
  return {last,input,growth,measuredErrors,uncertaintyColdStart,uncertainty,overhead,fresh}
}

/** Compare switching at each of the next few calls, including keeping the entire horizon. */
export function decideWindow(f: WindowFacts, providerOverflow=false): WindowDecision {
  const history=f.taskHistory??f.samples,window=f.windowId??f.samples.at(-1)?.window
  const current=f.samples.filter(c=>c.actor==='main'&&!c.attempt?.auxiliary&&c.window===window)
  const metered=current.filter(c=>c.state==='observed'&&onRoute(c,f.route))
  const firstRestore=observedRestoration(history,f.route)?.input??0
  const capacityProjection=contextProjection(f,current,firstRestore)
  const hard=providerOverflow||f.capacity!==null&&capacityProjection.input+f.output>f.capacity
  const {last,input,growth,measuredErrors,uncertaintyColdStart,uncertainty,overhead,fresh}=
    hard||metered.length===current.length||!metered.length?capacityProjection:contextProjection(f,metered,firstRestore)
  const horizon = Math.max(1,Math.min(f.horizon,f.remainingRequests ?? Infinity))
  const stay=median(cacheRatios(metered).slice(-8)),cacheShare=stay?cacheProxy(stay):null,rates=baseTokenRates(f.price)
  const allowance=Math.max(0,f.estimatedAsyncTailAllowance??0)
  const approaching=f.capacity!==null&&input+f.output+growth+uncertainty>f.capacity
  const result: WindowDecision = {action:'keep',reason:'保留当前窗口',capacity:f.capacity,capacitySource:f.capacitySource,
    basis:f.basis,input,fresh,outputReserve:f.output,growth,uncertainty,horizon,cacheShare,
    recoveryCalls:f.recoveryCalls,rereadTokens:f.recoveryCalls?f.rereadTokens:0,providerOverhead:overhead,
    uncertaintyColdStart,uncertaintySampleCount:measuredErrors.length,uncertainty_hist:uncertainty,estimatedAsyncTailAllowance:allowance,
    approaching:f.capacity!==null&&input+f.output+growth+uncertainty+allowance>f.capacity,
    ...(rates ? {rates} : {})}
  const choose = (action: WindowDecision['action'],reason: string): WindowDecision => ({...result,action,reason,userAction:reason,
    reasonCode:action==='rotate'?'ELECTIVE_ROTATE':'KEEP_CURRENT_WINDOW',recoveryClass:action==='rotate'?'automatic-handoff':'continue'})
  const fitsFresh = f.capacity === null || fresh + f.output <= f.capacity
  const transferable = f.recoverable && f.progress && fitsFresh && fresh < input
  if(hard){
    // Historical price-only callers have no journal projection. Their original recoverability/progress guards remain conservative.
    const s=f.snapshot??{blockers:{inFlightMutation:f.busy,unresolvedExternalEffect:false,workspaceMutationUnknown:false,
      hasUnverifiedMutation:false,hasStrictlyBlockingMutation:false,handoffRequiresVerification:false,verifiedAwaitingDelivery:false,
      unrecoverableInput:false,driftItems:[],handoffDrift:false},mutations:{unverifiedMutations:[],matchedUnverified:[],driftItems:[],verifiedMutations:[]},
      checks:{},circuitBreaker:{canEscapeOverflow:f.progress}}
    const decision=evaluateHardOverflow({...s,blockers:{...s.blockers,unrecoverableInput:s.blockers.unrecoverableInput||!f.recoverable||!fitsFresh||fresh>=input}})
    return {...result,...decision,reason:decision.userAction,...(decision.action==='hold'?{requiredUserAction:decision.userAction,
      ...(f.snapshot?{blockedWindowId:f.snapshot.windowId,generation:f.snapshot.generation,blockedGeneration:f.snapshot.generation}:{})}:{})}
  }
  const b=f.snapshot?.blockers
  if(b&&(b.inFlightMutation||b.unresolvedExternalEffect||b.workspaceMutationUnknown||b.unrecoverableInput||b.handoffDrift||
    b.hasStrictlyBlockingMutation||b.verifiedAwaitingDelivery))return choose('keep','留在当前窗口结算操作、验证变更或交付已通过的结果')
  if (f.busy) return choose('keep','正在等待工具、协作者或用户决策')
  if (!transferable) return choose('keep','本轮保留完整上下文')
  if (f.fragile) return choose('keep','改动或操作结果待核对，保留工作上下文')
  if (!f.checkpoint) return choose('keep','尚未形成可交接的工作阶段')
  if (approaching) return choose('rotate','按近期增长预测，下一阶段将超出窗口容量')
  const insufficient=()=>choose('keep','保留当前窗口，计价或同路由实测用量不足')
  const price=f.price,route=f.route
  const previous=history.findLast(c=>c.window===window&&physicalMain(c))
  if(!price||!route||!previous||!onRoute(previous,route)||previous.state!=='observed'||!count(previous.input)||
      !last||!onRoute(last,route)||cacheShare===null&&price.input!==price.cache||
      ![input,fresh,growth,horizon,f.recoveryCalls,result.rereadTokens,f.output].every(count))return insufficient()
  if (f.remainingRequests !== undefined && f.remainingRequests < horizon + f.recoveryCalls)
    return choose('keep','剩余请求优先用于完成当前任务')

  const writes=writeForecast(price,route,metered)
  if(!writes)return insufficient()
  const warm=newWindowRatios(history,route)
  const warmed=warm.length>=2?warm.sort(orderRatios)[Math.ceil(warm.length*.25)-1]:undefined
  const freshShare=warmed?cacheProxy(warmed):0
  const work=metered.filter(c=>count(c.output)).slice(-8)
  const ids=typeof f.recoveryChargeIds==='function'?f.recoveryChargeIds():f.recoveryChargeIds
  const recovery=ids?.size?history.filter(c=>ids.has(c.id)&&c.state==='observed'&&onRoute(c,route)&&count(c.output)).slice(-8):[]
  const typicalOutput=Math.min(f.output,quantile(work.map(c=>c.output!),.75)??f.output)
  const recoveryOutput=Math.min(f.output,quantile(recovery.map(c=>c.output!),.75)??typicalOutput)
  const logical=previous.attempt?.prefixTelemetry?.logical
  const tailBytes=count(logical?.dynamicTailBytes)?logical.dynamicTailBytes:
    count(f.workingContextTailBytes)?f.workingContextTailBytes:undefined
  Object.assign(result,{cacheProxyBasis:'explicit-cached/input',freshCacheShare:freshShare,freshCacheSamples:warm.length,
    recoveryOutput,recoveryOutputSource:recovery.length?'attributed-tool-output':work.length?'same-route-output':'output-reserve',
    prefixEstimateSource:count(logical?.dynamicTailBytes)?'last-physical-utf8/4':count(tailBytes)?'working-context-utf8/4':'unavailable'})
  if(!count(tailBytes)&&price.cache!==price.input)return insufficient()
  const tail=Math.ceil((tailBytes??0)/4),signed=count(logical?.replayedReasoningBytes)?Math.ceil(logical.replayedReasoningBytes/4):0
  if(count(tailBytes))result.dynamicTailTokens=tail
  const projectedTail=count(f.workingContextTailBytes)?Math.ceil(f.workingContextTailBytes/4):tail
  const forecast:ForecastTimeline={horizon,input,fresh,growth,recoveryCalls:f.recoveryCalls,rereadTokens:result.rereadTokens,
    output:typicalOutput,recoveryOutput,workVisible:Math.min(typicalOutput,quantile(work.map(visibleOutput),.25)??0),
    recoveryVisible:Math.min(recoveryOutput,quantile(recovery.map(visibleOutput),.25)??0),
    lastInput:previous.input,lastVisible:visibleOutput(previous),lastRemoved:tail+signed,futureRemoved:projectedTail,futureStayRemoved:projectedTail+signed,
    stayShare:stay??0,freshShare:warmed??0}
  const scores:number[]=[]
  for(let delay=0;delay<=horizon;delay++){
    let score=0
    for(const row of forecastWindowRequests(forecast,delay)){
      const write=proportion(row.input-row.cached,writes.writes,writes.misses)
      const short=price.cacheWrite30m!==undefined&&price.cacheWrite12h!==undefined&&price.cacheWrite30m>price.cacheWrite12h
        ?write-proportion(write,writes.writes-writes.short,writes.writes):proportion(write,writes.short,writes.writes)
      const unitCost=estimateBucketedNano(price,{...row,cacheWriteTokens:write,
        ...(!price.messages?{cacheWrite30m:short,cacheWrite12h:write-short}:{})})
      if(unitCost===undefined||!Number.isSafeInteger(score+=unitCost))return insufficient()
    }
    scores.push(score)
  }
  const margin=estimateBucketedNano(price,{input:uncertainty,output:0})
  if(margin===undefined)return insufficient()
  result.keepNano = scores[horizon]!
  result.rotateNano = scores[0]!
  result.uncertaintyMarginNano=margin
  const later = Math.min(...scores.slice(1))
  result.bestDelay=scores[0]!+margin<later?0:scores.lastIndexOf(later)
  return scores[0]! + margin < later
    ? choose('rotate','已到可交接阶段，计入缓存和重读后预计现在换窗费用最低')
    : choose('keep','按当前任务的缓存与恢复开销，继续使用旧窗')
}
