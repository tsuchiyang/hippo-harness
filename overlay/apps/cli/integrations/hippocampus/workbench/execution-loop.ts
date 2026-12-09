/** One persisted continuation owner per native task. Store commits the decisions with the delivery state. */
import { now, safeText, type Runtime } from './continuity.ts'
import { confirmedJobs, contractFor, verifiedFacts, type Contract, type Verification } from './task-verification.ts'
import type { Store,Task } from './state.ts'
import {workingContext} from './working-context.ts'
import { liabilityNano } from './request-contract.ts'

export type Phase='RUNNING'|'VERIFYING'|'REPAIRABLE'|'CONTINUING'|'WAITING_APPROVAL'|'BLOCKED'|'COMPLETED'|'FAILED'|'CANCELLED'
export interface LoopLimits { continuations:number; noProgress:number; wallMs:number }
const defaults:LoopLimits={continuations:3,noProgress:2,wallMs:15*60_000}
export function loopLimits(input:unknown):LoopLimits {
  if(input===undefined)return {...defaults}
  if(!input||typeof input!=='object'||Array.isArray(input))throw Error('续行限额无效')
  const data=input as Record<string,unknown>, result={...defaults}
  for(const [k,n] of Object.entries(data)){
    if(!(k==='continuations'||k==='noProgress'||k==='wallMs')||typeof n!=='number'||!Number.isSafeInteger(n)||
      n<(k==='continuations'?0:1)||n>({continuations:8,noProgress:5,wallMs:3_600_000})[k])throw Error('续行限额超出范围')
    result[k]=n
  }
  return result
}
export function budget(rt:Runtime) {
  const l=rt.loop!,amount=rt.charges.reduce((n,c)=>n+(liabilityNano(c)??0),0)
  const maxRequests=rt.limits.requests??null
  return {requests:rt.charges.length,maxRequests,remainingRequests:maxRequests===null?null:Math.max(0,maxRequests-rt.charges.length),spentOrHeldNano:amount,unbounded:rt.charges.filter(c=>liabilityNano(c)===undefined).length,maxUsd:rt.limits.usd??null,
    remainingNano:rt.limits.usd===undefined?null:Math.max(0,Math.floor(rt.limits.usd*1e9)-amount),
    continuations:l.continuations,maxContinuations:l.limits.continuations,noProgress:l.noProgress,maxNoProgress:l.limits.noProgress,deadline:l.deadline}
}
interface Decision {
  taskId:string; agentId:string; goal:number; iteration:number; generation:number; window:string|null
  from:Phase|null; to:Phase; reason:string; refs:string[]; verification:Verification['status']; budget:ReturnType<typeof budget>; time:string
}
export interface ExecutionLoop {
  state:Phase; iteration:number; continuations:number; noProgress:number; generation:number; deadline:number
  owner:string|null; agentId:string; window:string|null; limits:LoopLimits; contract:Contract; history:Decision[]
  facts:string[]; verification?:Verification; candidate?:{answer:string;command:boolean}; denied?:string; recovery?:boolean; resumable?:boolean
  next?:string; fallback?:boolean; outputContinuation?:true
  pauseClockAtBudget?:true
  budgetPause?:{code:string;time:string;goal:number;next:string;confirmed:string[];unresolved:string[];inputs:string[];remainingActiveMs?:number;resumedAt?:string}
}
export function transition(t:Task,to:Phase,reason:string,refs?:string[]) {
  const rt=t.runtime!,l=rt.loop!
  l.history.push({taskId:t.id,agentId:t.agentId,goal:rt.goal,iteration:l.iteration,generation:l.generation,window:l.window,from:l.history.length?l.state:null,to,
    reason,refs:refs??l.verification?.refs??[],verification:l.verification?.status??'UNKNOWN',budget:budget(rt),time:now()})
  l.state=to
}
/** A new user turn can renew its default allowance while preserving the receipts and task goal. */
export function startLoop(t:Task,cwd:string,owner:string,recordStart=true,defaultWallMs?:number) {
  const rt=t.runtime!,prior=rt.loop
  if(prior?.owner && prior.owner!==owner)throw Error('任务执行权已由其他执行者持有')
  if(!prior || prior.contract.goal!==rt.goal){
    const last=t.messages.findLastIndex(m=>m.from==='user'&&!m.mailId)
    const first=prior && !prior.owner && !prior.recovery && ['COMPLETED','CANCELLED'].includes(prior.state)?Math.max(0,last):prior?.contract.firstInput??0
    const limits=t.compose?.loopLimits??prior?.limits??{...defaults,wallMs:defaultWallMs??defaults.wallMs}
    const pauseClock=t.compose?.professional!==undefined && !t.compose.loopLimits && defaultWallMs===undefined &&
      (!prior || prior.pauseClockAtBudget===true)
    const freshDefaultTurn=prior && !prior.owner && t.compose?.professional!==undefined && !t.compose.loopLimits &&
      t.messages[last]?.delivery==='pending'
    const sameObjective=prior?.contract.firstInput===first
    rt.loop={agentId:t.agentId,owner,state:prior?.state??'RUNNING',iteration:1,continuations:freshDefaultTurn?0:prior?.continuations??0,
      noProgress:0,generation:prior?.generation??0,window:null,history:prior?.history??[],facts:[],
      deadline:sameObjective&&!freshDefaultTurn?prior!.deadline:Date.now()+limits.wallMs,limits,
      contract:contractFor(t,cwd,first,sameObjective?prior?.contract:undefined),
      ...(pauseClock?{pauseClockAtBudget:true as const}:{}),...(prior?.recovery?{recovery:true}:{})}
    if(recordStart)transition(t,'RUNNING','已按用户目标固定验收条件')
  }else{
    if(!prior.contract.directionVersion)prior.contract=contractFor(t,cwd,prior.contract.firstInput,prior.contract)
    prior.owner=owner
    const pause=prior.budgetPause
    if(prior.recovery && pause?.remainingActiveMs!==undefined && !pause.resumedAt){
      pause.resumedAt=now()
      prior.deadline=Date.parse(pause.resumedAt)+pause.remainingActiveMs
    }
    if(!prior.recovery && prior.state!=='RUNNING')transition(t,'RUNNING','用户恢复当前任务')
  }
  return rt.loop!
}
export function owns(t:Task,owner:string,agent:string,generation?:number,window?:string) {
  const l=t.runtime?.loop
  return !!l && t.state==='working' && t.agentId===agent && l.agentId===agent && l.owner===owner &&
    (generation===undefined || l.generation===generation && l.window===window && l.contract.goal===t.runtime!.goal)
}
export function stopLoop(t:Task,state:'FAILED'|'CANCELLED'|'BLOCKED',reason:string) {
  const l=t.runtime?.loop
  if(!l)return
  transition(t,state,reason); l.owner=null
  delete l.next; delete l.recovery
}
export function blocked(t:Task,state:'WAITING_APPROVAL'|'BLOCKED'|'FAILED',reason:string) {
  const l=t.runtime!.loop!
  transition(t,state,reason); l.owner=null; delete l.recovery; delete l.next
  t.runtime!.delivery='waiting';t.state=state==='FAILED'?'failed':'blocked';t.stage=state.toLowerCase()
  t.error=reason;t.updatedAt=now()
}
export function finish(t:Task,cwd:string,answer:string) {
  const rt=t.runtime!,l=rt.loop!,proof=l.verification!
  transition(t,'COMPLETED','全部验收条件已有回执')
  t.state='completed';t.stage='completed';t.error=null;t.updatedAt=now();rt.delivery='delivered'
  t.result={answer,workspace:cwd,...(proof.value?{valueEvidence:proof.value}:{})}
  l.owner=null;delete l.next;delete l.recovery;delete l.candidate
}
export const fundingReasons=new Set(['COST_BUDGET','REQUEST_BUDGET','SHARED_BUDGET','RESOURCE_BUDGET','WORKSPACE_COST_LIMIT','WORKSPACE_REQUEST_LIMIT','PRICE_UNKNOWN','WORKSPACE_PRICE_UNKNOWN'])
export function pauseBudget(t:Task,code:string,reason:string){
  const rt=t.runtime!,l=rt.loop!
  const next=l.next??l.verification?.conditions.filter(c=>c.status!=='PASS').map(c=>c.reason).join('、')??''
  blocked(t,'BLOCKED',reason)
  t.stage='budget-paused';l.resumable=true
  const inputs=t.messages.flatMap(m=>(m.attachments??[]).flatMap(a=>a.kind==='file'?[a.file.attachmentId]:a.kind==='image'?[a.image.attachmentId]:[]))
  const time=now()
  l.budgetPause={code,time,goal:rt.goal,next:safeText(next||l.contract.objective,800),
    ...(l.pauseClockAtBudget?{remainingActiveMs:Math.max(0,l.deadline-Date.parse(time))}:{}),
    confirmed:confirmedJobs(rt).slice(-20).map(j=>j.id),
    unresolved:[...rt.operations.filter(o=>o.status==='unknown'||o.status==='issued').map(o=>o.id),...rt.charges.filter(c=>c.state==='unknown'||c.attempt?.costStatus==='unknown').map(c=>c.id)].slice(-32),
    inputs:[...new Set(inputs)].slice(-32)}
}
/** Chooses one bounded repair, or records a terminal decision. Called inside the task transaction. */
export function decide(t:Task,cwd:string,checked:Verification) {
  const rt=t.runtime!,l=rt.loop!,answer=l.candidate!.answer
  l.verification=checked
  if(checked.value){
    const first=rt.valueReview?.rejected?.goal===rt.goal?rt.valueReview.rejected:undefined
    const mismatch=checked.value.status==='mismatch'
    rt.valueReview={...(first||mismatch?{rejected:first??checked.value}:{}),final:checked.value}
    if(mismatch){const m=t.messages.findLast(x=>x.from==='assistant'&&x.window===l.window);if(m?.text===answer)m.delivery='rejected'}
  }else if(rt.valueReview?.final?.goal!==rt.goal)delete rt.valueReview
  if(checked.status==='PASS'){finish(t,cwd,answer);return}
  const pending=checked.conditions.filter(c=>c.status!=='PASS')
  const hard=pending.find(c=>!c.repair && c.key!=='user')
  const msg=pending.map(c=>c.reason).join('、')
  t.result={workspace:cwd,...(!checked.value||checked.value.status!=='mismatch'?{answer}:{}),...(checked.value?{valueEvidence:checked.value}:{})}
  if(hard){blocked(t,hard.key==='permission'?'WAITING_APPROVAL':'BLOCKED',hard.reason);if(hard.key==='effects')l.resumable=true;return}
  if(!pending.some(c=>c.repair)){blocked(t,'WAITING_APPROVAL',msg+'。确认后可在本对话发送“确认验收”。');return}
  const b=budget(rt)
  if(b.maxRequests!==null&&b.requests>=b.maxRequests){pauseBudget(t,'REQUEST_BUDGET','当前任务的请求额度已用完，已保存进度');return}
  if(b.maxUsd!==null&&(b.unbounded||b.spentOrHeldNano>=b.maxUsd*1e9)){pauseBudget(t,'COST_BUDGET','当前费用额度无法覆盖下一次请求，已保存进度');return}
  if(Date.now()>=b.deadline){blocked(t,'BLOCKED','本轮运行时间已用完');l.resumable=true;return}
  const facts=verifiedFacts(checked)
  const novel=facts.some(f=>!l.facts.includes(f))
  l.facts=[...new Set([...l.facts,...facts])]
  l.noProgress=novel?0:l.noProgress+1
  if(novel)l.fallback=false
  transition(t,'REPAIRABLE',msg)
  if(l.noProgress>=l.limits.noProgress||!novel&&l.fallback){blocked(t,'BLOCKED',msg.replace(/[。.!?！？]+$/u,'')+'。后续检查无进展，已停止自动重试。');return}
  if(l.continuations>=l.limits.continuations){blocked(t,'BLOCKED','自动续行次数已达上限。'+msg);return}
  const strategy=novel?pending.flatMap(c=>c.repair?[c.repair]:[]).join('。'):'先按证据编号读取原核验回执，定位未满足条件。只有输入确实变化才重做原操作'
  if(!novel)l.fallback=true
  l.continuations++;l.iteration++
  l.next=strategy
  transition(t,'CONTINUING',strategy)
}
export function continuationContext(t:Task,store:Store) {
  return workingContext(store,t)
}
